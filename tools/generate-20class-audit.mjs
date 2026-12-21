// 为 20 类训练集生成与 19 类**同列结构**的审计摘要。
//
// 两个关键事实决定了做法：
//   ① 20 类快照目录 `.opencode/a4v31-faba20-train-20261114/data/` **只有 train**，
//      没有 val。验证用的是 19 类基线那份（`prepared.json` 的 `old_val: 730`），
//      协议也写明 `native_epoch_validation: old19 validation only`。
//   ② 前 19 类的训练成员与 19 类基线完全相同（逐类计数一致），
//      所以 train_unique_bytes 可以沿用旧审计文件的真实去重结果，不是编的。
//
// 因此：train 列由新 manifest 实算；val / evaluation 列对 class 0–18 复制旧审计文件
// （同一批成员），对 Faba Bean（19）为 0 并注明无验证/测试集。
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const projectRoot = process.env.SEEDS_WORKSPACE_ROOT ?? resolve(import.meta.dirname, '..', 'workspace')
const protocolDir = `${projectRoot}/.opencode/a4v31-faba20-train-20261114`
const outDir = resolve(import.meta.dirname, '..', 'output', 'training-dataset-description-20261114')

const manifest = JSON.parse(readFileSync(`${protocolDir}/data_manifest.json`, 'utf8'))
const protocol = JSON.parse(readFileSync(`${protocolDir}/protocol.json`, 'utf8'))
const oldCsv = readFileSync(`${outDir}/per_class.csv`, 'utf8').trim().split(/\r?\n/)
const oldHeader = oldCsv[0].split(',')
const oldRows = oldCsv.slice(1).map((line) => {
  const cells = line.split(',')
  return Object.fromEntries(oldHeader.map((key, index) => [key, cells[index]]))
})
const oldByName = new Map(oldRows.map((row) => [row.name, row]))

const names = protocol.names
const rows = names.map((name, index) => {
  const old = oldByName.get(name)
  let trainFiles = 0
  let trainInstances = 0
  let min = null
  let max = null
  for (const record of manifest.records) {
    if (record.domain !== name || record.split !== 'train') continue
    trainFiles += 1
    trainInstances += record.instances ?? 0
    if (typeof record.instances === 'number') {
      min = min === null ? record.instances : Math.min(min, record.instances)
      max = max === null ? record.instances : Math.max(max, record.instances)
    }
  }
  // 前 19 类：val/panel/去重字节沿用旧审计（成员相同）；Faba Bean：三项都为 0
  return {
    class_id: index,
    name,
    train_files: trainFiles,
    train_instances: trainInstances,
    train_unique_bytes: old?.train_unique_bytes ?? '',
    train_instances_min: min ?? '',
    train_instances_max: max ?? '',
    val_files: old?.val_files ?? 0,
    val_instances: old?.val_instances ?? 0,
    val_unique_bytes: old?.val_unique_bytes ?? '',
    val_instances_min: old?.val_instances_min ?? '',
    val_instances_max: old?.val_instances_max ?? '',
    evaluation_images: old?.evaluation_images ?? 0,
    evaluation_instances: old?.evaluation_instances ?? 0,
  }
})

// 前 19 类必须与旧审计逐列一致，否则说明对齐错了
const mismatches = []
for (const row of rows.slice(0, 19)) {
  const old = oldByName.get(row.name)
  if (!old) { mismatches.push(`${row.name}: 旧审计缺该行`); continue }
  for (const key of ['train_files', 'train_instances', 'val_files', 'val_instances', 'evaluation_images', 'evaluation_instances']) {
    if (String(old[key]) !== String(row[key])) mismatches.push(`${row.name}.${key}: 旧=${old[key]} 新=${row[key]}`)
  }
}
if (mismatches.length) { console.log('前 19 类与旧审计不一致：'); console.log(mismatches.join('\n')); process.exit(1) }

const totals = rows.reduce((sum, row) => ({
  train_files: sum.train_files + row.train_files,
  train_instances: sum.train_instances + row.train_instances,
  val_files: sum.val_files + Number(row.val_files || 0),
  val_instances: sum.val_instances + Number(row.val_instances || 0),
}), { train_files: 0, train_instances: 0, val_files: 0, val_instances: 0 })

const dimensions = {}
for (const record of manifest.records) {
  const key = `${record.width}x${record.height}`
  dimensions[key] = (dimensions[key] ?? 0) + 1
}

const audit = {
  scope: '20 类训练集（Faba Bean 追加阶段）',
  snapshot_root: manifest.snapshot_root,
  source_root: manifest.source_root,
  manifest_schema: manifest.schema,
  manifest_status: manifest.status,
  class_count: names.length,
  new_class: protocol.new_class,
  new_class_id: protocol.new_class_id,
  totals,
  dimensions,
  validation_scope: {
    note: '20 类快照目录只有 train；val 与正式评价面板仍是 19 类口径，成员未变，直接沿用旧审计值。',
    faba_validation_count: manifest.faba_validation_count,
    faba_test_count: manifest.faba_test_count,
    old_val_images: 730,
  },
  per_class: rows,
  notes: [
    'train 列由 data_manifest.json 实算；train_unique_bytes 与 val/evaluation 列对 class 0–18 复制旧审计（成员相同）。',
    'Faba Bean（ID19）只有训练集，其分数只能来自训练集拟合，不是独立测试准确率。',
    '未对新增 78 张做内容级去重核对，故 Faba Bean 的 train_unique_bytes 留空。',
    '本文件不修改旧 19 类审计文件；两者并存对照。',
  ],
}

writeFileSync(`${outDir}/audit-20class.json`, `${JSON.stringify(audit, null, 2)}\n`, 'utf8')
const header = oldHeader.join(',')
const lines = rows.map((row) => oldHeader.map((key) => row[key] ?? '').join(','))
writeFileSync(`${outDir}/per_class-20class.csv`, `${header}\n${lines.join('\n')}\n`, 'utf8')

console.log('前 19 类与旧审计逐列一致 ✓')
console.log('class_count:', audit.class_count)
console.log('totals:', JSON.stringify(totals))
console.log('dimensions:', JSON.stringify(dimensions))
console.log('faba:', JSON.stringify(rows[19]))
