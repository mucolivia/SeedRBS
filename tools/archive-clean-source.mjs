// 把 19/20 类数据集按原有归档规则落到 datasets/clean_source/<作物>/images|labels/{train,val}。
//
// 为什么需要它：
//   datasets/clean_source 是 B08 campaign 链（h_final_campaign.py）读的全图池根目录，
//   原来只有 GL / FQ / HL / HG 四类。新增的 15 个作物（Bitter Gourd … Wax Gourd）
//   以及 Faba Bean 只存在于 .opencode 的快照里，归档后才能在界面上被看到与解释。
//
// 三条硬规则（都是为了避免破坏已发表结果的可复现性）：
//   ① **只增不改**：目标作物目录已存在时整类跳过，一个字节都不动。
//      实测 clean_source 的 HL 是 43 张 train，而快照是 32 张 —— 覆盖会让旧实验不可复现。
//   ② 复制后逐文件核对 sha256，不一致就报错，不留下"看起来成功"的半成品。
//   ③ 写 dataset.json（names / order / note），因为 clean_source 原先没有类别表；
//      没有它，下游只能回退到固定四类，19 类的标签 ID 会被解释错。
//
// 用法：
//   node tools/archive-clean-source.mjs                # 预演（默认，不动文件）
//   node tools/archive-clean-source.mjs --apply        # 真正写入
//   node tools/archive-clean-source.mjs --apply --source <快照 data 目录>
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const IMAGE = /\.(jpg|jpeg|png)$/i
const SPLITS = ['train', 'val']

const argv = process.argv.slice(2)
const apply = argv.includes('--apply')
const sourceArg = (() => {
  const at = argv.indexOf('--source')
  return at >= 0 ? argv[at + 1] : ''
})()

const workspace = process.env.SEEDS_WORKSPACE_ROOT
  || resolve(import.meta.dirname, '..', '..', 'new09080952')
const cleanSource = resolve(workspace, 'datasets', 'clean_source')

// 默认源：19 类快照（有 train+val）。20 类的 a4v31 快照只有 train，不能单独当源。
const DEFAULT_SOURCES = [
  '.opencode/hb19-relabel-3seed-20261109/data',
  '.opencode/a4v31-faba20-train-20261114/data',
]

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function listImages(folder) {
  if (!existsSync(folder)) return []
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile() && IMAGE.test(entry.name))
    .map((entry) => entry.name)
    .sort()
}

/** 读类别表：protocol.json / data_manifest.json 里的 names（数组或对象都支持）。 */
function readNames(snapshotRoot) {
  for (const file of ['protocol.json', 'data_manifest.json']) {
    const path = join(snapshotRoot, file)
    if (!existsSync(path)) continue
    try {
      const data = JSON.parse(readFileSync(path, 'utf8'))
      const names = data?.names
      if (Array.isArray(names) && names.length) return names
      if (names && typeof names === 'object') {
        const keys = Object.keys(names).filter((key) => /^\d+$/.test(key)).sort((a, b) => Number(a) - Number(b))
        if (keys.length) return keys.map((key) => String(names[key]))
      }
    } catch { /* 清单坏了就试下一个 */ }
  }
  return null
}

function plan() {
  const sources = sourceArg ? [sourceArg] : DEFAULT_SOURCES
  // 多个源会重复覆盖同一批作物（20 类快照包含全部 19 类，但它只有 train 没有 val）。
  // 所以先按作物聚合，再择优：**有 val 的优先**，其次 train 张数多的优先。
  // 不这样做的话，20 类那份会用「val=0」的版本盖掉有 val 的版本。
  const best = new Map()
  for (const source of sources) {
    const snapshotRoot = resolve(workspace, source)
    const dataDir = join(snapshotRoot, 'data')
    // 支持两种传法：传 .opencode/<id> 或直接传 .../data
    const root = existsSync(dataDir) ? dataDir : snapshotRoot
    if (!existsSync(root)) continue
    // 类别表的来源目录是快照根（protocol.json 在 data/ 的上一层）
    const metaRoot = existsSync(dataDir) ? snapshotRoot : resolve(root, '..')
    for (const crop of readdirSync(root, { withFileTypes: true })) {
      if (!crop.isDirectory()) continue
      const cropDir = join(root, crop.name)
      if (!existsSync(join(cropDir, 'images'))) continue
      const counts = Object.fromEntries(SPLITS.map((split) => [split, listImages(join(cropDir, 'images', split)).length]))
      if (!counts.train && !counts.val) continue
      const candidate = {
        crop: crop.name,
        source: root,
        snapshotRoot: metaRoot,
        labelsDir: join(cropDir, 'labels'),
        imagesDir: join(cropDir, 'images'),
        counts,
        exists: existsSync(join(cleanSource, crop.name)),
      }
      candidate.action = candidate.exists ? 'skip-exists' : 'copy'
      const previous = best.get(crop.name)
      const better = !previous
        || (candidate.counts.val > 0 && previous.counts.val === 0)
        || (candidate.counts.val === previous.counts.val && candidate.counts.train > previous.counts.train)
      if (better) best.set(crop.name, candidate)
    }
  }
  return [...best.values()].sort((left, right) => left.crop.localeCompare(right.crop))
}

