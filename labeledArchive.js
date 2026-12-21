// 「样本」归档：把一个外来文件夹审计后放进 data/labeled_dataset/<作物>/。
//
// 背景：标定页左侧「样本」就是 data/labeled_dataset/，一个作物一个文件夹，
// 图片与同名标注（LabelMe .json 或 YOLO .txt）平铺在同一层。外来数据（同事拷来的
// 一批图、从别的实验导出的标注）格式五花八门，直接拖进去会让制作数据集页在
// 半个小时后才报「未登记的类别」——所以这里先审计、再落盘。
//
// 两条硬规则：
//   ① **审计与写入分开**。auditFolder() 只读，返回逐项结论；archiveFolder() 才写。
//      界面必须先看到 ok=true 才允许点「归档」，不能让一次误点就把脏数据写进样本。
//   ② **只增不改**。目标里已存在的同名文件一律跳过并记账，绝不覆盖 ——
//      那些是用户正在标注的成果，覆盖一次就没了。
//
// 类 ID 约定：平铺样本是「一个作物文件夹 = 一个类」。外来标签的类 ID 可能是它自己做
// 数据集时的编号（比如某批数据里 Corn 是第 3 类），照搬会让建集时把类读错。
// 所以写入时**首列统一改成 0**（NC4 之外的作物都用 0），理由与 tools/fill-labeled-dataset.mjs 一致。
//
// 格式约定：**落盘一律是 YOLO TXT**。源可以是 LabelMe JSON，但 JSON 只是输入格式 ——
// 归档负责把它转成单类 YOLO TXT。曾经把 JSON 正文原样写进 `<stem>.txt`，
// 扩展名说谎，建集页按 `.txt` 解析就报「TXT 首列不是合法的类别编号」。
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { labelMeToYolo } from './src/datasetTools.js'
import { inside } from './datasetSets.js'

const IMAGE = /\.(jpg|jpeg|png|webp)$/i
const LABEL = /\.(json|txt)$/i
// 作物文件夹名：允许中文、字母、数字、空格与常见分隔符。不允许路径分隔符与点开头。
const CROP_NAME = /^[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5 .\-()]*$/
const MAX_CROP_NAME = 40

export function samplesRootOf(root) {
  return join(root, 'data', 'labeled_dataset')
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex')
// 工作区内回相对路径（原有语义），工作区外回绝对路径 ——
// 归档源现在允许任意目录，如果一律 relative，外部目录会变成 `..\..\x` 这种看不懂的形式。
const rel = (root, target) => {
  const text = relative(root, target).split(sep).join('/')
  if (text.startsWith('..') || /^[A-Za-z]:/.test(text)) return target.split(sep).join('/')
  return text
}

/**
 * 一个目录里「图片 + 同名标注」的配对情况。
 *
 * ⚠ 同一个 stem 可能同时存在多种图片 / 多种标注，**不能让 readdir 的顺序决定用哪份**：
 *
 *   · `a.json` + `a.txt` 同时存在时，旧的实现是「后读到的覆盖前一个」。
 *     目录项通常按字母序返回，`a.txt` 排在 `a.json` 后面 ——
 *     于是**旧 TXT 把人工改过的 JSON 盖掉了**，归档复制的是没改过的轮廓。
 *     现在**明确优先 `.json`**（LabelMe 是编辑工具，人能改的只有它），
 *     被忽略的那份记进 `shadowedLabels`，审计时如实报出来。
 *
 *   · `a.jpg` + `a.png` 同时存在时，也只能留一张（归档池里图片按 stem 命名）。
 *     旧实现同样是「后读到的胜出」，另一张**静默消失**。现在固定取排序第一个，
 *     并把整组记进 `duplicateImages`，让审计报告出来 —— 不能假装只有一张。
 */
function pairUp(folder) {
  let names
  try { names = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name) }
  catch { return null }
  const stems = new Map()
  for (const name of names) {
    const stem = basename(name, extname(name))
    if (!stems.has(stem)) stems.set(stem, { images: [], labels: [] })
    if (IMAGE.test(name)) stems.get(stem).images.push(name)
    else if (LABEL.test(name)) stems.get(stem).labels.push(name)
  }
  const pairs = []
  const orphanImages = []
  const orphanLabels = []
  const duplicateImages = []
  const shadowedLabels = []
  for (const [stem, entry] of stems) {
    const images = [...entry.images].sort()
    const labels = [...entry.labels].sort()
    // 标注优先 JSON（人工编辑的成果），其次 TXT。
    // 排序后 `.json` 在前，所以「先按类型分、再取第一个」即可，不依赖目录返回顺序。
    const json = labels.find((name) => extname(name).toLowerCase() === '.json')
    const txt = labels.find((name) => extname(name).toLowerCase() === '.txt')
    const label = json ?? txt ?? null
    if (labels.length > 1) {
      shadowedLabels.push({ stem, used: label, ignored: labels.filter((name) => name !== label) })
    }
    if (images.length > 1) {
      duplicateImages.push({ stem, used: images[0], ignored: images.slice(1) })
    }
    if (images.length && label) pairs.push({ stem, image: images[0], label })
    else if (images.length) orphanImages.push(...images)
    else if (label) orphanLabels.push(...labels)
  }
  pairs.sort((left, right) => left.stem.localeCompare(right.stem, undefined, { numeric: true }))
  return { pairs, orphanImages, orphanLabels, duplicateImages, shadowedLabels }
}

