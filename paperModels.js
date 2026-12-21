// 论文模型库目录。
//
// 依据：final/方法与实验结果/论文算法PT文件路径汇总.md（2026-11-10 核查）。
// B/D 系列权重已删除，模型库改为展示论文当前实际使用的权重：
//   · A1—A4 增量主模型（十九类，原标注 seed202608281，固定 e30 为论文主终点）
//   · A0 十九个独立单类模型
//   · GL 五档续接 / COCO 离线参照
//   · EverSeedNet 分类对照、表型／GWAS 源模型
//   · 辅助权重：MobileSAM 后端、A4 选图结构 CNN
//
// 每个条目都对应磁盘上的真实文件；读不到的条目标 exists:false，不伪装成可加载。
// 指标口径取自各阶段 completed.json：
//   A1—A4 同时有 raw（原生输出）与 deployed（含 SeedSAM 的输出）；
//   A0 是 native_only 单类模型，只有一份 metrics。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { inside } from './datasetSets.js'

const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)

function meanAp95(perClass) {
  if (!perClass || typeof perClass !== 'object') return null
  const values = Object.values(perClass).map((item) => num(item?.AP95)).filter((item) => item !== null)
  return values.length ? values.reduce((sum, item) => sum + item, 0) / values.length : null
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

// 把一个 metrics 块（deployed / raw / A0 的 metrics）压成统一形状。
function metricBlock(block) {
  if (!block || typeof block !== 'object') return null
  return {
    map5095: num(block.seen_class_macro_mask_map5095),
    ap95: meanAp95(block.per_class),
    classes: Array.isArray(block.seen_classes) ? block.seen_classes : [],
    // 类 ID 只在这一阶段有记录时段；界面上要把 λ（按类 ID 存）对回类名，靠它。
    ids: Array.isArray(block.seen_class_ids) ? block.seen_class_ids : [],
    perClass: block.per_class ?? null,
    note: typeof block.metric_note === 'string' ? block.metric_note : null,
  }
}

// 这一阶段的 Balance 实际取值。
//
// 关键事实：λ 不是单一标量，而是「按旧类」给的（action.lambda_by_class：类 ID → λ）。
// 实测 s01 只有旧类 0，λ=30；s18 已有 18 个旧类，λ 分别取 30 / 60 / 100。
// 所以界面不能显示一个「λ = xx」，必须按类列，否则会把不同类的曝光成本糊成一个数。
function balanceOf(completed) {
  const action = completed?.fixed_metrics?.action ?? null
  const switches = completed?.switches ?? null
  const rawLambda = action?.lambda_by_class
  const lambdaByClass = rawLambda && typeof rawLambda === 'object' && !Array.isArray(rawLambda) ? rawLambda : null
  const values = lambdaByClass
    ? Object.values(lambdaByClass).map(Number).filter((value) => Number.isFinite(value))
    : []
  return {
    // null = 这份 completed.json 没记录 switches，不能当成「未启用」
    enabled: typeof switches?.balance === 'boolean' ? switches.balance : null,
    irpd: typeof switches?.irpd === 'boolean' ? switches.irpd : null,
    lambdaByClass,
    lambdaValues: [...new Set(values)].sort((left, right) => left - right),
    replayRatio: num(action?.replay_ratio),
    replayTotal: num(action?.replay_total),
    currentCount: num(action?.current_count),
    feedbackMetric: completed?.fixed_metrics?.feedback_metric ?? null,
  }
}

// completed.json 有两种布局：A1—A4 有 deployed/raw，A0 只有 metrics（native_only）。
function metricsOf(completed) {
  const fixed = completed?.fixed_metrics
  if (!fixed) return { deployed: null, raw: null }
  if (fixed.deployed || fixed.raw) return { deployed: metricBlock(fixed.deployed), raw: metricBlock(fixed.raw) }
  const single = metricBlock(fixed.metrics)
  return { deployed: single, raw: single }
}

// 论文模型库的分组定义。顺序即侧栏默认排列顺序（越靠前越接近论文主结果）。
//
// `nc` 是**权重的真实输出类数**，不是该阶段的「已见类数」。两者必须分开：
// 十九类增量链全程使用固定 nc=19 的输出头（实测 YOLO() 加载 A4 s01 也是 nc=19），
// 而 s01 只学过 2 类 —— 拿 classes.length 当 nc 会显示成 2，与模型实际能力不符。
export const PAPER_GROUPS = [
  {
    key: 'A4', label: 'A4 · MCL 完整系统', thesis: '4.4 主结果 · 图4-8',
    kind: 'series', root: '.opencode/abl19-e30-order15-20261107/runs/A4_FULL', nc: 19,
    note: '选图 + Balance/IRPD + SeedSAM + MCL',
  },
  {
    key: 'A3', label: 'A3 · 选图+Balance+SeedSAM', thesis: '4.4 · 图4-8',
    kind: 'series', root: '.opencode/abl19-e30-order15-20261107/runs/A3_F3D', nc: 19,
    note: '不含 MCL',
  },
  {
    key: 'A2', label: 'A2 · 选图+Balance/IRPD', thesis: '4.4 · 图4-8',
    kind: 'series', root: '.opencode/abl19-e30-order15-20261107/runs/A2_BALANCE', nc: 19,
    note: '不含 SeedSAM 与 MCL',
  },
  {
    key: 'A1', label: 'A1 · 仅选图回放', thesis: '4.4 · 图4-8',
    kind: 'series', root: '.opencode/abl19-e30-order15-20261107/runs/A1_SELECT', nc: 19,
    note: '只有选图回放，λ=0',
  },
  {
    key: 'BASE', label: 'BASE · 共同起点', thesis: '4.4 阶段起点',
    kind: 'series', root: '.opencode/abl19-e30-order15-20261107/runs/BASE', nc: 19,
    note: '四臂共用的 Bitter Gourd 起点',
  },
  {
    key: 'A0', label: 'A0 · 独立单类', thesis: '4.2.1 / 4.4.1 / 附录I',
    kind: 'series', root: '.opencode/abl19-e30-20261107/runs/A0_SINGLE', nc: 1,
    note: '十九个各自独立的 nc=1 模型，不是联合十九类模型',
  },
  { key: 'GL', label: 'GL 五档续接 / COCO', thesis: '4.4.3—4.4.4 · 图4-11', kind: 'list', nc: 19 },
  // EverSeedNet 分类对照：每个 stage 的输出头就是「已见过的类数」（stage_00 只输出 1 类）。
  // nc 写成 null 会让侧栏显示「不适用」，但它是真正可推断的 —— 按 stage 编号算，见 clsEntries()。
  { key: 'CLS', label: 'EverSeedNet 分类对照', thesis: '4.4.2 · 图4-8h/i', kind: 'list', nc: null },
  { key: 'PHENO', label: '表型 / GWAS 源模型', thesis: '4.6 · 附录F', kind: 'list', nc: 4 },
  { key: 'AUX', label: '辅助权重（SAM / CNN）', thesis: '3.2 / 3.4', kind: 'list', nc: null },
]

export const GROUP_LABELS = Object.fromEntries(PAPER_GROUPS.map((group) => [group.key, group.label]))

// GL 五档与 COCO 参照的显式路径（目录不规则，文档第 3.6 节逐条列出）。
const GL_TIERS = [
  { n: 8, pipeline: '历史增量续接', path: '.opencode/artifacts/i19-gl8-20261105/linked_attempt2/checkpoints/window_e040.pt' },
  { n: 8, pipeline: 'COCO 离线', path: '.opencode/artifacts/i19-gl8-20261105/coco/checkpoints/window_e040.pt' },
  { n: 15, pipeline: '历史增量续接', path: '.opencode/artifacts/i19-gl-support-20261105/n15/linked/checkpoints/window_e040.pt' },
  { n: 15, pipeline: 'COCO 离线', path: '.opencode/artifacts/i19-gl-support-20261105/n15/coco/checkpoints/window_e040.pt' },
  { n: 23, pipeline: '历史增量续接', path: '.opencode/artifacts/i19-gl-support-20261105/n23/linked/checkpoints/window_e040.pt' },
  { n: 23, pipeline: 'COCO 离线', path: '.opencode/artifacts/i19-gl-support-20261105/n23/coco/checkpoints/window_e040.pt' },
  { n: 30, pipeline: '历史增量续接', path: '.opencode/artifacts/i19-gl30-20261105/linked/checkpoints/window_e040.pt' },
  { n: 30, pipeline: 'COCO 离线', path: '.opencode/artifacts/i19-gl30-20261105/coco/checkpoints/window_e040.pt' },
  { n: 65, pipeline: '历史增量续接', path: '.opencode/artifacts/i19-20261105/s281/GL/checkpoints/window_e040.pt' },
  { n: 65, pipeline: 'COCO 离线', path: '.opencode/artifacts/i19-20261105/coco_gl/checkpoints/window_e040.pt' },
]

const CLS_ROOT = '.opencode/seedstudio-original-cls-20261108/results/project19'
// 表型源模型在**过程目录**里（data/model/process/run14/HG）。它是早期四类训练的一个阶段包，
// 随数据集布局迁移从 data/run/ 一起搬过来了。
const PHENO_PATH = 'data/model/process/run14/HG/checkpoints/window_e034.pt'
const AUX_ENTRIES = [
  {
    key: 'sam', path: 'F系列_边界精修/权重/mobile_sam.pt', name: 'MobileSAM · 固定后端',
    thesis: '3.4 · 4.3', note: 'SeedSAM 的框提示分割后端；固定公共权重，没有单独训练的 SeedSAM.pt',
  },
  {
    key: 'cnn', path: '.opencode/abl19-e30-order15-20261107/runs/A4_FULL/s18/cnn/model.pt', name: 'A4 选图结构 CNN',
    thesis: '3.2', note: '选图辅助网络（实例数/面积/小目标），不是分割主模型',
  },
]

function toPosix(value) {
  return value.split(sep).join('/')
}

function ptFilesIn(folder) {
  if (!existsSync(folder)) return []
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.pt'))
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
  } catch { return [] }
}

