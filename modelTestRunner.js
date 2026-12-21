// 「模型测试」调度器：**一个模型 × 一个 test 集** 的评估。
//
// 与 testEvalRunner 的分工（两者不重叠，别混用）：
//   testEvalRunner —— 阶段测试：一组多阶段 checkpoint（FQ/HL/HG）逐阶段评，算 forgetting。
//   本模块         —— 模型测试：模型库里的某一个交付权重，在某一批 test 图上评一次。
//                     页面上「左边栏选中谁就测谁」，不需要再选阶段。
//
// 三条不可退让的约束：
//   1. 只读 test 划分。不训练、不写数据集、不改任何训练数据。
//   2. test 集必须是 listTestSets() 认得的那份（声明了 test:）。手填路径不接受，
//      否则会出现「测的其实不是登记过的测试集」。
//   3. 模型类别表必须覆盖 test 集的类别 id。不覆盖时 YOLO 对这些类**不可能有任何输出**，
//      分数必然为 0 —— 这是「零结果」而不是「模型差」，必须在启动前拦住并说清原因。

import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { libraryEntries } from './modelLibrary.js'
import { DEFAULT_PYTHON } from './serverConfig.js'
import { listTestSets } from './testEvalRunner.js'

const IMAGE_PATTERN = /\.(jpe?g|png|webp|bmp|tiff?)$/i
const LABEL_SCAN_LIMIT = 400
const EVALUATION = Object.freeze({ evaluator: 'Ultralytics YOLO', outputMode: 'raw', split: 'test' })
const DATASET_METADATA_CACHE = new Map()

function readText(file) {
  try { return readFileSync(file, 'utf8') } catch { return '' }
}

function readJson(file) {
  try { return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null } catch { return null }
}

function datasetMetadataOf(root, datasetId, includeDataset = false) {
  const directory = join(root, 'data', 'datasets', datasetId)
  const protocolPath = join(directory, 'protocol.json')
  const datasetPath = join(directory, 'dataset.json')
  const paths = includeDataset ? [protocolPath, datasetPath] : [protocolPath]
  const signature = paths.map((path) => {
    try {
      const { size, mtimeMs } = statSync(path)
      return `${size}:${mtimeMs}`
    } catch { return 'missing' }
  }).join('|')
  const key = `${resolve(root)}\0${datasetId}`
  const cached = DATASET_METADATA_CACHE.get(key)
  if (cached?.signature === signature) return cached.value
  const value = {
    protocol: readJson(protocolPath),
    dataset: includeDataset ? readJson(datasetPath) : null,
  }
  DATASET_METADATA_CACHE.set(key, { signature, value })
  return value
}

function stamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

// ── 测试集：声明了什么类、标签里实际出现了什么类 ────────────────────────────