/** 校验一条 YOLO 标签：首列整数、其余是 0..1 的数字、坐标个数为偶数且 ≥ 6。 */
function auditYoloLabel(text) {
  const issues = []
  const rows = text.split(/\r?\n/).filter((line) => line.trim())
  if (!rows.length) return { issues, empty: true, classIds: new Set() }
  const classIds = new Set()
  rows.forEach((row, index) => {
    const cells = row.trim().split(/\s+/)
    if (!/^\d+$/.test(cells[0])) { issues.push(`第 ${index + 1} 行首列不是类 ID`); return }
    classIds.add(Number(cells[0]))
    const numbers = cells.slice(1).map(Number)
    if (numbers.some((value) => !Number.isFinite(value))) { issues.push(`第 ${index + 1} 行有非数字坐标`); return }
    if (numbers.some((value) => value < 0 || value > 1)) { issues.push(`第 ${index + 1} 行坐标超出 0—1`); return }
    // 多边形：x1 y1 x2 y2 … 至少 3 个点
    if (numbers.length < 6 || numbers.length % 2) issues.push(`第 ${index + 1} 行不是合法多边形（坐标数为 ${numbers.length}）`)
  })
  return { issues, empty: false, classIds }
}

/** 校验一份 LabelMe JSON。 */
function auditLabelMeJson(text) {
  const issues = []
  let data
  try { data = JSON.parse(text) } catch { return { issues: ['不是合法 JSON'] } }
  if (!Number.isFinite(data?.imageWidth) || !Number.isFinite(data?.imageHeight)) issues.push('缺少 imageWidth / imageHeight')
  if (!Array.isArray(data?.shapes)) { issues.push('缺少 shapes 数组'); return { issues } }
  const labels = new Set()
  data.shapes.forEach((shape, index) => {
    const at = `第 ${index + 1} 个 shape`
    if (!shape || typeof shape !== 'object') { issues.push(`${at} 不是对象`); return }
    if (typeof shape.label !== 'string' || !shape.label.trim()) issues.push(`${at} 缺少 label`)
    else labels.add(shape.label.trim())
    if (shape.shape_type && shape.shape_type !== 'polygon') issues.push(`${at} 的 shape_type 是 ${shape.shape_type}，只接受 polygon`)
    if (!Array.isArray(shape.points) || shape.points.length < 3) { issues.push(`${at} 的点少于 3 个`); return }
    for (const point of shape.points) {
      if (!Array.isArray(point) || point.length < 2 || !point.slice(0, 2).every((value) => Number.isFinite(value))) {
        issues.push(`${at} 有点坐标不是数字`)
        break
      }
    }
  })
  return { issues, labels }
}