// 一个阶段目录 = 一个模型条目。主权重取 completed.json 的 fixed_checkpoint（论文主终点），
// 取不到再退回 checkpoints/window_e*.pt 里最大的 epoch。
function seriesEntry(root, group, stageDir) {
  // stageDir 是「组根目录下的 sNN」，不是工作区相对路径。
  const absolute = resolve(root, group.root, stageDir)
  if (!existsSync(absolute) || !statSync(absolute).isDirectory()) return null
  const completed = readJson(join(absolute, 'completed.json'))
  const checkpointsDir = join(absolute, 'checkpoints')
  const epochFiles = ptFilesIn(checkpointsDir)
  const trainWeights = ptFilesIn(join(absolute, 'train', 'weights'))

  // `completed.json` 里的 `fixed_checkpoint` 是**训练那台机器的绝对路径**。
  // 直接信它会导致两个问题：
  //   ① 自包含包拷到别的目录后，条目指向包里根本没有的旧路径（还能 existsSync 成
  //      功 —— 读回的是原机器上的文件）；
  //   ② 相对路径变成 `../../../..` 这种一串退级，既不能显示也不能防越界。
  // 所以只接受落在工作区内的绝对路径；否则退回本地的 `checkpoints/window_e*.pt`，
  // 那份本来就和它同一个阶段，而且在包里。
  const fixedPath = typeof completed?.fixed_checkpoint === 'string' ? completed.fixed_checkpoint : null
  const fixedInside = fixedPath && inside(root, resolve(root, fixedPath)) ? resolve(root, fixedPath) : null
  let primary = fixedInside && existsSync(fixedInside) ? toPosix(relative(root, fixedInside)) : null
  if (!primary && epochFiles.length) {
    const latest = epochFiles[epochFiles.length - 1]
    primary = toPosix(relative(root, join(checkpointsDir, latest)))
  }
  if (!primary && trainWeights.length) primary = toPosix(relative(root, join(absolute, 'train', 'weights', trainWeights[0])))
  if (!primary) return null

  const epochMatch = /window_e(\d+)/i.exec(basename(primary)) ?? /_e(\d+)/.exec(basename(primary))
  const epoch = epochMatch ? Number(epochMatch[1]) : num(completed?.epochs)
  const planned = num(completed?.epochs_limit) ?? num(completed?.epochs)
  const metrics = metricsOf(completed)
  const deployed = metrics.deployed
  const stage = typeof completed?.stage === 'string' ? completed.stage : null
  const weights = [
    ...epochFiles.map((name) => toPosix(relative(root, join(checkpointsDir, name)))),
    ...trainWeights.map((name) => toPosix(relative(root, join(absolute, 'train', 'weights', name)))),
  ]

  return {
    id: `paper:${group.key}:${stageDir}`,
    // 一个 stage 一个条目：组名 + 阶段名，否则 18 条同组条目在侧栏里完全同名、无法分辨
    name: stage ? `${group.label} · ${stage}` : group.label,
    group: group.key,
    groupLabel: group.label,
    family: group.key,
    algorithm: group.label,
    stage,
    // sNN 里的 NN。只有系列组有；模型库靠它判断「哪一个才是训练到底的那个权重」。
    stageIndex: Number(String(stageDir).replace(/^s/i, '')) || 0,
    seed: 202608281,
    epoch,
    plannedEpochs: planned,
    completedEpochs: num(completed?.epochs),
    completion: completed?.status === 'completed' ? `固定 e${num(completed?.epochs) ?? epoch}` : '状态未记录',
    resolution: 640,
    map5095: deployed?.map5095 ?? null,
    rawMap5095: metrics.raw?.map5095 ?? null,
    // 旧版模型页把「运行最高 val mAP」单列一行；这里换成原生输出（未含 SeedSAM）的宏平均，
    // 与部署口径并列才有意义，不能把同一个数写两遍。
    runBestMap5095: metrics.raw?.map5095 ?? null,
    ap95: deployed?.ap95 ?? null,
    rawAp95: metrics.raw?.ap95 ?? null,
    // 方案详情/评估面板读的是 map 与 ap95；这里给同一套指标，避免显示成「未评测」。
    map: deployed?.map5095 ?? null,
    boundary: null,
    // nc = 权重真实输出类数（见 PAPER_GROUPS 注释）；
    // classes / seenClasses = 该阶段已见类，只用于描述「学到哪一步」，不能当 nc。
    nc: group.nc ?? null,
    classes: deployed?.classes ?? [],
    seenClasses: deployed?.classes ?? [],
    seenClassIds: deployed?.ids ?? [],
    perClass: deployed?.perClass ?? null,
    deployedPerClass: deployed?.perClass ?? null,
    rawPerClass: metrics.raw?.perClass ?? null,
    balance: balanceOf(completed),
    // 系列组标记：paperModelCatalog 会用它回填 allClasses（全增量链的类清单）
    isSeries: true,
    // 默认不是终点；paperModelCatalog 汇总后会给每个阶梯臂标出唯一的终点条目
    isFinalStage: false,
    allClasses: [],
    allClassIds: [],
    metricNote: deployed?.note ?? null,
    // 兼容旧模型的字段
    code: primary,
    path: primary,
    checkpoint: primary,
    weights,
    type: `论文权重 · ${group.label}`,
    status: existsSync(resolve(root, primary)) ? '文件存在' : '缺失',
    description: group.note,
    // 没有 5095 时用一句话说清「为什么不适用」，而不是笼统的「未记录」
    noScoreReason: null,
    protocol: '指标取自该阶段 completed.json 的部署口径（含 SeedSAM 的输出）；仅核对文件存在，未加载权重复算',
    thesis: group.thesis,
    isLibraryEntry: true,
    isGl: stage === 'GL',
    fixedGlTools: stage === 'GL',
    isSegmenter: true,
    isAuxiliary: false,
    params: { imageSize: 640 },
    pipeline: [`${group.label}`, stage ? `阶段 ${stage}` : '阶段未记录', `固定 e${epoch ?? '—'}`, group.thesis].filter(Boolean),
  }
}

