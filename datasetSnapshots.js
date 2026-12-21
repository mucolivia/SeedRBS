// 协议快照的只读扫描。
//
// 为什么需要它：类增量实验真正用的训练数据不在 `data/dataset/`，而在
// `.opencode/<协议目录>/data/` 里（例如 hb19-relabel-3seed-20261109、
// a4v31-faba20-train-20261114）。应用原先完全看不到这些目录，于是
// 「文档里说 20 类 2,675 张，界面上却只有 train01」看起来像 bug。
//
// **为什么只读、且不接入训练**：
//   协议明确「执行目录链读的是 19 类冻结数据与冻结面板，不读 data/dataset，
//   也不在你选的数据集上训练」，并禁止改动原始图像与标签。如果把这些快照
//   当作普通数据集塞进训练下拉，用户就会用冻结数据跑出「看起来可比、
//   实则不合协议口径」的结果。所以这里只提供「看」，并把它标成只读。
//
// 判定一个目录是不是快照：`.opencode/<name>/data/` 下存在至少一个
// `<类别>/images/train` 目录。这样能自然跳过 runs/、audits/、tmp/ 之类。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const IMAGE = /\.(jpg|jpeg|png|webp)$/i
const PROTOCOL_FILES = ['protocol.json', 'data_manifest.json', 'prepared.json', 'completed.json']

function countFiles(folder) {
  try { return readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile() && IMAGE.test(entry.name)).length }
  catch { return 0 }
}

function countInstances(folder) {
  try {
    let total = 0
    for (const name of readdirSync(folder)) {
      if (!name.endsWith('.txt')) continue
      total += readFileSync(join(folder, name), 'utf8').split(/\r?\n/).filter((line) => line.trim()).length
    }
    return total
  } catch { return 0 }
}

/** 读一点协议元信息：新类名、seed 数、epochs、状态。读不到就留空，不猜。 */
function readMeta(snapshotDir) {
  const meta = { newClass: '', newClassId: null, seeds: null, epochs: null, manifestStatus: '', manifestRecords: null }
  const pick = (file, apply) => {
    const path = join(snapshotDir, file)
    if (!existsSync(path)) return
    try { apply(JSON.parse(readFileSync(path, 'utf8'))) } catch { /* 不是合法 JSON 就跳过 */ }
  }
  pick('protocol.json', (data) => {
    if (typeof data.new_class === 'string') meta.newClass = data.new_class
    if (Number.isInteger(data.new_class_id)) meta.newClassId = data.new_class_id
    if (Array.isArray(data.seeds)) meta.seeds = data.seeds.length
    if (Number.isInteger(data.epochs)) meta.epochs = data.epochs
  })
  pick('data_manifest.json', (data) => {
    if (typeof data.status === 'string') meta.manifestStatus = data.status
    if (Array.isArray(data.records)) meta.manifestRecords = data.records.length
  })
  return meta
}

/**
 * 列出 `.opencode/<协议>/data/` 下的数据快照（只读）。
 * 返回的每一项都带 classes 明细，便于界面上核对「文档写的 2,675 张对得上吗」。
 */
export function listSnapshots(root) {
  const base = join(root, '.opencode')
  if (!existsSync(base) || !statSync(base).isDirectory()) return []
  const snapshots = []
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const snapshotDir = join(base, entry.name)
    const dataDir = join(snapshotDir, 'data')
    if (!existsSync(dataDir)) continue
    const classes = []
    for (const cropEntry of readdirSync(dataDir, { withFileTypes: true })) {
      if (!cropEntry.isDirectory()) continue
      const cropDir = join(dataDir, cropEntry.name)
      const imagesRoot = join(cropDir, 'images')
      if (!existsSync(imagesRoot)) continue
      const row = { name: cropEntry.name, train: 0, trainInstances: 0, val: 0, valInstances: 0 }
      for (const split of ['train', 'val']) {
        row[split] = countFiles(join(imagesRoot, split))
        row[`${split}Instances`] = countInstances(join(cropDir, 'labels', split))
      }
      classes.push(row)
    }
    if (!classes.length) continue
    const totals = classes.reduce((sum, row) => ({
      train: sum.train + row.train,
      trainInstances: sum.trainInstances + row.trainInstances,
      val: sum.val + row.val,
      valInstances: sum.valInstances + row.valInstances,
    }), { train: 0, trainInstances: 0, val: 0, valInstances: 0 })
    snapshots.push({
      id: entry.name,
      path: `.opencode/${entry.name}/data`,
      classCount: classes.length,
      classes: classes.sort((left, right) => left.name.localeCompare(right.name)),
      totals,
      files: PROTOCOL_FILES.filter((name) => existsSync(join(snapshotDir, name))),
      ...readMeta(snapshotDir),
    })
  }
  // 新的排前面：目录名里通常带日期，倒序即可
  return snapshots.sort((left, right) => right.id.localeCompare(left.id))
}
