// data/dataset/ 结构的读取与校验。
//
// 同时支持两种目录布局，读取端自动识别，写入端只产生 flat。
//
//   flat（新，建集流程写入）
//     data/dataset/<数据集>/
//       ├── dataset.json
//       ├── <作物>/images/{train,val,test}
//       ├── <作物>/labels/{train,val,test}
//       ├── <作物>/<作物>.yaml
//       └── test/                       顶层占位，可空
//
//   legacy（旧，train01 等历史数据集）
//       ├── trainval/<作物>/images|labels/{train,val}
//       ├── trainval/<作物>/<作物>.yaml
//       └── test/<作物>/images|labels/test
//
// 类别编号为全局固定：GL=0、FQ=1、HL=2、HG=3，额外类别按登记顺序从 4 开始。
// 该规则必须在建集、读取、训练三处保持一致。

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { datasetsRootOf } from './dataLayout.js'

export const CROP_ORDER = ['GL', 'FQ', 'HL', 'HG']
const imagePattern = /\.(jpg|jpeg|png|webp)$/i
const datasetIdPattern = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

/** 数据集根：`data/datasets/`，一个子目录就是一个数据集。 */
export function datasetRootOf(root) {
  return datasetsRootOf(root)
}

/** 归档池根 = 数据集根。五个侧边栏都读 `data/`，不再分 `datasets/` 与 `data/dataset/`。 */
export function archiveRootOf(root) {
  return datasetsRootOf(root)
}

/** 数据集清单文件名：`dataset.json`（本应用写的）或 `protocol.json`（实验快照自带的）。 */
export const DATASET_MANIFEST_FILES = ['dataset.json', 'protocol.json']

/** 目录里到底有没有声明类别表的清单。 */
export function hasDatasetManifest(folder) {
  return DATASET_MANIFEST_FILES.some((name) => existsSync(join(folder, name)))
}

/** 读数据集清单：两个文件名依次尝试，都读不到返回 null。 */
function readDatasetManifest(folder) {
  for (const name of DATASET_MANIFEST_FILES) {
    const file = join(folder, name)
    if (!existsSync(file)) continue
    try { return JSON.parse(readFileSync(file, 'utf8')) } catch { /* 清单坏了就当没有 */ }
  }
  return null
}

/**
 * 一个数据集 ID 到底落在哪：`data/datasets/<id>`。
 * 只有一个根，所以同名优先级这类规则全部作废 —— 同名就是同一个目录。
 * 目录必须自己声明清单（`dataset.json` / `protocol.json`）才算数据集：
 * 类别表是解标签 ID 的唯一依据，没有它就训练会直接错位。
 */
export function datasetPathOf(root, id) {
  if (!isValidDatasetId(id)) return null
  const folder = join(datasetRootOf(root), id)
  if (!existsSync(folder) || !statSync(folder).isDirectory()) return null
  if (!hasDatasetManifest(folder)) return null
  return folder
}

/** 把 dataset.json 的数组形 / protocol.json 的对象形类别表统一成数组。 */
function normalizeNames(value) {
  if (Array.isArray(value)) {
    const names = value.filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim())
    return names.length ? names : null
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((key) => /^\d+$/.test(key)).sort((left, right) => Number(left) - Number(right))
    const names = keys.map((key) => String(value[key]))
    return names.length ? names : null
  }
  return null
}

