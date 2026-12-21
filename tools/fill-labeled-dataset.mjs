// 把归档池里的作物铺进原始的标注源目录 data/labeled_dataset/。
//
// 为什么不是改「可用源」：用户的源就是 data/labeled_dataset 这一处，切换源只是把问题
// 挪个地方。真正要做的是让这个源里**本来就有**全部作物 —— 归档进去的作物在这里
// 建同名文件夹，图片与标签平铺进去，制作数据集页就自然全都列出来了。
//
// 布局对照：
//   归档池  datasets/clean_source/<作物>/images/<train|val>/<名>.jpg
//           datasets/clean_source/<作物>/labels/<train|val>/<名>.txt
//   标注源  data/labeled_dataset/<作物>/<名>.jpg + 同名 <名>.txt
//
// 三条硬规则：
//   ① **只增不改**：目标里已经有的作物文件夹整块跳过。GL/FQ/HL/HG 这四类是用户正在
//      标注的地方（LabelMe JSON），不能被归档数据覆盖，也不能混进两套同名文件。
//   ② 类 ID 一律写 0。平铺标注源是「一个作物文件夹 = 一个类」的约定，
//      而归档池的标签用的是它自己的 20 类表编号；照搬会让 GL 的 0 和 Bitter Gourd 的 0 撞车。
//   ③ 每个复制都校验 sha256；图片与标签同名配对，命名冲突时加 split 前缀，绝不覆盖。
//
// 默认预演，加 --apply 才写入。

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join, relative, resolve } from 'node:path'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const rootArg = args.find((item) => item.startsWith('--root='))?.slice('--root='.length)

const workspaceRoot = rootArg
  ? resolve(rootArg)
  : resolve(import.meta.dirname, '..', 'workspace')
const archiveRoot = join(workspaceRoot, 'datasets', 'clean_source')
const targetRoot = join(workspaceRoot, 'data', 'labeled_dataset')
const IMAGE = /\.(jpg|jpeg|png|webp)$/i
const SPLITS = ['train', 'val', 'test']

const sha256File = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const rel = (target) => relative(workspaceRoot, target).split('\\').join('/')

/** 把 <作物>/labels 下的 .txt 首列改写成 0，其余内容原样保留。 */
function relabelToZero(file) {
  const text = readFileSync(file, 'utf8')
  const lines = text.split(/\r?\n/).filter((line) => line.trim())
  if (!lines.length) return ''
  return `${lines.map((line) => {
    const cells = line.trim().split(/\s+/)
    if (!/^\d+$/.test(cells[0])) throw new Error(`标签首列不是类 ID：${file}`)
    // 单边形 YOLO 段：id + 至少 2 个坐标（多边形 ≥ 6 个数字）；这里只换首列，不校验几何
    return ['0', ...cells.slice(1)].join(' ')
  }).join('\n')}\n`
}

function cropDirsOf(cropDir) {
  const found = []
  const imagesRoot = join(cropDir, 'images')
  if (!existsSync(imagesRoot)) return found
  for (const split of SPLITS) {
    const images = join(imagesRoot, split)
    if (!existsSync(images) || !statSync(images).isDirectory()) continue
    found.push({ split, images, labels: join(cropDir, 'labels', split) })
  }
  return found
}

function existingCropDirs() {
  if (!existsSync(targetRoot)) return new Set()
  return new Set(
    readdirSync(targetRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name),
  )
}

