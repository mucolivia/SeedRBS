// 检查 data/labeled_dataset 下每个作物的标签类 ID 是否符合「单作物文件夹 = 单类」约定。
// 平铺标注源的约定是：GL=0 FQ=1 HL=2 HG=3，其它作物一律 0。
// 只要有一处对不上，建集时就会把某类读成别的类（或者直接报「未登记的类别」）。
//
// 用法：
//   node tools/check-labeled-label-ids.mjs              # 用本应用自带的 workspace/
//   node tools/check-labeled-label-ids.mjs --root=E:\其它数据根
//
// 以前这里是 `process.argv[2] || 'D:/deeplearning/.../new09080952'` 且把报告写死到
// `D:/tmp/ids.txt`：换台机器 root 不存在直接崩，即便传对了 root，收尾写文件时也会
// ENOENT（D:\tmp 未必存在）→ 检查逻辑本身没问题，但脚本永远 exit=1。
// 现在 root 默认取应用自带的工作区，报告写进工作区内的 output/。
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { labeledRootOf } from '../dataLayout.js'

const args = process.argv.slice(2)
const ROOT_ARG = args.find((item) => item.startsWith('--root='))?.slice('--root='.length)
// 兼容老用法：第一个非 -- 开头的参数也当 root
const positional = args.find((item) => !item.startsWith('--'))
const root = ROOT_ARG ? resolve(ROOT_ARG) : positional ? resolve(positional) : resolve(import.meta.dirname, '..', 'workspace')

const dir = labeledRootOf(root)
if (!existsSync(dir) || !statSync(dir).isDirectory()) {
  console.error(`标注库不存在：${dir}`)
  console.error('先用 --root= 指定数据根，或确认已跑过 tools/make-standalone.mjs --apply')
  process.exit(2)
}

const NC4 = { GL: 0, FQ: 1, HL: 2, HG: 3 }

const lines = []
let failures = 0
for (const crop of readdirSync(dir)) {
  const folder = join(dir, crop)
  if (!statSync(folder).isDirectory()) continue
  const files = readdirSync(folder).filter((name) => /\.txt$/i.test(name))
  // 没有任何 .txt 的作物要么只有 JSON 标注、要么是空目录 —— 不参与类 ID 检查，
  // 但要单独说一句，否则「没检查」会被读成「检查通过」。
  if (!files.length) { lines.push(`SKIP ${crop.padEnd(16)} 没有 .txt 标注（可能只有 JSON 或空目录）`); continue }
  const ids = new Set()
  let bad = 0
  for (const file of files) {
    for (const line of readFileSync(join(folder, file), 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      const match = /^(\d+)\s/.exec(line.trim())
      if (!match) { bad += 1; continue }
      ids.add(Number(match[1]))
    }
  }
  const expected = NC4[crop] ?? 0
  const ok = bad === 0 && ids.size === 1 && ids.has(expected)
  if (!ok) failures += 1
  lines.push(`${ok ? 'OK  ' : 'FAIL'} ${crop.padEnd(16)} ids=[${[...ids].join(',')}] expected=${expected} txt=${files.length}${bad ? ` badLines=${bad}` : ''}`)
}

const checked = lines.filter((line) => !line.startsWith('SKIP')).length
lines.push('')
lines.push(`数据根: ${root}`)
lines.push(`${failures} failures of ${checked} checked crops`)

// 报告写进工作区：以前写死 D:/tmp/ids.txt，换台机器必然 ENOENT
const outDir = join(root, 'output')
mkdirSync(outDir, { recursive: true })
const reportPath = join(outDir, 'label-ids.txt')
writeFileSync(reportPath, `${lines.join('\n')}\n`, 'utf8')
console.log(lines.join('\n'))
console.log(`\n报告已写入 ${reportPath}`)
if (failures) process.exitCode = 1
