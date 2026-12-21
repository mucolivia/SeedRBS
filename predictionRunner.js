import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { labelMeToYolo, yoloToLabelMe } from './src/datasetTools.js'
import { DEFAULT_PYTHON } from './serverConfig.js'

/**
 * 8 位短哈希：给文件名做稳定后缀用（分级图的性状组合）。
 *
 * 用途：让「哪些性状」参与编码进文件名。只用个数（`multi-4`）会让
 * 不同的 4 性状组合撞到同一个文件名、互相覆盖。
 */
function shortHash(text) {
  let hash = 0
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) | 0
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

const imagePattern = /\.(jpe?g|png|webp|bmp)$/i

/**
 * 两组 LabelMe shapes 是否「内容相同」—— 用来判断用户到底动没动过手。
 *
 * 只比真正影响测量的部分：类名 + 多边形顶点（保留 3 位小数，与写盘精度一致）。
 * 不比 version / imagePath / flags 这类元信息：LabelMe 每次保存都会改写它们，
 * 拿它们做判据会把「只是打开又保存了一下」误判成人工确认。
 */
function sameShapes(left, right) {
  const normalize = (shapes) => (Array.isArray(shapes) ? shapes : [])
    .map((shape) => ({
      label: String(shape?.label ?? '').trim(),
      points: (Array.isArray(shape?.points) ? shape.points : [])
        .map((point) => (Array.isArray(point) ? point.slice(0, 2).map((value) => Number(value).toFixed(3)).join(',') : '')),
    }))
    .filter((shape) => shape.points.length)
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right))
}

