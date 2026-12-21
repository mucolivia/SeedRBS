// 从标注集抽样，生成 `data/datasets/<数据集>/`（**复数**，与 dataLayout.datasetsRootOf 一致）。
//
// 源布局**两种都支持**：
//   ① 平铺： <源根>/<作物>/<name>.jpg  + 同名 <name>.json（LabelMe）或 <name>.txt（YOLO）
//      —— data/labeled_dataset 就是这种，标注写回的地方
//   ② 分栏： <源根>/<作物>/images/<train|val>/<name>.jpg
//            <源根>/<作物>/labels/<train|val>/<name>.txt
//      —— data/datasets/clean_source 是这种，归档全图池
// 以前只认①，于是归档进去的 16 个作物在「制作数据集」里根本看不见，页面永远只列四类。
//
// 目标布局（flat，每作物一个文件夹 + 顶层 test 占位）：
//   data/datasets/<id>/<作物>/images|labels/{train,val,test}
//   data/datasets/<id>/<作物>/<作物>.yaml
//   data/datasets/<id>/test/                       顶层占位，可空
//   data/datasets/<id>/dataset.json
//
// 类别编号全局固定 GL=0/FQ=1/HL=2/HG=3；额外类别从 4 开始按登记顺序。
//
// **标签 ID 不能从源文件里直接搬**：归档源（clean_source）用的是它自己的类别表
// （Bitter Gourd=0 … GL=18），而目标数据集用的是上面这套固定编号。
// 所以读源标签时先按源自报的 names 把 ID 换成类名，再换成本数据集的编号；
// 否则 GL 的标签会被当成 Bitter Gourd 写进新数据集。

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { basename, extname, join, relative, resolve, sep } from 'node:path'
import { CROP_ORDER, classIdOf, classNamesOf, cropYaml, isValidDatasetId } from './datasetTree.js'
import { datasetsRootOf, labeledRootOf as labeledRootPathOf } from './dataLayout.js'
import { labelMeToYolo } from './src/datasetTools.js'

const imagePattern = /\.(jpg|jpeg|png|webp)$/i
// 分栏布局里认这些 split 目录名
const SPLITS = ['train', 'val', 'test']

export function labeledRootOf(root) {
  return labeledRootPathOf(root)
}

// 源数据集自报的类别表（dataset.json 的 names），没有就是 null。
// 优先数组形，也兼容 {0: 'GL', 1: 'FQ'} 这种对象形。
export function sourceClassNames(sourceRoot) {
  const manifest = join(sourceRoot, 'dataset.json')
  if (!existsSync(manifest)) return null
  try {
    const raw = JSON.parse(readFileSync(manifest, 'utf8')).names
    if (Array.isArray(raw)) return raw.map((name) => String(name).trim())
    if (raw && typeof raw === 'object') {
      const keys = Object.keys(raw).filter((key) => /^\d+$/.test(key)).sort((left, right) => Number(left) - Number(right))
      return keys.length ? keys.map((key) => String(raw[key]).trim()) : null
    }
    return null
  } catch { return null }
}

// 源目录解析：默认 labeled_dataset；传入相对路径时限制在工作区内。
export function sourceRootOf(root, input) {
  if (typeof input !== 'string' || !input.trim()) return labeledRootOf(root)
  const text = input.trim()
  const target = resolve(root, text)
  const remaining = relative(root, target)
  if (remaining.startsWith('..') || /^[A-Za-z]:/.test(remaining)) throw new Error('源目录必须位于工作区内')
  if (!existsSync(target) || !statSync(target).isDirectory()) throw new Error(`源目录不存在：${text}`)
  return target
}