function listEntry(root, group, item) {
  const absolute = resolve(root, item.path)
  const exists = existsSync(absolute)
  const metrics = item.completed ? metricsOf(item.completed) : { deployed: null, raw: null }
  return {
    id: `paper:${group.key}:${item.key}`,
    name: item.name ?? group.label,
    group: group.key,
    groupLabel: group.label,
    family: group.key,
    algorithm: group.label,
    stage: item.stage ?? null,
    seed: item.seed ?? null,
    epoch: item.epoch ?? null,
    plannedEpochs: item.plannedEpochs ?? null,
    completedEpochs: item.completedEpochs ?? null,
    completion: item.completion ?? (exists ? '文件存在' : '缺失'),
    resolution: item.resolution ?? null,
    map5095: metrics.deployed?.map5095 ?? null,
    rawMap5095: metrics.raw?.map5095 ?? null,
    runBestMap5095: metrics.raw?.map5095 ?? null,
    ap95: metrics.deployed?.ap95 ?? null,
    rawAp95: metrics.raw?.ap95 ?? null,
    map: metrics.deployed?.map5095 ?? null,
    boundary: null,
    nc: item.nc ?? group.nc ?? null,
    classes: item.seenClasses ?? metrics.deployed?.classes ?? [],
    seenClasses: item.seenClasses ?? metrics.deployed?.classes ?? [],
    seenClassIds: item.seenClassIds ?? metrics.deployed?.ids ?? [],
    perClass: metrics.deployed?.perClass ?? null,
    deployedPerClass: metrics.deployed?.perClass ?? null,
    rawPerClass: metrics.raw?.perClass ?? null,
    balance: balanceOf(item.completed),
    isSeries: false,
    isFinalStage: false,
    allClasses: [],
    allClassIds: [],
    metricNote: metrics.deployed?.note ?? null,
    code: toPosix(item.path),
    path: toPosix(item.path),
    checkpoint: toPosix(item.path),
    weights: [toPosix(item.path)],
    type: item.type ?? `论文权重 · ${group.label}`,
    status: exists ? '文件存在' : '缺失',
    description: item.note ?? '',
    noScoreReason: item.noScoreReason ?? null,
    protocol: item.protocol ?? '仅核对文件存在，未加载权重复算',
    thesis: item.thesis ?? group.thesis,
    isLibraryEntry: true,
    isGl: item.isGl ?? false,
    fixedGlTools: item.isGl ?? false,
    isSegmenter: item.isSegmenter ?? true,
    isAuxiliary: item.isAuxiliary ?? false,
    params: { imageSize: item.resolution ?? 640 },
    pipeline: [group.label, item.pipeline ?? null, item.extra ?? null].filter(Boolean),
  }
}