// 从 checkpoint 的 args.yaml → data yaml 里读出 nc（类别数）。
// 训练目录里存了当次数据集 yaml 的路径，yaml 里有 nc；路径不可达时返回 null，界面显示 —。
const ncCache = new Map()
function yamlScalar(text, key) {
  const match = new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm').exec(text)
  return match ? match[1].trim().replace(/^['"]|['"]$/g, '') : null
}
function classCountOf(root, checkpointPath) {
  if (!checkpointPath) return null
  if (ncCache.has(checkpointPath)) return ncCache.get(checkpointPath)
  let value = null
  try {
    const runDir = dirname(dirname(resolve(root, checkpointPath)))
    const argsFile = join(runDir, 'args.yaml')
    if (existsSync(argsFile)) {
      const dataPath = yamlScalar(readFileSync(argsFile, 'utf8'), 'data')
      if (dataPath) {
        const dataFile = isAbsolute(dataPath) ? dataPath : resolve(root, dataPath)
        if (existsSync(dataFile)) {
          const nc = yamlScalar(readFileSync(dataFile, 'utf8'), 'nc')
          if (nc != null && Number.isFinite(Number(nc))) value = Number(nc)
        }
      }
    }
  } catch { value = null }
  ncCache.set(checkpointPath, value)
  return value
}

export function createPredictionRunner(root, catalog, evidence, options = {}) {
  const python = options.python || process.env.YOLO_PREDICT_PYTHON || DEFAULT_PYTHON
  const start = options.spawn || spawn
  // 清单可能是数组，也可能是函数。传函数时每次读都重建 —— 训练页把过程目录里的阶段
  // 归档进模型库之后，预测页不用重启就能选到它。
  const catalogSource = typeof catalog === 'function' ? catalog : () => catalog
  let models = []
  function refreshModels() {
    // 只有分割器才能做预测：MobileSAM 后端、选图结构 CNN、EverSeedNet 分类权重都标了
    // isSegmenter=false，不能混进这个列表里冒充可推理的分割模型。
    models = catalogSource().filter((model) => model.isSegmenter !== false).map((model) => {
      const paths = model.checkpoint ? [model.checkpoint] : (evidence[model.algorithm]?.runs ?? []).flatMap((run) => run.stages.map((stage) => stage.checkpoint)).filter(Boolean)
      // nc 优先用条目里的真实输出类数（paperModels 按组定义，实测与 YOLO() 读到的 nc 一致）。
      // 注意不能用 classes.length：那是「该阶段已见类」，A4 第2阶段已见 2 类但权重实际 nc=19。
      const catalogNc = typeof model.nc === 'number' ? model.nc : null
      // id 用路径派生而不是随机 UUID：清单会被重建（归档后），随机 id 会让页面手里的
      // 选择在重建后对不上号，报一句「请选择当前模型的已登记权重」—— 那是假故障。
      const checkpoints = [...new Set(paths)].filter((path) => existsSync(resolve(root, path))).map((path) => ({ id: path, path, label: path.match(/\/(GL|FQ|HL|HG)\/seed_(\d+)/)?.slice(1).join(' · ') || basename(dirname(dirname(path))), nc: catalogNc ?? classCountOf(root, path) }))
      return { id: model.code?.startsWith('EXP1|') ? model.code : model.id, name: model.name, imageSize: model.resolution || model.params?.imageSize || 1280, checkpoints, nc: catalogNc ?? checkpoints.find((entry) => entry.nc != null)?.nc ?? null, note: model.id === 'f2c' ? '此处运行共享 HG 分割权重并描绘掩膜轮廓；未执行 F2c 专用的 ROI384 与引导滤波边界精修。' : '' }
    })
  }
  refreshModels()
  const galleries = new Map()
  let job = null
  let measureJob = null

  function owned() {
    if (job?.state !== 'done') throw new Error('请先完成预测')
    const output = job.output
    for (const name of ['manifest.json', 'YOLO预测结果', '描边结果', '测量结果']) {
      const path = join(output, name)
      if (!existsSync(path) || realpathSync(path) !== path) throw new Error('预测结果结构无效')
    }
    return output
  }

  function rawResults() {
    if (job?.state !== 'done') return { files: [], archived: false }
    const folder = join(owned(), 'YOLO预测结果')
    return { files: readdirSync(folder).filter((name) => name.toLowerCase().endsWith('.txt') && lstatSync(join(folder, name)).isFile()).sort(), archived: existsSync(join(folder, 'txt')) }
  }

  function prepareRaw() {
    const output = owned()
    const folder = join(output, 'YOLO预测结果')
    const files = rawResults().files
    if (!files.length) throw new Error('没有可转换的原始 TXT')
    const manifest = JSON.parse(readFileSync(join(output, 'manifest.json'), 'utf8'))
    const records = Object.entries(manifest.images).map(([name, size]) => {
      if (basename(name) !== name || !imagePattern.test(name)) throw new Error('清单包含无效图片名')
      const stem = name.slice(0, -extname(name).length)
      const txt = `${stem}.txt`
      if (!files.includes(txt) || !lstatSync(join(folder, txt)).isFile()) throw new Error(`缺少原始 TXT：${txt}`)
      const image = join(job.source, name)
      if (!existsSync(image) || !statSync(image).isFile() || dirname(realpathSync(image)) !== job.source) throw new Error(`原图不存在：${name}`)
      const json = yoloToLabelMe(readFileSync(join(folder, txt), 'utf8'), { imageWidth: size.width, imageHeight: size.height, imagePath: name, names: manifest.names })
      if (existsSync(join(folder, name)) || existsSync(join(folder, `${stem}.json`))) throw new Error(`目标已存在：${stem}`)
      return { name, stem, txt, image, json }
    })
    if (files.length !== records.length || existsSync(join(folder, 'txt'))) throw new Error('原始结果已修改或归档，不能重复转换')
    return { folder, records }
  }

  function viewRaw() {
    const { folder, records } = prepareRaw()
    const backup = join(folder, 'txt')
    mkdirSync(backup)
    const copied = []
    const written = []
    const moved = []
    try {
      for (const record of records) {
        copyFileSync(record.image, join(folder, record.name)); copied.push(record.name)
        writeFileSync(join(folder, `${record.stem}.json`), JSON.stringify(record.json, null, 2), { flag: 'wx' }); written.push(`${record.stem}.json`)
        renameSync(join(folder, record.txt), join(backup, record.txt)); moved.push(record.txt)
      }
    } catch (error) {
      for (const name of moved) renameSync(join(backup, name), join(folder, name))
      for (const name of written) unlinkSync(join(folder, name))
      for (const name of copied) unlinkSync(join(folder, name))
      rmSync(backup, { recursive: true, force: true })
      throw error
    }
    return { folder, count: records.length }
  }

  function deleteRaw() {
    const { folder, records } = prepareRaw()
    for (const record of records) unlinkSync(join(folder, record.txt))
    return { count: records.length }
  }

  function labelmeSource() {
    const output = owned()
    if (!existsSync(join(output, 'YOLO预测结果', 'txt'))) throw new Error('请先查看原始结果，生成 Labelme 文件')
    return relative(root, join(output, 'YOLO预测结果')).split('\\').join('/')
  }

  function labelmeFolder() {
    const output = owned()
    const folder = join(output, 'YOLO预测结果')
    if (!existsSync(join(folder, 'txt'))) throw new Error('请先查看原始结果，生成 Labelme 文件')
    return folder
  }

  /**
   * 读回输出目录里的参数快照（`params.json`）。读不到就返回 null，不猜。
   * 注意：拿不到「输出目录」时不要传 output 目录以外的路径进来。
   */
  function readParams(output) {
    try {
      const file = join(output, 'params.json')
      if (!existsSync(file)) return null
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch { return null }
  }

  // 测量产物：phenotypes.csv 是严格对齐 GWAS 表型表的宽表（FID/IID + 逐样本性状列），
  // features.csv 是逐实例明细。
  //
  // 以前只有一个 `measurementCsv()`，路由叫 features.csv 却返回宽表 ——
  // 名字与实际内容不符，很容易让人以为下到的是逐实例明细（已踩过）。
  // 现在两个名字各指各的东西。
  // 归档测量结果：data/measurements/<id>/ 里放的就是一次测量跑完后的全部产物
  // （features.csv、features.json、phenotypes.csv、分级图/、预览图/）。
  //
  // 为什么需要读归档：measureJob 只活在内存里，vite 一重启（改配置就会重启）就没了，
  // 于是「分级」这种纯读 CSV 的功能跟着一起消失 —— 明明文件都在硬盘上。
  // 读归档让分级变成常设能力，也方便直接拿一份历史结果核对图。
  const measurementsRoot = () => join(root, 'data', 'measurements')

  /**
   * 把归档标识解析成真实目录。
   *
   * 只接受单段标识（不含分隔符、不是 . / ..），再比一次 realpath 前缀，
   * 这样 `archive=../../config` 之类的输入走不出去。
   */
  function archiveFolderOf(archive) {
    const id = String(archive ?? '').trim()
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(id) || id === '.' || id === '..') throw new Error(`归档标识无效：${id || '(空)'}`)
    const base = measurementsRoot()
    const folder = join(base, id)
    if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`找不到归档测量结果：${id}`)
    const real = realpathSync(folder)
    if (!real.startsWith(`${realpathSync(base)}${sep}`)) throw new Error(`归档路径越界：${id}`)
    return real
  }

  /**
   * 本次会话的测量结果目录，或者某份归档。
   *
   * `archive` 为空 = 用本次测量的结果（旧行为，未跑测量时仍然报错）。
   */
  function resolveMeasurementFolder(archive) {
    if (typeof archive === 'string' && archive.trim()) {
      const wanted = archive.trim()
      // 先认「当前这次测量」的任务 id。页面在 live 状态下带的就是它 ——
      // 不先认的话，第二次测量跑完后 measureJob 已经换成 B，
      // 而页面还显示着 A，下载会静默给到 B 的文件。
      if (measureJob?.state === 'done' && measureJob.id === wanted) return join(owned(), '测量结果')
      // 不是当前这次，就去归档目录找同名 id。找不到直接报错 ——
      // 绝不退回「最近一次测量」，那正是「页面看 A、下到 B」的来源。
      return archiveFolderOf(wanted)
    }
    // 没带 id：只有一种情况可以接受，就是确实只有一次测量且还没被替换。
    // 先判测量再调 owned()：没有测量时「请先完成预测」会误导，真缺的是测量结果
    if (measureJob?.state !== 'done') throw new Error('测量尚未完成')
    return join(owned(), '测量结果')
  }

  /** 列出所有可读的归档测量结果，新的在前（默认展示最近一份）。 */
  function listMeasurements() {
    const base = measurementsRoot()
    if (!existsSync(base)) return []
    const entries = []
    for (const item of readdirSync(base, { withFileTypes: true })) {
      if (!item.isDirectory()) continue
      const folder = join(base, item.name)
      // 没有 features.json 就不是一次完整测量（可能只有预览图），列出来也点不动
      if (!existsSync(join(folder, 'features.json'))) continue
      const entry = {
        id: item.name, folder, images: null, instances: null, createdAt: null,
        // 产生这份结果的模型（manifest 里记的）。导入型归档没有这一项，保持 null ——
        // 有了它前端才能如实标注「这份数据不是当前选中模型跑的」。
        model: null,
        // 这份 features.csv 有没有毫米列。没有就是当年没做比例尺定标，
        // 前端据此决定「自动挂哪一份」——优先挂有 mm 的，而不是只按时间最新。
        hasMm: false,
      }
      try {
        const report = JSON.parse(readFileSync(join(folder, 'features.json'), 'utf8'))
        entry.images = report.images ?? null
        entry.instances = report.instances ?? null
      } catch { /* 文件坏了也照样列出来，至少能选中看报错 */ }
      try {
        const manifest = JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8'))
        entry.createdAt = manifest.createdAt ?? null
        const model = manifest.model ?? manifest.params?.model
        if (typeof model === 'string' && model.trim()) entry.model = model.trim()
      } catch { /* 老结果可能没有清单 */ }
      try {
        // 只读表头一行，判断有没有 *_mm 列；读不到就当没有
        const header = readFileSync(join(folder, 'features.csv'), 'utf8').split(/\r?\n/, 1)[0] ?? ''
        entry.hasMm = /(^|,)\s*(px_per_mm|equivalent_diameter_mm)\s*(,|$)/.test(header)
      } catch { /* 没有 features.csv 就不是完整测量，但上面已按 features.json 放行 */ }
      if (!entry.createdAt) {
        try { entry.createdAt = statSync(folder).mtime.toISOString() } catch { /* 取不到就留 null */ }
      }
      entries.push(entry)
    }
    return entries.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) || a.id.localeCompare(b.id))
  }

  /**
   * 读一份归档的测量报告，形状与 `measurement()` 一致（`{ id, state:'done', report }`）。
   *
   * 故意保持同一个形状：前端不必区分「刚跑完的」和「硬盘上旧的」，
   * 分级、比例、命中实例那一整块逻辑一行都不用改。
   */
  function archivedMeasurement(archive) {
    const folder = archiveFolderOf(archive)
    const file = join(folder, 'features.json')
    if (!existsSync(file)) throw new Error(`归档里没有 features.json：${archive}`)
    return { id: String(archive).trim(), state: 'done', archived: true, report: JSON.parse(readFileSync(file, 'utf8')) }
  }

  function measurementFile(name, archive) {
    const folder = resolveMeasurementFolder(archive)
    const file = join(folder, name)
    // 只允许读该结果目录里的文件（realpath 比较，符号链接也绕不过去）
    if (!existsSync(file) || !realpathSync(file).startsWith(`${realpathSync(folder)}${sep}`)) throw new Error(`${name} 尚未生成`)
    return file
  }
  // 宽表（喂 GWAS 的那张）。`archive` 传入时读归档，否则读本次测量。
  const measurementCsv = (archive) => measurementFile('phenotypes.csv', archive)
  // 逐实例明细
  const measurementFeatures = (archive) => measurementFile('features.csv', archive)


  /**
   * 按用户手选的区间画一张学术风格的分级图（分布 + 比例两个面板）。
   *
   * 为什么放到后端：画图需要 matplotlib，浏览器里没有；而且图要能落地成 PNG
   * 直接贴进论文/报告。比例数字界面自己已经算好了（src/phenotypeGrade.js），
   * 这里只负责「同一份 features.csv + 同一组区间」出一张能引用的图，
   * 所以两边不会互相矛盾 —— 脚本内部也重算了一遍计数并写进图脚注。
   *
   * 分级图落在 测量结果/分级图/ 下，复用 gallery 的令牌取图，
   * 不额外开一条任意路径读取的通道。
   *
   * `request.archive` 指定时改读归档（data/measurements/<id>），图也落在归档自己的
   * 分级图/ 目录里 —— 这样重启后想复现某张旧图，不用重跑预测和测量。
   */
  async function gradeChart(request = {}) {
    const folder = resolveMeasurementFolder(request.archive)
    const features = join(folder, 'features.csv')
    if (!existsSync(features)) throw new Error('该测量结果没有 features.csv，无法分级')

    const metric = typeof request.metric === 'string' ? request.metric.trim() : ''
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(metric)) throw new Error(`指标名无效：${metric || '(空)'}`)
    // 指标必须是 CSV 里真实存在的一列，否则 matplotlib 会画出空图而不是报错
    const header = readFileSync(features, 'utf8').split(/\r?\n/, 1)[0].split(',')
    if (!header.includes(metric)) throw new Error(`该次测量结果没有指标：${metric}`)

    // 多性状模式：同一张图里每个性状一条曲线。主指标（上面的 metric）仍然决定
    // 区间边界与页脚统计；其余性状只作为对照曲线。
    const requestedMetrics = Array.isArray(request.metrics)
      ? request.metrics.map((name) => (typeof name === 'string' ? name.trim() : '')).filter(Boolean)
      : []
    const metrics = [...new Set(requestedMetrics)]
    if (metrics.length > 12) throw new Error('一张图最多 12 个性状，再多颜色就分不清了')
    for (const name of metrics) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)) throw new Error(`性状名无效：${name}`)
      if (!header.includes(name)) throw new Error(`该次测量结果没有指标：${name}`)
    }
    // 归一化只在多性状时才有意义（单性状没有可比对象）。这里先收一道，
    // 免得返回体写着 normalize:true 而脚本按原始单位出图 —— 那会让人以为
    // 横轴是 0–1，实际是毫米。脚本里 effective_normalize() 是同一套判据。
    const normalize = request.normalize === true && metrics.length > 1

    const edge = (value, name) => {
      if (value === null || value === undefined || value === '') return null
      const number = Number(value)
      if (!Number.isFinite(number)) throw new Error(`${name} 必须是数字`)
      return number
    }
    const lower = edge(request.min, '下限')
    const upper = edge(request.max, '上限')
    if (lower === null && upper === null) throw new Error('请至少给出一侧边界')
    if (lower !== null && upper !== null && lower > upper) throw new Error('下限不能大于上限')

    if (!isAbsolute(python) || !existsSync(python)) throw new Error('绘图 Python 解释器不存在')
    const script = resolve(import.meta.dirname, 'plot_phenotype_grade.py')
    if (!existsSync(script)) throw new Error('绘图脚本缺失：plot_phenotype_grade.py')

    // 图落在「这份结果的」分级图/ 里。归档模式下就是归档自己的目录，
    // 于是旧图的文件名和内容一起留下来，日后能原样复现。
    const outDir = join(folder, '分级图')
    mkdirSync(outDir, { recursive: true })
    const stamp = (value) => (value === null ? 'none' : String(value).replace(/[^0-9a-zA-Z.-]/g, '_'))
    // 文件名必须把「这批图到底画了哪些性状」完整编码进去，**包括主指标**。
    //
    // 以前多性状时写的是 `multi-4`（只有个数），主指标只在单性状分支里出现 ——
    // 于是 `metric=x, metrics=[x,a,b,c]` 与 `metric=y, metrics=[y,a,b,c]` 都落到
    // 同一个 `grade-multi-4-…png`，后画的把先画的覆盖掉，而接口返回的 URL 看起来
    // 还是同一个；用户以为两次画的是同一份，其实只剩一张。
    // 现在多性状也用「主指标 + 全部性状组合」的哈希，任何组合变更都会换文件名。
    const encoding = metrics.length > 1
      ? `multi${normalize ? '-norm' : ''}-${metrics.length}-${shortHash([metric, ...[...metrics].sort()].join('|'))}`
      : metric
    // 再叠一层**数据指纹**：同一个预测目录里重跑测量时，`测量结果/features.csv` 会被
    // 新的覆盖，而参数（性状组合 + 区间）可能完全一样 —— 于是新图写到同名文件上，
    // 把上一次的图**内容**换掉。URL 里虽然带 `?v=mtime` 能躲开浏览器缓存，
    // 但「旧图」本身没了，事后想复现「上一次测量的分级图」就找不回来。
    // 用 features.csv 的 size+mtime 做指纹（便宜、足够区分两次测量）：
    // 数据变了文件名就变，旧图原样留着。
    let dataTag = ''
    try {
      const info = statSync(features)
      dataTag = `-d${shortHash(`${info.size}|${Math.round(info.mtimeMs)}`).slice(0, 6)}`
    } catch { dataTag = '' }
    const suffix = `${encoding}${dataTag}`
    const name = `grade-${suffix}-${stamp(lower)}-${stamp(upper)}.png`
    const target = join(outDir, name)

    const args = ['-u', script, '--features', features, '--metric', metric, '--output', target]
    if (lower !== null) args.push('--min', String(lower))
    if (upper !== null) args.push('--max', String(upper))
    if (metrics.length > 1) args.push('--metrics', metrics.join(','))
    if (normalize) args.push('--normalize')
    // 交互预览要的数据和 PNG 用同一次绘图产生：分箱、平滑、坐标都出自同一段代码，
    // 否则预览和导出图会悄悄画成两个形状。
    const payloadPath = join(outDir, `${name.replace(/\.png$/, '')}.json`)
    args.push('--json-out', payloadPath)

    const child = start(python, args, {
      cwd: root,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    let stderr = ''
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000) })
    await new Promise((resolveWait, rejectWait) => {
      child.once('error', rejectWait)
      child.once('close', (code) => {
        if (code !== 0) {
          // matplotlib 缺失是换机最常见的失败，单独说清楚该怎么修。
          const hint = /matplotlib/i.test(stderr) ? '（当前测量用的 Python 未安装 matplotlib）' : ''
          rejectWait(new Error(`绘图失败${hint}：${stderr || `退出码 ${code}`}`))
          return
        }
        resolveWait()
      })
    })
    if (!existsSync(target)) throw new Error('绘图脚本没有产出图片')

    // 走 gallery 令牌，图只能通过 /api/prediction/image/<token>/<name> 取
    const served = gallery(outDir)
    const entry = served.images.find((item) => item.name === name)
    let preview = null
    try {
      if (existsSync(payloadPath)) preview = JSON.parse(readFileSync(payloadPath, 'utf8'))
    } catch { preview = null }
    return {
      folder: outDir, name, src: entry?.src ?? null,
      archive: typeof request.archive === 'string' && request.archive.trim() ? request.archive.trim() : null,
      metric, metrics: metrics.length > 1 ? metrics : [metric],
      normalize, min: lower, max: upper,
      preview,
    }
  }

  /**
   * 测量进度：之前只有 `{id, state:'running'}`，页面上只能写「正在测量」，
   * 判断进度只能自己去数目录里的文件。这里按「描边预览张数 / 总张数」算。
   * 数不到（预览没生成）就退回 0，不编造。
   */
  function measureProgress() {
    if (!measureJob || measureJob.state !== 'running') return null
    try {
      const folder = join(owned(), '测量结果')
      if (!existsSync(folder)) return { done: 0, total: job?.total ?? null }
      const done = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile() && imagePattern.test(entry.name)).length
      return { done, total: job?.total ?? null }
    } catch { return { done: 0, total: job?.total ?? null } }
  }

  /**
   * 「人工确认过的轮廓」——必须真的是**人改过**的那些。
   *
   * 论文 §4.7：研究人员检查预测的类别与轮廓，必要时改正，**再**测量。
   * 也就是说量的是确认后的掩膜。而 `measure_prediction.py` 只认 YOLO TXT。
   *
   * ⚠ 这里踩过一个坑，是两个独立的错误叠加：
   *
   *  ① 「有 JSON 就当人工确认」是错的。只点了「查看原始结果」（`raw/view`）时，
   *     系统会把**原始预测**转成 JSON 铺在那里等用户去改 —— 那时候文件存在，
   *     但一个字都没动过。把这种 JSON 当成「确认后的轮廓」，等于凭空把
   *     `labelSource` 写成 corrected，事后根本分不清量的是谁。
   *
   *     判定办法：拿 `txt/` 备份里的**原始 TXT** 重新生成一份 JSON，再与主目录
   *     那份逐 shape 比内容。一致 = 没改过；不一致 = 真的动过手。
   *     不需要额外的基线文件，对已有的旧产物同样有效。
   *
   *  ② 校正目录**必须清空重建**。以前只覆盖当前存在的 JSON，于是
   *     「先测一次 → 删掉一张 JSON → 再测」会读到上一轮留下的旧 TXT，
   *     那张图用的是已经不存在的标注，而覆盖检查还照样通过（因为旧文件在）。
   *
   * 返回 `null` 表示完全没有 JSON（用户没进 LabelMe 环节）→ 调用方用原始 TXT。
   */
  function correctedLabels(output) {
    const folder = join(output, 'YOLO预测结果')
    const jsons = readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.json$/i.test(entry.name))
      .map((entry) => entry.name)
      .sort()
    if (!jsons.length) return null

    const manifestFile = join(output, 'manifest.json')
    if (!existsSync(manifestFile)) throw new Error('缺少 manifest.json，无法核对 LabelMe 标注与本次预测的对应关系')
    let manifest
    try { manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) } catch (error) { throw new Error(`manifest.json 读不了：${error.message}`) }

    // JSON 的 shape.label 是**类名**，要反查回类 ID：features.csv 的 class_id 靠它。
    const idOfName = new Map()
    for (const [id, name] of Object.entries(manifest.names ?? {})) {
      if (typeof name === 'string' && name.trim()) idOfName.set(name.trim(), Number(id))
    }
    const rawDir = join(folder, 'txt')
    const sizes = manifest.images ?? {}

    // 目标目录清空重建 —— 不清的话，被删掉 JSON 的图会沿用上一轮的旧 TXT。
    const target = join(output, '测量结果', '校正标签')
    rmSync(target, { recursive: true, force: true })
    mkdirSync(target, { recursive: true })

    const changed = []
    const untouched = []
    const problems = []

    for (const name of jsons) {
      const stem = name.slice(0, -extname(name).length)
      const imageName = Object.keys(sizes).find((key) => key.slice(0, -extname(key).length) === stem) ?? ''
      try {
        const current = JSON.parse(readFileSync(join(folder, name), 'utf8'))
        if (!Array.isArray(current?.shapes)) throw new Error('缺少 shapes 数组')

        // 与「原始预测对应的 JSON」比内容。txt/ 里那份是 viewRaw 挪进去的原文。
        const rawTxt = join(rawDir, `${stem}.txt`)
        let untouchedHere = false
        if (existsSync(rawTxt) && imageName) {
          const original = yoloToLabelMe(readFileSync(rawTxt, 'utf8'), {
            imageWidth: sizes[imageName].width,
            imageHeight: sizes[imageName].height,
            imagePath: imageName,
            names: manifest.names,
          })
          untouchedHere = sameShapes(original.shapes, current.shapes)
        }

        if (untouchedHere) {
          // 没改过：直接沿用原始 TXT，保持 labelSource=raw 的语义
          copyFileSync(rawTxt, join(target, `${stem}.txt`))
          untouched.push(stem)
          continue
        }

        // 真的改过：按类名反查 ID 后写成 YOLO TXT
        const lines = current.shapes.map((shape) => {
          const label = String(shape?.label ?? '').trim()
          const classId = idOfName.get(label)
          if (classId === undefined) throw new Error(`类名「${label || '空'}」不在本次预测的类别表里`)
          return labelMeToYolo({ ...current, shapes: [shape] }, classId)
        }).filter(Boolean)
        writeFileSync(join(target, `${stem}.txt`), lines.length ? `${lines.join('\n')}\n` : '', 'utf8')
        changed.push(stem)
      } catch (error) {
        problems.push(`${name}：${error.message}`)
      }
    }

    if (problems.length) {
      throw new Error(`不能用人眼确认的轮廓测量 —— ${problems.length} 个标注转不回 YOLO：${problems.slice(0, 3).join('；')}`)
    }

    // 覆盖检查：清单里每张图都要有素材。被删掉 JSON 的图从 txt/ 补，
    // 补不到就说明原始结果也不在了，必须挡住（否则那张图零实例，静默少算）。
    const covered = new Set([...changed, ...untouched])
    const missing = []
    for (const imageName of Object.keys(sizes)) {
      const stem = imageName.slice(0, -extname(imageName).length)
      if (covered.has(stem)) continue
      const rawTxt = join(rawDir, `${stem}.txt`)
      if (existsSync(rawTxt)) {
        copyFileSync(rawTxt, join(target, `${stem}.txt`))
        untouched.push(stem)
      } else {
        missing.push(imageName)
      }
    }
    if (missing.length) {
      throw new Error(`校正标签不完整：${missing.length} 张图既没有 LabelMe 标注，也找不到原始预测 TXT（${missing.slice(0, 3).join('、')}）。`)
    }

    // 一张都没改过 → 等价于 raw，不要谎报成 corrected。
    // 同时把刚建的空目录收掉：留一个空「校正标签」会让人以为这批用过人工确认。
    if (!changed.length) {
      rmSync(target, { recursive: true, force: true })
      return null
    }
    return { folder: target, count: changed.length, untouched: untouched.length }
  }

  function measure() {
    const output = owned()
    if (measureJob?.state === 'running') throw new Error('测量正在运行')
    const labels = join(output, 'YOLO预测结果')
    // 有 LabelMe 修正就用修正后的轮廓；没有才读模型原始预测。
    const corrected = correctedLabels(output)
    const input = corrected
      ? corrected.folder
      : (existsSync(join(labels, 'txt')) ? join(labels, 'txt') : labels)
    // 'partial'：只有部分图被人工改过，其余仍是原始预测。必须区分出来 ——
    // 说成 'corrected' 会让人以为整批都确认过了。
    const labelSource = !corrected
      ? 'raw'
      : (corrected.count > 0 && corrected.untouched > 0 ? 'partial' : 'corrected')
    const args = ['-u', resolve(import.meta.dirname, 'measure_prediction.py'), '--source', job.source, '--labels', input, '--output', join(output, '测量结果'), '--manifest', join(output, 'manifest.json'), '--labels-source', corrected ? 'corrected' : 'raw']
    const id = randomUUID()
    const child = start(python, args, { cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } })
    // 记下产生本次测量的模型：前端要靠它判断「这次测量是不是当前选中模型跑的」。
    // 不记的话，A3 测完切到 A4，A4 会无名地把 A3 的测量当成自己的结果。
    const modelOfJob = job?.model ?? null
    measureJob = { id, state: 'running', model: modelOfJob, labelSource, labelCount: corrected?.count ?? (job?.total ?? null) }
    let stderr = ''
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000) })
    child.once('error', (error) => { if (measureJob?.id === id) measureJob = { id, state: 'error', model: modelOfJob, labelSource, error: error.message } })
    child.once('close', (code) => {
      if (measureJob?.id !== id || measureJob.state !== 'running') return
      const folder = join(output, '测量结果')
      const ok = code === 0 && existsSync(join(folder, 'features.json'))
      if (ok) {
        // 测量阶段也必须留一份 manifest：技能文档一直写「测量结果/manifest.json（来源与参数）」，
        // 而实际只有预测根目录那份、里面没有参数字段。现在按文档写的落一份，
        // 内容含来源、模型、参数、张数与生成时间，事后可追溯。
        try {
          writeFileSync(join(folder, 'manifest.json'), `${JSON.stringify({
            stage: 'measure',
            id,
            source: job?.source ?? null,
            model: job?.model ?? null,
            checkpoint: job?.checkpoint ?? null,
            params: readParams(output),
            images: job?.total ?? null,
            // 量的是哪份轮廓：这是论文 §4.7 的口径，必须可追溯 ——
            // 「确认后的掩膜」与「模型原始预测」量出来的数不一样。
            // 只有**真的改过**的图才算 corrected；只点了「查看原始结果」不算。
            labels: {
              sourceKey: labelSource,
              source: labelSource === 'corrected'
                ? 'LabelMe 人工确认后的轮廓（JSON 转 YOLO）'
                : labelSource === 'partial'
                  ? '部分图经人工确认，其余用模型原始预测'
                  : '模型原始预测 TXT（未经过人工修正）',
              folder: relative(root, input).split(sep).join('/'),
              count: corrected?.count ?? (job?.total ?? null),
              correctedImages: corrected?.count ?? 0,
              untouchedImages: corrected?.untouched ?? 0,
            },
            createdAt: new Date().toISOString(),
            outputs: ['phenotypes.csv（宽表，喂 GWAS）', 'features.csv（逐实例明细）', 'features.json（汇总）'],
          }, null, 2)}\n`, 'utf8')
        } catch { /* 清单写不了不影响测量结果本身 */ }
      }
      measureJob = ok
        ? { id, state: 'done', model: modelOfJob, labelSource, report: JSON.parse(readFileSync(join(folder, 'features.json'), 'utf8')) }
        : { id, state: 'error', model: modelOfJob, labelSource, error: stderr || `测量退出码 ${code}` }
    })
    return { ...measureJob }
  }

  function directory(input = root) {
    if (typeof input !== 'string' || !input.trim()) throw new Error('请输入文件夹路径')
    const folder = resolve(root, input)
    if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error('文件夹不存在')
    return realpathSync(folder)
  }

  function browse(input) {
    const path = directory(input || root)
    return { path, parent: dirname(path), folders: readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()).map((entry) => ({ name: entry.name, path: join(path, entry.name) })).sort((first, second) => first.name.localeCompare(second.name, 'zh-CN')) }
  }

  function gallery(input) {
    const selected = directory(input)
    const folder = existsSync(join(selected, '描边结果')) && statSync(join(selected, '描边结果')).isDirectory() ? directory(join(selected, '描边结果')) : selected
    let token = [...galleries].find(([, value]) => value === folder)?.[0]
    if (!token) { token = randomUUID(); galleries.set(token, folder) }
    const images = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile() && imagePattern.test(entry.name)).map((entry) => ({ name: entry.name, src: `/api/prediction/image/${token}/${encodeURIComponent(entry.name)}?v=${statSync(join(folder, entry.name)).mtimeMs}` })).sort((first, second) => first.name.localeCompare(second.name, 'zh-CN', { numeric: true }))
    return { folder, images }
  }

  function image(token, name) {
    const folder = galleries.get(token)
    if (!folder || basename(name) !== name || !imagePattern.test(name)) throw new Error('图片不存在')
    const path = join(folder, name)
    if (!statSync(path).isFile() || dirname(realpathSync(path)) !== folder) throw new Error('图片路径无效')
    return { path, type: { '.png': 'image/png', '.webp': 'image/webp', '.bmp': 'image/bmp' }[extname(name).toLowerCase()] || 'image/jpeg' }
  }

  function launch(request) {
    refreshModels()
    if (job?.state === 'running') throw new Error('预测正在运行，请等待完成')
    if (measureJob?.state === 'running') throw new Error('测量正在运行，请等待完成')
    const model = models.find((entry) => entry.id === request.model)
    const checkpoint = model?.checkpoints.find((entry) => entry.id === request.checkpoint)
    if (!checkpoint) throw new Error('请选择当前模型的已登记权重')
    const source = directory(request.source)
    if (typeof request.output !== 'string' || !request.output.trim()) throw new Error('请选择输出文件夹')
    const outputParent = directory(request.output)
    const sourceImages = readdirSync(source, { withFileTypes: true }).filter((entry) => entry.isFile() && imagePattern.test(entry.name))
    if (!sourceImages.length) throw new Error('输入文件夹没有 JPG、PNG、WEBP 或 BMP 图片')
    if (new Set(sourceImages.map((entry) => basename(entry.name, extname(entry.name)).toLowerCase())).size !== sourceImages.length) throw new Error('输入图片存在同名不同扩展名，YOLO TXT 将被覆盖')
    if (outputParent === source) throw new Error('输入与输出父文件夹不能相同')
    const imageSize = Number(request.imageSize)
    const confidence = Number(request.confidence)
    const iou = Number(request.iou)
    if (!Number.isInteger(imageSize) || imageSize < 320 || imageSize > 2048 || imageSize % 32) throw new Error('图像尺寸须为 320–2048 的 32 倍数')
    if (!Number.isFinite(confidence) || confidence <= 0 || confidence > 1 || !Number.isFinite(iou) || iou <= 0 || iou > 1) throw new Error('置信度和 IoU 须大于 0 且不超过 1')
    if (!isAbsolute(python) || !existsSync(python)) throw new Error('预测 Python 解释器不存在')
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
    let output
    do output = join(outputParent, `prediction-${stamp}-${randomUUID().slice(0, 8)}`); while (existsSync(output))
    mkdirSync(output)
    measureJob = null
    const id = randomUUID()
    job = { id, model: model.id, checkpoint: checkpoint.path, source, output: realpathSync(output), state: 'running', total: sourceImages.length, completed: 0, log: '' }
    const args = ['-u', resolve(import.meta.dirname, 'yolo_predict.py'), '--model', resolve(root, checkpoint.path), '--source', source, '--output', job.output, '--imgsz', String(imageSize), '--conf', String(confidence), '--iou', String(iou)]
    // 把这次用的参数**写进产物目录**。以前 imgsz / conf / iou 只作为命令行参数存在，
    // 产物里没有任何一处能读回它们 —— 事后想核对「换模型对比时三次参数是不是一样」
    // 只能靠记忆。yolo_predict.py 写的 manifest.json 只有 names/images/scores。
    try {
      writeFileSync(join(job.output, 'params.json'), `${JSON.stringify({
        model: model.id,
        checkpoint: checkpoint.path,
        source: realpathSync(source),
        output: job.output,
        imgsz: imageSize,
        conf: confidence,
        iou,
        images: sourceImages.length,
        createdAt: new Date().toISOString(),
        python,
      }, null, 2)}\n`, 'utf8')
    } catch { /* 参数快照写不了不影响预测本身 */ }
    let child
    try { child = start(python, args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } }) }
    catch (error) { job = { ...job, state: 'error', error: error.message }; return { ...job } }
    let buffer = ''
    child.stdout?.on('data', (chunk) => {
      buffer += chunk.toString()
      const lines = buffer.split('\n'); buffer = lines.pop()
      for (const line of lines) {
        try { const progress = JSON.parse(line); if (progress.completed && job?.id === id) job.completed = progress.completed } catch { /* YOLO logs are retained below. */ }
      }
    })
    child.stderr?.on('data', (chunk) => { if (job?.id === id) job.log = (job.log + chunk.toString()).slice(-6000) })
    child.once('error', (error) => { if (job?.id === id) job = { ...job, state: 'error', error: error.message } })
    child.once('close', (code) => {
      if (job?.id !== id || job.state !== 'running') return
      const written = sourceImages.filter((entry) => existsSync(join(job.output, '描边结果', entry.name)) && existsSync(join(job.output, 'YOLO预测结果', `${basename(entry.name, extname(entry.name))}.txt`))).length
      const complete = code === 0 && written === job.total && existsSync(join(job.output, 'manifest.json'))
      job = { ...job, state: complete ? 'done' : 'error', completed: written, ...(complete ? {} : { error: job.log || `预测退出码 ${code}，输出 ${written}/${job.total} 张及清单` }) }
    })
    return { ...job }
  }
  return { get models() { refreshModels(); return models }, browse, gallery, image, launch, rawResults, viewRaw, deleteRaw, labelmeSource, labelmeFolder, measurementCsv, measurementFeatures, measureProgress, measure, gradeChart, listMeasurements, archivedMeasurement, measurement: () => measureJob, current: () => job && { ...job } }
}