// 从 data.yaml 读 names。三种写法都认：
//   分块   names:\n  0: A\n  1: B
//   内联   names: {0: A, 1: B}
//   内联   names: ['A', 'B']
//
// 注意这里的坑：不能用一个跨行正则去抓整个 names 块。
// JS 的 `.` 不匹配 `\r`，而 Windows 上这些 yaml 是 CRLF ——
// `/^names:\s*\n((?:[ \t]+.*\n?)+)/m` 只会匹配到第一行，
// 于是 22 类的表被读成 1 类（实测 declaredClasses=1），后面的类名全变 class_19 这种。
// 按行处理就没有这个问题。
function declaredNamesOf(text) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^names\s*:/.test(line))
  if (start < 0) return []

  const head = lines[start]
  const inline = /^names\s*:\s*\{(.*)\}\s*$/.exec(head) ?? /^names\s*:\s*\[(.*)\]\s*$/.exec(head)
  if (inline) {
    if (inline[1].includes(':')) {
      const names = []
      for (const pair of inline[1].split(',')) {
        const hit = /^\s*(\d+)\s*:\s*(.*)$/.exec(pair)
        if (hit) names[Number(hit[1])] = hit[2].replace(/^["']|["']$/g, '').trim()
      }
      if (names.length) return names
    }
    return inline[1].split(',').map((item) => item.replace(/^["']|["']$/g, '').trim()).filter(Boolean)
  }

  const names = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    // names 块结束：出现顶格的非空行（task: / path: / 注释）
    if (line.trim() && !/^[ \t]/.test(line)) break
    const hit = /^\s*(\d+)\s*:\s*(.*)$/.exec(line)
    if (!hit) continue
    names[Number(hit[1])] = hit[2].replace(/^["']|["']$/g, '').trim()
  }
  return names
}

// yaml 里 test: 指向哪里。
//
// ⚠ 相对 `path:` 的基准不能想当然。本项目「制作数据集」写的是：
//
//     # <数据集根>/<作物>/<作物>.yaml
//     path: .
//     test: <作物>/images/test
//
// 这里的 `.` 指**数据集根**（训练时以数据集根为 cwd 启动），不是 yaml 所在目录。
// 按 yaml 目录解析会拼成 `<根>/<作物>/<作物>/images/test` —— 多一层、不存在，
// 于是「公共列表里能看到这个自建测试集、点进模型测试却显示 0 张」。
// 这个模块原来就踩在这里：`listTestSets` 修好了，模型测试这条私有解析没跟上。
//
// yaml 里没有字段能说明 cwd 是什么，所以两种候选都算，取「真实存在」的那个。
function testTargetOf(yamlPath) {
  const text = readText(yamlPath)
  const hit = /^test:\s*(.+)$/m.exec(text)
  if (!hit) return null
  const declared = hit[1].trim().replace(/^["']|["']$/g, '')
  const baseRaw = (/^path:\s*(.+)$/m.exec(text)?.[1] ?? '').trim().replace(/^["']|["']$/g, '')
  const absoluteOf = (value) => value.startsWith('/') || /^[A-Za-z]:/.test(value)
  const targetUnder = (root) => (absoluteOf(declared)
    ? declared.replace(/\//g, sep)
    : resolve(root, declared.replace(/\//g, sep)))

  if (absoluteOf(baseRaw)) return targetUnder(baseRaw.replace(/\//g, sep))

  const yamlDir = dirname(yamlPath)
  const roots = baseRaw
    ? [resolve(yamlDir, baseRaw.replace(/\//g, sep)), resolve(dirname(yamlDir), baseRaw.replace(/\//g, sep))]
    : [yamlDir, dirname(yamlDir)]
  const unique = [...new Set(roots)]
  for (const root of unique) {
    const target = targetUnder(root)
    if (existsSync(target)) return target
  }
  return targetUnder(unique[0])
}

// 图片 → 同名标签。用于直接从标签文件数出「这批 test 图里真的有哪些类」。
// 声明的 names 可能是 30 类全表，但测试集只放了 2 类；判据必须是标签，不是声明。
function labelPathOf(imagePath) {
  const normalized = imagePath.replace(/\\/g, '/')
  const marker = '/images/'
  const index = normalized.lastIndexOf(marker)
  const candidate = index >= 0
    ? `${normalized.slice(0, index)}/labels/${normalized.slice(index + marker.length)}`
    : normalized
  return `${candidate.slice(0, candidate.length - extname(candidate).length)}.txt`.replace(/\//g, sep)
}

function testImagesOf(yamlPath) {
  const target = testTargetOf(yamlPath)
  if (!target || !existsSync(target)) return []
  if (statSync(target).isFile()) {
    const base = dirname(target)
    return readText(target)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && IMAGE_PATTERN.test(line))
      .map((line) => (line.startsWith('/') || /^[A-Za-z]:/.test(line) ? line.replace(/\//g, sep) : resolve(base, line.replace(/\//g, sep))))
  }
  try {
    return readdirSync(target)
      .filter((name) => IMAGE_PATTERN.test(name))
      .map((name) => join(target, name))
  } catch {
    return []
  }
}

// 抽样读标签首列，得出测试集「实际包含」的类 id。
// 不采样到底也可以，但这里给个上限：几千张图逐个读标签在页面请求里太慢。
export function classIdsOfTestSet(yamlPath) {
  const images = testImagesOf(yamlPath)
  const ids = new Set()
  const step = Math.max(1, Math.ceil(images.length / LABEL_SCAN_LIMIT))
  let scanned = 0
  let missing = 0
  for (let index = 0; index < images.length; index += step) {
    const label = labelPathOf(images[index])
    const text = readText(label)
    if (!text) { missing += 1; continue }
    scanned += 1
    for (const line of text.split(/\r?\n/)) {
      const head = line.trim().split(/\s+/)[0]
      if (head && /^\d+$/.test(head)) ids.add(Number(head))
    }
  }
  return { classIds: [...ids].sort((left, right) => left - right), images: images.length, scanned, missing }
}

function describeTestSet(root, entry) {
  const yamlPath = entry.path
  const text = readText(yamlPath)
  const declared = declaredNamesOf(text)
  const { classIds, images, scanned, missing } = classIdsOfTestSet(yamlPath)
  const classNames = classIds.map((id) => declared[id] ?? `class_${id}`)
  // Read only the registered dataset's metadata. A YOLO polygon or a test split
  // by itself does not establish a human reference or a frozen holdout.
  const dataset = /^data\/datasets\/([^/]+)\/(.+)$/.exec(entry.id)
  const cropName = dataset && dataset[2] !== 'dataset.yaml' ? dataset[2].split('/')[0] : null
  const metadata = dataset ? datasetMetadataOf(root, dataset[1], Boolean(cropName)) : { protocol: null, dataset: null }
  const { protocol, dataset: datasetMeta } = metadata
  const cropRule = cropName
    ? Object.values(datasetMeta?.ratioRule ?? {}).find((rule) => rule?.classes?.includes(cropName))
    : null
  const labels = classNames.map((name) => {
    const source = protocol?.labelType?.[name]
    return { name, source: typeof source === 'string' && source.trim() ? source.trim() : null }
  })
  return {
    ...entry,
    classNames,
    classIds,
    declaredClasses: declared.length,
    classesSampled: scanned,
    missingLabels: missing,
    images,
    provenance: {
      frozenHoldout: protocol?.noTraining === true && protocol.noSelection === true,
      labels: labels.some(({ source }) => source) ? labels : [],
      excludedClasses: dataset?.[2] === 'dataset.yaml' ? Object.keys(protocol?.excluded ?? {}) : [],
      note: protocol?.annotationWarning ?? cropRule?.caveat ?? null,
    },
  }
}

// ── 模型 ────────────────────────────────────────────────────────────────

// 模型清单必须与左侧模型库**同一份**。
//
// 左侧不是只有 data/model/library：还有 paperModelCatalog 里的实验阶段（`paper:A4:s18` 这种
// id）和过程目录里的 run。只用 libraryEntries 查，用户明明在左边选中了
// 「A4 · MCL 完整系统 · 19 类全量」，这里却回「模型库里没有这个条目」——
// 页面自相矛盾，而且是无解的：那个人确实选了模型。
// 所以和 createTrainingRunner 一样接受 options.checkpoints（函数或数组），
// 拿不到才退回 libraryEntries。
function makeModelLookup(root, source) {
  return function modelOf(id) {
    const wanted = String(id ?? '')
    if (!wanted) return null
    let list = null
    try {
      const supplied = typeof source === 'function' ? source() : source
      if (Array.isArray(supplied) && supplied.length) list = supplied
    } catch { list = null }
    if (!list) list = libraryEntries(root)

    return (
      list.find((entry) => entry.id === wanted) ||
      list.find((entry) => entry.id === `library:${wanted}`) ||
      list.find((entry) => entry.name === wanted) ||
      libraryEntries(root).find((entry) => entry.id === wanted || entry.id === `library:${wanted}`) ||
      null
    )
  }
}

// 权重必须落在工作区内，且是真实存在的 .pt。
// 这条不是洁癖：checkpoint 路径来自 library.json，那个文件是人手写的，
// 写错一个相对层级就会指向别处；不校验就会拿一份完全不相干的权重去测。
function resolveCheckpoint(root, relative) {
  if (!relative) return null
  const absolute = resolve(root, relative)
  if (!existsSync(absolute)) return null
  if (extname(absolute).toLowerCase() !== '.pt') return null
  const real = realpathSync(absolute)
  const realRoot = realpathSync(root)
  if (!real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep)) return null
  return real
}

// ── 交给 Harness 的配置说明 ────────────────────────────────────────────────
// 只描述「已经核对过的事实」，不含推测。Harness 拿它去执行或转述都不会跑偏。
export function describeTestForHarness(prepared) {
  const { model, testSet, settings } = prepared
  const { provenance } = testSet
  const references = provenance?.labels?.map(({ name, source }) => `${name}：${source ?? '未登记'}`) ?? []
  const lines = [
    '【模型测试】单个权重 × 一个 test 集，只读评估，不训练。',
    `模型：${model.name}（${model.id}）`,
    `权重：${model.checkpoint}`,
    ...(model.seed != null ? [`训练 seed：${model.seed}`] : []),
    ...(model.epoch != null ? [`记录轮次：e${model.epoch}`] : []),
    `模型类别数 nc=${model.nc}`,
    `测试集：${testSet.id}`,
    `测试集 yaml：${testSet.path}`,
    `该测试集实际包含 ${testSet.images} 张图、${testSet.classIds.length} 类：` +
      testSet.classIds.map((id, index) => `${id}=${testSet.classNames[index]}`).join('、'),
    ...(provenance?.frozenHoldout ? ['登记为冻结留出面板，未用于训练或选模。'] : []),
    ...(provenance?.excludedClasses?.length ? [`未纳入此测试集：${provenance.excludedClasses.join('、')}`] : []),
    `对照标签来源：${references.length ? references.join('；') : '未登记'}`,
    ...(provenance?.note ? [`数据集备注：${provenance.note}`] : []),
    '对自动标签的分数只表示与算法参考的一致性，不是对人工真值的精度。',
    `评价器：${EVALUATION.evaluator}，原生掩膜，不含 SeedSAM 精修。`,
    `参数：imgsz=${settings.imgsz} conf=${settings.conf} batch=${settings.batch} device=${settings.device || '自动'}`,
    '',
    '执行方式（二选一，都是同一份命令）：',
    `  python ${prepared.script} --model "${model.checkpoint}" --data "${testSet.path}" ` +
      `--imgsz ${settings.imgsz} --conf ${settings.conf} --batch ${settings.batch}` +
      (settings.device ? ` --device ${settings.device}` : ''),
    '',
    '输出判据：',
    '  · stdout 里出现 RESULT|mAP50=…|mAP50-95=…|images=…|classes=… 才算完成；',
    '  · 出现 ERROR| 前缀即为失败，按其后的原因处理；',
    '  · 逐类分数看 JSON 的 perClass（ap_class_index 对齐 names，不是按下标猜）。',
    '',
    '注意：',
    '  · 这是单个权重的本机 test 结果，不要和历史 val、多 seed 汇总或精修成绩混着比；',
    '  · mAP50-95 是按「该测试集里出现过的类」算术平均，类数不同的两个测试集之间不可直接横比。',
  ]
  return lines.join('\n')
}

// ── 主入口 ──────────────────────────────────────────────────────────────

export function createModelTestRunner(root, options = {}) {
  const python = options.python || process.env.YOLO_TEST_PYTHON || process.env.YOLO_TRAIN_PYTHON || DEFAULT_PYTHON
  const script = options.script || resolve(import.meta.dirname, 'evaluate_model_test.py')
  const outputRoot = options.outputRoot || join(root, 'data', 'model_test')
  const ultralyticsPath = options.ultralyticsPath || process.env.YOLO_ULTRALYTICS_PATH || ''
  const start = options.spawn || spawn
  // 与左侧模型库同一份清单（paper 阶段 + 模型库）
  const modelOf = makeModelLookup(root, options.checkpoints)

  let job = null
  let sequence = 0

  function catalog() {
    const testSets = listTestSets(root).map((entry) => describeTestSet(root, entry))
    let pythonExists = false
    try { pythonExists = existsSync(python) } catch { pythonExists = false }
    return {
      testSets,
      evaluation: EVALUATION,
      python: { path: python, exists: pythonExists },
      script: { path: script, exists: existsSync(script) },
      ultralyticsPath,
      job: job ? publicJob() : null,
    }
  }

  function publicJob() {
    if (!job) return null
    return {
      id: job.id,
      state: job.state,
      output: job.output,
      log: job.log,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      model: job.model,
      testSet: job.testSet,
      settings: job.settings,
      evaluation: job.evaluation,
      result: job.result,
    }
  }

  // 只做核对与拼命令，不落盘、不启进程。
  // 页面要先把「准备测什么、会不会注定得 0 分」摆出来，再由人决定跑不跑。
  function plan(request = {}) {
    const blockers = []
    const warnings = []

    const imgsz = Number(request.imgsz ?? 640)
    const conf = Number(request.conf ?? 0.25)
    const batch = Number(request.batch ?? 8)
    const device = String(request.device ?? '').trim()

    if (!Number.isInteger(imgsz) || imgsz < 32 || imgsz > 4096 || imgsz % 32 !== 0) {
      blockers.push(`imgsz 必须是 32 的倍数且在 32–4096 之间（当前 ${request.imgsz ?? 640}）`)
    }
    if (!Number.isFinite(conf) || conf < 0 || conf > 1) blockers.push(`conf 必须在 0–1 之间（当前 ${request.conf ?? 0.25}）`)
    if (!Number.isInteger(batch) || batch < 1 || batch > 128) blockers.push(`batch 必须是 1–128 的整数（当前 ${request.batch ?? 8}）`)

    const entry = modelOf(request.model)
    if (!entry) {
      blockers.push(`模型清单里没有这个条目：${request.model ?? '（未选择）'}。请在左侧模型库重新选一个权重`)
    }

    let model = null
    if (entry) {
      const checkpoint = resolveCheckpoint(root, entry.checkpoint)
      if (!checkpoint) {
        blockers.push(`模型 ${entry.id} 的权重不在工作区内或不存在：${entry.checkpoint ?? '（未登记）'}`)
      }
      const classes = Array.isArray(entry.classes) ? entry.classes : []
      model = {
        id: entry.id,
        name: entry.name ?? entry.id,
        checkpoint,
        // nc 以类别表长度为准（library.json 的 classCount 偶尔与 classes 不一致）
        nc: classes.length || entry.nc || 0,
        classes,
        seed: entry.seed ?? null,
        epoch: entry.epoch ?? null,
      }
      if (!classes.length) warnings.push('该条目没有登记类别表，无法核对测试集类别是否被覆盖')
    }

    const allSets = listTestSets(root)
    const wanted = String(request.testSet ?? '')
    const hit = allSets.find((item) => item.path === wanted || item.id === wanted)
    let testSet = null
    if (!hit) {
      blockers.push(`测试集不在登记清单里：${wanted || '（未选择）'}。请先用「制作测试集」或手写一个声明 test: 的 yaml`)
    } else {
      testSet = describeTestSet(root, hit)
      if (!testSet.images) blockers.push(`测试集里没有图片：${testSet.id}`)
      if (!testSet.classIds.length) {
        blockers.push(`测试集标签里找不到任何类别 id（${testSet.missingLabels} 个标签缺失）：${testSet.id}`)
      }
    }

    // 这是最关键的一条：模型类别表不覆盖测试集类别时，
    // YOLO 对这些类**不可能有任何输出**，mAP 必然是 0。
    // 不拦住的话，用户看到 0.0000 会以为是模型崩了，实际是指标根本没定义。
    if (model && testSet && model.nc > 0 && testSet.classIds.length) {
      const uncovered = testSet.classIds.filter((id) => id >= model.nc)
      if (uncovered.length) {
        const names = uncovered.map((id) => {
          const index = testSet.classIds.indexOf(id)
          return `${id}=${testSet.classNames[index] ?? `class_${id}`}`
        })
        blockers.push(
          `模型只有 ${model.nc} 类（id 0–${model.nc - 1}），测试集含 ${names.join('、')}。` +
            '模型对这些类不可能有任何输出，分数必然是 0 —— 请换一份类别表能覆盖的模型，或换测试集。',
        )
      }

      // 号位在范围内**还不够**，还要同名。
      //
      // 这是本项目最容易静默出错的地方（实测踩到过两次）：
      //   22 类表 19=Faba Bean, 20=Grape_Portuguese
      //   30 类表 19=Faba Bean, 20=Package1_Cowpea
      // 拿 30 类模型去评这份 22 类测试集，19 号位对得上，
      // 20 号位却是「标签说葡萄籽、模型当豇豆」，它会认认真真算出一个 0.59 ——
      // 一个完全不成立的数字，因为评估的压根不是同一个类。
      // 只查 id 范围会放过它，所以必须逐位比名字。
      const mismatched = []
      for (let index = 0; index < testSet.classIds.length; index += 1) {
        const id = testSet.classIds[index]
        if (id >= model.nc) continue
        const testName = testSet.classNames[index]
        const modelName = model.classes?.[id]
        if (!testName || !modelName) continue
        if (String(testName).trim() !== String(modelName).trim()) {
          mismatched.push(`${id}：测试集=${testName}，模型=${modelName}`)
        }
      }
      if (mismatched.length) {
        blockers.push(
          `模型与测试集的类别表在相同 id 上含义不同（${mismatched.join('；')}）。` +
            '这样测出来的分数不成立 —— 模型会把测试集里的某个类当成另一个类来评。' +
            '请换用类别表与测试集逐位一致的模型（例如同为 22 类的那一版），或换一份匹配的测试集。',
        )
      }

      const covered = testSet.classIds.length - uncovered.length
      if (!mismatched.length && covered > 0 && covered < model.nc) {
        warnings.push(
          `模型有 ${model.nc} 类，但该测试集只出现 ${covered} 类。` +
            'mAP 只按出现过的类平均，所以这个数与「全类平均」不可直接比较。',
        )
      }
    }

    if (imgsz !== 640) warnings.push(`imgsz=${imgsz} 与训练时的 640 不同，小目标类的分数会明显变化`)

    const pythonPath = python
    if (!existsSync(pythonPath)) blockers.push(`Python 解释器不存在：${pythonPath}`)
    if (!existsSync(script)) blockers.push(`评估脚本不存在：${script}`)

    const args = [
      script,
      '--model', model?.checkpoint ?? '',
      '--data', testSet?.path ?? '',
      '--imgsz', String(imgsz),
      '--conf', String(conf),
      '--batch', String(batch),
    ]
    if (device) args.push('--device', device)
    if (ultralyticsPath) args.push('--ultralytics-path', ultralyticsPath)

    const prepared = {
      ok: blockers.length === 0,
      blockers,
      warnings,
      model,
      testSet,
      // 预检认定的成员清单：launch() 会写进 config.json 并用
      // `--expected-images-file` 交给评估脚本反向核对。
      // 不传这条时，页面显示的张数与真正参与评估的那批图可以不一致 ——
      // 「公共列表说 2 张、模型测试显示 0 张」那次就是这么来的（解析路径不同），
      // 而两处都不报错。
      expectedImages: testSet?.path ? testImagesOf(testSet.path).map((item) => item.split(sep).pop()) : [],
      settings: { imgsz, conf, batch, device },
      evaluation: EVALUATION,
      python: pythonPath,
      script,
      args,
    }
    prepared.command = { python: pythonPath, args }
    // 只有在**没有任何阻断项**时才给 Harness 说明。
    // 有阻断项还给一份「执行方式」，等于把一个已知错误的结果交接出去 ——
    // Harness 会照着跑，然后拿回一个不成立的分数。
    prepared.harnessBrief = prepared.ok ? describeTestForHarness(prepared) : ''
    return prepared
  }

  function launch(request = {}) {
    if (job?.state === 'running') {
      const error = new Error(`上一个测试还在跑：${job.id}`)
      error.statusCode = 409
      throw error
    }
    const prepared = plan(request)
    if (!prepared.ok) {
      const error = new Error(prepared.blockers.join('；'))
      error.statusCode = 400
      error.blockers = prepared.blockers
      throw error
    }

    const id = `model-test-${stamp()}-${++sequence}`
    const output = join(outputRoot, id)
    mkdirSync(output, { recursive: true })

    const jsonOut = join(output, 'result.json')
    const configPath = join(output, 'config.json')
    // 成员清单随 config.json 一起交给评估脚本，由它核对「实际加载的成员」是否同一批。
    // 只比张数不够：两个不同测试集可能都是 155 张，「指 A 读 B」照样通过。
    const args = [...prepared.args, '--expected-images-file', configPath, '--json-out', jsonOut]
    const { id: modelId, name, checkpoint, nc, seed, epoch } = prepared.model
    const testSet = prepared.testSet

    writeFileSync(
      configPath,
      JSON.stringify(
        {
          id,
          createdAt: new Date().toISOString(),
          model: prepared.model,
          testSet,
          // evaluate_model_test.py 读的就是这个键（--expected-images-file）
          test_images: prepared.expectedImages,
          settings: prepared.settings,
          evaluation: prepared.evaluation,
          note: '只读 test 划分；不参与训练、不改动任何训练数据',
        },
        null,
        2,
      ),
    )
    writeFileSync(join(output, 'command.json'), JSON.stringify({ python: prepared.python, args }, null, 2))

    const log = join(output, 'stdout.log')
    const logStream = createWriteStream(log, { flags: 'a' })
    const errorLog = createWriteStream(join(output, 'stderr.log'), { flags: 'a' })

    job = {
      id,
      state: 'running',
      output,
      log,
      error: null,
      result: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      model: { id: modelId, name, checkpoint, nc, seed, epoch },
      testSet,
      settings: prepared.settings,
      evaluation: prepared.evaluation,
    }
    const current = job

    const child = start(prepared.python, args, {
      cwd: root,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })

    let buffer = ''
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      buffer += text
      logStream.write(text)
    })
    child.stderr.on('data', (chunk) => errorLog.write(chunk.toString('utf8')))

    child.on('error', (error) => {
      current.state = 'error'
      current.error = `无法启动评估进程：${error.message}`
      current.finishedAt = new Date().toISOString()
      logStream.end()
      errorLog.end()
    })

    child.on('close', (code) => {
      logStream.end()
      errorLog.end()
      current.finishedAt = new Date().toISOString()

      const resultLine = /^RESULT\|(.+)$/m.exec(buffer)?.[1] ?? null
      const errorLine = /^ERROR\|(.+)$/m.exec(buffer)?.[1] ?? null
      const parsed = parseResultLine(resultLine)

      current.result = readJson(jsonOut) ?? (parsed ? { ...parsed, jsonMissing: true } : null)

      if (code === 0 && parsed) {
        current.state = 'done'
      } else {
        current.state = 'error'
        current.error = errorLine
          ?? (code === 0
            ? '进程正常退出但没有输出 RESULT| 行，无法确认评估完成'
            : `评估进程退出码 ${code}，详见 stderr.log`)
      }
    })

    return publicJob()
  }

  return { catalog, plan, launch, current: () => publicJob(), outputRoot }
}

function parseResultLine(line) {
  if (!line) return null
  const fields = {}
  for (const pair of line.split('|')) {
    const index = pair.indexOf('=')
    if (index < 0) continue
    fields[pair.slice(0, index).trim()] = pair.slice(index + 1).trim()
  }
  const map50 = Number(fields['mAP50'])
  const map50_95 = Number(fields['mAP50-95'])
  if (!Number.isFinite(map50) || !Number.isFinite(map50_95)) return null
  const images = Number(fields.images)
  const classes = Number(fields.classes)
  return {
    map50,
    map50_95,
    images: Number.isFinite(images) && images >= 0 ? images : null,
    classCount: Number.isFinite(classes) ? classes : null,
  }
}
