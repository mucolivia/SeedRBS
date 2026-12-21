// 抽检：从一批「图片 + 同名标注」里随机抽几张，把解析后的多边形一起返回，
// 让界面把标注直接叠在图上 —— 转换完/归档前用眼睛确认「框的位置对不对」。
//
// 为什么需要它：本地审计只能查格式（缺标注、坐标越界、JSON 结构），
// 而真正会毁掉训练的问题是「坐标和图片对不上」（例如标注按转正图绘制、
// 图片却带 EXIF 旋转）。这类问题格式完全合法，只有看图才发现。
//
// 坐标系约定（关键）：返回的多边形一律是**归一化坐标**（0~1），且以
// `display`（= 浏览器/labelme 看到的尺寸）为基准。界面把它当作 0~1 直接叠画，
// 不需要再关心 EXIF —— 浏览器已经把旋转应用到 <img> 上了。

import { randomUUID } from 'node:crypto'
import { createReadStream, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { imageInfoOf, resolveFolderInput } from './annotationConverter.js'
import { classIdOf, classNamesOf } from './datasetTree.js'

const imagePattern = /\.(jpg|jpeg|png|webp)$/i
const DEFAULT_SAMPLE = 8
const MAX_SAMPLE = 24

// ── 图片令牌表 ────────────────────────────────────────────────
// 抽检目录可以是工作区外的任意盘，所以不能直接把绝对路径拼进 <img src>：
// 那等于开了一个任意文件读取接口。改成「抽检时登记，用一次性令牌取图」，
// 令牌只在本次抽检里有效，且随表满自动淘汰，越权路径根本没机会进来。
const imageTokens = new Map() // token -> absolute file path
const TOKEN_LIMIT = 400

export function registerImageToken(file) {
  const token = randomUUID()
  imageTokens.set(token, file)
  // Map 保留插入顺序，删最早的即可（粗粒度 LRU，够用）
  while (imageTokens.size > TOKEN_LIMIT) imageTokens.delete(imageTokens.keys().next().value)
  return token
}

export function imageTokenTarget(token) {
  return typeof token === 'string' ? imageTokens.get(token) ?? null : null
}

// ── 确定性随机 ────────────────────────────────────────────────
// 同一个 seed 抽到同一批，便于复现与测试；不给 seed 就每次不同（「换一批」）。
function randomGenerator(seed) {
  let state = Number(seed) >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

function sampleIndices(total, count, random) {
  const indices = Array.from({ length: total }, (_, index) => index)
  for (let index = total - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1))
    ;[indices[index], indices[swap]] = [indices[swap], indices[index]]
  }
  return indices.slice(0, Math.min(count, total))
}

// ── 标注解析 ──────────────────────────────────────────────────
// 两种格式都还原成统一的 { polygons(归一化), labels(类名), problems }。
// 解析失败不抛错而是记进 problems：抽检的意义就是「让你看见哪张有问题」，
// 一张坏文件不该让整批抽检失败。

export function parseYoloTxt(text, names = []) {
  const polygons = []
  const classIds = new Set()
  const problems = []
  const lines = String(text).split(/\r?\n/)
  let index = 0
  for (const raw of lines) {
    if (!raw.trim()) continue
    index += 1
    const values = raw.trim().split(/\s+/)
    const classId = Number(values[0])
    const coords = values.slice(1).map(Number)
    if (!Number.isInteger(classId) || classId < 0) { problems.push(`第 ${index} 行类别 ID 不是非负整数`); continue }
    if (coords.length < 6) { problems.push(`第 ${index} 行不足 3 个点`); continue }
    if (coords.length % 2 !== 0) { problems.push(`第 ${index} 行坐标个数为奇数`); continue }
    if (coords.some((value) => !Number.isFinite(value))) { problems.push(`第 ${index} 行有非数字坐标`); continue }
    const outside = coords.filter((value) => value < 0 || value > 1).length
    if (outside) problems.push(`第 ${index} 行有 ${outside} 个坐标超出 [0,1]`)
    const points = []
    for (let cursor = 0; cursor < coords.length; cursor += 2) points.push([coords[cursor], coords[cursor + 1]])
    polygons.push(points)
    classIds.add(classId)
  }
  const ids = [...classIds].sort((left, right) => left - right)
  return {
    kind: 'txt',
    polygons,
    classIds: ids,
    labels: ids.map((id) => names[id] ?? `#${id}`),
    declared: null,
    problems,
  }
}

export function parseLabelMeJson(text) {
  const problems = []
  let data
  try { data = JSON.parse(text) } catch { return { kind: 'json', polygons: [], classIds: [], labels: [], declared: null, problems: ['不是合法 JSON'] } }
  const width = data?.imageWidth
  const height = data?.imageHeight
  const declared = Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0
    ? { width, height }
    : null
  if (!declared) problems.push('缺少有效的 imageWidth/imageHeight，无法换算像素坐标')

  const shapes = Array.isArray(data?.shapes) ? data.shapes : []
  if (!shapes.length) problems.push('shapes 为空（空标注无法确定类别）')
  const polygons = []
  const labels = []
  for (const [position, shape] of shapes.entries()) {
    const at = `第 ${position + 1} 个 shape`
    if (shape?.shape_type && shape.shape_type !== 'polygon') { problems.push(`${at} 不是 polygon（${shape.shape_type}）`); continue }
    const points = Array.isArray(shape?.points) ? shape.points : []
    if (points.length < 3) { problems.push(`${at} 少于 3 个点`); continue }
    if (!declared) continue
    const normalized = []
    let bad = false
    for (const point of points) {
      if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) { bad = true; break }
      normalized.push([point[0] / declared.width, point[1] / declared.height])
    }
    if (bad) { problems.push(`${at} 有点坐标无效`); continue }
    const outside = normalized.filter(([x, y]) => x < 0 || x > 1 || y < 0 || y > 1).length
    if (outside) problems.push(`${at} 有 ${outside} 个点超出图片范围`)
    polygons.push(normalized)
    labels.push(typeof shape?.label === 'string' && shape.label.trim() ? shape.label.trim() : '(未命名)')
  }
  return { kind: 'json', polygons, classIds: [], labels, declared, problems }
}