// 扫描系列组（A1—A4 / BASE / A0）的 sNN 子目录。
function seriesEntries(root, group) {
  const base = resolve(root, group.root)
  if (!existsSync(base)) return []
  let names = []
  try {
    names = readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^s\d+$/i.test(entry.name))
      .map((entry) => entry.name)
  } catch { return [] }
  names.sort((left, right) => Number(left.slice(1)) - Number(right.slice(1)))
  return names.map((name) => seriesEntry(root, group, name)).filter(Boolean)
}
// EverSeedNet 分类对照：stage_NN/fixed_e30.pt。这些是分类模型，不是分割器。
function clsEntries(root) {
  const base = resolve(root, CLS_ROOT)
  if (!existsSync(base)) return []
  let names = []
  try {
    names = readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^stage_\d+$/i.test(entry.name))
      .map((entry) => entry.name)
  } catch { return [] }
  names.sort((left, right) => Number(left.split('_')[1]) - Number(right.split('_')[1]))
  const group = PAPER_GROUPS.find((item) => item.key === 'CLS')
  return names.filter((name) => existsSync(join(base, name, 'fixed_e30.pt'))).map((name) => {
    const stageIndex = Number(name.split('_')[1])
    // 分类器的输出头 = 已经学过的类数：stage_00 输出 1 类，stage_18 输出 19 类。
    // 这不是猜 —— `result.json` 的 per_class 长度与 stage 编号一一对应（判过）。
    // 所以这里的 nc 与 seenClasses 天然相等，不会出现「NC 19 / 已见 0 类」这种自相矛盾的显示。
    const reported = clsSeenClasses(join(base, name, 'result.json'))
    const classes = reported.length ? reported : []
    const classCount = classes.length || stageIndex + 1
    return listEntry(root, group, {
      key: name,
      path: `${CLS_ROOT}/${name}/fixed_e30.pt`,
      // 目录名是 stage_NN（内部编号），显示成「第 N 阶段」；最后一个是第19阶段 GL
      name: `EverSeedNet · 第 ${stageIndex + 1} 阶段`,
      stage: `第 ${stageIndex + 1} 阶段`,
      epoch: 30,
      resolution: 224,
      nc: classCount,
      seenClasses: classes,
      type: '分类对照权重（非分割器）',
      note: 'SeedStudio 官方分类代码得到的 EverSeedNet 结果；第19阶段为 GL、固定 e30（原流程没有保存 best）',
      protocol: '分类 Top-1 口径，不是 mask AP；不能与分割指标横比',
      isSegmenter: false,
      // 分类器只有 Top-1 准确率，没有 mask AP。硬填一个 5095 就是伪造指标。
      noScoreReason: '分类器只有 Top-1 口径，没有 mask AP；不能与分割指标横比',
    })
  })
}

