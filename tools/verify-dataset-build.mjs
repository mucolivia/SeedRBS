// 端到端验证：用真实默认源 data/labeled_dataset（20 个作物）建一个临时数据集，
// 核对类别表、类 ID 换算与切分，验证完把它删掉，不留垃圾。
//
// 用法：
//   node tools/verify-dataset-build.mjs              # 用本应用自带的 workspace/
//   node tools/verify-dataset-build.mjs --root=E:\其它数据根
//
// 以前这里写死 `D:/deeplearning/.../new09080952` 与 `data/dataset`（单数）：
// 换台机器 root 不存在直接崩；即便 root 存在，因为建集实际写 `data/datasets`（复数），
// 结构检查也会 FAIL。现在两处都从 dataLayout 取，跟着实现走。
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { buildDataset } from '../datasetBuilder.js'
import { classIdOf, classNamesOf } from '../datasetTree.js'
import { datasetsRootOf, labeledRootOf } from '../dataLayout.js'

const ROOT_ARG = process.argv.slice(2).find((item) => item.startsWith('--root='))?.slice('--root='.length)
const root = ROOT_ARG ? resolve(ROOT_ARG) : resolve(import.meta.dirname, '..', 'workspace')

if (!existsSync(labeledRootOf(root))) {
  console.error(`标注源不存在：${labeledRootOf(root)}`)
  console.error('先用 --root= 指定数据根，或确认已跑过 tools/make-standalone.mjs --apply')
  process.exit(1)
}

const id = 'zzVerifyBuild'
const target = join(datasetsRootOf(root), id)
if (existsSync(target)) rmSync(target, { recursive: true, force: true })

// 挑 2 个原有类 + 2 个归档类，覆盖「固定编号」与「额外类别」两条路径
const plan = [
  { crop: 'GL', total: 6, trainRatio: 8, valRatio: 2, testRatio: 0 },
  { crop: 'HG', total: 6, trainRatio: 8, valRatio: 2, testRatio: 0 },
  { crop: 'Corn', total: 6, trainRatio: 8, valRatio: 2, testRatio: 0 },
  { crop: 'Wax Gourd', total: 6, trainRatio: 8, valRatio: 2, testRatio: 0 },
]
const report = buildDataset(root, { id, seed: 11, sourceRoot: 'data/labeled_dataset', plan, note: 'verify' })

try {
  const expected = classNamesOf(report.extra)
  const out = []
  out.push(`数据根: ${root}`)
  out.push(`产物目录: ${target}`)
  out.push(`names(${report.names.length}): ${report.names.join(' | ')}`)
  out.push(`extra: ${report.extra.join(', ')}`)
  out.push(`totals: train=${report.totals.train} val=${report.totals.val} test=${report.totals.test}`)
  out.push('')

  let failures = 0
  for (const item of plan) {
    const dir = join(target, item.crop, 'labels', 'train')
    const ids = new Set()
    for (const name of readdirSync(dir)) {
      for (const line of readFileSync(join(dir, name), 'utf8').split(/\r?\n/)) {
        if (line.trim()) ids.add(Number(line.trim().split(/\s+/)[0]))
      }
    }
    const want = classIdOf(item.crop, report.extra)
    const ok = ids.size === 1 && ids.has(want)
    if (!ok) failures += 1
    out.push(`${ok ? 'OK  ' : 'FAIL'} ${item.crop.padEnd(12)} ids=[${[...ids].join(',')}] want=${want} (表位置 ${expected.indexOf(item.crop)})`)
  }

  // YAML 的 nc 必须等于类别表长度，而不是写死的 4
  const yaml = readFileSync(join(target, 'Corn', 'Corn.yaml'), 'utf8')
  const nc = Number(/nc:\s*(\d+)/.exec(yaml)?.[1])
  const ncOk = nc === report.names.length
  if (!ncOk) failures += 1
  out.push(`${ncOk ? 'OK  ' : 'FAIL'} Corn.yaml nc=${nc}，类别表长度=${report.names.length}`)

  // 目录结构：flat 布局 + 顶层 test 占位
  const structureOk = existsSync(join(target, 'test')) && existsSync(join(target, 'dataset.json'))
  if (!structureOk) failures += 1
  out.push(`${structureOk ? 'OK  ' : 'FAIL'} 目录结构（顶层 test 占位 + dataset.json）`)

  out.push('')
  out.push(`${failures} failures`)
  // 结果写到工作区里（以前的 D:/tmp 在别的机器上不存在，收尾必崩）
  const reportPath = join(root, 'data', 'verify-build.txt')
  writeFileSync(reportPath, `${out.join('\n')}\n`, 'utf8')
  console.log(out.join('\n'))
  console.log(`\n报告已写入 ${reportPath}`)
  if (failures) process.exitCode = 1
} finally {
  // 无论通过与否都删掉临时集，别把 zzVerifyBuild 留成一个「真实数据集」
  if (existsSync(target)) rmSync(target, { recursive: true, force: true })
}