function describeFolder(folder) {
  if (!existsSync(folder) || !statSync(folder).isDirectory()) return null
  const result = pairUp(folder)
  if (!result) return null
  return result
}

/**
 * 把一份源标注转成「单类 YOLO TXT」正文（首列统一 0，几何内容保持原样）。
 *
 * 两种输入都必须产出 YOLO TXT：
 *   · YOLO TXT      —— 只重写首列，坐标原样照抄；
 *   · LabelMe JSON  —— 用 imageWidth / imageHeight 把像素坐标归一化成 YOLO 多边形。
 *
 * **不能把 JSON 正文直接写进 .txt**。踩过的坑：扩展名说谎的文件归档时显示成功，
 * 下一段 datasetBuilder 按 `.txt` 当 YOLO 解析，第一行是 `{`，`Number('{')` 是 NaN，
 * 于是报「TXT 首列不是合法的类别编号」，而错误出现在另一个页面，很难追回这里。
 */
function yoloTextOf(labelPath) {
  const text = readFileSync(labelPath, 'utf8')
  if (extname(labelPath).toLowerCase() !== '.json') {
    const rows = text.split(/\r?\n/).filter((line) => line.trim())
    if (!rows.length) return ''
    return `${rows.map((line) => ['0', ...line.trim().split(/\s+/).slice(1)].join(' ')).join('\n')}\n`
  }
  const converted = labelMeToYolo(JSON.parse(text), 0)
  return converted ? `${converted}\n` : ''
}

/**
 * 审计一个外来文件夹。
 *
 * 支持两种形状，都按「一个作物一个文件夹」处理：
 *   ① <folder>/<作物>/<名>.jpg + 同名标注   —— 整批归档（多个作物）
 *   ② <folder>/<名>.jpg + 同名标注          —— 单作物归档（crop 用文件夹名）
 *
 * 返回 { ok, folder, layout, crops[], blockers[], warnings[], summary }。
 * ok=false 时界面不给归档，只把 blockers 逐条列出来。
 */