// 归一化多边形的像素包围盒（按显示尺寸），给界面显示「多大一块」用。
function bboxOf(points, size) {
  const xs = points.map(([x]) => x * size.width)
  const ys = points.map(([, y]) => y * size.height)
  return {
    x: Math.round(Math.min(...xs)),
    y: Math.round(Math.min(...ys)),
    width: Math.round(Math.max(...xs) - Math.min(...xs)),
    height: Math.round(Math.max(...ys) - Math.min(...ys)),
  }
}

// 一个样本的完整诊断。返回界面需要的全部字段，界面不再二次计算。
function inspectSample({ stem, imageName, labelName, folder, names }) {
  const imagePath = join(folder, imageName)
  const info = imageInfoOf(readFileSync(imagePath))
  const problems = []
  if (!info) problems.push('无法解析图片头（未知格式或文件损坏）')

  const parsed = labelName
    ? (extname(labelName).toLowerCase() === '.json'
      ? parseLabelMeJson(readFileSync(join(folder, labelName), 'utf8'))
      : parseYoloTxt(readFileSync(join(folder, labelName), 'utf8'), names))
    : { kind: null, polygons: [], classIds: [], labels: [], declared: null, problems: ['没有同名标注'] }

  problems.push(...parsed.problems)

  // JSON 自报尺寸与图片显示尺寸不符 = 用 labelme 打开会整体错位（转换器旧 bug 正是这种）
  if (parsed.declared && info && (parsed.declared.width !== info.display.width || parsed.declared.height !== info.display.height)) {
    problems.push(`JSON 自报 ${parsed.declared.width}x${parsed.declared.height}，图片显示尺寸是 ${info.display.width}x${info.display.height}，多边形会错位`)
  }

  const boxes = info
    ? parsed.polygons.map((points) => bboxOf(points, info.display))
    : []

  return {
    stem,
    imageName,
    labelName,
    kind: parsed.kind,
    token: registerImageToken(imagePath),
    display: info?.display ?? null,
    stored: info?.stored ?? null,
    orientation: info?.orientation ?? 1,
    rotated: info?.rotated ?? false,
    polygons: parsed.polygons,
    boxes,
    labels: parsed.labels,
    classIds: parsed.classIds,
    problems,
  }
}

// 主入口：抽检一个目录。
// request: { folder, count?, seed? , extra? }
export function spotCheckFolder(root, request = {}) {
  const folder = resolveFolderInput(root, request.folder, { label: '要抽检的文件夹' })
  const count = Math.min(MAX_SAMPLE, Math.max(1, Number(request.count) || DEFAULT_SAMPLE))
  const extra = Array.isArray(request.extra) ? request.extra : []
  const names = classNamesOf(extra)
  const folderName = basename(folder)
  // 这个目录本身是不是「全局类别名」（GL/FQ/HL/HG 等登记过的代号）。
  // 不是的话就该按「一个作物文件夹 = 一个类」的约定理解首列的 0
  // —— 否则 labeled_dataset/Faba Bean 里 class 0 会显示成 GL，比不显示更容易误导。
  const folderIsGlobalClass = classIdOf(folderName, extra) >= 0

  const listing = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name)
  const images = listing.filter((name) => imagePattern.test(name))
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
  const labels = new Set(listing.filter((name) => /\.(txt|json)$/i.test(name)))

  // 图片为主：抽检看的是「图 + 它的标注」，没有标注也要抽出来提醒
  const pairs = images.map((imageName) => {
    const stem = basename(imageName, extname(imageName))
    // TXT 优先（YOLO 是我们最终交付的格式），没有再退回 JSON
    const txt = `${stem}.txt`
    const json = `${stem}.json`
    const labelName = labels.has(txt) ? txt : labels.has(json) ? json : null
    return { stem, imageName, labelName }
  })

  if (!pairs.length) throw new Error(`该文件夹里没有图片（支持 jpg/jpeg/png/webp）：${folder}`)

  const seed = request.seed === undefined || request.seed === null || request.seed === ''
    ? Math.floor(Math.random() * 0xffffffff)
    : Number(request.seed)
  const random = randomGenerator(Number.isFinite(seed) ? seed : 1)
  const picked = sampleIndices(pairs.length, count, random).map((index) => pairs[index])

  const samples = picked.map((pair) => {
    const sample = inspectSample({ ...pair, folder, names })
    if (!folderIsGlobalClass && sample.kind === 'txt'
      && sample.classIds.length === 1 && sample.classIds[0] === 0) {
      sample.labels = [folderName]
    }
    return sample
  })

  return {
    folder,
    crop: folderName,
    total: pairs.length,
    annotated: pairs.filter((pair) => pair.labelName).length,
    seed: Number.isFinite(seed) ? seed : 1,
    requested: count,
    sampled: samples.length,
    samples,
  }
}

// 取图：只认登记过的令牌，路径从表里取，外部传不进路径。
export function openImageStream(token) {
  const file = imageTokenTarget(token)
  if (!file) return null
  try {
    if (!statSync(file).isFile()) return null
  } catch { return null }
  const extension = extname(file).toLowerCase()
  const contentType = extension === '.png' ? 'image/png' : extension === '.webp' ? 'image/webp' : 'image/jpeg'
  return { stream: createReadStream(file), contentType, size: statSync(file).size }
}