function main() {
  if (!existsSync(archiveRoot)) throw new Error(`找不到归档池：${archiveRoot}`)
  const present = existingCropDirs()
  const crops = readdirSync(archiveRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .filter((name) => cropDirsOf(join(archiveRoot, name)).length > 0)

  const todo = []
  const skipped = []
  for (const crop of crops) {
    if (present.has(crop)) {
      // 已经有的作物一律不动：那是用户正在标注的目录
      const dir = join(targetRoot, crop)
      const count = existsSync(dir) ? readdirSync(dir).filter((name) => IMAGE.test(name)).length : 0
      skipped.push({ crop, reason: `已存在（${count} 张图），保持原样` })
      continue
    }
    const groups = cropDirsOf(join(archiveRoot, crop))
    const files = []
    const usedStems = new Set()
    let missing = 0
    for (const group of groups) {
      for (const name of readdirSync(group.images).filter((entry) => IMAGE.test(entry))) {
        const stem = basename(name, extname(name))
        const label = join(group.labels, `${stem}.txt`)
        if (!existsSync(label)) { missing += 1; continue }
        // 同一作物两个 split 里可能撞名：加 split 前缀，绝不覆盖
        let finalStem = stem
        if (usedStems.has(finalStem)) finalStem = `${group.split}_${stem}`
        usedStems.add(finalStem)
        files.push({
          image: join(group.images, name),
          label,
          imageName: `${finalStem}${extname(name).toLowerCase()}`,
          labelName: `${finalStem}.txt`,
        })
      }
    }
    todo.push({ crop, files, missing })
  }

  console.log(`归档池：${rel(archiveRoot)}（${crops.length} 个作物）`)
  console.log(`标注源：${rel(targetRoot)}`)
  console.log('')
  if (todo.length) {
    console.log(`将新建 ${todo.length} 个作物文件夹：`)
    const total = todo.reduce((sum, item) => sum + item.files.length, 0)
    for (const item of todo) {
      const note = item.missing ? `（${item.missing} 张缺标签，跳过）` : ''
      console.log(`  + ${item.crop.padEnd(16)} ${String(item.files.length).padStart(4)} 对${note}`)
    }
    console.log(`  合计 ${total} 张图 + ${total} 个标签`)
  } else {
    console.log('将新建 0 个作物文件夹（全部已存在）')
  }
  if (skipped.length) {
    console.log('')
    console.log(`跳过 ${skipped.length} 个：`)
    for (const item of skipped) console.log(`  = ${item.crop.padEnd(16)} ${item.reason}`)
  }

  if (!APPLY) {
    console.log('')
    console.log('这是预演。加 --apply 才会真正写入。')
    return
  }
  if (!todo.length) { console.log(''); console.log('没有要写的，未改动任何文件。'); return }

  mkdirSync(targetRoot, { recursive: true })
  let written = 0
  const manifest = []
  for (const item of todo) {
    const folder = join(targetRoot, item.crop)
    mkdirSync(folder, { recursive: true })
    for (const file of item.files) {
      const imageTarget = join(folder, file.imageName)
      const labelTarget = join(folder, file.labelName)
      if (existsSync(imageTarget) || existsSync(labelTarget)) throw new Error(`目标已存在，拒绝覆盖：${rel(imageTarget)}`)
      const labelText = relabelToZero(file.label)
      copyFileSync(file.image, imageTarget)
      writeFileSync(labelTarget, labelText, 'utf8')
      // 图片必须逐字节一致；标签是改写过的，只校验首列
      if (sha256File(file.image) !== sha256File(imageTarget)) throw new Error(`图片校验失败：${rel(imageTarget)}`)
      const firstLine = readFileSync(labelTarget, 'utf8').split(/\r?\n/)[0] ?? ''
      if (!firstLine.startsWith('0 ')) throw new Error(`标签首列不是 0：${rel(labelTarget)}`)
      written += 1
      manifest.push({
        crop: item.crop,
        image: rel(imageTarget),
        label: rel(labelTarget),
        sourceImageSha256: sha256File(file.image),
      })
    }
  }
  writeFileSync(join(targetRoot, '.archive-fill-manifest.json'), JSON.stringify({
    schema: 'labeled_dataset_archive_fill_v1',
    createdAt: new Date().toISOString(),
    archive: rel(archiveRoot),
    note: '从归档池补齐的作物；类 ID 一律写 0（单作物文件夹 = 单类）。已有的作物目录未被触碰。',
    written,
    crops: todo.map((item) => ({ crop: item.crop, pairs: item.files.length, missing: item.missing })),
    files: manifest,
  }, null, 2), 'utf8')

  console.log('')
  console.log(`已写入 ${written} 对（图 + 标签）。`)
  console.log(`清单：${rel(join(targetRoot, '.archive-fill-manifest.json'))}`)
}

main()