export function auditFolder(root, input, options = {}) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('请先选择要归档的文件夹')
  // 允许工作区外的源目录：选择器本来就能浏览任意盘符，这里原来一律拒绝，
  // 于是「选得到、一提交就报只能审计工作区内的文件夹」。
  // 绝对路径/盘符直接用，相对路径相对工作区解析。
  // ⚠️ 放开的是**源**目录；写入目标仍然是 data/labeled_dataset/<作物>/（见归档函数），
  //    而且审计依旧先只读、ok=true 才允许写 —— 这条保护不因为放开源目录而失效。
  const text = input.trim()
  const looksAbsolute = isAbsolute(text) || /^[a-zA-Z]:[\\/]/.test(text)
  const target = looksAbsolute ? resolve(text) : resolve(root, text)
  if (!existsSync(target) || !statSync(target).isDirectory()) throw new Error(`文件夹不存在：${text}`)

  const blockers = []
  const warnings = []

  // 判断是「整批（含作物子目录）」还是「单作物（图片就在这一层）」
  const direct = describeFolder(target)
  const entries = readdirSync(target, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => entry.name)
  const subCrops = entries.filter((name) => (describeFolder(join(target, name))?.pairs.length ?? 0) > 0)
  const layout = direct.pairs.length > 0 ? 'flat' : subCrops.length ? 'nested' : 'empty'

  if (layout === 'empty') throw new Error('这个文件夹里没有「图片 + 同名标注」的样本，也不是包含作物子文件夹的批次')

  const jobs = layout === 'flat'
    ? [{ crop: (options.crop ?? basename(target)).trim(), folder: target, ...direct }]
    : subCrops.map((name) => ({ crop: name, folder: join(target, name), ...describeFolder(join(target, name)) }))

  if (options.crop && layout === 'nested') warnings.push(`已指定作物名 ${options.crop}，但源目录有多个作物子文件夹，按子文件夹名归档`)

  const seenHash = new Map()
  const crops = []
  for (const job of jobs) {
    const cropBlockers = []
    const cropWarnings = []
    const crop = job.crop

    if (!crop || crop.length > MAX_CROP_NAME) cropBlockers.push(`作物名「${crop}」为空或超过 ${MAX_CROP_NAME} 字`)
    else if (!CROP_NAME.test(crop)) cropBlockers.push(`作物名「${crop}」含不允许的字符（只允许中英文、数字、空格与 . _ - ( )）`)
    if (crop === 'test' || crop === 'images' || crop === 'labels') cropBlockers.push(`「${crop}」是保留名，不能当作物文件夹`)

    if (job.orphanImages.length) cropBlockers.push(`${job.orphanImages.length} 张图没有同名标注：${job.orphanImages.slice(0, 3).join('、')}${job.orphanImages.length > 3 ? ' 等' : ''}`)
    if (job.orphanLabels.length) cropWarnings.push(`${job.orphanLabels.length} 个标注没有同名图片（不会复制）：${job.orphanLabels.slice(0, 3).join('、')}`)
    // 同一个 stem 有多种标注 / 多张图：必须说出来，不能让目录顺序决定用哪份。
    if (job.shadowedLabels?.length) {
      const sample = job.shadowedLabels.slice(0, 3).map((item) => `${item.stem}（用 ${item.used}，忽略 ${item.ignored.join('、')}）`)
      cropWarnings.push(`${job.shadowedLabels.length} 个名字下有多份标注，已优先使用 JSON：${sample.join('；')}${job.shadowedLabels.length > 3 ? ' 等' : ''}`)
    }
    if (job.duplicateImages?.length) {
      const sample = job.duplicateImages.slice(0, 3).map((item) => `${item.stem}（用 ${item.used}，忽略 ${item.ignored.join('、')}）`)
      cropWarnings.push(`${job.duplicateImages.length} 个名字下有多张图片，只归档第一张：${sample.join('；')}${job.duplicateImages.length > 3 ? ' 等' : ''}`)
    }

    const labelKinds = new Set()
    const classIds = new Set()
    let empty = 0
    const badFiles = []
    for (const pair of job.pairs) {
      const file = join(job.folder, pair.label)
      let text
      try { text = readFileSync(file, 'utf8') } catch { badFiles.push(`${pair.label}：读取失败`); continue }
      if (extname(pair.label).toLowerCase() === '.json') {
        labelKinds.add('json')
        const report = auditLabelMeJson(text)
        if (report.issues.length) badFiles.push(`${pair.label}：${report.issues.slice(0, 2).join('；')}`)
      } else {
        labelKinds.add('txt')
        const report = auditYoloLabel(text)
        if (report.issues.length) badFiles.push(`${pair.label}：${report.issues.slice(0, 2).join('；')}`)
        if (report.empty) empty += 1
        for (const id of report.classIds) classIds.add(id)
      }
      // 同内容图片去重：同一批里重复的图会让建集时的抽样白跑
      let hash = null
      try { hash = sha256(readFileSync(join(job.folder, pair.image))) } catch { /* 读不到就不判重 */ }
      if (hash) {
        const owner = seenHash.get(hash)
        if (owner) cropWarnings.push(`${pair.image} 与 ${owner} 内容完全相同（会照原样复制，建集时会被去重跳过）`)
        else seenHash.set(hash, `${crop}/${pair.image}`)
      }
    }
    if (badFiles.length) cropBlockers.push(`${badFiles.length} 个标注格式不对：${badFiles.slice(0, 3).join('｜')}${badFiles.length > 3 ? ' 等' : ''}`)
    if (labelKinds.size > 1) cropWarnings.push('同一作物里混了 .json 与 .txt 两种标注格式（都支持，但请确认是有意的）')
    if (classIds.size > 1) cropWarnings.push(`YOLO 标签里出现多个类 ID（${[...classIds].sort((a, b) => a - b).join('、')}），归档时首列统一写成 0`)
    if (empty) cropWarnings.push(`${empty} 个标签是空的（0 行），会按「这张图确认没有目标」处理`)

    // 目标目录里已有什么
    const targetFolder = join(samplesRootOf(root), crop)
    const exists = existsSync(targetFolder)
    let collisions = 0
    if (exists) {
      const existing = new Set(readdirSync(targetFolder, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name))
      for (const pair of job.pairs) {
        if (existing.has(pair.image)) collisions += 1
      }
      if (collisions) cropWarnings.push(`样本里已有 ${collisions} 张同名图片，归档时会跳过它们（不覆盖）`)
    }

    crops.push({
      crop,
      folder: rel(root, job.folder),
      pairs: job.pairs.length,
      images: job.pairs.length,
      labelKinds: [...labelKinds],
      classIds: [...classIds].sort((left, right) => left - right),
      emptyLabels: empty,
      // 同名多份标注 / 多张图的情况也进报告：事后核对「为什么用的不是那份 JSON」
      // 「为什么少了一张图」时有据可查，而不是只能看 warnings 文本。
      shadowedLabels: job.shadowedLabels ?? [],
      duplicateImages: job.duplicateImages ?? [],
      target: rel(root, targetFolder),
      targetExists: exists,
      collisions,
      blockers: cropBlockers,
      warnings: cropWarnings,
    })
    blockers.push(...cropBlockers.map((item) => `${crop}：${item}`))
    warnings.push(...cropWarnings.map((item) => `${crop}：${item}`))
  }

  const totalPairs = crops.reduce((sum, item) => sum + item.pairs, 0)
  if (!totalPairs) blockers.push('没有可归档的「图片 + 标注」配对')

  return {
    ok: blockers.length === 0,
    folder: rel(root, target),
    layout,
    target_root: rel(root, samplesRootOf(root)),
    crops,
    blockers,
    warnings,
    summary: { crops: crops.length, pairs: totalPairs, collisions: crops.reduce((sum, item) => sum + item.collisions, 0) },
  }
}