function randomGenerator(seed) {
  let state = Number(seed) >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

// 列出某个作物目录下「图片 + 同名标注」配对的样本；不配对的记为缺失。
//
// 两种布局都认（详见文件头）：平铺直接读作物目录；分栏依次读 images/<split> 与
// labels/<split>，并把 split 也带上 —— 但建集仍会按用户设的比例重新切分，
// 这里保留 split 只为让报告能说清「这张原本属于哪一档」。
export function scanLabeledCrop(root, crop, sourceRoot) {
  const folder = join(sourceRoot ?? labeledRootOf(root), crop)
  if (!existsSync(folder) || !statSync(folder).isDirectory()) return { crop, samples: [], missing: [] }
  // 分栏布局：图片在 images/<split>/ 下，标注在同级的 labels/<split>/
  const splitLayout = SPLITS.some((split) => existsSync(join(folder, 'images', split)))
  const samples = []
  const missing = []

  const collect = (imagesDir, labelsDir, split) => {
    if (!existsSync(imagesDir) || !statSync(imagesDir).isDirectory()) return
    const names = readdirSync(imagesDir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name)
    for (const name of names) {
      if (!imagePattern.test(name)) continue
      const stem = basename(name, extname(name))
      // 同名标注：先找 .txt（YOLO），再找 .json（LabelMe）
      const candidates = ['.txt', '.json'].map((extension) => join(labelsDir, `${stem}${extension}`))
      const annotation = candidates.find((candidate) => existsSync(candidate))
      if (!annotation) { missing.push(split ? `${split}/${name}` : name); continue }
      samples.push({ crop, name, image: join(imagesDir, name), annotation, ...(split ? { split } : {}) })
    }
  }

  if (splitLayout) {
    for (const split of SPLITS) collect(join(folder, 'images', split), join(folder, 'labels', split), split)
  } else {
    collect(folder, folder, '')
  }
  // 分栏里两个 split 可能有同名文件，所以仅在平铺布局下按名字排；分栏按「split + 名字」
  samples.sort((left, right) => (left.split ?? '').localeCompare(right.split ?? '')
    || left.name.localeCompare(right.name, undefined, { numeric: true }))
  return { crop, samples, missing }
}

// 列出源目录下实际存在的作物文件夹，而不是写死四类。
//
// 规律：<源根>/<作物>/ 一个文件夹一个作物。新增一个 YM 文件夹后，它会自动
// 出现在列表里、拿到下一个类别 ID，并能直接建集 —— 不需要改代码。
//
// 排序：先按 CROP_ORDER（GL/FQ/HL/HG，保持历史习惯与前四个 ID 不变），
// 其余作物按名称字母序追加在后面（它们的 ID 从 CROP_ORDER.length 开始）。
// 忽略隐藏目录与常见的非作物目录（images / labels / .cache 等）。
export function listCropFolders(sourceRoot) {
  if (!existsSync(sourceRoot) || !statSync(sourceRoot).isDirectory()) return []
  const ignored = new Set(['images', 'labels', 'train', 'val', 'test', 'trainval', '__pycache__'])
  const names = readdirSync(sourceRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !ignored.has(entry.name.toLowerCase()))
    .map((entry) => entry.name)
  const known = CROP_ORDER.filter((crop) => names.includes(crop))
  const extra = names.filter((name) => !CROP_ORDER.includes(name)).sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
  return [...known, ...extra]
}

export function scanLabeled(root, sourceRoot) {
  const folder = sourceRoot ?? labeledRootOf(root)
  return listCropFolders(folder).map((crop) => scanLabeledCrop(root, crop, folder))
}

// 把一条标注规范化为 YOLO 标签行；失败时抛出可读错误。
//
// sourceNames 是源数据集自报的类别表（dataset.json 的 names）。有它的时候，
// 源标签里的类 ID 一律**先换成类名再换成本数据集编号**：
// 归档池用自己的表（GL 是第 19 类，id=18），本数据集用固定编号（GL=0）。
// 直接搬 ID 会把 GL 的多边形写成 Bitter Gourd —— 这正是之前踩过的坑。
function annotationToYolo(annotationPath, crop, extra, sourceNames = null) {
  const text = readFileSync(annotationPath, 'utf8')
  if (extname(annotationPath).toLowerCase() === '.json') {
    const data = JSON.parse(text)
    if (!Number.isFinite(data.imageWidth) || !Number.isFinite(data.imageHeight) || !Array.isArray(data.shapes)) throw new Error('标注 JSON 缺少 imageWidth/imageHeight/shapes')
    const lines = data.shapes.map((shape) => {
      const label = typeof shape.label === 'string' && shape.label.trim() ? shape.label.trim() : crop
      const classId = classIdOf(label, extra)
      if (classId < 0) throw new Error(`未登记的类别：${label}`)
      return labelMeToYolo({ ...data, shapes: [shape] }, classId)
    }).filter(Boolean)
    if (!lines.length) throw new Error('标注中没有有效多边形')
    return { lines, labels: data.shapes.map((shape) => shape.label?.trim() || crop) }
  }
  // 已是 YOLO TXT：按「源 ID → 类名 → 本数据集 ID」逐行重写。
  const rows = text.split(/\r?\n/).filter((line) => line.trim())
  const expected = classIdOf(crop, extra)
  const remap = new Map()
  const normalized = rows.map((line, index) => {
    const cells = line.trim().split(/\s+/)
    const sourceId = Number(cells[0])
    if (!Number.isInteger(sourceId) || sourceId < 0) throw new Error('TXT 首列不是合法的类别编号')
    // 几何校验：本项目建出来的一律是 `task: segment`，标签必须是多边形。
    //
    // 踩过的坑：以前只看首列是不是整数，剩下的原样照抄。于是**5 列检测框格式**
    // （`class cx cy w h`）被当成合法的分割标签收下 —— 首列重映射后就落盘成
    // `4 0.5 0.5 0.2 0.3`，训练时 Ultralytics 读 segmentation 数据集会拿它当
    // 只有 2 个点的多边形，直接报错或画出畸形掩膜；而错误出现在训练阶段，
    // 与「建集完成」隔了好几页，很难追回这里。
    //
    // 判据：首列之后必须是**偶数个**、且 **≥ 6 个**（3 个点才能成多边形）0–1 之间的数。
    const coords = cells.slice(1)
    if (coords.length < 6 || coords.length % 2 !== 0) {
      throw new Error(
        `第 ${index + 1} 行不是分割多边形（首列之后有 ${coords.length} 个坐标）：`
        + '分割需要偶数个且不少于 6 个。若这是检测框格式（class cx cy w h），'
        + '请先在标定页「格式互转」里转成多边形，或换用检测任务。',
      )
    }
    for (const value of coords) {
      const number = Number(value)
      if (!Number.isFinite(number) || number < 0 || number > 1) throw new Error(`第 ${index + 1} 行的坐标超出 0–1 或不是数字`)
    }
    let name = sourceNames?.[sourceId]
    // 源没自报类别表时才退回旧规则：单类标注通常是全 0，或已经就是本数据集编号
    if (name === undefined) name = sourceId === 0 || sourceId === expected ? crop : null
    const target = name === null ? -1 : classIdOf(name, extra)
    if (target < 0) throw new Error(`未登记的类别：${name ?? `#${sourceId}`}`)
    remap.set(sourceId, name)
    return [target, ...cells.slice(1)].join(' ')
  })
  return { lines: normalized, labels: [...new Set(remap.values())] }
}

function hashFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

// 构建数据集。plan: [{ crop, total, trainRatio, valRatio, testRatio }]
// total 为这个作物总共要抽多少张，train/val/test 按三者的相对比例瓜分（testRatio 可为 0）。
export function buildDataset(root, request) {
  const id = typeof request?.id === 'string' ? request.id.trim() : ''
  if (!isValidDatasetId(id)) throw new Error('数据集名称只能包含字母、数字、下划线或短横线，且以字母开头')
  const seed = Number(request.seed ?? 42)
  if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295) throw new Error('随机种子须为 0 至 4294967295 的整数')
  const note = String(request.note ?? '').slice(0, 120)
  const sourceRoot = sourceRootOf(root, request?.sourceRoot)
  // 源数据集自报的类别表：分栏归档源（clean_source）的标签 ID 按它自己的表编号，
  // 所以必须靠它把 ID 换成类名，再换到本数据集的固定编号。
  const sourceNames = sourceClassNames(sourceRoot)
  // 源目录里实际存在的作物：固定四类之外的新作物（如 YM）自动登记为额外类别，
  // 类别 ID 从 CROP_ORDER.length 往后排，不需要手填 extra。
  const discovered = listCropFolders(sourceRoot)
  const requestedExtra = Array.isArray(request.extra) ? request.extra.filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim()) : []
  const extra = [...new Set([...discovered.filter((name) => !CROP_ORDER.includes(name)), ...requestedExtra])].filter((name) => !CROP_ORDER.includes(name))
  const plan = Array.isArray(request.plan) ? request.plan : []
  if (!plan.length) throw new Error('请至少选择一个作物')
  const cropsSeen = new Set()
  for (const item of plan) {
    if (!discovered.includes(item.crop) && !CROP_ORDER.includes(item.crop)) throw new Error(`未知作物：${item.crop}（源目录 ${relative(root, sourceRoot).split(sep).join('/') || '.'} 下没有这个文件夹）`)
    if (cropsSeen.has(item.crop)) throw new Error(`作物重复：${item.crop}`)
    cropsSeen.add(item.crop)
    for (const key of ['total', 'trainRatio', 'valRatio', 'testRatio']) {
      if (!Number.isFinite(Number(item[key] ?? 0)) || Number(item[key] ?? 0) < 0) throw new Error(`${item.crop}.${key} 必须是非负数`)
    }
    if (!Number.isInteger(Number(item.total)) || Number(item.total) < 2) throw new Error(`${item.crop} 抽取总数须为不小于 2 的整数`)
    const ratioSum = Number(item.trainRatio) + Number(item.valRatio) + Number(item.testRatio ?? 0)
    if (ratioSum <= 0) throw new Error(`${item.crop} train/val/test 比例之和必须大于 0`)
    if (Number(item.trainRatio) + Number(item.valRatio) <= 0) throw new Error(`${item.crop} 至少要有 train 或 val`)
  }

  const base = join(datasetsRootOf(root), id)
  if (existsSync(base)) throw new Error(`数据集已存在：${id}`)

  const random = randomGenerator(seed)
  const picked = []
  const usedHashes = new Map()
  // 被跳过的重复图与「凑不够」的缺口都要如实记录，不能静默丢弃。
  // 以前这里遇到内容重复会整批中止（用户实测：170 张里 1 对重复，train02 直接建不出来）。
  // 现在改成跳过那一张、继续从池子里补，并把跳过原因写进 dataset.json。
  const duplicates = []
  const shortfalls = []
  const excludedTests = []
  const leakedByContent = []
  const renames = []
  for (const item of plan) {
    const { samples } = scanLabeledCrop(root, item.crop, sourceRoot)
    // 源里已经划进 test 的图**不进抽样池**。
    //
    // 为什么：论文 §2.3 要求测试集在训练与选模全程不可见。拿一份已划分的数据集
    // （`<作物>/images|labels/{train,val,test}`）重新建集时，旧代码把三档全部倒进池子
    // 再随机切分 —— 原本留出的 test 图会被分到 train/val，测试集就漏进了训练。
    // 页面照样显示「建集完成」，没有任何提示，因为从代码角度看确实没出错。
    //
    // ⚠ 只看 `split === 'test'` 不够：把 test 图**改个名字**挪进 train/ 目录，
    // 这条路照样通 —— 内容没变，测试集还是漏进了训练。所以再做一层**内容级**排除：
    // 先把源 test 里所有图的 sha256 算出来，池子里任何一张内容命中的都挡掉，
    // 不管它现在叫什么名字、在哪个目录。
    const includeSourceTest = item.includeSourceTest === true
    const testSamples = samples.filter((sample) => sample.split === 'test')
    const testHashes = new Set()
    if (!includeSourceTest) {
      for (const sample of testSamples) {
        try { testHashes.add(hashFile(sample.image)) } catch { /* 读不到就不参与内容比对 */ }
      }
    }
    const poolable = []
    let withheldByPath = 0
    for (const sample of samples) {
      if (includeSourceTest) { poolable.push(sample); continue }
      if (sample.split === 'test') { withheldByPath += 1; continue }
      // 内容命中源 test：即使它被改名/移动过，也算泄漏
      let digest = null
      try { digest = hashFile(sample.image) } catch { digest = null }
      if (digest && testHashes.has(digest)) {
        leakedByContent.push({ crop: item.crop, name: sample.name, split: sample.split })
        continue
      }
      poolable.push(sample)
    }
    const withheld = samples.length - poolable.length
    if (withheld) excludedTests.push({ crop: item.crop, withheldByPath, withheldByContent: leakedByContent.filter((row) => row.crop === item.crop).length, withheld })
    const total = Number(item.total)
    if (total > poolable.length) {
      throw new Error(withheld
        ? `${item.crop} 只有 ${poolable.length} 张可用样本（另有 ${withheld} 张属于源里的 test：按目录 ${withheldByPath} 张，改名后仍内容相同 ${withheld - withheldByPath} 张），不足以抽取 ${total} 张`
        : `${item.crop} 只有 ${poolable.length} 张可用样本，不足以抽取 ${total} 张`)
    }
    const trainRatio = Number(item.trainRatio)
    const valRatio = Number(item.valRatio)
    const testRatio = Number(item.testRatio ?? 0)
    const ratioSum = trainRatio + valRatio + testRatio
    // 无放回抽样：洗牌后按顺序取。遇到内容重复的图**跳过并继续往后取**，
    // 这样才能凑够想要的张数（旧的「取前 N 张再检查」必然在池子恰好够用时失败）。
    const pool = [...poolable]
    for (let index = pool.length - 1; index > 0; index--) {
      const swap = Math.floor(random() * (index + 1))
      ;[pool[index], pool[swap]] = [pool[swap], pool[index]]
    }
    const unique = []
    for (const sample of pool) {
      if (unique.length >= total) break
      const hash = hashFile(sample.image)
      const owner = usedHashes.get(hash)
      if (owner) {
        duplicates.push({ crop: item.crop, name: sample.name, sameAs: owner })
        continue
      }
      usedHashes.set(hash, `${item.crop}/${sample.name}`)
      unique.push({ ...sample, hash })
    }
    const actual = unique.length
    if (actual < 2) {
      throw new Error(`${item.crop} 去掉重复内容后只剩 ${actual} 张，不足以形成 train 与 val`)
    }
    if (actual < total) shortfalls.push({ crop: item.crop, wanted: total, actual, duplicatesInCrop: duplicates.filter((row) => row.crop === item.crop).length })
    // 切分必须按**实际拿到的张数**重算，否则重复被跳过后三档之和会大于实际图片数。
    const actualTestCount = testRatio > 0 ? Math.min(actual, Math.round(actual * testRatio / ratioSum)) : 0
    const actualTrainvalTotal = actual - actualTestCount
    let actualTrainCount = Math.min(actualTrainvalTotal, Math.max(1, Math.round(actualTrainvalTotal * trainRatio / (trainRatio + valRatio))))
    if (actualTrainvalTotal > 1) actualTrainCount = Math.min(actualTrainCount, actualTrainvalTotal - 1)
    else actualTrainCount = actualTrainvalTotal
    for (const [index, sample] of unique.entries()) {
      const split = index < actualTrainCount ? 'train' : index < actualTrainvalTotal ? 'val' : 'test'
      picked.push({ ...sample, split })
    }
  }

  const report = { id, note, seed, source: relative(root, sourceRoot).split(sep).join('/'), extra, names: classNamesOf(extra), crops: [], records: [] }
  // 源类别表与目标类别表都写进 dataset.json：以后要核对「为什么 GL 从 18 变成了 0」一目了然。
  if (sourceNames) report.sourceNames = sourceNames
  // 跳过 / 补不齐都要留痕，让界面能如实展示「少了几张、为什么少」。
  if (duplicates.length) report.duplicatesSkipped = duplicates
  if (shortfalls.length) report.shortfalls = shortfalls
  // 留痕：这次因为「源里已划为 test」而被挡在抽样池外的图数。
  // 不写下来的话，「为什么这次凑不满张数」「为什么 test 张数变了」都无从追溯。
  if (excludedTests.length) {
    report.sourceTestExcluded = excludedTests
    report.sourceTestRule = '源目录里 images|labels/test 下的图默认不参与重新划分（论文口径：test 集全程不可见）。改名/移动过的同内容图也一并挡下（按 sha256 判定）。要纳入请显式传 includeSourceTest=true。'
  }
  // 内容命中源 test 却被改名过的图：必须单独列出来，
  // 说明「不是靠目录判定挡下的」，否则用户会以为挪个位置就能绕过。
  if (leakedByContent.length) report.sourceTestLeakedByContent = leakedByContent
  // ⚠ 撞名改名（renamedOnCollision）必须等写盘循环跑完再记 ——
  // 那段循环在上面之外，`renames` 那时还是空的。写在这里会得到一个空数组，
  // 事后完全看不出「这张图为什么叫 a__2.png」。所以放到下面 state='complete' 之前。
  const temporary = `${base}.building-${randomUUID().slice(0, 8)}`
  try {
    for (const item of plan) {
      const cropRecords = picked.filter((record) => record.crop === item.crop)
      // flat 布局：<作物>/images|labels/{train,val,test}
      for (const split of ['train', 'val', 'test']) {
        const imagesFolder = join(temporary, item.crop, 'images', split)
        const labelsFolder = join(temporary, item.crop, 'labels', split)
        mkdirSync(imagesFolder, { recursive: true })
        mkdirSync(labelsFolder, { recursive: true })
        // ⚠ 同一 split 里可能撞名：源目录里 `images/train/a.jpg` 与 `images/val/a.jpg`
        // 是两个不同的图、同一个 basename。重新划分后它们可能都被分到 train，
        // 于是 `copyFileSync` 后写覆盖前写 —— 磁盘上只剩一张，而 dataset.json 里
        // 两条记录都在，`state` 照样是 complete。用户拿到的是「少了一张图」的数据集，
        // 却没有任何提示。
        //
        // 这里给同名的后来者加 `__2`、`__3` 后缀（图片与标签一起改），
        // 并把改名情况记进 report，事后能对上「这张图原来叫什么」。
        const usedNames = new Set()
        for (const record of cropRecords.filter((entry) => entry.split === split)) {
          const stem = basename(record.name, extname(record.name))
          const ext = extname(record.name)
          let finalName = record.name
          let counter = 1
          while (usedNames.has(finalName.toLowerCase())) {
            counter += 1
            finalName = `${stem}__${counter}${ext}`
          }
          usedNames.add(finalName.toLowerCase())
          if (finalName !== record.name) {
            renames.push({
              crop: item.crop,
              split,
              from: record.name,
              to: finalName,
              original: relative(root, record.image).split(sep).join('/'),
              reason: '同一 split 内与另一张图同名（来自源里不同的 split）',
            })
          }
          copyFileSync(record.image, join(imagesFolder, finalName))
          const { lines } = annotationToYolo(record.annotation, item.crop, extra, sourceNames)
          writeFileSync(join(labelsFolder, `${basename(finalName, extname(finalName))}.txt`), lines.join('\n'))
          report.records.push({ crop: item.crop, split, name: finalName, hash: record.hash, original: relative(root, record.image).split(sep).join('/') })
        }
      }
      writeFileSync(join(temporary, item.crop, `${item.crop}.yaml`), cropYaml({ datasetPath: '.', crop: item.crop, extra, layout: 'flat' }))
      report.crops.push({
        name: item.crop,
        total: cropRecords.length,
        train: cropRecords.filter((record) => record.split === 'train').length,
        val: cropRecords.filter((record) => record.split === 'val').length,
        test: cropRecords.filter((record) => record.split === 'test').length,
        seed,
        trainRatio: Number(item.trainRatio),
        valRatio: Number(item.valRatio),
        testRatio: Number(item.testRatio ?? 0),
      })
    }
    // 顶层 test 占位：用户要求「加上一个 test 文件夹（可空）」。
    // 实际测试图按作物放在 <作物>/images/test，这里保持一个空目录以维持约定结构。
    mkdirSync(join(temporary, 'test'), { recursive: true })
    // 撞名改名必须在这里记：上面的写盘循环已经跑完，`renames` 才有内容。
    // 放在循环之前会得到空数组，事后完全看不出「这张图为什么叫 a__2.png」。
    if (renames.length) {
      report.renamedOnCollision = renames
      report.renameRule = '同一 split 内出现同名文件（来自源里不同 split）时，后来者加 __2 / __3 后缀，图片与标签一起改，避免互相覆盖。'
    }
    report.createdAt = new Date().toISOString()
    report.state = 'complete'
    // order 按实际选取的作物记录，不再只留固定四类（新作物也要能进训练顺序）。
    report.order = [...CROP_ORDER.filter((crop) => cropsSeen.has(crop)), ...[...cropsSeen].filter((crop) => !CROP_ORDER.includes(crop))]
    report.totals = {
      train: report.records.filter((record) => record.split === 'train').length,
      val: report.records.filter((record) => record.split === 'val').length,
      test: report.records.filter((record) => record.split === 'test').length,
    }
    report.classRule = '全局固定 GL=0/FQ=1/HL=2/HG=3；额外类别按额外类别顺序从 4 开始（自动取源目录中除四类以外的作物文件夹）。'
    writeFileSync(join(temporary, 'dataset.json'), JSON.stringify(report, null, 2))
    mkdirSync(datasetsRootOf(root), { recursive: true })
    // 原子落位：先写临时目录再重命名
    renameSync(temporary, base)
    return report
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true })
    throw error
  }
}