// CLS 阶段自报的已见类：`result.json` 的 `per_class[].class_name`。
// 读不到就返回空数组（调用方按 stage 编号兜底），不编造名字。
function clsSeenClasses(file) {
  if (!existsSync(file)) return []
  try {
    const perClass = JSON.parse(readFileSync(file, 'utf8')).per_class
    if (!Array.isArray(perClass)) return []
    return perClass.map((row) => String(row?.class_name ?? '').trim()).filter(Boolean)
  } catch { return [] }
}

// GL 档自报的已见类：权重所在阶段目录的 `evaluation/report.json` 里 `seen_classes` / `seen_class_ids`。
// 路径是 `<阶段>/checkpoints/window_e040.pt`，所以阶段目录是权重的上两级，再上两级才是组根 ——
// 直接取检查点的 `../..` 即可。读不到就返回空数组，让界面显示「未记录」而不是编一个类名。
function glSeenClasses(checkpointPath) {
  const stageDir = resolve(dirname(checkpointPath), '..')
  const file = join(stageDir, 'evaluation', 'report.json')
  if (!existsSync(file)) return { classes: [], ids: [] }
  try {
    const report = JSON.parse(readFileSync(file, 'utf8'))
    const classes = Array.isArray(report.seen_classes) ? report.seen_classes.map((name) => String(name).trim()).filter(Boolean) : []
    const ids = Array.isArray(report.seen_class_ids) ? report.seen_class_ids.filter((id) => Number.isInteger(id)) : []
    return { classes, ids }
  } catch { return { classes: [], ids: [] } }
}