/**
 * 执行归档：把审计过的作物文件夹复制进 data/labeled_dataset/<作物>/。
 *
 * 规则：
 *   · 目标已存在的同名文件**跳过**（不覆盖），数量记在 skipped 里；
 *   · 图片逐字节复制并校验 sha256；
 *   · 标签首列统一改写成 0（「一个作物文件夹 = 一个类」），几何内容逐行保持原样；
 *   · 只接受审计通过的批次 —— 这里会重新审计一遍，防止界面传了个被改过的路径。
 */
export function archiveFolder(root, request = {}) {
  const report = auditFolder(root, request.path, { crop: request.crop })
  if (!report.ok) {
    const error = new Error(`审计未通过，不能归档：${report.blockers.slice(0, 3).join('；')}`)
    error.report = report
    throw error
  }

  // 只归档用户勾选的作物；空数组视为「全都不要」，明确拒绝而不是默默全写
  const wanted = Array.isArray(request.crops) && request.crops.length ? new Set(request.crops) : null
  const selected = report.crops.filter((item) => !wanted || wanted.has(item.crop))
  if (!selected.length) throw new Error('没有选中任何作物')

  const rootSamples = samplesRootOf(root)
  const written = []
  const skipped = []
  const folders = []
  for (const item of selected) {
    // report 里的 folder 现在可能已是绝对路径（工作区外源目录），
    // resolve(root, 绝对路径) 会正确返回它自己，所以这一行两种形式都对。
    const source = resolve(root, item.folder)
    const targetFolder = join(rootSamples, item.crop)
    mkdirSync(targetFolder, { recursive: true })
    const existing = new Set(readdirSync(targetFolder, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name))
    const job = describeFolder(source)
    if (!job) { skipped.push({ crop: item.crop, name: item.folder, reason: '归档时目录已读不到' }); continue }
    let copied = 0
    for (const pair of job.pairs) {
      if (existing.has(pair.image)) { skipped.push({ crop: item.crop, name: pair.image, reason: '样本里已有同名文件' }); continue }
      const imageTarget = join(targetFolder, pair.image)
      const labelTarget = join(targetFolder, `${pair.stem}.txt`)
      if (existsSync(labelTarget)) { skipped.push({ crop: item.crop, name: `${pair.stem}.txt`, reason: '样本里已有同名标签' }); continue }
      // 标签统一写成**单类 YOLO TXT**（首列 0）：见文件头注释。
      //
      // 这里以前对 LabelMe JSON 走「原样保留」，把 JSON 正文直接写进 `<stem>.txt`，
      // 结果是一个扩展名说谎的文件：归档显示成功，下一段 datasetBuilder 按 `.txt` 当
      // YOLO 解析，第一行就是 `{`，`Number('{')` 是 NaN，报「TXT 首列不是合法的类别编号」。
      // 归档池的契约是「图片 + 同名 YOLO TXT」，JSON 只是**输入格式**，必须先转换。
      let labelText
      try {
        labelText = yoloTextOf(join(source, pair.label), item.crop)
      } catch (error) {
        // 转换失败就整张跳过：不能留下「图片进去了、标签写坏」的半成品。
        // 图片还没复制，所以这里 continue 是干净的。
        skipped.push({ crop: item.crop, name: pair.image, reason: `标注无法转换：${error.message}` })
        continue
      }
      copyFileSync(join(source, pair.image), imageTarget)
      if (sha256(readFileSync(join(source, pair.image))) !== sha256(readFileSync(imageTarget))) {
        throw new Error(`图片复制校验失败：${item.crop}/${pair.image}`)
      }
      writeFileSync(labelTarget, labelText, 'utf8')
      written.push({ crop: item.crop, image: rel(root, imageTarget), label: rel(root, labelTarget) })
      copied += 1
    }
    folders.push({ crop: item.crop, copied, target: rel(root, targetFolder) })
  }

  // 记账：以后查「这批是什么时候、从哪来、归档了哪几类」有据可依。
  // 只追加不覆盖 —— 上次的归档记录也是历史，不能被这次抹掉。
  const manifestPath = join(rootSamples, '.archive-manifest.json')
  let history = []
  try {
    const stored = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (Array.isArray(stored?.runs)) history = stored.runs
  } catch { history = [] }
  history.push({
    archivedAt: new Date().toISOString(),
    source: report.folder,
    layout: report.layout,
    folders,
    skipped: skipped.length,
  })
  writeFileSync(manifestPath, JSON.stringify({ schema: 'labeled_dataset_archive_v1', runs: history.slice(-50) }, null, 2), 'utf8')

  return {
    ok: true,
    archived: written.length,
    skipped,
    folders,
    manifest: rel(root, manifestPath),
  }
}