// 数据集自报的类别表。
//
// 为什么必须优先用它、而不能一律用 CROP_ORDER（GL=0/FQ=1/HL=2/HG=3）：
// 19 类快照的标签 ID 是「增量引入顺序」—— 0=Bitter Gourd … 15=FQ 16=HL 17=HG 18=GL，
// 与本应用的固定映射完全不同。如果用 CROP_ORDER 去解释快照标签，
// GL 的 0 会被读成 Bitter Gourd，训出来的模型是错的。
//
// manifestDir：protocol.json / data_manifest.json 所在目录。
//   快照的清单在 `data/` 的**上一层**（`.opencode/<id>/protocol.json`），
//   而归档池（`datasets/clean_source`）和数据集的清单就在目录自己里。
function datasetNames(datasetPath, meta, extra, manifestDir) {
  const fromMeta = normalizeNames(meta?.names)
  if (fromMeta) return fromMeta
  for (const file of ['protocol.json', 'data_manifest.json']) {
    const path = join(manifestDir, file)
    if (!existsSync(path)) continue
    try {
      const names = normalizeNames(JSON.parse(readFileSync(path, 'utf8')).names)
      if (names) return names
    } catch { /* 清单坏了就当没有，不让它托垮整个列表 */ }
  }
  return classNamesOf(extra)
}

// 全局固定类别编号；未登记的类别返回 -1。
export function classIdOf(name, extra = []) {
  const index = CROP_ORDER.indexOf(name)
  if (index >= 0) return index
  const extraIndex = extra.indexOf(name)
  return extraIndex >= 0 ? CROP_ORDER.length + extraIndex : -1
}

// YAML 的 names 表：固定四类在前，额外类别依次追加。
export function classNamesOf(extra = []) {
  return [...CROP_ORDER, ...extra.filter((name) => !CROP_ORDER.includes(name))]
}

// 判断某数据集里某作物用的是哪种布局。
//   legacy —— 有 `trainval/<作物>/`（19 类快照那种老结构）
//   flat   —— 其余；flat 内部还有两种写法，见 cropDirs
export function layoutOf(datasetPath, crop) {
  return existsSync(join(datasetPath, 'trainval', crop)) ? 'legacy' : 'flat'
}

/**
 * flat 布局里 split 目录到底怎么摆 —— 两种写法都得认。
 *
 *   `images/train`  ← `datasetBuilder`（建集页的构建器）、归档快照、硬链接进来的数据
 *   `train/images`  ← `datasetWorkspace.writeNamedDataset`（「制作数据集」生成的 trainNN / testNN）
 *
 * 以前这里只认前一种，于是**页面自己建出来的数据集在数据集页显示 0 张图、0 个作物**，
 * 训练页也选不出作物 —— 数据明明写进磁盘了，只是没人认得那个结构。
 * 判据用目录存在性而不是数据集版本号：两种写法可以混在同一个数据集里（残留目录），
 * 按作物逐个判断比按数据集整体判断更稳。
 */
function flatSplitDirs(base, split) {
  const imagesFirst = { images: join(base, 'images', split), labels: join(base, 'labels', split) }
  if (existsSync(imagesFirst.images)) return imagesFirst
  const splitFirst = { images: join(base, split, 'images'), labels: join(base, split, 'labels') }
  if (existsSync(splitFirst.images)) return splitFirst
  // 两个都不存在时返回约定俗成的那种，让调用方拿到「路径存在但为空」而不是抛错
  return imagesFirst
}

// 某作物各 split 的图片/标签目录（所有布局统一成同一形状）。
export function cropDirs(datasetPath, crop) {
  if (layoutOf(datasetPath, crop) === 'legacy') {
    const trainval = join(datasetPath, 'trainval', crop)
    const test = join(datasetPath, 'test', crop)
    return {
      layout: 'legacy',
      yaml: join(trainval, `${crop}.yaml`),
      train: { images: join(trainval, 'images', 'train'), labels: join(trainval, 'labels', 'train') },
      val: { images: join(trainval, 'images', 'val'), labels: join(trainval, 'labels', 'val') },
      test: { images: join(test, 'images', 'test'), labels: join(test, 'labels', 'test') },
    }
  }
  const base = join(datasetPath, crop)
  return {
    layout: 'flat',
    yaml: join(base, `${crop}.yaml`),
    // flat 布局里 test 与 train/val 同级，都是可空目录。
    train: flatSplitDirs(base, 'train'),
    val: flatSplitDirs(base, 'val'),
    test: flatSplitDirs(base, 'test'),
  }
}