// 模型库只放「训练到底」的权重：累计阶梯臂每臂一个。
//
// 为什么不把 s01—s17 也列出来：它们是同一次训练里的中间检查点（window_e030.pt × 18 个），
// 在模型库里的唯一作用是让清单里一多半是同一模型的半成品，选模型时全是噪音。
// 逐阶段数值仍有研究价值，但要查就去 final/模型工作台5095汇总_20261113.md，
// 不该混在「拿来用的权重」清单里。
//
// A0 的 19 个 sNN 不是阶段而是 19 个独立的单类模型，所以不过滤。
const LADDER_GROUPS = new Set(['A1', 'A2', 'A3', 'A4'])

export function finalStagesOnly(entries) {
  return entries.filter((entry) => !LADDER_GROUPS.has(entry.group) || entry.isFinalStage)
}

export function paperModelCatalog(root) {
  const entries = []
  for (const group of PAPER_GROUPS) {
    if (group.kind === 'series') entries.push(...seriesEntries(root, group))
  }

  const glGroup = PAPER_GROUPS.find((item) => item.key === 'GL')
  for (const tier of GL_TIERS) {
    // 每个 GL 档的阶段目录里**可能**有 `evaluation/report.json`，它写明 `seen_classes`。
    // 实测十档里只有一档留了这份报告 —— 其余的按条目语义兜底：
    // 这一档的名字就叫「GL · N 张」，它这一轮只喂了 GL 一个类（nc=19 的输出头、只训 GL），
    // 所以已见类就是 `['GL']`。这不是猜：有报告的那一档写的正是 `seen_classes: ["GL"]`。
    const seen = glSeenClasses(resolve(root, tier.path))
    entries.push(listEntry(root, glGroup, {
      key: `gl${tier.n}-${tier.pipeline === 'COCO 离线' ? 'coco' : 'linked'}`,
      path: tier.path,
      name: `GL · ${tier.n} 张 · ${tier.pipeline}`,
      stage: 'GL',
      epoch: 40,
      resolution: 640,
      isGl: true,
      // 这 10 个权重的输出头是 19 类，但这次训练只喂了 GL 一个类 —— 两者要分开写，
      // 否则「已见 1/19」会被读成「权重只认 1 类」。
      seenClasses: seen.classes.length ? seen.classes : ['GL'],
      seenClassIds: seen.ids.length ? seen.ids : [18],
      pipeline: `${tier.n} 张 GL 训练图`,
      note: tier.pipeline === 'COCO 离线' ? 'COCO 初始化后离线监督训练的原生参照' : '从 HG-e40 父模型续接的增量扩类',
      protocol: '固定 e40；与当前十九类 A4-e30 不是同一个模型，不能互相替代',
      // 这 10 个权重当时没有落 metrics 文件，界面上要如实说「未保存」，
      // 不能写「未记录」—— 那会被当成读取失败。
      noScoreReason: '这批权重没有保存评测指标（固定 e40，与当前十九类 A4-e30 不是同一模型）',
    }))
  }

  entries.push(...clsEntries(root))

  const phenoGroup = PAPER_GROUPS.find((item) => item.key === 'PHENO')
  entries.push(listEntry(root, phenoGroup, {
    key: 'pheno-hg-e34',
    path: PHENO_PATH,
    name: '表型源模型 · HG-e34',
    stage: 'HG',
    epoch: 34,
    resolution: 640,
    note: '4.6 自动表型与 GL GWAS 的源模型；不能换成十九类 A4 后仍声称同一批源结果',
    protocol: '早期四类口径；仅核对文件存在',
    thesis: '4.6 · 附录F',
    noScoreReason: '历史表型源模型，只核对过文件存在，未复算指标',
  }))

  const auxGroup = PAPER_GROUPS.find((item) => item.key === 'AUX')
  for (const item of AUX_ENTRIES) {
    entries.push(listEntry(root, auxGroup, {
      ...item,
      type: item.key === 'sam' ? 'SAM 后端权重（非分割器）' : '辅助网络权重（非分割器）',
      isSegmenter: false,
      isAuxiliary: true,
      resolution: item.key === 'cnn' ? 96 : 1024,
      protocol: '仅核对文件存在，未加载权重复算',
      // 辅助网络不是分割主模型，没有 5095 这一说
      noScoreReason: item.key === 'sam' ? 'SAM 框提示分割后端，不是分割主模型' : '选图辅助网络，不是分割主模型',
    }))
  }

  // 系列组的「全类清单」：nc 是输出头的类数（十九类增量链全程 19），
  // 但单个 stage 的 seen_classes 只有当时学过的类（s01 只有 2 个）。
  // 详情页要列「NC 到底都是什么」，就必须用整条链的清单，所以取该组里见过最多的那个阶段回填。
  // 不这样做的话，s01 页面会写「NC=19 · 只列出 2 个类」，看起来像数据缺失。
  //
  // 同时标出「终点条目」：累计阶梯臂（A1—A4）每臂只留训练到底的那一个权重进模型库，
  // s01—s17 只是同一次训练过程中的中间检查点。
  for (const group of PAPER_GROUPS) {
    if (group.kind !== 'series') continue
    const groupEntries = entries.filter((entry) => entry.group === group.key)
    if (!groupEntries.length) continue

    if (LADDER_GROUPS.has(group.key)) {
      // 累计阶梯：整条链共用一个输出头，所以全类清单取「见过最多」的那个阶段。
      const widest = groupEntries.reduce(
        (best, entry) => ((entry.seenClasses?.length ?? 0) > (best?.seenClasses?.length ?? 0) ? entry : best),
        null,
      )
      const allClasses = widest?.seenClasses ?? []
      const allClassIds = widest?.seenClassIds ?? []
      for (const entry of groupEntries) {
        entry.allClasses = allClasses
        entry.allClassIds = allClassIds
      }

      const finalEntry = groupEntries.reduce((best, entry) => {
        const seen = entry.seenClasses?.length ?? 0
        const bestSeen = best?.seenClasses?.length ?? -1
        // 先比见过的类数（「训练全部的」），再比阶段序号，最后比 epoch
        if (seen !== bestSeen) return seen > bestSeen ? entry : best
        if (entry.stageIndex !== best.stageIndex) return entry.stageIndex > best.stageIndex ? entry : best
        return (entry.epoch ?? 0) > (best.epoch ?? 0) ? entry : best
      }, null)
      if (finalEntry) {
        finalEntry.isFinalStage = true
        // 只留一个阶段之后，阶段名（s18 的 stage 是「GL」，因为它是第 19 个新类）
        // 会被误读成「GL 档模型」—— 而真正的 GL 档是另一个组（GL · N 张 · COCO 离线）。
        // 所以终点条目改叫「19 类全量」，一眼能看出它是训练到底的那个。
        const nc = finalEntry.nc
        const seen = finalEntry.seenClasses?.length ?? 0
        if (nc && seen >= nc) finalEntry.name = `${group.label} · ${nc} 类全量`
      }
    } else {
      // 非阶梯系列（A0）：sNN 不是训练阶段，而是 19 个各自独立的单类模型。
      // 因此「全类清单」就是它自己那一个类 —— 不能沿用上面的「取最宽阶段」，
      // 否则每个 A0 条目都会继承第一条（s00 = GL）的类名，
      // 表现为「Wax Gourd 模型 · 类别 GL」这种自相矛盾的显示。
      for (const entry of groupEntries) {
        entry.allClasses = entry.seenClasses ?? []
        entry.allClassIds = entry.seenClassIds ?? []
        // 每个 A0 模型自己就是「训练到底」，不需要再挑终点
        entry.isFinalStage = true
      }
    }
  }

  const groupOrder = Object.fromEntries(PAPER_GROUPS.map((group, index) => [group.key, index]))
  return entries.sort((left, right) => {
    const byGroup = (groupOrder[left.group] ?? 99) - (groupOrder[right.group] ?? 99)
    if (byGroup) return byGroup
    const leftIndex = Number((left.stage ?? '').match(/\d+/)?.[0] ?? 0)
    const rightIndex = Number((right.stage ?? '').match(/\d+/)?.[0] ?? 0)
    return (left.epoch ?? 0) - (right.epoch ?? 0) || left.path.localeCompare(right.path)
  })
}

// 供页面显示的只读审计：每个组实际扫到多少条、目录在不在。
export function paperGroupAudit(root) {
  return PAPER_GROUPS.map((group) => {
    const target = group.root ? resolve(root, group.root) : group.key === 'CLS' ? resolve(root, CLS_ROOT) : null
    return {
      key: group.key,
      label: group.label,
      thesis: group.thesis,
      root: group.root ?? (group.key === 'CLS' ? CLS_ROOT : group.key === 'PHENO' ? PHENO_PATH : group.key === 'AUX' ? '.' : null),
      exists: target ? existsSync(target) : true,
    }
  })
}

export { dirname }