/** 供界面用的轻量清单：样本里现有哪些作物（只数文件，不列图片名）。 */
export function listSamples(root) {
  const folder = samplesRootOf(root)
  if (!existsSync(folder) || !statSync(folder).isDirectory()) return { root: rel(root, folder), crops: [] }
  const crops = []
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const cropFolder = join(folder, entry.name)
    let names = []
    try { names = readdirSync(cropFolder, { withFileTypes: true }).filter((item) => item.isFile()).map((item) => item.name) }
    catch { continue }
    const images = names.filter((name) => IMAGE.test(name)).length
    if (!images) continue
    const stems = new Set(names.filter((name) => IMAGE.test(name)).map((name) => basename(name, extname(name))))
    const annotated = names.filter((name) => LABEL.test(name)).map((name) => basename(name, extname(name)))
    crops.push({
      name: entry.name,
      images,
      annotated: annotated.filter((stem) => stems.has(stem)).length,
      labelKinds: [...new Set(names.filter((name) => LABEL.test(name)).map((name) => extname(name).slice(1).toLowerCase()))],
    })
  }
  // 与导航/侧栏一致的顺序：先四类，其余按名字
  const ORDER = ['GL', 'FQ', 'HL', 'HG']
  crops.sort((left, right) => {
    const a = ORDER.indexOf(left.name)
    const b = ORDER.indexOf(right.name)
    return (a < 0 ? 99 : a) - (b < 0 ? 99 : b) || left.name.localeCompare(right.name, 'zh-CN', { numeric: true })
  })
  return { root: rel(root, folder), crops }
}