// 单个作物的 YAML 内容。
// path 默认写相对路径 `.`：训练时以数据集根目录为 cwd 启动，因此 train/val/test
// 都相对数据集根解析。这样整个 data/dataset/<集名> 可以整体搬迁或复制到别的机器。
export function cropYaml({ datasetPath = '.', crop, extra = [], layout = 'flat' }) {
  const names = classNamesOf(extra)
  const prefix = layout === 'legacy' ? `trainval/${crop}/` : `${crop}/`
  const testPath = layout === 'legacy' ? `test/${crop}/images/test` : `${crop}/images/test`
  const lines = [
    `# ${crop} · 类别 ID ${classIdOf(crop, extra)}`,
    '# path 指向数据集根目录；训练时以数据集根为 cwd，故此处写相对路径',
    `path: ${datasetPath.replaceAll('\\', '/')}`,
    `train: ${prefix}images/train`,
    `val: ${prefix}images/val`,
    `test: ${testPath}`,
    '',
    `nc: ${names.length}`,
    'names:',
    ...names.map((name, index) => `  ${index}: ${name}`),
    '',
    'task: segment',
    '',
  ]
  return lines.join('\n')
}

export function writeCropYamls({ datasetPath = '.', crops = CROP_ORDER, extra = [] }) {
  const written = []
  for (const crop of crops) {
    const dirs = cropDirs(datasetPath, crop)
    if (!existsSync(dirname(dirs.yaml))) continue
    writeFileSync(dirs.yaml, cropYaml({ datasetPath: '.', crop, extra, layout: dirs.layout }))
    written.push(dirs.yaml)
  }
  return written
}

// 训练用的 YAML 绝对路径 + 应在其中运行的 cwd。
//
// 两种情形：
//   · 数据集自带 `<作物>/<作物>.yaml`（本应用建出来的）→ 直接用，cwd 就是数据集根；
//   · 冻结快照没有 YAML，而且**不能往 .opencode 里写**（协议禁止改动那些目录）
//     → 在可写的 `data/training_plans/_dataset-yamls/<id>/` 里生成一份，
//       `path:` 写绝对路径，因此 cwd 不必是数据集根。
export function trainingTarget(root, id, crop) {
  if (!isValidDatasetId(id) || typeof crop !== 'string' || !crop.trim()) return null
  const datasetPath = datasetPathOf(root, id)
  if (!datasetPath) return null
  const dirs = cropDirs(datasetPath, crop)
  const relativeYamlOf = (path) => relative(root, path).split('\\').join('/')
  if (existsSync(dirs.yaml)) {
    return { yaml: dirs.yaml, cwd: datasetPath, relativeYaml: relativeYamlOf(dirs.yaml) }
  }
  // 没有随附 YAML：只有真正的训练数据才值得生成
  if (!existsSync(dirs.train.images) && !existsSync(dirs.val.images)) return null
  const tree = describeTree(root, id)
  if (!tree) return null
  const cacheDir = join(root, 'data', 'training_plans', '_dataset-yamls', id)
  mkdirSync(cacheDir, { recursive: true })
  const yaml = join(cacheDir, `${crop}.yaml`)
  const rel = (target) => relative(datasetPath, target).split('\\').join('/')
  const text = [
    '# 由 Seeds_app 生成：该数据集（协议快照）没有随附 YAML，且其目录只读',
    `path: ${JSON.stringify(datasetPath.replaceAll('\\', '/'))}`,
    `train: ${rel(dirs.train.images)}`,
    `val: ${rel(dirs.val.images)}`,
    '',
    `nc: ${tree.names.length}`,
    'names:',
    ...tree.names.map((name, index) => `  ${index}: ${name}`),
    '',
    'task: segment',
    '',
  ].join('\n')
  writeFileSync(yaml, text, 'utf8')
  return { yaml, cwd: datasetPath, relativeYaml: relativeYamlOf(yaml) }
}

