// 上传前的全量盘点：逐个作物调用 planUpload，汇总「能传 / 会被跳过」。
// 只读，不发网络请求 —— 先看清 3418 张里到底有多少真的合格。
import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { planUpload } from '../seedshelfBridge.js'

const root = resolve(import.meta.dirname, '..', 'workspace')
const library = join(root, 'data', 'labeled_dataset')
const crops = readdirSync(library, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()

let totalImages = 0
let totalReady = 0
const perCrop = []
const allSkipped = []

for (const crop of crops) {
  let plan
  try {
    plan = planUpload(root, { crop })
  } catch (error) {
    perCrop.push({ crop, error: error.message })
    continue
  }
  totalImages += plan.total
  totalReady += plan.summary.ready
  perCrop.push({ crop, total: plan.total, ready: plan.summary.ready, skipped: plan.summary.skipped })
  for (const item of plan.skipped) allSkipped.push({ crop, ...item })
}

const lines = []
lines.push(`作物数=${crops.length}  图片=${totalImages}  可上传=${totalReady}  跳过=${allSkipped.length}`)
lines.push('')
for (const row of perCrop) {
  if (row.error) { lines.push(`${row.crop.padEnd(18)} 读取失败：${row.error}`); continue }
  lines.push(`${row.crop.padEnd(18)} 总 ${String(row.total).padStart(4)}  可传 ${String(row.ready).padStart(4)}  跳过 ${String(row.skipped).padStart(3)}`)
}
if (allSkipped.length) {
  lines.push('')
  lines.push('跳过明细（前 30 条）：')
  for (const item of allSkipped.slice(0, 30)) lines.push(`  ${item.crop} / ${item.name} — ${item.reason}`)
}
lines.push('')
lines.push(`按每批 1000 组计算，需要 ${Math.ceil(totalReady / 1000)} 批`)
console.log(lines.join('\n'))
