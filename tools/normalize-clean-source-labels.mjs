// 把 datasets/clean_source 的标签类 ID 统一到 dataset.json 声明的那张表上。
//
// 为什么要这个工具：这个池子是「拼」出来的，两批数据各用一套编号。
//   · 早期就有的 4 个作物（GL/FQ/HL/HG）沿用本应用的固定 NC4 编号：GL=0 FQ=1 HL=2 HG=3；
//   · 后来从 .opencode 快照归档进来的 16 个作物沿用快照自己的 20 类编号：
//     Bitter Gourd=0 … Wax Gourd=14 FQ=15 HL=16 HG=17 GL=18 Faba Bean=19。
// 于是 ID 撞车：GL 与 Bitter Gourd 都是 0，FQ 与 Bottle Gourd 都是 1……
// 只要有人把这 20 个文件夹当成一份 20 类数据集读，GL 的多边形就会被当成 Bitter Gourd。
//
// 修法：以 dataset.json 的 names 为唯一口径（它已经是快照的 20 类表），把不一致的
// 作物目录里的**首列类 ID**改成该作物在表里的位置。只改首列，多边形坐标一个字节都不动。
//
// 三条硬规则：
//   ① 只动首列。改完逐文件校验「去掉首列后的其余内容与原文件完全一致」，不一致就整批回滚。
//   ② 改之前把原文件备份到 <根>/.label-id-backup-<时间戳>/，并写 manifest 记录前后 sha256。
//   ③ 认不出唯一类 ID 的作物（多类混标 / 有未知 ID）一律跳过并如实报告，绝不猜。
//
// 默认预演，加 --apply 才写入。

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const rootArg = args.find((item) => item.startsWith('--root='))?.slice('--root='.length)

const workspaceRoot = rootArg
  ? resolve(rootArg)
  : resolve(import.meta.dirname, '..', 'workspace')
const poolRoot = join(workspaceRoot, 'datasets', 'clean_source')
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
const backupRoot = join(poolRoot, `.label-id-backup-${stamp}`)

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

function readNames() {
  const manifest = join(poolRoot, 'dataset.json')
  if (!existsSync(manifest)) throw new Error(`找不到 ${manifest}，无法确定类别表`)
  const raw = JSON.parse(readFileSync(manifest, 'utf8')).names
  if (Array.isArray(raw)) return raw.map((name) => String(name).trim())
  const keys = Object.keys(raw ?? {}).filter((key) => /^\d+$/.test(key)).sort((a, b) => Number(a) - Number(b))
  return keys.map((key) => String(raw[key]).trim())
}

function labelFiles(cropDir) {
  const found = []
  const walk = (dir, depth) => {
    if (depth > 2) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (/\.txt$/i.test(entry.name)) found.push(full)
    }
  }
  walk(join(cropDir, 'labels'), 0)
  return found
}

/** 一行 YOLO 标签 = 类 ID + 多边形坐标。返回 [id, rest]。 */
function splitLine(line) {
  const trimmed = line.trim()
  if (!trimmed) return null
  const match = /^(\d+)(\s+.*)$/.exec(trimmed)
  if (!match) return null
  return [Number(match[1]), match[2].replace(/\s+$/, '')]
}

function main() {
  const names = readNames()
  if (!existsSync(poolRoot)) throw new Error(`找不到池子目录：${poolRoot}`)

  const crops = readdirSync(poolRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)

  const plan = []
  const skipped = []
  for (const crop of crops) {
    const target = names.indexOf(crop)
    if (target < 0) { skipped.push({ crop, reason: 'dataset.json 的 names 里没有这个作物' }); continue }
    const files = labelFiles(join(poolRoot, crop))
    if (!files.length) { skipped.push({ crop, reason: '没有标签文件' }); continue }
    const ids = new Set()
    let unparsable = 0
    for (const file of files) {
      for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        const parsed = splitLine(line)
        if (!parsed) { unparsable += 1; continue }
        ids.add(parsed[0])
      }
    }
    if (unparsable) { skipped.push({ crop, reason: `有 ${unparsable} 行无法解析，可能是空行或多边形格式异常` }); continue }
    if (ids.size !== 1) { skipped.push({ crop, reason: `标签里出现多个类 ID（${[...ids].join(',')}），不是单类标注` }); continue }
    const current = [...ids][0]
    if (current === target) { skipped.push({ crop, reason: `已经是 #${target}，不需要改` }); continue }
    plan.push({ crop, current, target, files })
  }

  console.log(`类别表：${names.length} 类`)
  console.log(`池子：${relative(workspaceRoot, poolRoot)}（${crops.length} 个作物）`)
  console.log('')
  if (plan.length) {
    console.log(`需要改编号：${plan.length} 个作物`)
    for (const item of plan) console.log(`  ${item.crop.padEnd(16)} #${item.current} -> #${item.target}  (${item.files.length} 个文件)`)
  } else {
    console.log('需要改编号：0 个作物')
  }
  if (skipped.length) {
    console.log('')
    console.log(`跳过 ${skipped.length} 个：`)
    for (const item of skipped) console.log(`  ${item.crop.padEnd(16)} ${item.reason}`)
  }

  if (!APPLY) {
    console.log('')
    console.log('这是预演。加 --apply 才会真正写入。')
    return
  }
  if (!plan.length) { console.log(''); console.log('没有要改的，未写入任何文件。'); return }

  // 先把所有改动算好并全量校验，再落盘 —— 中途发现异常就整批不动。
  const changes = []
  for (const item of plan) {
    for (const file of item.files) {
      const original = readFileSync(file, 'utf8')
      const lines = original.split(/\r?\n/)
      const rewritten = lines.map((line) => {
        const parsed = splitLine(line)
        return parsed ? `${item.target}${parsed[1]}` : line
      }).join('\n')
      // 校验：除了首列数字，其余内容必须逐行完全一致
      const before = lines.map((line) => splitLine(line)?.[1] ?? line.trim()).filter(Boolean).join('|')
      const after = rewritten.split(/\n/).map((line) => splitLine(line)?.[1] ?? line.trim()).filter(Boolean).join('|')
      if (before !== after) throw new Error(`几何内容被改动，已中止：${relative(workspaceRoot, file)}`)
      changes.push({ file, crop: item.crop, original, rewritten, before: sha256(original), after: sha256(rewritten) })
    }
  }

  mkdirSync(backupRoot, { recursive: true })
  const manifest = []
  for (const change of changes) {
    const target = join(backupRoot, relative(poolRoot, change.file))
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(change.file, target)
    writeFileSync(change.file, change.rewritten, 'utf8')
    manifest.push({
      file: relative(poolRoot, change.file).split('\\').join('/'),
      crop: change.crop,
      sha256Before: change.before,
      sha256After: change.after,
    })
  }
  writeFileSync(join(backupRoot, 'MANIFEST.json'), JSON.stringify({
    schema: 'clean_source_label_id_normalization_v1',
    createdAt: new Date().toISOString(),
    names,
    remapped: plan.map((item) => ({ crop: item.crop, from: item.current, to: item.target, files: item.files.length })),
    skipped,
    files: manifest,
  }, null, 2), 'utf8')

  console.log('')
  console.log(`已改写 ${changes.length} 个标签文件。`)
  console.log(`原文件与 MANIFEST.json 在 ${relative(workspaceRoot, backupRoot).split('\\').join('/')}`)
}

main()