function listImages(folder) {
  if (!existsSync(folder) || !statSync(folder).isDirectory()) return []
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile() && imagePattern.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
}

function hasLabel(labelsFolder, imageName) {
  return existsSync(join(labelsFolder, imageName.replace(/\.[^.]+$/, '.txt')))
}

export function isValidDatasetId(id) {
  return typeof id === 'string' && datasetIdPattern.test(id)
}

// 列出一个数据集里实际存在的作物目录（flat 是 <作物>/images，legacy 是 trainval/<作物>）。
// 新增作物（如 YM）建集后能直接被看到，不必改代码。
export function cropFoldersOf(datasetPath) {
  if (!existsSync(datasetPath) || !statSync(datasetPath).isDirectory()) return []
  const names = new Set()
  for (const entry of readdirSync(datasetPath, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    if (entry.name === 'trainval') {
      for (const inner of readdirSync(join(datasetPath, 'trainval'), { withFileTypes: true })) {
        if (inner.isDirectory() && !inner.name.startsWith('.')) names.add(inner.name)
      }
      continue
    }
    if (['test', 'images', 'labels'].includes(entry.name)) continue
    // 一个子目录算不算「作物」，认两种 flat 写法（见 flatSplitDirs）：
    //   <作物>/images      —— datasetBuilder / 归档快照
    //   <作物>/<split>/images —— datasetWorkspace.writeNamedDataset（页面「制作数据集」）
    // 以前只认第一种，于是页面自己建出来的数据集里「一个作物都没有」，
    // 明明图都在盘上，界面却是空的。
    const cropRoot = join(datasetPath, entry.name)
    const looksLikeCrop = existsSync(join(cropRoot, 'images'))
      || ['train', 'val', 'test'].some((split) => existsSync(join(cropRoot, split, 'images')))
    if (looksLikeCrop) names.add(entry.name)
  }
  const known = CROP_ORDER.filter((crop) => names.has(crop))
  const extra = [...names].filter((name) => !CROP_ORDER.includes(name)).sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
  return [...known, ...extra]
}

// 描述一个数据集：作物、各 split 实际张数、缺失标签数、YAML 是否存在、类别表。
export function describeTree(root, id) {
  if (!isValidDatasetId(id)) return null
  const folder = datasetPathOf(root, id)
  if (!folder) return null
  const yamlByCrop = {}
  const crops = []
  const splits = { train: 0, val: 0, test: 0 }
  let missingLabels = 0
  for (const crop of cropFoldersOf(folder)) {
    const dirs = cropDirs(folder, crop)
    const counts = { train: 0, val: 0, test: 0 }
    for (const split of ['train', 'val', 'test']) {
      const images = listImages(dirs[split].images)
      counts[split] = images.length
      splits[split] += images.length
      for (const name of images) if (!hasLabel(dirs[split].labels, name)) missingLabels++
    }
    // 有 test 也算「这个作物存在」：页面「制作测试集」生成的数据集**只有** test 目录，
    // 只认 train/val 的话它会被整个漏掉，列表里显示 0 个作物。
    if (counts.train || counts.val || counts.test || existsSync(dirs.yaml)) crops.push({ name: crop, counts })
    if (existsSync(dirs.yaml)) yamlByCrop[crop] = relative(root, dirs.yaml).split(sep).join('/')
  }
  const meta = readDatasetManifest(folder)
  const extra = Array.isArray(meta?.extra) ? meta.extra : []
  const names = datasetNames(folder, meta, extra, folder)
  // 来源只用一条判据：`dataset.json` 里有没有 `createdAt`。
  //   有   → 本应用建出来的（`datasetBuilder` 写 createdAt），可删可下载；
  //   没有 → 外部归档（clean_source、19 类快照），只读。
  //
  // 以前是按「目录在哪个根下」判的，于是同一个目录换个根就从可写变成只读。
  // 改成看清单字段以后，判断与目录位置无关，迁移不会再改变权限。
  const source = typeof meta?.createdAt === 'string' ? 'dataset' : 'archive'
  // 训练顺序：dataset.json 的 order 优先；没有就跟着类别表（快照的类别表就是增量引入顺序）；
  // 两者都不可用时才回退到「实际拥有的作物」。
  const order = Array.isArray(meta?.order) && meta.order.length
    ? meta.order.filter((crop) => crops.some((item) => item.name === crop))
    : names.filter((name) => crops.some((item) => item.name === name))
  return {
    id,
    path: relative(root, folder).split(sep).join('/'),
    // source: 数据来自哪里 —— `dataset`（本应用建的，可写）/ `archive`（外部归档，只读）。
    // 侧栏靠 readOnly 隐藏删除与下载按钮；不需要再分支处理目录位置。
    source,
    readOnly: source !== 'dataset',
    crops,
    splits,
    totals: splits,
    missingLabels,
    yaml: yamlByCrop,
    extra,
    // 数据集自报的完整类别表（决定 nc 与每个 ID 的含义）。
    names,
    nc: names.length,
    order: order.length ? order : crops.map((item) => item.name),
    note: meta?.note ?? '',
    seed: meta?.seed ?? null,
    createdAt: meta?.createdAt ?? null,
    state: meta?.state ?? (crops.length ? 'complete' : 'empty'),
  }
}

/**
 * 列出所有可选数据集：只有一个根 `data/datasets/<id>`。
 * 每个数据集必须自带 `dataset.json`（声明类别表）—— 否则任何杂项目录都会被当成数据集，
 * 而标签 ID 解释错会让训练出来的模型直接错位，代价太高。
 */
export function listTrees(root) {
  const ids = new Set()
  const base = datasetRootOf(root)
  if (existsSync(base)) {
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isValidDatasetId(entry.name)) continue
      if (!hasDatasetManifest(join(base, entry.name))) continue
      ids.add(entry.name)
    }
  }
  return [...ids]
    .map((id) => describeTree(root, id))
    .filter(Boolean)
    .sort((left, right) => left.id.localeCompare(right.id, 'zh-CN', { numeric: true }))
}