/** 复制一个作物的 images/labels/{train,val}，逐文件核对 sha256。 */
function copyCrop(item) {
  const target = join(cleanSource, item.crop)
  let copied = 0
  for (const split of SPLITS) {
    const images = listImages(join(item.imagesDir, split))
    if (!images.length) continue
    const targetImages = join(target, 'images', split)
    const targetLabels = join(target, 'labels', split)
    mkdirSync(targetImages, { recursive: true })
    mkdirSync(targetLabels, { recursive: true })
    for (const name of images) {
      const from = join(item.imagesDir, split, name)
      const to = join(targetImages, name)
      copyFileSync(from, to)
      if (sha256(from) !== sha256(to)) throw new Error(`复制后校验失败：${relative(workspace, to)}`)
      copied += 1
      // 同名 .txt 标注；没有就如实记为缺失，不伪造空文件
      const labelName = `${name.replace(/\.[^.]+$/, '')}.txt`
      const labelFrom = join(item.labelsDir, split, labelName)
      const labelTo = join(targetLabels, labelName)
      if (existsSync(labelFrom)) {
        copyFileSync(labelFrom, labelTo)
        if (sha256(labelFrom) !== sha256(labelTo)) throw new Error(`复制后校验失败：${relative(workspace, labelTo)}`)
      }
    }
  }
  return copied
}

const items = plan()
if (!items.length) {
  console.log('没有从快照里找到可归档的作物。可用 --source 指定快照目录。')
  process.exit(0)
}

const toCopy = items.filter((item) => item.action === 'copy')
const skipped = items.filter((item) => item.action === 'skip-exists')

console.log(`归档根目录：${relative(workspace, cleanSource)}`)
console.log(`源快照：${[...new Set(items.map((item) => relative(workspace, item.source)))].join('、')}`)
console.log(`\n将新增 ${toCopy.length} 类，跳过 ${skipped.length} 类（已存在，不动）：`)
for (const item of toCopy) {
  const noVal = item.counts.val === 0 ? '  ← 没有 val，训练时会因缺验证集被拒' : ''
  console.log(`  + ${item.crop.padEnd(18)} train ${String(item.counts.train).padStart(4)} / val ${String(item.counts.val).padStart(3)}${noVal}`)
}
for (const item of skipped) console.log(`  = ${item.crop.padEnd(18)} 已存在，保持原样`)

if (!apply) {
  console.log('\n这是预演。加 --apply 才会真正写入。')
  process.exit(0)
}

// ── 真正写入 ──────────────────────────────────────────────
let total = 0
for (const item of toCopy) {
  const copied = copyCrop(item)
  total += copied
  console.log(`  写入 ${item.crop}：${copied} 张图`)
}

// dataset.json：class table 必须写对，否则下游会把 19 类标签按固定四类解释
const namesFromSource = items.map((item) => readNames(item.snapshotRoot)).find(Boolean)
const manifestPath = join(cleanSource, 'dataset.json')
let manifest = null
if (existsSync(manifestPath)) {
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) } catch { manifest = null }
}
// 归档后的作物顺序：**沿用源类别表原样**（19 类增量顺序），缺的补在后面。
//
// 绝不能按「存在的作物」过滤这张表：类别表是标签 ID 的含义，
// 删掉中间一项会让它后面所有 ID 前移一位，而 .txt 里的 ID 是复制过来的原文 ——
// 那样 GL 的 18 会被解释成另一个作物，模型直接训错。
const presentCrops = readdirSync(cleanSource, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(cleanSource, entry.name, 'images')))
  .map((entry) => entry.name)
const orderedNames = [
  ...(namesFromSource ?? []),
  ...presentCrops.filter((name) => !(namesFromSource ?? []).includes(name)).sort(),
]
const next = {
  ...(manifest ?? {}),
  id: 'clean_source',
  note: 'B08 campaign 链的全图池归档根（datasets/clean_source）。由 tools/archive-clean-source.mjs 归档新增作物，已存在的作物一律不覆盖。',
  names: orderedNames,
  order: orderedNames,
  extra: orderedNames.filter((name) => !['GL', 'FQ', 'HL', 'HG'].includes(name)),
  archivedAt: new Date().toISOString(),
}
writeFileSync(manifestPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
console.log(`\n写入类别表 ${relative(workspace, manifestPath)}：${orderedNames.length} 个类别`)
console.log(`共写入 ${total} 张图。`)
