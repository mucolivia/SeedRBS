import { openDB } from 'idb'
import { crops } from './datasetTools.js'

const database = () => openDB('seed-annotation-cache', 2, {
  upgrade(db, oldVersion) {
    if (oldVersion < 1) db.createObjectStore('samples', { keyPath: 'id' })
    // v2：存放源文件夹的 FileSystemDirectoryHandle，用于把标注 JSON 写回原目录。
    if (oldVersion < 2) db.createObjectStore('meta')
  },
})

// ── 源目录句柄（File System Access API）──
// 句柄可结构化克隆，能存进 IndexedDB；刷新后取出仍需重新确认写入权限。
export async function saveSourceDirHandle(handle) {
  const db = await database()
  try { await db.put('meta', handle, 'sourceDir') } finally { db.close() }
}

export async function loadSourceDirHandle() {
  const db = await database()
  try { return (await db.get('meta', 'sourceDir')) ?? null } catch { return null } finally { db.close() }
}

export async function clearSourceDirHandle() {
  const db = await database()
  try { await db.delete('meta', 'sourceDir') } finally { db.close() }
}

export async function listAnnotations() {
  const db = await database()
  try {
    const samples = await db.getAll('samples')
    for (const sample of samples) {
      if (sample.batchId) continue
      sample.batchId = `legacy-${sample.id}`
      sample.batchCreatedAt = sample.updatedAt || new Date(0).toISOString()
      await db.put('samples', sample)
    }
    return samples.sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }))
  }
  finally { db.close() }
}

export function createAnnotationBatchId() {
  return crypto.randomUUID()
}

export function listAnnotationBatches(samples) {
  const batches = new Map()
  for (const sample of samples) {
    if (!sample.batchId) continue
    const batch = batches.get(sample.batchId) || { id: sample.batchId, createdAt: sample.batchCreatedAt || sample.updatedAt, total: 0, confirmed: 0 }
    batch.total++
    if (['labeled', 'empty'].includes(sample.status)) batch.confirmed++
    batches.set(sample.batchId, batch)
  }
  return [...batches.values()].sort((left, right) => right.createdAt.localeCompare(left.createdAt))
}

export async function saveAnnotation(sample) {
  if (!sample.id || typeof sample.crop !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(sample.crop) || !(sample.image instanceof Blob)) throw new Error('无效缓存图片或类别')
  if (!['draft', 'labeled', 'empty'].includes(sample.status)) throw new Error('无效标注状态')
  if (sample.status === 'labeled' && !sample.shapes.length) throw new Error('有目标标注至少需要一个多边形')
  if (sample.status === 'empty' && sample.shapes.length) throw new Error('空图不能含多边形')
  const shapes = sample.shapes.map((shape) => ({ label: String(shape.label || sample.crop), shape_type: shape.shape_type, points: shape.points.map((point) => [...point]), group_id: null, flags: {} }))
  const updated = { ...sample, shapes, updatedAt: new Date().toISOString() }
  const db = await database()
  try { await db.put('samples', updated); return updated }
  finally { db.close() }
}

export async function deleteAnnotation(id) {
  const db = await database()
  try { await db.delete('samples', id) } finally { db.close() }
}

export async function cachedDatasetFolders(batchId) {
  if (!batchId) throw new Error('请先选择网页标注批次')
  const folders = Object.fromEntries(crops.map((crop) => [crop, []]))
  for (const sample of await listAnnotations()) {
    if (sample.batchId !== batchId || !['labeled', 'empty'].includes(sample.status)) continue
    const stem = `cached-${sample.id}`
    const extension = sample.name.split('.').pop().toLowerCase()
    folders[sample.crop] ||= []
    folders[sample.crop].push({ crop: sample.crop, stem, annotation: sample.shapes,
      image: new File([sample.image], `${stem}.${extension}`, { type: sample.image.type }),
      label: new File([JSON.stringify({ imageWidth: sample.imageWidth, imageHeight: sample.imageHeight, shapes: sample.shapes })], `${stem}.json`, { type: 'application/json' }),
    })
  }
  return folders
}