// 读成数据页需要的记录列表；image 由调用方拼成 URL。
export function readTreeRecords(root, id) {
  const tree = describeTree(root, id)
  if (!tree) throw new Error(`数据集不存在：${id}`)
  const folder = datasetPathOf(root, id)
  const records = []
  for (const { name: crop } of tree.crops) {
    const dirs = cropDirs(folder, crop)
    for (const split of ['train', 'val', 'test']) {
      for (const [index, name] of listImages(dirs[split].images).entries()) {
        records.push({
          id: `${split}-${crop}-${index}`,
          crop,
          split,
          name,
          file: `${split}/${crop}/${name}`,
        })
      }
    }
  }
  return { ...tree, records }
}

// 图片绝对路径，带越界校验。作物名只做合法性校验（不能带路径分隔符），
// 不限定为固定四类 —— 新增作物（如 YM）也要能取到图。
export function resolveTreeImage(root, id, split, crop, name) {
  if (!isValidDatasetId(id) || typeof crop !== 'string' || !crop.trim() || /[\\/]|\.\./.test(crop) || !['train', 'val', 'test'].includes(split)) return null
  if (typeof name !== 'string' || !imagePattern.test(name) || /[\\/]/.test(name)) return null
  const folder = join(datasetRootOf(root), id)
  const file = join(cropDirs(folder, crop)[split].images, name)
  const base = resolve(folder)
  const target = resolve(file)
  if (target !== base && !target.startsWith(base + sep)) return null
  return existsSync(target) ? target : null
}
