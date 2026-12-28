import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, createWriteStream, writeFileSync, readdirSync, readFileSync, copyFileSync } from 'node:fs'
import { delimiter, isAbsolute, relative, resolve, join } from 'node:path'
import { listSets } from './datasetSets.js'
import { createDatasetWorkspace } from './datasetWorkspace.js'
import { labelMeToYolo } from './src/datasetTools.js'
import { archiveFinalStage, modelRootOf, nextRunId, runRootOf, stageOfPath } from './runStore.js'
import { CROP_ORDER, cropDirs, datasetPathOf, datasetRootOf, describeTree, isValidDatasetId, trainingTarget } from './datasetTree.js'
import { datasetsRootOf } from './dataLayout.js'
import { ARM_TABLE, armOf, BASE_ARM, INCREMENTAL_ARMS, isRegisteredArm, MCL_KEY, mclAllowedFor, MODULE_KEYS, MODULE_LABELS, moduleDependencyError } from './src/trainingModules.js'
import { DEFAULT_PYTHON, resolvePython } from './serverConfig.js'

// 保持原有服务端导出兼容；页面直接使用同一份纯开关规则。
export { ARM_TABLE, armOf, BASE_ARM, INCREMENTAL_ARMS, isRegisteredArm, MCL_KEY, MODULE_KEYS, MODULE_LABELS, VF3_ARM } from './src/trainingModules.js'

const routes = ['GL', 'FQ', 'HL', 'HG']
// 这两个内置起始权重的路径**按布局根拼**，不写死整串相对路径。
// 写死整串的话，数据布局一改（data/run → data/model/process）就得改代码，
// 而且开发机与自包含包会对不上。
//   root: 'process'   —— 过程目录（训练产物）下的包
//   root: 'library'   —— 模型库（归档副本）下的包
//   root: 'workspace' —— 工作区里的其它位置（再尝试上一级，见 initialModelPath）
const initialModels = {
  // GL 基准属中间阶段，留在过程目录里；模型库只保留最终阶段。
  b1_gl: { root: 'process', path: 'run01/GL/seed_202608281/weights/best.pt' },
  // 注意路径**不能带 `../`**：自包含包里工作区就是顶层，一跳出去就出包了。
  // 这个权重在原始数据根里也是缺失的，所以它本来就不会出现在下拉里。
  gl_1280: { root: 'workspace', path: 'new20261001/lambda/00_GL1280_MOTHER_seed202608281/weights/best.pt' },
}
const followUpModels = {
  'EXP1|B|B1|NC4|R640|GL-FQ-HL-HG': { label: 'B1 · 顺序微调 (HG 终态)', root: 'library', checkpoint: 'run01__HG/weights/best.pt', imageSize: 640 },
}
const trainingCrops = ['GL', 'FQ', 'HL', 'HG']

// 把 { root, path } 解析成磁盘绝对路径。
//
// 三种 root 都来自 dataLayout（单一真相）。另外还有两个**只读回退**，刻意加上：
//   · `process` 找不到时再看旧的 `data/run`；
//   · `workspace` 找不到时再看**上一级**（GL-1280 那份权重在数据根上一级）。
//
// 为什么允许回退：这两个内置映射只在「没有传 checkpoints 清单」时才用（真正的
// 优先级永远来自 paperModelCatalog + 模型库）。开发机上的 493 GB 数据根没做迁移
// ——搬一次 104 GB 训练产物不值得，而它现在只用来给打包脚本供数据。所以这里
// 两手都试，**规范化成工作区相对路径**再对外给，不把绝对路径漏到页面与测试里。
function layoutPathOf(root, entry) {
  const rel = entry.path ?? entry.checkpoint ?? ''
  const candidates = []
  if (entry.root === 'process') candidates.push(resolve(runRootOf(root), rel), resolve(root, 'data', 'run', rel))
  else if (entry.root === 'library') candidates.push(resolve(modelRootOf(root), rel), resolve(root, 'data', 'model', rel))
  else candidates.push(resolve(root, rel), resolve(root, '..', rel))
  return candidates.find((path) => existsSync(path)) ?? candidates[0]
}

// 把解析结果换回工作区相对路径（页面与测试都按相对路径看权重）。
function relativeModelPath(root, entry) {
  return relative(root, layoutPathOf(root, entry)).split('\\').join('/')
}

// ── 模块配置与历史执行链 ──────────────────────────────────────────
// 页面规则（2026-11-15）：SeedSAM 可独立开；Balance 需要选图；MCL 需要三者全开。
// ARM_TABLE 仍只描述历史 A0—A4，合法的新组合可以生成配置，但不能冒用历史冻结清单。
// 三处真实的语义耦合（实现说明 §3.3 / §3.4 / §8.4）：
//   ① f3d（SeedSAM）开 → 反馈口径切到 f3d_final，会反向影响 Balance 动作与 final-best；
//   ② mcl 复用 Balance 的 B_w / q_{w,c}，且边样本**非附加**（计入原配额）；
//   ③ balance 关 → λ 严格 0、教师不建立，故 irpd 跟随 balance。

// ── 第四模块 MCL（误判联动层 / 有向混淆边回放）──────────────────────
// 它不在 MODULE_KEYS 里，因为它只出现在 A4_FULL 这一档（A3_F3D 再累加 mcl）。
// 执行目录链上由 trainer.linked_builder 用 AST 注入 v_link_runner.py 的 5 个定义，
// 边表写 edge_masses.json，并有「数量与身份」硬校验；
// B08 campaign 链没有这条通道，选了会如实报阻塞。
export const MCL_EDGE_SHARE = 0.30
// campaign 的 seed 是实验协议的一部分（原链固定 202608281），页面不开放改它。
export const CAMPAIGN_SEED = 202608281

// 预检查超时：只读清单 + 扫描 3751 份标签，正常几十秒到几分钟。
export const NEWTRAIN_PREFLIGHT_TIMEOUT_MS = 30 * 60 * 1000

// 本页的模块组合是否满足严格 A3 协议（补改意见 §5：
// 「页面、Node、Python 和实跑报告全部按同一模块组合区分 arm，
//   同时单独记录是否满足固定 A3 协议」）。
//
// Python 侧 `runner.classify_arm()` 是权威判定；这里是它的**镜像**，用于在页面上
// 提前显示。两边的规则必须一致：五项全开 + MCL 关 + 顺序对 + λ0=30。
export function strictA3Problems({ modules, mcl, order, lambda0 }) {
  const problems = []
  if (!modules?.selector) problems.push('选图回放未开')
  if (!modules?.balance) problems.push('Balance 未开（IRPD 依赖 Balance）')
  if (!modules?.seedSam) problems.push('SeedSAM 未开')
  if (mcl) problems.push('MCL 开着（A3 不启用 MCL）')
  if (Array.isArray(order)) {
    if (order.length !== ORIGINAL_FLOW_ORDER.length) {
      problems.push(`顺序 ${order.length} 项，§2 要求 ${ORIGINAL_FLOW_ORDER.length} 项`)
    } else if (order.some((crop, index) => crop !== ORIGINAL_FLOW_ORDER[index])) {
      problems.push('顺序不等于 §2 的固定 26 类')
    }
  }
  if (Math.abs(Number(lambda0 ?? 0) - 30) > 1e-9) {
    problems.push(`λ0=${lambda0}（严格 A3 要求 30）`)
  }
  return problems
}

// ── P0-1 常量：锁定起点 与 历史冻结成员 ────────────────────────────────
//
// 指导 P0-1：「在严格 A3 入口提供并锁定经过校验的 COCO yolo11n-seg.pt。」
// 那份权重**不进 catalog**（只读取用），所以显式给一个**锁定条目**，
// 不依赖 yoloModels / models 两个 catalog。
//
// 具体路径**不写死开发机目录**（开源/换机必然失效），由 createTrainingRunner 内部
// 按候选顺序解析：环境变量 → 模型库里的 COCO 空基线包 → 数据根下的同名文件。
export const STRICT_A3_START_ID = 'strict-a3-coco'
export const STRICT_A3_START_LABEL = 'yolo11n-seg.pt（固定 COCO 起点 · 只读）'
export const STRICT_A3_DATA_ROOT_ID = 'historical-frozen-manifests'

/**
 * 严格 A3 锁定起点的候选路径（第一个存在的即用）。
 *
 * 为什么给多个：这份权重不属于任何"训练产物"，各环境的存放位置不同 ——
 *   · `SEEDS_STRICT_A3_START`：部署方显式指定；
 *   · 模型库里的 COCO 空基线包（`yolo11n-seg__empty-baseline`，随包/可重建）；
 *   · 数据根下的 `yolo11n-seg.pt`（用户自己放的）。
 * 都没有时报错会把「查过哪些路径」全部列出，而不是指一个不存在的开发机绝对路径。
 */
export function strictA3StartCandidates(root, options = {}) {
  const list = []
  if (options.strictA3Start) list.push(String(options.strictA3Start))
  else {
    if (process.env.SEEDS_STRICT_A3_START) list.push(process.env.SEEDS_STRICT_A3_START)
    list.push(resolve(root, 'data', 'model', 'library', 'yolo11n-seg__empty-baseline', 'weights', 'yolo11n-seg.pt'))
    list.push(resolve(root, 'yolo11n-seg.pt'))
  }
  return list
}

// 小工具：Node 侧核对起点 SHA（避免为此引入额外依赖）
function sha256Of(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

// ── 新训练入口（tools/newtrain_hyperparam_v2.py）的默认值 ────────────────
// 下面这几个是指导 20261129 §3 的**固定值**，不是随便选的兜底：
//   epochs 30（每阶段 30 个实际 epoch，禁用早停）、imgsz 640、batch/nbs 16、
//   lr0 0.003、freeze 10（冻结编号 0–9 的模块，不是冻结 10 轮）。
// 页面改了任何一个，脚本会要求显式 --allow-nonstandard-params；
// **Node 侧不会替用户加这个开关**（§3 明确禁止自动放行）。
export const NEWTRAIN_EPOCHS_DEFAULT = 30
export const NEWTRAIN_IMGSZ_DEFAULT = 640
export const NEWTRAIN_BATCH_DEFAULT = 16
export const NEWTRAIN_LR0_DEFAULT = 0.003
export const NEWTRAIN_FREEZE_DEFAULT = 10

// tools/a4_repro/runner.py::TRAIN_ARGS 与 config.py::ORDER 的镜像，
// 只用于页面侧的一致性提示（真正的判定在 Python 侧）。
export const NEWTRAIN_STANDARD = Object.freeze({
  epochs: NEWTRAIN_EPOCHS_DEFAULT,
  imgsz: NEWTRAIN_IMGSZ_DEFAULT,
  batch: NEWTRAIN_BATCH_DEFAULT,
  lr0: NEWTRAIN_LR0_DEFAULT,
  freeze: NEWTRAIN_FREEZE_DEFAULT,
})

// 指导 20261129 §2：固定 26 类学习顺序（逐项比对用）。
export const ORIGINAL_FLOW_ORDER = Object.freeze([
  'Bitter Gourd', 'Bottle Gourd', 'Corn', 'Cucumber', 'Hyacinth Bean',
  'Malabar Spinach', 'Okra', 'Papaya', 'Pea', 'Pumpkin',
  'Ribbed Gourd', 'Snake Gourd', 'Sponge Gourd', 'String Bean', 'Wax Gourd',
  'FQ', 'HL', 'HG', 'GL',
  'Faba Bean', 'Sunflower', 'Soybean', 'Watermelon', 'Peanut',
  'Rice_MetriFuse', 'Grape_Portuguese',
])

// 指导 20261129 §4.1：蚕豆只有 78 张训练图、没有独立 val，只走训练拟合通道。
export const FIT_ONLY_CROPS = Object.freeze(['Faba Bean'])

// 指导 20261129 §9：COCO 基线的固定 SHA256。起点权重不是它就会被 §4.1 拦下。
export const COCO_BASELINE_SHA256 = '55ed65c56c91713d23e8402371c6c49a6fd84f257f7dce452e8d70e41dcbe152'

// ── 四个可调超参数：seed / epochs / batch / imgsz ────────────────
// 面向开发与类增量实验，这四个参数由页面给、接口收、脚本吃，**不读历史脚本的 argparse 来锁 UI**。
// 每条链的落地方式（真实差异，不说假话）：
//   · campaign 链 → --seed / --epochs / --batch / --imgsz（h_final_campaign.py 全都有）
//   · D10 链     → --epochs / --batch / --imgsz + 环境变量 D_SEED（d_gen_train.py 的 SEED 读 D_SEED）
//   · exec 链    → run.py 只有 action/--seed/--arm，四个参数里只有 seed 能传；其余由冻结协议决定，
//                  这条链只用于复现历史实验，被选中时会如实报 warning。
export const SEED_DEFAULT = CAMPAIGN_SEED
export const BATCH_MAX = 64
// 历史发布值；D10 / campaign 链不传时沿用它，保证旧调用不报错、行为可回溯。
// 新训练入口不用这个值 —— 它走 NEWTRAIN_BATCH_DEFAULT（指导 §4.3 的 16）。
export const BATCH_DEFAULT = 2

export function seedOf(request) {
  const raw = request?.seed
  if (raw === undefined || raw === null || raw === '') return SEED_DEFAULT
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > 2147483647) throw new Error('seed 需为 1–2147483647 的整数')
  return value
}

export function mclOf(request) {
  const raw = request?.[MCL_KEY]
  if (raw === undefined || raw === null) return false
  if (typeof raw !== 'boolean') throw new Error('MCL 开关格式无效')
  return raw
}

// B08 campaign 链的可调项（只有这些是真正存在的命令行参数）。
export const CAMPAIGN_DEFAULTS = { controller: 'effect', feedbackPanel: 'mixed', initialLambda: 30, band: 2, coverageRotation: false, cnnEpochs: 20 }
export function algorithmsOf(request) {
  const raw = request?.algorithms
  if (raw === undefined || raw === null) return { ...CAMPAIGN_DEFAULTS }
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('算法参数格式无效')
  const unknown = Object.keys(raw).filter((key) => !(key in CAMPAIGN_DEFAULTS))
  if (unknown.length) throw new Error(`未知的算法参数：${unknown.join('、')}`)
  const controller = raw.controller ?? CAMPAIGN_DEFAULTS.controller
  const feedbackPanel = raw.feedbackPanel ?? CAMPAIGN_DEFAULTS.feedbackPanel
  if (!['effect', 'off'].includes(controller)) throw new Error('Balance 控制器须为 effect 或 off')
  if (!['mixed', 'fixed'].includes(feedbackPanel)) throw new Error('反馈面板须为 mixed 或 fixed')
  const initialLambda = Number(raw.initialLambda ?? CAMPAIGN_DEFAULTS.initialLambda)
  if (!Number.isFinite(initialLambda) || initialLambda < 0 || initialLambda > 1000) throw new Error('初始 λ 須为 0–1000 的数值')
  const band = Number(raw.band ?? CAMPAIGN_DEFAULTS.band)
  if (!Number.isInteger(band) || band < 1 || band > 16) throw new Error('边界带宽须为 1–16 的整数像素')
  const cnnEpochs = Number(raw.cnnEpochs ?? CAMPAIGN_DEFAULTS.cnnEpochs)
  if (!Number.isInteger(cnnEpochs) || cnnEpochs < 1 || cnnEpochs > 200) throw new Error('CNN 预训练轮数须为 1–200 的整数')
  const coverageRotation = raw.coverageRotation ?? CAMPAIGN_DEFAULTS.coverageRotation
  if (typeof coverageRotation !== 'boolean') throw new Error('覆盖轮换开关格式无效')
  return { controller, feedbackPanel, initialLambda, band, coverageRotation, cnnEpochs }
}

// 读取并校验模块开关；缺省全关（保持现有 D10 行为不变）。
export function modulesOf(request) {
  const raw = request?.modules
  if (raw === undefined || raw === null) return Object.fromEntries(MODULE_KEYS.map((key) => [key, false]))
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('模块开关格式无效')
  const unknown = Object.keys(raw).filter((key) => !MODULE_KEYS.includes(key))
  if (unknown.length) throw new Error(`未知的模块开关：${unknown.join('、')}`)
  return Object.fromEntries(MODULE_KEYS.map((key) => [key, raw[key] === true]))
}

// ── Balance 强度：页面上的 0–1 滑条 ──────────────────────────────────
// Balance 在链上真正落到两个量：IRPD 蒸馏权重 λ 与控制器开关（--controller）。
// 这里把滑条映射到文档给出的 λ 区间，映射关系写死在这里，页面只显示不回算：
//   0.0 → 关闭（λ=0 且 --controller off，即 A1 的配置）
//   0.3 → λ=30（文档默认初值，A2/A3/A4 采用的设置）
//   1.0 → λ=100（文档规定的 λ 上限）
export const BALANCE_KEY = 'balanceStrength'
export const BALANCE_LAMBDA_MIN = 0
export const BALANCE_LAMBDA_DEFAULT = 30
export const BALANCE_LAMBDA_MAX = 100

export function lambdaOfBalance(strength) {
  if (!(strength > 0)) return 0
  return Math.round(BALANCE_LAMBDA_MIN + strength * (BALANCE_LAMBDA_MAX - BALANCE_LAMBDA_MIN))
}

export function balanceStrengthOf(request) {
  const raw = request?.[BALANCE_KEY]
  if (raw === undefined || raw === null) return null // 未提供 → 沿用旧字段（模块开关 + algorithms）
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error('Balance 强度须为 0–1 的数值')
  return value
}

// 把「三个模块开关 + Balance 滑条 + MCL 开关」解析成链路真正要用的控制量。
// 这是唯一入口，plan 与 launch 都走它，页面预览的配置就等于实跑的配置。
export function controlsOf(request) {
  const modules = modulesOf(request)
  const algorithms = algorithmsOf(request)
  const balanceStrength = balanceStrengthOf(request)

  if (balanceStrength !== null) {
    // 滑条是 Balance 的唯一来源：>0 即开启，并同时决定 λ 与控制器开关。
    modules.balance = balanceStrength > 0
    algorithms.initialLambda = lambdaOfBalance(balanceStrength)
    algorithms.controller = balanceStrength > 0 ? 'effect' : 'off'
  } else if (!modules.balance) {
    // 老字段兼容：关 Balance 时同样保证零 λ，不让独立 SeedSAM 偷带默认 λ=30。
    algorithms.controller = 'off'
    algorithms.initialLambda = 0
  }

  const mcl = mclOf(request)
  const dependencyError = moduleDependencyError(modules, mcl)
  if (dependencyError) throw new Error(dependencyError)
  // SeedSAM 独立组合合法；是否有对应的冻结任务留给执行器判断。
  const arm = armOf(modules, mcl)
  return {
    modules,
    algorithms,
    balanceStrength,
    mcl,
    // 文档 §3.2：balance 关 → λ 严格 0 且教师不建立，所以 irpd 永远跟随 balance。
    irpd: modules.balance === true,
    arm,
    // 文档 §3.3：SeedSAM 切换评价与反馈口径（f3d_final ↔ raw_frozen），不只是输出后处理。
    feedbackMetric: modules.seedSam ? 'f3d_final' : 'raw_frozen',
    mclAllowed: mclAllowedFor(modules),
    // 只表示与历史 A1—A4 匹配，不等于允许重跑已完成任务。
    registered: isRegisteredArm(arm),
  }
}

// 配置合法不代表已有可执行任务；只在历史执行器边界使用这个提示。
export function missingArmError(onKeys) {
  // 按阶梯顺序展示（选图回放 → Balance → SeedSAM → MCL），不按 MODULE_KEYS 的声明顺序，
  // 免得同一种组合因为数组顺序不同而显示成两种样子。
  const order = ['selector', 'balance', 'seedSam', MCL_KEY]
  const sorted = [...onKeys].sort((a, b) => order.indexOf(a) - order.indexOf(b))
  const have = sorted.length ? sorted.map((key) => MODULE_LABELS[key] ?? 'MCL').join(' + ') : '全关'
  return `「${have}」是合法模块组合，SeedSAM 不依赖选图回放或 Balance；但当前历史执行链仅注册 ${INCREMENTAL_ARMS.join(' / ')}，没有此组合的独立训练任务。可保存配置，启动前需另行注册新任务，不能借用 A3_F3D、改写冻结清单或重跑已通过实验。`
}

function workspacePath(root, value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('训练目录不能为空')
  const path = resolve(root, value)
  const remaining = relative(root, path)
  if (remaining.startsWith('..') || isAbsolute(remaining)) throw new Error('训练目录必须位于工作区内')
  return path
}

// 工作区相对路径（正斜杠），页面与配置里统一用它。
function rel(root, target) {
  return relative(root, target).split('\\').join('/')
}

function datasetLayout(folder) {
  return [['images/train', 'images/val'], ['train/images', 'val/images']]
    .find(([train, val]) => existsSync(join(folder, train)) && existsSync(join(folder, val)))
}

function pairedImages(images, labels, pirCompatible = false) {
  if (!existsSync(images) || !existsSync(labels)) return false
  return readdirSync(images).some((file) => (pirCompatible ? /\.jpg$/i : /\.(jpg|jpeg|png)$/i).test(file) && existsSync(join(labels, file.replace(/\.[^.]+$/, '.txt'))))
}

// 配对的图片张数（界面要显示真实数字，不能只给 true/false）。
function pairedCount(images, labels) {
  if (!existsSync(images) || !existsSync(labels)) return 0
  try {
    return readdirSync(images).filter((file) => /\.(jpg|jpeg|png)$/i.test(file) && existsSync(join(labels, file.replace(/\.[^.]+$/, '.txt')))).length
  } catch { return 0 }
}

function number(value, name, minimum, maximum, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum || (integer && !Number.isInteger(value))) throw new Error(`${name} 超出允许范围`)
  return value
}

// 数据集实际拥有的作物（自动探测，不再写死四类）。
// 返回 [{ name, counts: {train,val,test} }]，顺序沿用 dataset.json 的 order。
export function treeCropsOf(root, treeId) {
  const tree = describeTree(root, treeId)
  if (!tree) throw new Error(`数据集不存在：${treeId}`)
  const byName = new Map(tree.crops.map((crop) => [crop.name, crop]))
  const ordered = tree.order.filter((name) => byName.has(name)).map((name) => byName.get(name))
  const rest = tree.crops.filter((crop) => !tree.order.includes(crop.name))
  return [...ordered, ...rest]
}

// 数据集的类别表：优先用数据集自报的（dataset.json / protocol.json / data_manifest.json）。
//
// 为什么不能一律用 CROP_ORDER：19 类快照的标签 ID 是「增量引入顺序」
//（0=Bitter Gourd … 15=FQ 16=HL 17=HG 18=GL），与本应用的 GL=0/FQ=1/HL=2/HG=3 完全不同。
// 套错类别表会让 GL 的标签 0 被当成 Bitter Gourd，训出来的模型直接是错的。
export function classMapOf(root, treeId) {
  if (!treeId) return { names: [...CROP_ORDER], nc: CROP_ORDER.length }
  const tree = describeTree(root, treeId)
  if (!tree) throw new Error(`数据集不存在：${treeId}`)
  const names = Array.isArray(tree.names) && tree.names.length ? tree.names : [...CROP_ORDER]
  return { names, nc: names.length }
}

function yamlNames(names) {
  return names.map((name, index) => `  ${index}: ${name}`).join('\n')
}

export function createTrainingRunner(root, options = {}) {
  // 两个代码根：
  //   cil      —— 旧实验工作区（还留着 run_d7a_stage.py、MEMORY 与部分历史产物供 D10 链使用）
  //   b08Code  —— **B08 交付包**，现为方法基准（final交付文件/BEST_ALGORITHM_CIL_B08_20261028），
  //               campaign 链与 D10 的 d_gen_train.py 都已迁到这里。
  const cil = resolve(root, '过程结果/CIL_20260910')
  const b08Code = options.b08Code || resolve(root, 'final交付文件', 'BEST_ALGORITHM_CIL_B08_20261028', 'code')
  // 交付包里的公共模块目录（checkpoint_adapter_audit / instance_region_kd / d_gen_train …）。
  //
  // campaign 链启动的脚本是 `code/h_series/h_final_campaign.py`，它只把自己、`code/` 与
  // `code/g_series` 放进 sys.path —— **没有 cil_shared**。于是 `from checkpoint_adapter_audit
  // import audit_one` 直接 ModuleNotFoundError（实测 run04/train.log）。脚本是历史交付源码，
  // 不去改它，改从进程环境把目录喂进去：PYTHONPATH 比脚本目录后、比 site-packages 前，够用。
  //
  // 用 delimiter 拼（Windows ';' / POSIX ':'），并保留调用方原有的 PYTHONPATH。
  // 去重：如果 shell 里已经指过同一个目录，别让它在 PYTHONPATH 里出现两次。
  const cilShared = join(b08Code, 'cil_shared')
  const pythonPath = [...new Set([cilShared, ...(process.env.PYTHONPATH ?? '').split(delimiter)])]
    .filter((entry) => entry.trim())
    .join(delimiter)
  // B08 campaign 的数据根：交付包 RUN.md 指定的 clean_source（<作物>/images|labels/{train,val}）。
  // 位置随数据集根走 —— 现在是 `data/datasets/clean_source`。
  //
  // ⚠️ 它只是**缺省值**，不是写死的：请求带了 treeId（页面上的「选择数据集」）时，
  // 数据根换成那份数据集（见 campaignDataRootOf）。以前这里是唯一来源，于是
  // 「任何数据集选择都被忽略」—— 页面上改的超参数只能作用在那一份历史数据上。
  // 所有 `data/datasets/<id>` 都是同一个布局（`<作物>/images|labels/{train,val}`），
  // 所以换根不需要改脚本，`h_final_campaign.py --data-root` 本来就收这个参数。
  const b08DataRoot = options.b08DataRoot || join(datasetsRootOf(root), 'clean_source')
  // 训练产物先落过程目录 data/model/process/runNN/；训练结束后只把最终阶段归档进模型库。
  const runRoot = options.runRoot || options.outputRoot || runRootOf(root)
  const generatedRoot = options.generatedRoot || resolve(root, 'generated_datasets')
  const python = options.python || process.env.YOLO_TRAIN_PYTHON || resolvePython()
  const start = options.spawn || spawn
  // ── 模型库清单：每次调用都重新读一次 ────────────────────────────
  //
  // 为什么要懒刷新：训练完成的产物先进过程目录（data/model/process/runNN），用户在训练页把它
  // 归档进模型库（data/model/library）之后，**不需要重启服务**就应该能拿它当下一轮的起始权重。
  // 以前这里在创建时就固定成数组，归档完必须重启，链就断在半路。
  // options.checkpoints 既接受数组（老调用方式），也接受函数。
  const checkpointSource = typeof options.checkpoints === 'function' ? options.checkpoints : () => options.checkpoints
  let segmenters = null
  let models = []
  let yoloModels = []
  function refreshModels() {
    const supplied = checkpointSource()
    const suppliedCheckpoints = Array.isArray(supplied)
      ? supplied.filter((entry) => entry?.id && entry?.checkpoint && existsSync(resolve(root, entry.checkpoint)))
      : null
    segmenters = suppliedCheckpoints ? suppliedCheckpoints.filter((entry) => entry.isSegmenter !== false) : null
    models = segmenters
      ? segmenters.filter((entry) => entry.isGl).map((entry) => ({ id: entry.id, path: entry.checkpoint }))
      : Object.entries(initialModels).filter(([, entry]) => existsSync(layoutPathOf(root, entry))).map(([id, entry]) => ({ id, path: relativeModelPath(root, entry) }))
    yoloModels = segmenters
      ? segmenters.map((entry) => ({ id: entry.id, label: entry.name, checkpoint: entry.checkpoint, imageSize: entry.params?.imageSize || 640 }))
      : Object.entries(followUpModels).filter(([, entry]) => existsSync(layoutPathOf(root, entry))).map(([id, entry]) => ({ id, ...entry, checkpoint: relativeModelPath(root, entry), path: relativeModelPath(root, entry) }))
  }
  refreshModels()
  let job = null

  // 三个基础模块的执行链是 B08 campaign（h_final_campaign.py）。
  // 这里做两件事：① 只读审计脚本/数据是否齐备；② 把页面参数翻译成 campaign 的命令行。
  const campaignDir = join(b08Code, 'h_series')
  const CAMPAIGN_SCRIPTS = [
    ['campaign', 'h_final_campaign.py', '训练调度'],
    ['train', 'h_final_train.py', '连续训练器'],
    ['eval', 'h_final_eval.py', 'SeedSAM 评价'],
    ['data', 'h_final_data.py', '数据准备'],
    ['selection', 'h_unified_selection.py', '联合选图'],
    ['cnn', 'h_cnn.py', '结构 CNN'],
  ]
  // campaign 只读 <campaign 数据根>/<作物>/images|labels/{train,val} 的全图池（h_final_data 校验 JPEG）。
  //
  // 原先这里硬编码 trainingCrops（只有四类），于是 datasets/clean_source 里后来归档进去的
  // 另外 16 个作物在界面上根本不出现，看起来像「只认 GL/FQ/HL/HG」。现在改成扫目录：
  // 归档了什么就列什么。
  //
  // supported 只用于「标记哪些作物能直接跑 B08 链」：**上游写死的**，不是 UI 漏读。
  // h_final_campaign.py 里 ROUTES=('GL','FQ','HL','HG')、'nc':4，
  // 并且 `if stages != ROUTES[1:len(stages)+1]: raise ValueError`。
  // 所以界面上不拿它当「能不能选」的门槛 —— 全部作物都能排进顺序，
  // 不符合协议时由 campaignBlockers 说清原因，把判断权留给 Harness。
  const campaignPools = (dataRootArg = b08DataRoot) => {
    let entries = []
    try {
      entries = readdirSync(dataRootArg, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        // 一个子目录算不算作物，认两种 flat 写法（与 datasetTree.cropFoldersOf 同一判据）：
        //   <作物>/images         —— datasetBuilder / 归档快照
        //   <作物>/<split>/images —— datasetWorkspace.writeNamedDataset（页面「制作数据集」）
        // 只认第一种时，页面自己建的数据集在训练页上是「一个作物都没有」。
        .filter((name) => existsSync(join(dataRootArg, name, 'images'))
          || ['train', 'val', 'test'].some((split) => existsSync(join(dataRootArg, name, split, 'images'))))
    } catch { entries = [] }
    // 数据集自报的顺序（dataset.json 的 order）在前，其余按名字排 —— 与数据集页看到的一致
    const declared = poolClassNames(dataRootArg)
    const rank = (name) => { const index = declared.indexOf(name); return index < 0 ? 99 : index }
    entries.sort((left, right) => rank(left) - rank(right)
      || left.localeCompare(right, 'zh-CN', { numeric: true }))
    return entries.map((crop) => {
      const base = join(dataRootArg, crop)
      // split 目录用 cropDirs 解析，它认得 flat 的两种写法；
      // 手写 join(base,'images','train') 对页面「制作数据集」生成的结构会读成 0 张。
      const dirs = cropDirs(dataRootArg, crop)
      return {
        crop,
        // 能不能直接跑 B08 campaign 链（上游 ROUTES + nc=4 决定），只用于显示
        supported: trainingCrops.includes(crop),
        train: pairedImages(dirs.train.images, dirs.train.labels),
        val: pairedImages(dirs.val.images, dirs.val.labels),
        // test **不参与训练**，但必须被看见、被记下来：
        //   以前这里只有 train/val，于是「模型 ↔ 测试集」之间没有任何记录，
        //   想复现某个测试成绩只能自己去 data/ 里翻带 test: 的 YAML。
        //   现在按目录探测，0 张就是 0，不编造。
        test: pairedImages(dirs.test.images, dirs.test.labels),
        // 真实张数（界面直接显示，不用再猜）
        trainCount: pairedCount(dirs.train.images, dirs.train.labels),
        valCount: pairedCount(dirs.val.images, dirs.val.labels),
        testCount: pairedCount(dirs.test.images, dirs.test.labels),
        // 这个作物在数据集类别表里的类 ID（数据集自己声明的顺序）
        classId: declared.indexOf(crop),
        path: relative(root, base).split('\\').join('/'),
      }
    })
  }

  /**
   * 本次训练涉及的测试集：只报告，不自动跑。
   *
   * **为什么不在训练里跑测试**：测试的语义是「对最终模型做一次评估」，不是训练循环的一部分。
   * 中间阶段跑测试会得到「阶段模型的 test 分数」，那个数既不能当最终成绩，又容易被误读；
   * 而且每轮多出一段耗时（水稻那批 623 张尤其明显），评估的分辨率/阈值和训练也不是同一套。
   * 所以测试只在**全量训练结束、模型确定之后**做，由测试页单独发起。
   *
   * 这里只做一件事：把「该用哪批图测」记进产物，让成绩可追溯。
   */
  // A3 的测试集登记（§4.1）。
  //
  // **这里有个真实的语义错位**：老实现只统计「数据集文件夹里的 test」，那是 run11
  // 重划出来的（D26 有 73 张）。但 A3 的划分是从五份历史清单恢复的，它的 test 是
  // **90 张**（`inc29` 23 张 + `grape31` 67 张）。两者不是同一批图。
  //
  // 如果只记数据集那一份，产物里的 `test.total` 会指向一批**永远不会被用**的图，
  // 以后拿它去测就是在测错的集合。
  //
  // 所以这里**追加**而不是替换：原有 total / perCrop / datasets / reason 全部保留
  // （它们是「数据集里有什么」的事实），另加三个字段指明 A3 用的是哪一份。
  function a3TestPlan(prepared, preflightParsed) {
    const base = prepared.testPlan ?? {
      used: false, total: 0, perCrop: [], datasets: [], reason: '',
    }
    const historical = preflightParsed?.dataset?.totals?.test ?? null
    const folder = base.total ?? 0
    return {
      ...base,
      // A3 权威测试集来自历史清单，不是数据集文件夹
      authoritative: 'historical-manifest',
      historicalTest: historical,
      datasetFolderTest: folder,
      a3Note: historical === null
        ? '预检查未给出历史清单的 test 计数；训练只读 train/val，测试集见 conversion_ledger'
        : `A3 权威测试集取自历史清单共 ${historical} 张；`
          + `数据集文件夹里的 ${folder} 张是 run11 重划，A3 不采用`,
    }
  }

  function campaignTestPlan(pools, order, datasetId) {    const perCrop = []
    for (const crop of order) {
      const pool = pools.find((item) => item.crop === crop)
      // 只报一个数：testCount 本身就是「图片 + 标签都齐」的配对数，
      // 有 test 目录但标签缺失时它自然为 0，不需要第二个字段重复同一件事。
      perCrop.push({ crop, images: pool?.testCount ?? 0 })
    }
    // 数据集内部的 test 目录之外，还有第二种来源：页面「制作测试集」会生成一份
    // **独立的** `testNN` 数据集（`mode: 'test'`，`sourceId` 指回源 train-val 集）。
    // 那份数据的 test 张数记在它自己的 `dataset.json.totals.test` 里，不在作物目录下。
    const paired = pairedTestSets(datasetId)
    const pairedTotal = paired.reduce((sum, item) => sum + item.images, 0)
    const total = perCrop.reduce((sum, item) => sum + item.images, 0) + pairedTotal
    return {
      used: false,
      // 这句话会落到 config.json 里，看产物的人一眼知道训练没碰测试集
      reason: total
        ? (paired.length
          ? `训练只读 train/val；已登记配套测试集 ${paired.map((item) => `${item.id}（${item.images} 张）`).join('、')}，请在全量训练结束后到测试页评估`
          : '训练只读 train/val；测试集已登记（见 perCrop），请在全量训练结束后到测试页评估')
        : '这份数据集没有 test：作物目录下没有 images/test，也没有配套的 test 数据集',
      total,
      perCrop,
      // 配套的独立测试集（页面「制作测试集」生成的），可能有多份
      datasets: paired,
    }
  }

  /**
   * 找出与某个 train-val 数据集配套的独立测试集。
   *
   * 判据是 `dataset.json.sourceId === 该数据集 id` 且 `mode === 'test'` —— 也就是
   * 「制作测试集」时选的是它当源。没有配套就返回空数组，不猜。
   */
  function pairedTestSets(datasetId) {
    if (!datasetId) return []
    const base = datasetsRootOf(root)
    if (!existsSync(base)) return []
    const found = []
    let entries = []
    try { entries = readdirSync(base, { withFileTypes: true }) } catch { return [] }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^test\d{2,}$/.test(entry.name)) continue
      try {
        const meta = JSON.parse(readFileSync(join(base, entry.name, 'dataset.json'), 'utf8'))
        if (meta.mode !== 'test' || meta.sourceId !== datasetId) continue
        const images = Number(meta.totals?.test ?? 0)
        found.push({ id: entry.name, images, yaml: meta.yaml ?? `${entry.name}/dataset.yaml` })
      } catch { /* 不是数据集或清单坏了，跳过 */ }
    }
    return found.sort((left, right) => left.id.localeCompare(right.id))
  }

  // 全图池的类别表：读 `<数据根>/dataset.json`（归档脚本 / 建集时写的），
  // 退而读 `protocol.json`（实验快照自带的那份，字段同样是 names）。
  // 只读这两个文件，不扫全盘 —— 页面每次刷新都要拿到「现在有多少类」，
  // 不能因为刚归档进一个新作物就继续显示旧值。
  //
  // 为什么补 protocol.json：`a4v31_grape31_20261118` 用的是 protocol.json，
  // 以前只认 dataset.json，于是整份 28 类快照在训练页上每个作物都显示「类 -1」，
  // 连带 nc 也读不到 —— 而它明明把类别表写得清清楚楚。
  //
  // 两个都没有时返回 []，nc 就是 0、classId 是 -1：
  // 这是既有契约（datasetArchive.test.js 锁住）—— 没有声明过类别表，就不能按目录名
  // 编一个顺序出来，否则标签 ID 会和张冠李戴的类别一起错下去。
  function poolClassNames(dataRootArg = b08DataRoot) {
    for (const file of ['dataset.json', 'protocol.json']) {
      try {
        const doc = JSON.parse(readFileSync(join(dataRootArg, file), 'utf8'))
        const raw = doc.names
        const names = Array.isArray(raw)
          ? raw
          : Object.keys(raw ?? {}).sort((a, b) => Number(a) - Number(b)).map((key) => raw[key])
        const cleaned = names.filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim())
        // 读到空表时继续试下一个文件，别因为一个空 dataset.json 就放弃 protocol.json
        if (cleaned.length) return cleaned
      } catch { /* 这个文件不存在或坏了，试下一个 */ }
    }
    return []
  }

  function campaignAudit() {
    return CAMPAIGN_SCRIPTS.map(([key, file, label]) => ({ key, file, label, path: relative(root, join(campaignDir, file)).split('\\').join('/'), exists: existsSync(join(campaignDir, file)) }))
  }

  // 模块组合 + MCL 是否要走联链；空开关=d10 老路径。
  function linkedRequested(modules, mcl) {
    return mcl || MODULE_KEYS.some((key) => modules[key])
  }

  // 本次 campaign 要吃哪个数据根。
  //
  // 页面上选了数据集就用它 —— 以前这里恒为 b08DataRoot，于是「选完数据集也还是跑到
  // clean_source」，所有超参数实际只作用在那一份历史数据上。用户要求别再和历史数据集绑定。
  // 不传就保持旧行为（clean_source = 协议默认全图池），所以既有调用与测试不受影响。
  // 用哪一份数据集当 campaign 的数据根。
  //
  // 历史上这里**只认 `treeId`**，而页面 / 脚本 / 文档里记的字段常常叫 `datasetId`，
  // 于是传了 datasetId 的人会看到「缺 Faba Bean / GL 类 ID 是 18 但应为 0」这种
  // 完全对不上的报错 —— 实际是静默回退到了 clean_source。这已经坑过一次真实排障。
  // 现在：两个字段都收；都没给才回退，且把回退这件事写进 warnings，不再静默。
  function campaignDataRootOf(request) {
    const pickId = () => {
      for (const key of ['treeId', 'datasetId', 'dataset']) {
        const value = typeof request?.[key] === 'string' ? request[key].trim() : ''
        if (value) return { id: value, key }
      }
      return { id: '', key: '' }
    }
    const { id } = pickId()
    if (!id) return { id: 'clean_source', root: b08DataRoot, isDefault: true }
    if (!isValidDatasetId(id)) throw new Error(`数据集 ID 不合法：${id}`)
    const dir = join(datasetsRootOf(root), id)
    if (!existsSync(dir)) throw new Error(`数据集不存在：data/datasets/${id}`)
    return { id, root: dir, isDefault: false }
  }

  /** 目录下直接的文件名（不递归，不抛错）。 */
  function fileNamesOf(folder) {
    try { return readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name) } catch { return [] }
  }

  // 全图池是否满足训练的数据约定。没满足时 python 会抛
  // DataPreparationError，页面上只看到「退出码 1，请检查日志」——
  // 用户拿不到「改什么」的线索。这里先把可核对的几条查出来，变成能读懂的提示。
  //
  // 对照的是历史交付源码 h_final_data.py：
  //   · _inventory: `<作物>/images/<split>` 不能为空，且**每个文件都必须是 .jpg/.jpeg**；
  //     图片与标签必须严格同名配对（stems 集合相等），否则 pair_mismatch；
  //   · _label_counts: 标签每行的类 ID 必须与该作物在训练顺序里的下标一致。
  //
  // ⚠️ 最后这条以前是 blocker，现在是 **warning**：
  // 归档池（clean_source / hb19）用的是 19 类全局 ID（GL=18、FQ=15…），
  // 和「顺序即 ID」对不上。**新训练入口已经在准备阶段自动重映射**
  // （newtrain_hyperparam_v2.build_remapped_dataset：图片硬链接、标签重写成 0..n-1），
  // 所以它不再是「跑不了」，而是「会自动换算一次」。campaign 那条老链仍然要求严格对应，
  // 但新入口是默认路径，所以这里不该拦。
  function poolConventionProblems(dataRoot, order) {
    const problems = []
    for (const [index, crop] of order.entries()) {
      for (const split of ['train', 'val']) {
        const imageNames = fileNamesOf(join(dataRoot, crop, 'images', split))
        if (!imageNames.length) continue          // 空 split 由上游 missing 检查报，不重复
        const nonJpeg = imageNames.filter((name) => !/\.jpe?g$/i.test(name))
        if (nonJpeg.length) {
          problems.push(`${crop}/images/${split} 里有非 JPEG 文件（${nonJpeg.slice(0, 3).join('、')}${nonJpeg.length > 3 ? ' 等' : ''}）：campaign 只收 jpg/jpeg。`)
          continue
        }
        const labelNames = fileNamesOf(join(dataRoot, crop, 'labels', split)).filter((name) => /\.txt$/i.test(name))
        const imageStems = new Set(imageNames.map((name) => name.replace(/\.[^.]+$/, '').toLowerCase()))
        const labelStems = new Set(labelNames.map((name) => name.replace(/\.txt$/i, '').toLowerCase()))
        const missingLabels = [...imageStems].filter((stem) => !labelStems.has(stem)).length
        const extraLabels = [...labelStems].filter((stem) => !imageStems.has(stem)).length
        if (missingLabels || extraLabels) {
          problems.push(`${crop}/${split} 的图片与标签不是一一对应（缺 ${missingLabels} 个标签 / 多 ${extraLabels} 个标签）：campaign 要求严格同名配对。`)
          continue
        }
        // 抽样 3 个标签核对类 ID（全量读 2600 个文件太慢，抽样足够发现 ID 方案不一致）
        for (const name of labelNames.slice(0, 3)) {
          let firstLine = ''
          try { firstLine = (readFileSync(join(dataRoot, crop, 'labels', split, name), 'utf8').split(/\r?\n/).find((line) => line.trim()) ?? '').trim() } catch { continue }
          if (!firstLine) continue
          const id = Number(firstLine.split(/\s+/)[0])
          if (Number.isFinite(id) && id !== index) {
            problems.push(`${crop} 的标签类 ID 是 ${id}，训练顺序里它是第 ${index + 1} 位。新训练入口会自动把它重映射成 ${index}（图片硬链接、只重写标签），所以不用手工重生数据集；只有老 campaign 链才要求标签 ID 与顺序严格一致。`)
            break
          }
        }
      }
    }
    return [...new Set(problems)]
  }

  // 联链为什么不能跑：每一条都是真实前置条件，不是兜底文案。
  function campaignBlockers({ modules, mcl, order, pools, dataRoot = b08DataRoot }) {
    const blockers = []
    if (mcl) blockers.push(`MCL 边回放需要 V 系列脚本（v_link_runner.py + v_stage_ablation.py 的实验臂常量），本页尚未接线；关闭 MCL 才能用 campaign 链启动。边份额 ${MCL_EDGE_SHARE} 已记录在配置里供核对。`)
    // SeedSAM 关掉**不再阻断启动**：h_final_eval.py 一次评价就同时算 raw_frozen 与
    // f3d_final 两路（records = {"raw_frozen":[], "f3d_final":[]}），训练与评价都照常跑。
    // 差別只在于 _final_feedback 用哪个口径选 best / 驱动控制器 —— 那是 warning，不是 blocker。
    for (const item of campaignAudit()) if (!item.exists) blockers.push(`缺少执行脚本：${item.path}（${item.label}）`)
    // 缺 train/val 只对**本次实际要用的阶段**报错：全图池里还有归档作物没有 val，
    // 它们不在这条链的阶段里，不该连坐把整条链堵死。
    const used = new Set(order)
    const missing = pools.filter((pool) => used.has(pool.crop) && (!pool.train || !pool.val))
    if (missing.length) blockers.push(`campaign 链需要全图池的 train 与 val（${relative(root, dataRoot).split('\\').join('/')}/<作物>/images|labels）；缺：${missing.map((pool) => pool.crop).join('、')}`)
    // 数据约定（JPEG / 严格配对 / 标签 ID == 顺序下标）：只在 train+val 都齐的作物上查，
    // 最多列 3 条，避免一张长清单把真正的原因埋掉。
    if (order.length) blockers.push(...poolConventionProblems(dataRoot, order).slice(0, 3))
    // 顺序本身不再受四类限制：类别空间由页面上的顺序决定（H_CLASSES），
    // 第一个作物是起点基类，其余按序新增。这里只要求顺序非空且不重复。
    if (!order.length) blockers.push('训练顺序为空：第一个作物会作为起点基类，后面依次新增。')
    if (new Set(order).size !== order.length) blockers.push(`训练顺序里有重复作物：${order.join(' → ')}`)
    return blockers
  }

  // 每个训练任务独占一个过程目录 runNN。
  function createRunFolder() {
    mkdirSync(runRoot, { recursive: true })
    const runId = nextRunId(runRoot)
    const folder = join(runRoot, runId)
    mkdirSync(folder, { recursive: true })
    return { runId, folder, relativeFolder: relative(root, folder).split('\\').join('/') }
  }

  // 训练成功结束时归档最终阶段；失败或未产出权重时只记录状态。
  function archiveOnSuccess(runId, order) {
    try {
      const result = archiveFinalStage(root, { runId, order })
      return result.archived.length ? result : null
    } catch (error) {
      return { stage: null, archived: [], error: error.message }
    }
  }

  function settle(id, code, runId, order) {
    if (job?.id !== id || job.state !== 'running') return
    const archive = code === 0 ? archiveOnSuccess(runId, order) : null
    job = { ...job, state: code === 0 ? 'done' : 'error', ...(code === 0 ? (archive ? { archived: archive.archived, archivedStage: archive.stage } : {}) : { error: `训练退出码 ${code}，请检查日志` }) }
  }

  function launchYolo(request) {
    const { model, crop, datasetId, epochs, imageSize, batch, lr0, freeze } = request
    if (['lambdas', 'alphas', 'lambdaMode', 'alphaMode', 'replayRatio', 'wholeRatio'].some((key) => Object.hasOwn(request, key))) {
      throw new Error('普通 YOLO 续训不支持 lambda/alpha；请在 GL 阶段训练中设置')
    }
    const selected = yoloModels.find((entry) => entry.id === model)
    if (!selected) throw new Error('当前模型没有已核实的 checkpoint，不能启动续训')
    let data
    let dataPath
    let cwd = root
    if (request.treeId) {
      // data/dataset/<treeId>/trainval/<crop>/<crop>.yaml —— 以数据集根为 cwd 启动，YAML 内部写相对路径。
      if (typeof request.treeId !== 'string' || !request.treeId.trim()) throw new Error('数据集编号无效')
      if (!CROP_ORDER.includes(crop)) throw new Error('请选择 GL/FQ/HL/HG 作物')
      const target = trainingTarget(root, request.treeId, crop)
      if (!target) throw new Error(`数据集 ${request.treeId} 中没有 ${crop} 的训练 YAML`)
      data = target.yaml
      dataPath = target.relativeYaml
      cwd = target.cwd
    } else if (datasetId !== undefined) {
      if (typeof datasetId === 'string' && /^test\d{2,}$/.test(datasetId)) throw new Error('测试集不能作为训练输入')
      if (typeof datasetId === 'string' && /^train\d{2,}$/.test(datasetId)) {
        const set = createDatasetWorkspace(root).read(datasetId)
        if (set.state !== 'complete' || set.source !== 'annotation-library' || set.mode !== 'train-val' || !set.yaml) throw new Error('请选择已完成的训练/验证集')
        dataPath = `data/datasets/${set.yaml}`
        data = resolve(datasetsRootOf(root), set.yaml)
      } else if (typeof datasetId !== 'string' || !/^set-[\w-]+$/.test(datasetId)) throw new Error('数据集 ID 无效')
      else if (existsSync(join(datasetsRootOf(root), datasetId, 'dataset.json'))) {
        const set = createDatasetWorkspace(root).read(datasetId)
        if (set.state !== 'complete' || set.source !== 'browser-local') throw new Error('请选择已完成的本地归档数据集')
        const trainingRoot = resolve(root, 'training_runs', `prepared-${datasetId}`)
        mkdirSync(trainingRoot, { recursive: true })
        const classNames = [...new Set(set.records.flatMap((record) => {
          const annotationFile = resolve(datasetsRootOf(root), datasetId, record.file.replace(/images[\\/]/, 'annotations/').replace(/\.[^.]+$/, '.json'))
          if (!existsSync(annotationFile)) throw new Error(`缺少原始标注：${record.name}`)
          const annotation = JSON.parse(readFileSync(annotationFile, 'utf8'))
          return annotation.shapes.map((shape) => shape.label)
        }))].sort((left, right) => left.localeCompare(right))
        if (!classNames.length) throw new Error('归档数据中没有可训练的多边形类别')
        const classIds = new Map(classNames.map((name, index) => [name, index]))
        const lists = { train: [], val: [] }
        for (const record of set.records.filter((entry) => ['train', 'val'].includes(entry.split))) {
          const sourceImage = resolve(datasetsRootOf(root), datasetId, record.file)
          const sourceAnnotation = resolve(datasetsRootOf(root), datasetId, record.file.replace(/images[\\/]/, 'annotations/').replace(/\.[^.]+$/, '.json'))
          const outputImages = join(trainingRoot, 'images', record.split)
          const outputLabels = join(trainingRoot, 'labels', record.split)
          mkdirSync(outputImages, { recursive: true }); mkdirSync(outputLabels, { recursive: true })
          const imageName = `${record.id.replace(/[^A-Za-z0-9_-]/g, '_')}-${record.name}`
          const stem = imageName.replace(/\.[^.]+$/, '')
          copyFileSync(sourceImage, join(outputImages, imageName))
          const annotation = JSON.parse(readFileSync(sourceAnnotation, 'utf8'))
          const lines = annotation.shapes.map((shape) => labelMeToYolo({ ...annotation, shapes: [shape] }, classIds.get(shape.label)))
          writeFileSync(join(outputLabels, `${stem}.txt`), lines.filter(Boolean).join('\n'))
          lists[record.split].push(join(outputImages, imageName).replaceAll('\\', '/'))
        }
        for (const split of ['train', 'val']) writeFileSync(join(trainingRoot, `${split}.txt`), `${lists[split].join('\n')}\n`)
        const yamlNames = classNames.map((name) => JSON.stringify(name)).join(', ')
        writeFileSync(join(trainingRoot, 'training.yaml'), `path: ${JSON.stringify(trainingRoot.replaceAll('\\', '/'))}\ntrain: train.txt\nval: val.txt\nnames: [${yamlNames}]\ntask: segment\n`)
        dataPath = `training_runs/prepared-${datasetId}/training.yaml`
        data = join(trainingRoot, 'training.yaml')
      } else {
        const set = listSets(generatedRoot).find((entry) => entry.id === datasetId && entry.newClass && entry.names?.length > trainingCrops.length)
        if (!set) throw new Error('未找到已登记的类增量数据集')
        data = resolve(generatedRoot, datasetId, 'incremental.yaml')
        dataPath = `generated_datasets/${datasetId}/incremental.yaml`
      }
    } else {
      if (!trainingCrops.includes(crop)) throw new Error('请选择固定 NC4 训练作物')
      data = resolve(root, `data/${crop}/${crop}_nc4_7to3_test175.yaml`)
      dataPath = `data/${crop}/${crop}_nc4_7to3_test175.yaml`
    }
    const checkpoint = resolve(root, selected.checkpoint)
    const script = resolve(import.meta.dirname, 'yolo_train.py')
    if (!existsSync(checkpoint)) throw new Error('当前模型的 checkpoint 不存在，不能启动续训')
    if (!existsSync(data) || !existsSync(script) || !existsSync(python)) throw new Error('YOLO 训练输入缺失')
    number(epochs, 'epochs', 1, 200, true)
    number(imageSize, 'imgsz', 320, 1280, true)
    if (imageSize % 32) throw new Error('imgsz 必须是 32 的倍数')
    number(batch, 'batch', 1, 16, true)
    number(lr0, 'lr0', 0.000001, 0.1)
    number(freeze, 'freeze', 0, 20, true)
    const stage = trainingCrops.includes(crop) ? crop : (stageOfPath(datasetId || '') ?? 'GL')
    const { runId: id, folder, relativeFolder } = createRunFolder()
    const config = { mode: 'yolo-follow-up', run: id, model, parent: selected.checkpoint, checkpoint: selected.checkpoint, data: dataPath, stage, ...(request.treeId ? { treeId: request.treeId } : {}), ...(datasetId ? { datasetId } : { crop }), epochs, imageSize, batch, lr0, freeze }
    writeFileSync(join(folder, 'config.json'), JSON.stringify(config, null, 2))
    const args = ['-u', script, '--model', checkpoint, '--data', data, '--project', folder, '--name', stage, '--epochs', String(epochs), '--imgsz', String(imageSize), '--batch', String(batch), '--lr0', String(lr0), '--freeze', String(freeze)]
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
    job = { id, state: 'running', model, output: `${relativeFolder}/${stage}`, log: `${relativeFolder}/train.log`, config }
    const log = (options.createLogStream || createWriteStream)(join(folder, 'train.log'))
    let child
    try { child = start(python, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env }) }
    catch (error) { log.end(); job = { ...job, state: 'error', error: error.message }; return { ...job } }
    child.stdout?.pipe(log, { end: false })
    child.stderr?.pipe(log, { end: false })
    child.once('error', (error) => { if (job?.id === id) job = { ...job, state: 'error', error: error.message }; log.end() })
    child.once('close', (code) => { log.end(); settle(id, code, id, [stage]) })
    return { ...job }
  }

  function launchSingle(request) {
    const { model, train, val, epochs, imageSize, batch, lr0, freeze } = request
    const selected = models.find((entry) => entry.id === model) || yoloModels.find((entry) => entry.id === model)
    if (!selected) throw new Error('请选择当前模型已核实的 checkpoint')
    const checkpoint = resolve(root, selected.checkpoint || selected.path)
    const script = resolve(import.meta.dirname, 'yolo_train.py')
    const trainImages = workspacePath(root, train)
    const valImages = workspacePath(root, val)
    if (trainImages === valImages || /(^|[\\/])test([\\/]|$)/i.test(`${trainImages}|${valImages}`)) throw new Error('train/val 必须不同，且不能包含 test')
    for (const images of [trainImages, valImages]) {
      if (images.split(/[\\/]/).at(-2) !== 'images' || !pairedImages(images, resolve(images, '../../labels', images.split(/[\\/]/).at(-1)))) throw new Error('train/val 必须指向配对的 images/train 与 images/val 目录')
    }
    if (trainImages.split(/[\\/]/).at(-1) !== 'train' || valImages.split(/[\\/]/).at(-1) !== 'val') throw new Error('train/val 目录顺序无效')
    if (resolve(trainImages, '../..') !== resolve(valImages, '../..')) throw new Error('train/val 必须位于同一数据集')
    for (const path of [checkpoint, script, python]) if (!existsSync(path)) throw new Error(`训练输入缺失：${path}`)
    number(epochs, 'epochs', 1, 200, true)
    number(imageSize, 'imgsz', 320, 1280, true)
    if (imageSize % 32) throw new Error('imgsz 必须是 32 的倍数')
    number(batch, 'batch', 1, 16, true)
    number(lr0, 'lr0', 0.000001, 0.1)
    number(freeze, 'freeze', 0, 20, true)
    const stage = stageOfPath(relative(root, resolve(trainImages, '../..'))) ?? 'GL'
    const { runId: id, folder, relativeFolder } = createRunFolder()
    const data = join(folder, 'single.yaml')
    writeFileSync(data, `path: ${JSON.stringify(resolve(trainImages, '../..').replaceAll('\\', '/'))}\ntrain: images/train\nval: images/val\nnc: 4\nnames:\n  0: GL\n  1: FQ\n  2: HL\n  3: HG\ntask: segment\n`)
    const config = { mode: 'Single Stage Incremental Adaptation (SSIA)', run: id, model, parent: selected.checkpoint || selected.path, checkpoint: selected.checkpoint || selected.path, train, val, stage, epochs, imageSize, batch, lr0, freeze, test: { used: false, reason: 'SSIA 单阶段链只按 --train/--val 取数，不读 test 目录', total: 0, perCrop: [] } }
    writeFileSync(join(folder, 'config.json'), JSON.stringify(config, null, 2))
    const args = ['-u', script, '--model', checkpoint, '--data', data, '--project', folder, '--name', stage, '--epochs', String(epochs), '--imgsz', String(imageSize), '--batch', String(batch), '--lr0', String(lr0), '--freeze', String(freeze)]
    job = { id, state: 'running', model, output: `${relativeFolder}/${stage}`, log: `${relativeFolder}/train.log`, config }
    const log = (options.createLogStream || createWriteStream)(join(folder, 'train.log'))
    let child
    try { child = start(python, args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } }) }
    catch (error) { log.end(); job = { ...job, state: 'error', error: error.message }; return { ...job } }
    child.stdout?.pipe(log, { end: false }); child.stderr?.pipe(log, { end: false })
    child.once('error', (error) => { if (job?.id === id) job = { ...job, state: 'error', error: error.message }; log.end() })
    child.once('close', (code) => { log.end(); settle(id, code, id, [stage]) })
    return { ...job }
  }

  // 校验训练顺序与阶段设置，并算出每个阶段的 YAML 文本（不落盘、不启动）。
  // launchSequential 与 plan 共用它，保证「页面预览的配置」和「真正跑起来的配置」完全一致。
  function prepareSequence(request) {
    const { model, sourceRoot, order, stageSettings = {}, epochs, imageSize, lr0, freeze } = request
    // seed 是四个可调超参数之一：D10 链通过 D_SEED 环境变量传给 d_gen_train.py。
    const seed = seedOf(request)
    const batch = request.batch === undefined || request.batch === null ? BATCH_DEFAULT : request.batch
    const selected = models.find((item) => item.id === model)
    if (!selected) throw new Error('请选择存在的起始权重')
    // 数据源二选一：data/dataset/<treeId> 新结构，或旧的 sourceRoot 分作物目录。
    const treeId = typeof request.treeId === 'string' && request.treeId.trim() ? request.treeId.trim() : null
    const source = treeId ? null : workspacePath(root, sourceRoot)
    // 可选作物由数据源实际决定，不再写死四类：数据集里多一个 YM 就能把它排进顺序。
    const allowed = treeId ? treeCropsOf(root, treeId).map((crop) => crop.name) : [...trainingCrops]
    if (!Array.isArray(order) || !order.length || new Set(order).size !== order.length || order.some((crop) => !allowed.includes(crop))) {
      throw new Error(`训练顺序必须是数据源里存在的作物且不重复（可选：${allowed.join(' / ') || '无'}）`)
    }
    // 模块开关与推导出的训练臂（文档 ARMS 表：A1_SELECT / A2_BALANCE / A3_F3D / A4_FULL）。
    const controls = controlsOf(request)
    const { modules, mcl } = controls
    const arm = armOf(modules, mcl)
    // D10 链只处理「四个模块全关」的组合：开了模块的请求在 launch() 里已经分流到 campaign 链，
    // 所以这里没有模块前置条件可查（不能把 B08 的门槛错加到 D10 上）。
    const blockers = []
    number(epochs, 'epochs', 1, 200, true)
    number(imageSize, 'imgsz', 320, 1280, true)
    if (imageSize % 32) throw new Error('imgsz 必须是 32 的倍数')
    number(batch, 'batch', 1, BATCH_MAX, true)
    number(lr0, 'lr0', 0.000001, 0.1)
    number(freeze, 'freeze', 0, 20, true)
    const checkpoint = resolve(root, selected.path)
    // d_gen_train.py 已随 B08 交付包迁移；run_d7a_stage.py 与 MEMORY 仍在旧工作区。
    const script = resolve(b08Code, 'cil_shared/d_gen_train.py')
    const stage = resolve(cil, 'run_d7a_stage.py')
    const memory = resolve(cil, 'runs/MEMORY/D3/memory_manifest.json')
    const pir = resolve(cil, 'runs_d/PIR/PIR_B/REPLAY_DATA')
    // PIR 画布目录已不在旧工作区里，多阶段 D10 跑不了；单独给出可读原因。
    // PIR 回放画布只在「多阶段」时才被用到（每个新阶段需要历史域的配对画布）。
    // 单阶段没有历史域，不该因为这份目录丢了就连单阶段也跑不了。
    const multiStage = order.length > 1
    if (multiStage && !existsSync(pir)) throw new Error(`D10 链的历史回放画布目录已不存在（${relative(root, pir).split('\\').join('/')}）；多阶段必须有它。单阶段可以先把顺序缩到一个作物；要用 B08 链请打开任一算法模块，或先恢复该目录`)
    for (const path of [python, checkpoint, script, stage, memory]) if (!existsSync(path)) throw new Error(`训练输入缺失：${path}`)
    if (!stageSettings || typeof stageSettings !== 'object' || Array.isArray(stageSettings) || Object.keys(stageSettings).some((key) => !allowed.includes(key))) throw new Error('阶段设置无效')
    const classMap = treeId ? classMapOf(root, treeId) : { names: [...CROP_ORDER], nc: CROP_ORDER.length }
    // 数据集可能在 data/dataset（自己建的），也可能是 .opencode 里的实验快照 —— 统一走解析器。
    const datasetPath = treeId ? datasetPathOf(root, treeId) : null
    if (treeId && !datasetPath) throw new Error(`数据集不存在：${treeId}`)
    const resolvedSettings = {}
    // 每个阶段都校验数据与设置，但只有「非基准阶段」才写进 resolvedSettings：
    // 基准阶段没有历史域，它的 λ/α 恒为空，学习率走顶层 lr0（Python 侧读 D_LR0）。
    // 这样「阶段数 = 参数块数」的对应关系在产物里也成立：stageSettings 的键 = order 去掉首项。
    for (const [index, crop] of order.entries()) {
      if (treeId) {
        // 两种布局都支持：legacy 是 trainval/<作物>/images，flat 是 <作物>/images。
        const dirs = cropDirs(datasetPath, crop)
        if (!pairedImages(dirs.train.images, dirs.train.labels, true)
          || !pairedImages(dirs.val.images, dirs.val.labels, true)) throw new Error(`${treeId}/${crop} 必须包含配对的 JPG images/labels train/val 数据`)
      } else {
        const folder = resolve(source, crop)
        if (!pairedImages(join(folder, 'images/train'), join(folder, 'labels/train'), true) || !pairedImages(join(folder, 'images/val'), join(folder, 'labels/val'), true)) throw new Error(`${crop} 必须包含配对的 JPG images/labels train/val 数据`)
      }
      const settings = stageSettings[crop] || {}
      if (typeof settings !== 'object' || Array.isArray(settings)) throw new Error(`${crop} 阶段设置无效`)
      for (const key of ['epochs', 'imageSize', 'batch', 'lr0', 'freeze', 'replayRatio', 'wholeRatio']) if (settings[key] !== undefined) {
        const bounds = { epochs: [1, 200, true], imageSize: [320, 1280, true], batch: [1, 16, true], lr0: [0.000001, 0.1, false], freeze: [0, 20, true], replayRatio: [0.01, 2, false], wholeRatio: [0, 1, false] }[key]
        number(settings[key], `${crop}.${key}`, ...bounds)
      }
      if (settings.imageSize !== undefined && settings.imageSize % 32) throw new Error(`${crop}.imgsz 必须是 32 的倍数`)
      const history = order.slice(0, index)
      const lambdas = settings.lambdaMode === 'auto' ? {} : settings.lambdas || {}
      const alphas = settings.alphaMode === 'auto' ? {} : settings.alphas || {}
      if (!['auto', 'manual', undefined].includes(settings.lambdaMode) || !['auto', 'manual', undefined].includes(settings.alphaMode)) throw new Error(`${crop} 权重模式无效`)
      for (const [table, name, maximum] of [[lambdas, 'lambda', 1000], [alphas, 'alpha', 1]]) {
        if (typeof table !== 'object' || Array.isArray(table) || Object.keys(table).some((key) => !history.includes(key))) throw new Error(`${crop} ${name} 历史域无效`)
        for (const previous of history) if (table[previous] !== undefined) number(table[previous], `${crop}.${previous} ${name}`, 0, maximum)
      }
      if (!index) continue
      resolvedSettings[crop] = { ...settings, lambdas: Object.fromEntries(history.map((previous) => [previous, lambdas[previous] ?? 0])), alphas: Object.fromEntries(history.map((previous) => [previous, alphas[previous] ?? 1])) }
    }
    for (const [index, crop] of order.entries()) {
      if (index === 0) continue
      for (const previous of order.slice(0, index)) {
        const canvas = join(pir, crop, 'seed_202608281', previous)
        if (!pairedImages(join(canvas, 'images'), join(canvas, 'labels'), true)) throw new Error(`${crop} 缺少历史域 ${previous} 的 JPG PIR 配对画布；不能使用 MIXED 回退`)
      }
    }
    // 每阶段的 YAML：path 写数据集绝对路径，train/val 写相对数据集根的路径（flat / legacy 自适应），
    // nc / names 取数据集真实类别表，这样 5 类（含 YM）的数据集不会被当成 4 类。
    //
    // `test:` 只在那个作物确实有「图片 + 标签都齐」的 test 目录时才写。为什么不一律写上：
    // 指向空目录的 test 键会让测试页列出一个「0 张」的测试集，比没有更误导。
    // 写进去的意义是**把「该用哪批图测」钉在阶段 YAML 里** ——
    // testEvalRunner 扫的就是带 test: 的 YAML，于是「这个模型该用什么测」不再靠人记。
    //
    // 注意 D10 链没有 `pools` 这个概念（它的数据源是 treeId 或 sourceRoot），所以这里
    // 直接走 cropDirs 探测 —— 它认得 flat 的两种写法（`images/train` 与 `train/images`），
    // 页面「制作数据集」生成的正是后者。手写 `join(folder,'images','test')` 会漏掉那种结构。
    const yamls = order.map((crop) => {
      const names = `nc: ${classMap.nc}\nnames:\n${yamlNames(classMap.names)}\ntask: segment\n`
      const rootOf = treeId ? datasetPath : resolve(source, crop)
      const dirs = cropDirs(rootOf, crop)
      const hasTest = pairedCount(dirs.test.images, dirs.test.labels) > 0
      if (treeId) {
        const rel = (target) => relative(datasetPath, target).split('\\').join('/')
        const test = hasTest ? `test: ${rel(dirs.test.images)}\n` : ''
        return { crop, text: `path: ${JSON.stringify(datasetPath.replaceAll('\\', '/'))}\ntrain: ${rel(dirs.train.images)}\nval: ${rel(dirs.val.images)}\n${test}${names}` }
      }
      const [train, val] = datasetLayout(rootOf)
      const test = hasTest ? `test: ${JSON.stringify(dirs.test.images.replaceAll('\\', '/'))}\n` : ''
      return { crop, text: `path: ${JSON.stringify(rootOf.replaceAll('\\', '/'))}\ntrain: ${JSON.stringify(train)}\nval: ${JSON.stringify(val)}\n${test}${names}` }
    })
    // 测试集登记：只报告不自动跑，与 campaign/newtrain 用同一套判据与说法。
    // D10 走的是数据集树或 sourceRoot，没有 campaignPools，所以这里自己拼一份 pools 形状。
    const testPools = order.map((crop) => {
      const rootOf = treeId ? datasetPath : resolve(source, crop)
      const dirs = cropDirs(rootOf, crop)
      return { crop, testCount: pairedCount(dirs.test.images, dirs.test.labels) }
    })
    const testPlan = campaignTestPlan(testPools, order, treeId)
    return { selected, checkpoint, treeId, source, treeRoot: datasetPath, pir, memory, script, stage, order, allowed, resolvedSettings, classMap, yamls, modules, mcl, arm, blockers, seed, batch, testPlan }
  }

  // campaign 链的参数准备。与 prepareSequence 的区别（真实差异，不是实现细节）：
  //   · 数据源：campaign 读 data/<作物>/images|labels/{train,val} 全图池，不读 data/dataset 树；
  //   · 选图回放与 SeedSAM 是链内建的（campaign 总做 B7/CNN/Poincaré 排序与 F3d 评价），
  //     真正可关的只有 Balance（--controller off = 阶段内动作冻结）；
  //   · 类别顺序 = 页面上的训练顺序（第一个是起点基类），通过 H_CLASSES 传给脚本；
  //   · 分辨率与边界带默认 1280/2，改成其它值会自动带 --protocol-override。
  function prepareCampaign(request) {
    const { model, order, epochs, imageSize } = request
    // 起点权重 = 左侧模型库当前选中的那个条目（request.model）。
    // 它就是 --parent：脚本会拿它当 model 加载，再从第二个阶段开始续训。
    // 不去猜它「是不是某个阶段的权重」—— 那是用户的选择，不是这里要判的事；
    // 脚本自己的 audit_one() 仍会校验它没有 adapter。
    const found = models.find((item) => item.id === model)
    if (!found) throw new Error('请先在左侧模型库里选一个权重作为起点')
    // 显式给了 parent 就用它（覆盖左侧选中项），否则用左侧选中的那条。
    // 注意不要直接改 models 里的对象（它是 refreshModels 的缓存）。
    const requestedParent = typeof request.parent === 'string' && request.parent.trim() ? request.parent.trim() : null
    let selected = found
    if (requestedParent) {
      const target = resolve(root, requestedParent)
      const rel = relative(root, target)
      if (rel.startsWith('..') || !existsSync(target)) throw new Error(`起始权重不存在或不在工作区内：${requestedParent}`)
      selected = { ...found, id: requestedParent, path: rel.split('\\').join('/') }
    }
    // 模块开关 / Balance 强度滑条 / MCL 门禁 统一在这里解析（单一入口）。
    const controls = controlsOf(request)
    const { modules, algorithms, balanceStrength, mcl } = controls
    const arm = armOf(modules, mcl)
    // 数据根跟着请求里的数据集走：页面上选了哪份集，就跑哪份集的图池。
    const dataSpec = campaignDataRootOf(request)
    const dataRoot = dataSpec.root
    const pools = campaignPools(dataRoot)
    // 顺序里的作物只要在全图池里存在就收下 —— 全部作物都能选。
    // 顺序第一个是**起点基类**（它已学会），其余依次新增：这条顺序同时写进 H_CLASSES，
    // 脚本端拿它建类别头、建面板、跑阶段，所以不再把 GL 写死。
    const poolCrops = pools.map((pool) => pool.crop)
    if (!Array.isArray(order) || !order.length || new Set(order).size !== order.length || order.some((crop) => !poolCrops.includes(crop))) {
      throw new Error(`训练顺序取全图池里存在的作物且不重复（可选：${poolCrops.join(' / ') || '无'}）`)
    }
    number(epochs, 'epochs', 1, 200, true)
    number(imageSize, 'imgsz', 320, 2048, true)
    if (imageSize % 32) throw new Error('imgsz 必须是 32 的倍数')
    const batch = request.batch === undefined || request.batch === null
      ? BATCH_DEFAULT
      : number(request.batch, 'batch', 1, BATCH_MAX, true)
    const checkpoint = resolve(root, selected.path)
    if (!existsSync(checkpoint)) throw new Error(`起始权重不存在：${selected.path}`)
    const script = join(campaignDir, 'h_final_campaign.py')
    const stages = order.slice(1)
    const blockers = campaignBlockers({ modules, mcl, order, pools, dataRoot })
    // 旧 campaign 没有模块位 CLI；不能把新独立组合伪装成它能实际关闭选图/IRPD。
    if (!controls.registered) blockers.unshift(missingArmError(MODULE_KEYS.filter((key) => modules[key])))
    // seed 取自请求（页面可改），缺省沿用 CAMPAIGN_SEED。
    // 上游 h_final_campaign.py 的 `--seed` 是普通 int（默认 202608281），不像 run.py 那样
    // 限定 choices，所以这里真的能传任意正整数。
    const campaignSeed = seedOf(request)
    const args = [
      '-u', script,
      '--parent', checkpoint,
      '--data-root', dataRoot,
      '--epochs', String(epochs),
      '--cnn-epochs', String(algorithms.cnnEpochs),
      '--seed', String(campaignSeed),
      '--stages', stages.join(','),
      '--initial-lambda', String(algorithms.initialLambda),
      '--controller', modules.balance ? algorithms.controller : 'off',
      '--feedback-panel', algorithms.feedbackPanel,
      '--imgsz', String(imageSize),
      '--batch', String(batch),
      '--band', String(algorithms.band),
    ]
    if (algorithms.coverageRotation) args.push('--coverage-rotation')
    // campaign 自己会拒绝非默认分辨率/带宽，除非显式声明这是一次协议探测。
    const protocolOverride = imageSize !== 1280 || algorithms.band !== 2
    if (protocolOverride) args.push('--protocol-override')
    // 类别表实时来自全图池自己的 dataset.json，不写死 4 类：
    // 归档进一个新作物，页面上的 nc 下一次刷新就变。
    const names = poolClassNames(dataRoot)
    // 测试集：只登记不自动跑（见 campaignTestPlan 里的说明）
    const testPlan = campaignTestPlan(pools, order, dataSpec.id)
    // 类别空间 = 页面上排的顺序（第一个是基类，其余是新增阶段）。
    // h_final_campaign / h_final_train / h_final_eval / h_final_data / h_final_features 都读它。
    const classesEnv = order.join(',')
    return { selected, checkpoint, order, stages, modules, mcl, arm, algorithms, blockers, pools, script, dataRoot, datasetId: dataSpec.id, datasetIsDefault: dataSpec.isDefault, args, protocolOverride, seed: campaignSeed, batch, classesEnv, balanceStrength: controls.balanceStrength, mclAllowed: controls.mclAllowed, nc: names.length, names, testPlan }
  }

  // ── 新训练入口：tools/newtrain_hyperparam_v2.py ─────────────────────────────
  //
  // 为什么不再默认走 h_final_campaign.py：那条历史交付链在**这份自包含包里跑不起来**，
  // 实测逐层缺件（checkpoint_adapter_audit → f01_f0_f1_audit → F系列算法目录 →
  // build_similarity_memory），补齐后还要求「父权重类头 == 训练顺序」，
  // 20 作物全量会撞 Windows 260 字符路径上限。
  //
  // 新入口只复用往期那套「训练期超参机制」的实现（materialize_window 窗口回放、
  // 逐类 λ、HCriterion 实例区域 KD），但**不继承往期权重、不写往期目录、不做 F3d 评价**，
  // 所以四个模块在这个包里是真能跑的（已实测 4 作物 × 1 epoch 全部 completed）。
  //
  // 与 campaign 的关键差别（也决定了页面上的语义）：
  //   · 起点权重可以是**任意分割器**，包括 yolo11n-seg 空基线 —— campaign 那条要求
  //     类头必须等于训练顺序，基线根本进不去（实测直接 400）。
  //   · lr0 / freeze 是真的命令行参数，不是被 optimizer=auto 吃掉的摆设。
  //   · MCL 有真实实现（父模型置信度低优先），不再是「本页未接线」的阻塞项。
  const newtrainScript = options.newtrainScript || resolve(import.meta.dirname, 'tools', 'newtrain_hyperparam_v2.py')

  function newtrainAudit() {
    return { path: relative(root, newtrainScript).split('\\').join('/'), exists: existsSync(newtrainScript) }
  }

  // ── P0-1：锁定起点（严格 A3 只认固定 COCO）─────────────────────────
  //
  // 指导 P0-1：页面、Node 计划、启动、Python 入口必须用**同一个权重身份**；
  // 文件缺失或字节不符要阻断；不能用已训练的 A3/A4/run11 权重替代。
  // 路径可用 options.strictA3Start 覆盖（测试注入夹具）。
  function resolveStrictA3Start(request) {
    const candidates = strictA3StartCandidates(root, options)
    // 取第一个真实存在的；都没有就用第一个候选报错（并把查过的路径列全）
    const configured = candidates.find((item) => existsSync(item)) || candidates[0]
    const expectedSha = options.strictA3StartSha || COCO_BASELINE_SHA256

    // ① 先校验锁定起点本身（存在 + SHA）。顺序很重要：
    //    指导 P0-1 要求「文件不存在或字节不符时，提示文件及原因并阻止运行」，
    //    所以缺文件/SHA 不符必须优先报出来，而不是被后面的「你选错了」盖掉。
    if (!existsSync(configured)) {
      throw new Error(
        `严格 A3 起点文件不存在：${configured}\n`
        + `  需要 SHA-256 ${expectedSha}\n`
        + `  已查找：${candidates.join('、')}\n`
        + '  请把 yolo11n-seg.pt 放到数据根的 data/model/library/yolo11n-seg__empty-baseline/weights/ '
        + '或数据根根目录，或设环境变量 SEEDS_STRICT_A3_START 指向它。\n'
        + '  指导 P0-1 要求缺文件时阻断，不能拿别的权重顶替。',
      )
    }
    const actual = sha256Of(configured)
    if (actual !== expectedSha) {
      throw new Error(
        `严格 A3 起点 SHA-256 不符：${configured}\n`
        + `  实际 ${actual}\n  需要 ${expectedSha}\n`
        + '  指导 P0-1 要求字节不符时阻断。',
      )
    }

    // ② 再拒绝「用户选了别的 catalog 条目」
    const requested = typeof request?.model === 'string' ? request.model.trim() : ''
    if (requested && requested !== STRICT_A3_START_ID) {
      const picked = yoloModels.find((item) => item.id === requested)
      if (picked && resolve(root, picked.checkpoint) !== resolve(configured)) {
        throw new Error(
          `严格 A3 的起点固定为 COCO yolo11n-seg.pt（SHA ${expectedSha.slice(0, 12)}…），`
          + `你选的是 ${picked.id}。指导 P0-1 禁止用已训练权重替代起点；`
          + '要换起点请用独立实验入口（本轮不提供）。',
        )
      }
    }
    return {
      entry: {
        id: STRICT_A3_START_ID,
        label: STRICT_A3_START_LABEL,
        checkpoint: configured,
        sha256: actual,
        locked: true,
        isGl: false,
      },
      sha256: actual,
      path: configured,
    }
  }

  // ── P0-1：历史冻结成员（不依赖用户选哪个数据集）────────────────────
  //
  // 指导 P0-1：「严格 A3 的训练成员由五份历史冻结清单决定。Node 用固定顺序和历史
  // 成员做预检，不应要求用户先选择仅供查看的 D26，也不应回退到 clean_source。」
  //
  // 所以这里**不**调 campaignDataRootOf —— 它会在没选数据集时回退到
  // `data/datasets/clean_source`，而那个目录根本不存在（P0-1 报的第二半）。
  // D26 只作展示记账，不进训练成员、不作阻塞依据。
  function strictA3DataSpec(request) {
    const displayId = ['treeId', 'datasetId', 'dataset']
      .map((key) => (typeof request?.[key] === 'string' ? request[key].trim() : ''))
      .find((value) => value) || ''
    return {
      dataSpec: {
        id: STRICT_A3_DATA_ROOT_ID,
        root: STRICT_A3_DATA_ROOT_ID,   // 仅作标识；真实成员由 Python 历史清单决定
        isDefault: true,
        displayDatasetId: displayId || null,
      },
      // 历史上 Faba Bean 只有 78 张训练图、没有独立 val（fit_only），
      // 所以它 val 标 0，后面的 missingVal 检查会按 FIT_ONLY_CROPS 跳过。
      // 其它类的标记只用于顺序判断；真实计数由预检返回的 2868/793/90 核对。
      pools: ORIGINAL_FLOW_ORDER.map((crop) => ({
        crop,
        train: 1,
        val: FIT_ONLY_CROPS.includes(crop) ? 0 : 1,
      })),
    }
  }

  // 静态顺序检查：逐项比对指导 §2 的固定 26 类。
  //
  // 为什么不能只查「26 项、不重复、都在池里」：把 Bitter Gourd 与 GL 互换后这些
  // 条件全都还成立，但原 A3 的语义已经被破坏（§3 明确要求拒绝这种情况）。
  function stageOrderProblems(order) {
    const problems = []
    const list = Array.isArray(order) ? order : []
    if (list.length !== ORIGINAL_FLOW_ORDER.length) {
      problems.push(`训练顺序 ${list.length} 项，指导 §2 要求 ${ORIGINAL_FLOW_ORDER.length} 项`)
    }
    ORIGINAL_FLOW_ORDER.forEach((crop, index) => {
      if (list[index] !== crop) {
        problems.push(`第 ${index} 项应为 ${crop}，实际 ${list[index] ?? '（空）'}`)
      }
    })
    return problems
  }

  // 真的调用 python --preflight（不训练、不做模型前向、不占正式输出目录）。
  //
  // 指导 20261129 §3 第 4 条要求：「若页面显示已完成 Python 预检查，必须先用同一组
  // 参数调用真实 CLI 的 --preflight，检查退出码和输入清单哈希」。所以这里同步执行
  // 子进程并解析它写的 --json-out。
  function runPreflightCli(pythonBin, cliArgs, cwd) {
    const jsonPath = (() => {
      const index = cliArgs.indexOf('--json-out')
      return index >= 0 ? cliArgs[index + 1] : null
    })()
    const completed = (options.spawnSync || spawnSync)(
      pythonBin, cliArgs,
      {
        cwd, encoding: 'utf8', windowsHide: true, timeout: NEWTRAIN_PREFLIGHT_TIMEOUT_MS,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      },
    )
    let parsed = null
    if (jsonPath && existsSync(jsonPath)) {
      try { parsed = JSON.parse(readFileSync(jsonPath, 'utf8')) } catch { parsed = null }
    }
    return {
      ok: completed.status === 0, code: completed.status,
      stdout: completed.stdout ?? '', stderr: completed.stderr ?? '', parsed,
    }
  }

  // 本次要跑哪条链。'campaign' 是历史链，显式要求才走（测试与追溯用）；
  // 其余一律走新入口 —— 页面「开始训练」默认能跑，是这条默认值的选择依据。
  function executorOf(request) {
    const raw = typeof request?.executor === 'string' ? request.executor.trim().toLowerCase() : ''
    if (raw === 'campaign') return 'campaign'
    return 'newtrain'
  }

  function prepareNewtrain(request) {
    // The workbench posts the same sequential request for the selected library model and dataset.
    // Keep the original frozen protocol for the dedicated COCO start and archived requests.
    if (request.mode === 'sequential' && request.treeId && request.model !== STRICT_A3_START_ID &&
        (request.balanceStrength != null || stageOrderProblems(request.order || []).length)) {
      const found = yoloModels.find(entry => entry.id === request.model)
      if (!found?.checkpoint) throw new Error('请选择已登记的分割模型')
      const { root: dataRoot, id: datasetId } = campaignDataRootOf(request)
      const pools = campaignPools(dataRoot)
      const order = request.order
      if (!Array.isArray(order) || !order.length || new Set(order).size !== order.length ||
          order.some(name => typeof name !== 'string' || name.includes(',') || !pools.some(p => p.crop === name))) {
        throw new Error('训练顺序必须使用选定数据集中的类别，且不能重复或含逗号')
      }
      const { modules, mcl, arm, algorithms, balanceStrength } = controlsOf(request)
      const lambda0 = modules.balance ? algorithms.initialLambda : 0
      const seed = seedOf(request)
      const epochs = number(request.epochs ?? 30, 'epochs', 1, 200, true)
      const imageSize = number(request.imageSize ?? 640, 'imgsz', 320, 2048, true)
      if (imageSize % 32) throw new Error('imgsz 必须是 32 的倍数')
      const batch = number(request.batch ?? 16, 'batch', 1, BATCH_MAX, true)
      const freeze = number(request.freeze ?? 10, 'freeze', 0, 20, true)
      const lr0 = number(request.lr0 ?? .003, 'lr0', .000001, .1)
      const args = ['-u', newtrainScript, '--dataset', dataRoot, '--order', order.join(','),
        '--init', resolve(root, found.checkpoint), '--python', python, '--allow-nontrivial-init',
        '--epochs', String(epochs), '--imgsz', String(imageSize), '--batch', String(batch),
        '--lr0', String(lr0), '--freeze', String(freeze), '--seed', String(seed),
        '--selector', modules.selector ? 'on' : 'off', '--balance', modules.balance ? 'on' : 'off',
        '--seedsam', modules.seedSam ? 'on' : 'off', '--mcl', mcl ? 'on' : 'off', '--lambda0', String(lambda0)]
      return { selected: found, checkpoint: found.checkpoint, order, modules, mcl, arm, lambda0, seed,
        balanceStrength: balanceStrength ?? lambda0 / 100, dataRoot, datasetId, datasetIsDefault: false,
        pools, epochs, imageSize, batch, lr0, freeze, nonstandard: [], fitOnly: [], args, blockers: [],
        audit: newtrainAudit(), fromDataset: true, cnnEpochs: algorithms.cnnEpochs,
        strictA3Problems: ['使用模型库权重与所选数据集'], testPlan: campaignTestPlan(pools, order, datasetId),
        warnings: [`使用所选模型 ${found.label || found.id} 和数据集 ${datasetId}，按${modules.seedSam ? 'SeedSAM 精修' : '原生'}结果反馈。`] }
    }
    // ── P0-1：严格 A3 的起点与训练成员都不依赖「用户选哪个」────────────────
    //
    // 指导 P0-1 原文：
    //   「在严格 A3 入口提供并锁定经过校验的 COCO yolo11n-seg.pt。页面、Node 计划、
    //     启动和 Python 入口应使用同一个权重身份。所需 SHA-256 是 55ed65c5…。
    //     原件只读。文件不存在或字节不符时，提示文件及原因并阻止运行，不能用已训练的
    //     A3、A4 或 run11 权重替代。」
    //   「严格 A3 的训练成员由五份历史冻结清单决定。Node 用固定顺序和历史成员做预检，
    //     不应要求用户先选择仅供查看的 D26，也不应回退到 clean_source。」
    //
    // 所以：
    //   ① 起点 = 锁定的 COCO 权重（用户选了别的也不认，除非不是严格 A3 入口）
    //   ② 数据根 = 历史清单标记；**不**走 campaignDataRootOf（它会回退到不存在的
    //      clean_source，这正是 P0-1 的第二半）
    const strictStart = resolveStrictA3Start(request)
    const found = strictStart.entry
    const { dataSpec, pools } = strictA3DataSpec(request)

    const controls = controlsOf(request)
    const { modules, balanceStrength, mcl } = controls
    const arm = armOf(modules, mcl)

    const dataRoot = dataSpec.root
    const order = Array.isArray(request.order) ? request.order : []
    if (!order.length || new Set(order).size !== order.length) {
      throw new Error('训练顺序不能为空且不能重复')
    }
    // 严格 A3 的成员来自历史冻结清单，不由数据集目录决定 —— 所以这里只校验
    // 「顺序是否等于 §2」，不再要求「作物必须在所选数据集的池里」。
    const notInHistory = order.filter((crop) => !ORIGINAL_FLOW_ORDER.includes(crop))
    if (notInHistory.length) {
      throw new Error(`训练顺序里有历史冻结清单不存在的类别：${notInHistory.join('、')}`)
    }
    if (order.length !== ORIGINAL_FLOW_ORDER.length) {
      throw new Error(
        `训练顺序 ${order.length} 项；严格 A3 要求 §2 的 ${ORIGINAL_FLOW_ORDER.length} 项`,
      )
    }

    const epochs = request.epochs === undefined || request.epochs === null
      ? NEWTRAIN_EPOCHS_DEFAULT
      : number(request.epochs, 'epochs', 1, 200, true)
    const imageSize = request.imageSize === undefined || request.imageSize === null
      ? NEWTRAIN_IMGSZ_DEFAULT
      : number(request.imageSize, 'imgsz', 320, 2048, true)
    if (imageSize % 32) throw new Error('imgsz 必须是 32 的倍数')
    const batch = request.batch === undefined || request.batch === null
      ? NEWTRAIN_BATCH_DEFAULT
      : number(request.batch, 'batch', 1, BATCH_MAX, true)
    const lr0 = request.lr0 === undefined || request.lr0 === null
      ? NEWTRAIN_LR0_DEFAULT
      : number(request.lr0, 'lr0', 0.000001, 0.1)
    const freeze = request.freeze === undefined || request.freeze === null
      ? NEWTRAIN_FREEZE_DEFAULT
      : number(request.freeze, 'freeze', 0, 20, true)
    const seed = seedOf(request)

    // 指导 §4.3 的五个固定值。页面上改过的，脚本要显式 --allow-nonstandard-params，
    // 否则直接拒绝训练 —— 资源不足应当报告阻塞，不能静默换成小 batch。
    const nonstandard = Object.entries({ epochs, imgsz: imageSize, batch, lr0, freeze })
      .filter(([key, value]) => value !== NEWTRAIN_STANDARD[key])
      .map(([key, value]) => ({ key, value, expected: NEWTRAIN_STANDARD[key] }))

    const checkpoint = resolve(root, found.checkpoint)
    if (!existsSync(checkpoint)) throw new Error(`起始权重不存在：${found.checkpoint}`)

    const blockers = []
    const warnings = []
    const audit = newtrainAudit()
    if (!audit.exists) blockers.push(`缺少新训练入口脚本：${audit.path}`)

    // ── 原流程模式（补改意见 §6 Q3）────────────────────────────────
    //
    // 「保留严格 A3 专用入口。若需要自定义顺序/参数，另做自定义入口；本轮不把
    //   CUSTOM_ORDER 写成「已可运行」，也不改 D10 或历史臂。」
    //
    // 所以这里不再把自定义顺序当成一条可跑路径：**只报阻塞**，不给放行。
    // Python 侧保留了 `--allow-custom-order` 供将来独立入口使用，但页面不放行它，
    // 否则等于把「原 A3 专用入口」变成通用入口，与 Q3 的要求相反。
    const orderMismatch = stageOrderProblems(order)
    if (orderMismatch.length) {
      blockers.push(
        `训练顺序与指导 §2 不一致（${orderMismatch.slice(0, 3).join('；')}` +
        `${orderMismatch.length > 3 ? ` …共 ${orderMismatch.length} 处` : ''}）。` +
        '本页是原 A3 专用入口，只接受 §2 的固定 26 类顺序；'
        + '要做自定义顺序实验请用独立的实验入口（本轮不提供）。',
      )
    }

    const used = new Set(order)
    // 指导 §4.1：蚕豆只有 78 张训练图、没有独立 val，是 fit_only；
    // 只要求它能训练，不要求它有 val。其它类仍必须 train+val 齐。
    const missing = pools.filter((pool) => used.has(pool.crop) && !pool.train)
    if (missing.length) {
      blockers.push(
        `需要每个阶段都有 train（${relative(root, dataRoot).split('\\').join('/')}/<作物>/images|labels）；` +
        `缺：${missing.map((pool) => pool.crop).join('、')}`,
      )
    }
    const missingVal = pools.filter((pool) => used.has(pool.crop) && pool.train && !pool.val
      && !FIT_ONLY_CROPS.includes(pool.crop))
    if (missingVal.length) {
      blockers.push(
        `除蚕豆（fit_only，只有训练图）外，每个类都需要独立 val；缺：` +
        missingVal.map((pool) => pool.crop).join('、'),
      )
    }
    // 图片/标签配对、JPEG 格式这类问题是**真阻塞**（数据坏了跑不动）。
    // 标签类 ID 与顺序不一致则只是换算 —— 适配层会全量改写，所以进 warnings。
    const conventions = poolConventionProblems(dataRoot, order)
    for (const item of conventions) {
      if (/类 ID 是/.test(item)) warnings.push(item)
      else blockers.push(item)
    }

    // 指导 §3：模块开关按 A3 的实际组合校验。
    if (modules.balance && !modules.selector) {
      blockers.push('Balance 依赖选图回放：选图必须开启。')
    }
    if (mcl && !(modules.selector && modules.balance && modules.seedSam)) {
      blockers.push('MCL 依赖选图 + Balance + SeedSAM 全部开启；A3 本身不启用 MCL。')
    }
    if (mcl) {
      warnings.push('本次勾选了 MCL —— 那是 A4_FULL 累加层，不是 A3_F3D。报告会标 A4_FULL。')
    }

    const args = [
      '-u', newtrainScript,
      '--dataset', dataRoot,
      '--order', order.join(','),
      '--init', checkpoint,
      '--python', python,
      '--epochs', String(epochs),
      '--imgsz', String(imageSize),
      '--batch', String(batch),
      '--lr0', String(lr0),
      '--freeze', String(freeze),
      '--seed', String(seed),
      '--selector', modules.selector ? 'on' : 'off',
      '--balance', modules.balance ? 'on' : 'off',
      '--seedsam', modules.seedSam ? 'on' : 'off',
      '--mcl', mcl ? 'on' : 'off',
      '--lambda0', String(lambdaOfBalance(balanceStrength ?? 0)),
    ]
    // 起点权重不是 §9 固定的 COCO SHA 时，脚本会拒绝（§4.1：禁止用已训练过
    // 19 类的权重当本轮首类起点）。这里先如实告知。
    if (found.id && /^paper:/i.test(found.id)) {
      blockers.push(
        `起点权重 ${found.id} 是已训练过的历史权重。指导 §4.1 要求首类 s00 从固定 SHA256 的 ` +
        'yolo11n-seg.pt 建立 19 槽模型，不能用已学过 19 类的权重代替；请改用 yolo11n-seg 空基线。',
      )
    }
    if (nonstandard.length) {
      // 指导 §3 原话：「严格模式不能由 Node 自动加 --allow-nonstandard-params 放行。」
      // 所以这里只报阻塞，不替用户放行。要跑非标准参数必须在命令行自己加那个开关。
      blockers.push(
        '本次训练参数不是指导 §3 的标准值：' +
        nonstandard.map((item) => `${item.key}=${item.value}（标准 ${item.expected}）`).join('、') +
        '。页面不会替你加 --allow-nonstandard-params；要跑请在命令行显式声明，且结果不能标为「原 A3 仅改 NC」。',
      )
    }
    return {
      selected: found, checkpoint: found.checkpoint, order, modules, mcl, arm,
      dataRoot, datasetId: dataSpec.id, datasetIsDefault: dataSpec.isDefault,
      pools, epochs, imageSize, batch, lr0, freeze, seed, nonstandard,
      orderMismatch, fitOnly: FIT_ONLY_CROPS,
      // 补改意见 §5：单独记录「是否满足固定 A3 协议」，与 arm 分开
      strictA3Problems: strictA3Problems({
        modules, mcl, order, lambda0: lambdaOfBalance(balanceStrength ?? 0),
      }),
      arm: armOf(modules, mcl),
      script: newtrainScript, args, blockers, warnings, audit,
      balanceStrength: balanceStrength ?? 0,
      lambda0: lambdaOfBalance(balanceStrength ?? 0),
      // 测试集登记（只记不跑），与 campaign 用同一份判定
      testPlan: campaignTestPlan(pools, order, dataSpec.displayDatasetId || dataSpec.id),
      // 新入口不按历史臂登记：它本来就是给「任意组合试超参」用的，
      // 所以 campaign 那条「合法但无登记任务」的阻塞在这里不适用。
      registered: true,
    }
  }

  function planNewtrain(request) {
    const prepared = prepareNewtrain(request)
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const folder = join(root, 'data', 'training_plans', `${stamp}-${prepared.arm.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-newtrain`)
    mkdirSync(folder, { recursive: true })
    const config = {
      mode: 'newtrain (transfer-learning with the four modules)',
      chain: 'newtrain_hyperparam_v2.py',
      arm: prepared.arm,
      // 补改意见 §5：arm 与「是否满足固定 A3 协议」分开记
      strictA3: (prepared.strictA3Problems ?? []).length === 0,
      strictA3Problems: prepared.strictA3Problems ?? [],
      modules: prepared.modules,
      mcl: prepared.mcl,
      balanceStrength: prepared.balanceStrength,
      lambda0: prepared.lambda0,
      model: request.model,
      checkpoint: prepared.checkpoint,
      dataRoot: relative(root, prepared.dataRoot).split('\\').join('/'),
      datasetId: prepared.datasetId,
      order: prepared.order,
      seed: prepared.seed,
      epochs: prepared.epochs,
      imageSize: prepared.imageSize,
      batch: prepared.batch,
      lr0: prepared.lr0,
      freeze: prepared.freeze,
    }
    writeFileSync(join(folder, 'config.json'), JSON.stringify(config, null, 2))
    const planOut = join(folder, 'newtrain')
    const preflightPath = join(folder, 'preflight.json')
    const planArgs = [...prepared.args, '--out', planOut, '--preflight', '--json-out', preflightPath]
    writeFileSync(join(folder, 'newtrain-command.json'), JSON.stringify({ python, cwd: resolve(newtrainScript, '..'), args: planArgs }, null, 2))

    // ── 真预检查（指导 20261129 §3 第 4 条）──────────────────────────
    //
    // 「`planNewtrain()` 当前只写参数，`preflight.json` 只是一个输出文件名。若页面显示
    //   已完成 Python 预检查，必须先用同一组参数调用真实 CLI 的 `--preflight`，
    //   检查退出码和输入清单哈希；检查不过就阻止 `launchNewtrain()`。」
    //
    // 所以这里真的跑一次 python --preflight：
    //   · 不训练、不做模型前向、不占正式输出目录（--out 指向本次 plan 的子目录）
    //   · 退出码非 0 → 进 blockers，launchNewtrain() 会被挡住
    //   · 成功则把 input_fingerprint 存下来，启动前再比对一次
    const blockers = [...(prepared.blockers ?? [])]
    let preflight = null
    if (!blockers.length) {
      const run = (options.runPreflight || runPreflightCli)(python, planArgs, resolve(newtrainScript, '..'))
      preflight = run
      if (!run.ok) {
        blockers.push(`Python 预检查失败（exit ${run.code}）：${String(run.stderr || run.stdout || '').trim().slice(-600) || '无输出'}`)
      } else if (prepared.fromDataset) {
        const fp = run.parsed?.input_fingerprint
        if (!fp?.dataset_content_sha256 || !fp.parent_sha256 || fp.order !== prepared.order.join(',') ||
            fp.lambda0 !== prepared.lambda0 || run.parsed?.arm !== prepared.arm) {
          blockers.push('预检返回的模型、数据清单、算法组合或训练顺序与请求不一致。')
        }
      } else if (run.parsed) {
        if (run.parsed.arm && run.parsed.arm !== 'A3_F3D') {
          blockers.push(`预检查的臂是 ${run.parsed.arm}，不是原流程 A3_F3D；请关闭 MCL。`)
        }
        const totals = run.parsed.dataset?.totals ?? {}
        if (totals.train !== 2868 || totals.val !== 793 || totals.test !== 90) {
          blockers.push(
            `预检查恢复出的划分是 ${totals.train}/${totals.val}/${totals.test}，` +
            '与指导 §4.1 的参考 2868/793/90 不一致；按身份恢复原划分可能失败。',
          )
        }
        const orderProblems = stageOrderProblems(run.parsed.order)
        if (orderProblems.length) blockers.push(...orderProblems)
      }
    }
    const warnings = [...(prepared.warnings ?? [])]
    if (!prepared.modules.selector) warnings.push('选图关闭 → 不回放旧类图片（replay_total=0），只训当前类，已不是 A3。')
    if (!prepared.modules.balance) warnings.push('Balance 关闭 → λ=0，IRPD 与教师蒸馏都不生效。')
    if (!prepared.fromDataset && !prepared.modules.seedSam) warnings.push('SeedSAM 关闭 → 不满足 §5.4 的模块依赖，已不是 A3_F3D。')
    if (!prepared.fromDataset && prepared.mcl) warnings.push('MCL 已勾选：困难图挖掘只在 A4 里成立，A3 应关闭。')
    if (!prepared.fromDataset && prepared.imageSize !== 1280) warnings.push(`imgsz=${prepared.imageSize}（历史协议 1280，本轮 §3 规定 640）：结果不能与已发布结果直接逐位横比。`)
    return {
      kind: 'newtrain',
      folder: relative(root, folder).split('\\').join('/'),
      configPath: relative(root, join(folder, 'config.json')).split('\\').join('/'),
      order: prepared.order,
      classes: prepared.order,
      nc: prepared.order.length,
      checkpoint: prepared.checkpoint,
      arm: prepared.arm,
      // 补改意见 §5：arm 与「是否满足固定 A3 协议」分开报，页面要能看清区别
      strictA3: (prepared.strictA3Problems ?? []).length === 0,
      strictA3Problems: prepared.strictA3Problems ?? [],
      modules: prepared.modules,
      mcl: prepared.mcl,
      mclAllowed: true,
      balanceStrength: prepared.balanceStrength,
      lambda0: prepared.lambda0,
      nonstandardParams: prepared.nonstandard,
      pools: prepared.pools,
      datasetId: prepared.datasetId,
      scriptAudit: [prepared.audit],
      command: { python, cwd: resolve(newtrainScript, '..'), args: planArgs },
      // 真预检查结果：ok/code/parsed + 输入指纹，launchNewtrain 会再比对一次
      preflight: preflight
        ? { ok: preflight.ok, code: preflight.code, parsed: preflight.parsed ?? null,
            fingerprint: preflight.parsed?.input_fingerprint ?? null }
        : null,
      blockers,
      yamls: [],
      // 界面要显示「这次有没有测试集、多少张」，所以随 plan 一起返回。
      // A3 的权威测试集是历史清单那一份（90 张），数据集文件夹里的那一份只作参考。
      test: prepared.fromDataset ? prepared.testPlan : a3TestPlan(prepared, preflight?.parsed ?? null),
      warnings,
    }
  }

  // 只生成训练配置，不启动训练。页面上的「生成训练配置」走这里。
  // 开了模块 → 新入口（tools/newtrain_hyperparam_v2.py，这个包里真能跑）；
  // 显式 executor='campaign' → 历史 B08 campaign（仅追溯/测试用，本包缺件）；
  // 全关 → D10（d_gen_train.py）。
  function plan(request) {
    refreshModels()
    const controls = controlsOf(request)
    if (!linkedRequested(controls.modules, controls.mcl)) return planSequence(request)
    return executorOf(request) === 'campaign' ? planCampaign(request) : planNewtrain(request)
  }

  function planCampaign(request) {
    const prepared = prepareCampaign(request)
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const folder = join(root, 'data', 'training_plans', `${stamp}-${prepared.arm.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`)
    mkdirSync(folder, { recursive: true })
    const config = {
      mode: 'campaign chain (Sequential Continual Learning)',
      chain: 'h_final_campaign.py',
      arm: prepared.arm,
      modules: prepared.modules,
      mcl: prepared.mcl,
      mclAllowed: prepared.mclAllowed,
      balanceStrength: prepared.balanceStrength,
      algorithms: prepared.algorithms,
      model: request.model,
      checkpoint: prepared.selected.path,
      dataRoot: relative(root, prepared.dataRoot).split('\\').join('/'),
      datasetId: prepared.datasetId,
      order: prepared.order,
      stages: prepared.stages,
      seed: prepared.seed,
      epochs: request.epochs,
      imageSize: request.imageSize,
      batch: prepared.batch,
      protocolOverride: prepared.protocolOverride,
    }
    writeFileSync(join(folder, 'config.json'), JSON.stringify(config, null, 2))
    // 命令行快照写绝对路径：这是审计/复现用的真实命令，不能拿相对路径去拼。
    writeFileSync(join(folder, 'campaign-command.json'), JSON.stringify({ python, cwd: campaignDir, args: prepared.args }, null, 2))
    const warnings = []
    if (!prepared.modules.balance) warnings.push('Balance 关闭 → --controller off：阶段内回放动作冻结（与逐窗口反馈的 VB3 不同）。')
    if (prepared.batch !== BATCH_DEFAULT) warnings.push(`batch=${prepared.batch}（历史发布值是 ${BATCH_DEFAULT}）：这是本次自带的可调值，与已发布的 B08 结果不能直接横比。`)
    if (prepared.protocolOverride) warnings.push(`imgsz=${request.imageSize} / band=${prepared.algorithms.band} 不是协议默认的 1280/2，会带 --protocol-override，结果不能与默认协议直接横比。`)
    // SeedSAM 的口径耦合：评价脚本一次就同时算 raw_frozen 与 f3d_final 两路，
    // 但 best 选模与 Balance 控制器的反馈固定读 f3d_final。所以关掉 SeedSAM 不影响能不能跑，
    // 只影响「按哪一路指标挑权重」—— 这是 warning，不是阻塞。
    if (prepared.modules.seedSam) warnings.push('SeedSAM 开启 → 评价与反馈口径切到 f3d_final（不是 raw_frozen）：它会反向影响 Balance 动作与 final-best 选模，不只是输出后处理的差别。')
    else warnings.push('SeedSAM 关闭：训练与评价照常跑，raw_frozen 与 f3d_final 两路口径都会记录；但 best 选模与 Balance 反馈仍读 f3d_final 那一路（脚本内建，暂时没有切换参数）。')
    return {
      kind: 'campaign',
      folder: relative(root, folder).split('\\').join('/'),
      configPath: relative(root, join(folder, 'config.json')).split('\\').join('/'),
      order: prepared.order,
      // 类别表来自本次数据根自己的 dataset.json，不再用写死的四类。
      // 以前这里恒为 trainingCrops（GL/FQ/HL/HG），换了数据集页面仍然显示 nc=4。
      classes: prepared.names,
      nc: prepared.nc,
      checkpoint: prepared.selected.path,
      arm: prepared.arm,
      modules: prepared.modules,
      mcl: prepared.mcl,
      mclAllowed: prepared.mclAllowed,
      balanceStrength: prepared.balanceStrength,
      algorithms: prepared.algorithms,
      pools: prepared.pools,
      datasetId: prepared.datasetId,
      scriptAudit: campaignAudit(),
      command: { python, cwd: relative(root, campaignDir).split('\\').join('/'), args: prepared.args },
      blockers: prepared.blockers,
      yamls: [],
      test: prepared.testPlan,
      warnings,
    }
  }

  function planSequence(request) {
    const prepared = prepareSequence(request)
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const folder = join(root, 'data', 'training_plans', `${stamp}-${prepared.treeId ?? 'legacy'}`)
    mkdirSync(folder, { recursive: true })
    const yamls = prepared.yamls.map(({ crop, text }) => {
      const file = join(folder, `${crop}.yaml`)
      writeFileSync(file, text)
      return { crop, text, path: relative(root, file).split('\\').join('/') }
    })
    const warnings = []
    if (prepared.order[0] !== 'GL') warnings.push('第一个阶段不是 GL：冻结迁移链的基准通常取 GL，请确认这是有意为之。')
    if (prepared.classMap.nc > CROP_ORDER.length) warnings.push(`类别表含额外作物（${prepared.classMap.names.slice(CROP_ORDER.length).join('、')}），训练会用 nc=${prepared.classMap.nc}。`)
    // 文档 ARMS 表：只有这四臂 + D10（全关）是协议内的组合。
    if (prepared.arm !== BASE_ARM && !(prepared.arm in ARM_TABLE)) warnings.push(`当前模块组合不在文档 ARMS 表的标准臂内（${prepared.arm}），只能作为自定义对照记录。`)
    const config = { mode: 'Sequential Continual Learning (SCL)', arm: prepared.arm, modules: prepared.modules, model: request.model, checkpoint: prepared.selected.path, ...(prepared.treeId ? { treeId: prepared.treeId } : { sourceRoot: request.sourceRoot }), order: prepared.order, stageSettings: prepared.resolvedSettings, seed: prepared.seed, epochs: request.epochs, imageSize: request.imageSize, batch: prepared.batch, lr0: request.lr0, freeze: request.freeze, test: prepared.testPlan }
    writeFileSync(join(folder, 'config.json'), JSON.stringify(config, null, 2))
    return {
      folder: relative(root, folder).split('\\').join('/'),
      configPath: relative(root, join(folder, 'config.json')).split('\\').join('/'),
      order: prepared.order,
      classes: prepared.classMap.names,
      nc: prepared.classMap.nc,
      checkpoint: prepared.selected.path,
      arm: prepared.arm,
      modules: prepared.modules,
      mcl: prepared.mcl,
      kind: 'sequence',
      scriptAudit: campaignAudit(),
      blockers: prepared.blockers,
      yamls,
      test: prepared.testPlan,
      warnings,
    }
  }

  function launchSequential(request) {
    const prepared = prepareSequence(request)
    const { order, resolvedSettings, classMap, treeId, treeRoot, source, selected, checkpoint, pir, memory, script, stage, modules, arm, blockers, seed, batch } = prepared
    // D10 链只跑「四个模块全关」的组合；开了模块就该走 campaign 链（launch 已分流到这里不会发生）。
    if (blockers.length) throw new Error(`当前模块组合无法用 D10 执行链运行：${blockers.join('；')}`)
    const { epochs, imageSize, lr0, freeze } = request
    const { runId: id, folder, relativeFolder } = createRunFolder()
    const stageData = join(folder, 'stage_data')
    for (const { crop, text } of prepared.yamls) {
      mkdirSync(join(stageData, crop), { recursive: true })
      writeFileSync(join(stageData, crop, `${crop}.yaml`), text)
    }
    const config = { mode: 'Sequential Continual Learning (SCL)', run: id, arm, modules, model: request.model, checkpoint: selected.path, ...(treeId ? { treeId } : { sourceRoot: request.sourceRoot }), order, stageSettings: resolvedSettings, classes: classMap.names, nc: classMap.nc, seed, epochs, imageSize, batch, lr0, freeze, test: prepared.testPlan }
    writeFileSync(join(folder, 'config.json'), JSON.stringify(config, null, 2))
    const args = ['-u', script, '--tag', id, '--method-key', 'D10', '--method-name', id, '--memory', memory, '--pir-root', pir, '--epochs', String(epochs), '--imgsz', String(imageSize), '--batch', String(batch), '--workers', '0', '--cache', 'disk', '--init-checkpoint', checkpoint, '--stage-settings-json', JSON.stringify(resolvedSettings)]
    // D_RUN_ROOT 指向 run 根目录，Python 侧拼接 <tag>/<METHOD>/<route>/seed_N，即 run01/…
    // D_SEED 来自页面上的 seed（d_gen_train.py: SEED = int(os.environ.get("D_SEED", base.SEED))）。
    const env = { ...process.env, D_STAGE_ENTRY: stage, D_SEED: String(seed), D_LR0: String(lr0), D_FREEZE: String(freeze), D_ROUTE_ORDER: JSON.stringify(order), CIL_DATA_ROOT: stageData, PIR_DATA_ROOT: treeId ? join(treeRoot, treeId) : source, PIR_WHOLE_RATIO: '0', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', D_RUN_ROOT: runRoot }
    job = { id, state: 'running', model: request.model, output: relativeFolder, log: `${relativeFolder}/train.log`, config }
    const log = (options.createLogStream || createWriteStream)(join(folder, 'train.log'))
    let child
    try { child = start(python, args, { cwd: cil, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env }) }
    catch (error) { log.end(); job = { ...job, state: 'error', error: error.message }; return { ...job } }
    child.stdout?.pipe(log, { end: false }); child.stderr?.pipe(log, { end: false })
    child.once('error', (error) => { if (job?.id === id) job = { ...job, state: 'error', error: error.message }; log.end() })
    child.once('close', (code) => { log.end(); settle(id, code, id, order) })
    return { ...job }
  }

  // campaign 执行链：三个基础模块（选图 / Balance / SeedSAM）跑在 h_final_campaign.py 上。
  // 和 D10 链的差别不在「参数多少」，而在换了一条执行链：campaign 自己建数据、训 CNN、
  // 建排序、逐窗口调 Balance、用 F3d 评价并做 final-best 传递。
  function launchCampaign(request) {
    const prepared = prepareCampaign(request)
    if (prepared.blockers.length) throw new Error(`当前算法组合无法用 campaign 链运行：${prepared.blockers.join('；')}`)
    const { runId: id, folder, relativeFolder } = createRunFolder()
    const config = {
      mode: 'campaign chain (h_final_campaign.py)',
      run: id,
      arm: prepared.arm,
      modules: prepared.modules,
      mcl: prepared.mcl,
      mclAllowed: prepared.mclAllowed,
      balanceStrength: prepared.balanceStrength,
      algorithms: prepared.algorithms,
      model: request.model,
      checkpoint: prepared.selected.path,
      dataRoot: relative(root, prepared.dataRoot).split('\\').join('/'),
      datasetId: prepared.datasetId,
      order: prepared.order,
      stages: prepared.stages,
      seed: prepared.seed,
      epochs: request.epochs,
      imageSize: request.imageSize,
      batch: prepared.batch,
      protocolOverride: prepared.protocolOverride,
      // 以前这里写 `test: 'not used'` —— 一句「没用」把「该用哪批图测」也一并丢了。
      // 现在记下真实情况：训练确实不碰 test，但测试集在哪、有多少张都留在产物里。
      test: prepared.testPlan,
    }
    writeFileSync(join(folder, 'config.json'), JSON.stringify(config, null, 2))
    writeFileSync(join(folder, 'campaign-command.json'), JSON.stringify({ python, cwd: campaignDir, args: prepared.args, env: { H_CLASSES: prepared.classesEnv, PYTHONPATH: pythonPath } }, null, 2))
    // H_CLASSES = 页面上的训练顺序。脚本用它决定类别空间：第一个是起点基类，其余按序新增。
    // h_final_train / h_final_eval / h_final_data / h_final_features 都读同一个变量。
    const env = { ...process.env, H_CLASSES: prepared.classesEnv, PYTHONPATH: pythonPath, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', OMP_NUM_THREADS: process.env.OMP_NUM_THREADS || '2', MKL_NUM_THREADS: process.env.MKL_NUM_THREADS || '2' }
    job = { id, state: 'running', model: request.model, output: relativeFolder, log: `${relativeFolder}/train.log`, config, chain: 'campaign' }
    const log = (options.createLogStream || createWriteStream)(join(folder, 'train.log'))
    let child
    try { child = start(python, prepared.args, { cwd: campaignDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env }) }
    catch (error) { log.end(); job = { ...job, state: 'error', error: error.message }; return { ...job } }
    let buffer = ''
    child.stdout?.on('data', (chunk) => {
      buffer += chunk.toString()
      const lines = buffer.split('\n'); buffer = lines.pop()
      for (const line of lines) {
        // campaign 结束时打印 {"run":...,"status":...,"final":...}，把产物目录记到 job 上。
        try { const info = JSON.parse(line); if (info && info.run && job?.id === id) job = { ...job, campaignRun: info.run, campaignStatus: info.status } } catch { /* 其余是训练日志 */ }
      }
    })
    child.stdout?.pipe(log, { end: false }); child.stderr?.pipe(log, { end: false })
    child.once('error', (error) => { if (job?.id === id) job = { ...job, state: 'error', error: error.message }; log.end() })
    child.once('close', (code) => {
      log.end()
      if (job?.id !== id || job.state !== 'running') return
      job = { ...job, state: code === 0 ? 'done' : 'error', ...(code === 0 ? {} : { error: `campaign 退出码 ${code}，请检查日志` }) }
    })
    return { ...job }
  }

  // ── 新训练入口的启动：与 launchCampaign 同构（写 config → spawn → 逐行解析）──
  //
  // 解析 stdout 的部分不同：新入口每个阶段完成打一行
  //   {"stage":"FQ","status":"completed","steps":2,"replay_total":1,"lambda":{"0":30.0}}
  // 全部完成再打一行
  //   {"run":"...","stages":3,"final":"<权重>","wall_seconds":5.9}
  // 把阶段进度挂到 job.newtrainStages 上，页面就能显示「跑到第几个作物」。
  function launchNewtrain(request) {
    const prepared = prepareNewtrain(request)
    if (prepared.blockers.length) throw new Error(`当前配置无法用新训练入口运行：${prepared.blockers.join('；')}`)
    const { runId: id, folder, relativeFolder } = createRunFolder()

    // 指导 20261129 §3：实际启动前必须**再跑一次真预检查**，
    // 「不以一个旧 JSON 代替检查」，因为两次操作之间输入可能已经变了。
    const probeOut = join(folder, 'preflight_out')
    const preflightJson = join(folder, 'preflight.json')
    mkdirSync(probeOut, { recursive: true })
    const probeArgs = [...prepared.args, '--out', probeOut, '--preflight', '--json-out', preflightJson]
    const probe = (options.runPreflight || runPreflightCli)(python, probeArgs, resolve(newtrainScript, '..'))
    if (!probe.ok) {
      throw new Error(
        `Python 预检查失败（exit ${probe.code}），未启动训练：` +
        `${String(probe.stderr || probe.stdout || '').trim().slice(-800) || '无输出'}`,
      )
    }
    const fingerprint = probe.parsed?.input_fingerprint ?? null
    const totals = probe.parsed?.dataset?.totals ?? {}
    // 补改意见 §5：「缺失或无效时即使进程返回 0 也不能启动。」
    if (!fingerprint) {
      throw new Error('预检查没有给出 input_fingerprint，未启动训练（不能接受空指纹）。')
    }
    {
      const expectedOrder = prepared.order.join(',')
      if (fingerprint.order !== expectedOrder) {
        throw new Error('预检查的输入清单与本次请求不一致（顺序变了），未启动训练。')
      }
      // 补改意见 §5：指纹必须含**实际输入内容**。只有计数查不出「同数量但成员变了」。
      if (!fingerprint.dataset_content_sha256) {
        throw new Error(
          '预检查的指纹缺少 dataset_content_sha256（只有计数），未启动训练；'
          + '请确认 Python 侧 build_dataset 已产出 content_fingerprint。',
        )
      }
      if (prepared.fromDataset) {
        if (!fingerprint.parent_sha256 || probe.parsed.arm !== prepared.arm || fingerprint.lambda0 !== prepared.lambda0) {
          throw new Error('训练权重、算法或 λ 与预检查不一致')
        }
      } else if (Number(fingerprint.lambda0 ?? 0) !== 30) {
        throw new Error(
          `预检查的 λ0 是 ${fingerprint.lambda0}，严格 A3 要求 30，未启动训练。`,
        )
      }
    }
    if (!prepared.fromDataset && (totals.train !== 2868 || totals.val !== 793 || totals.test !== 90)) {
      throw new Error(
        `预检查恢复出的划分是 ${totals.train}/${totals.val}/${totals.test}，` +
        '与指导 §4.1 的参考 2868/793/90 不一致，未启动训练。',
      )
    }

    const config = {
      mode: 'newtrain (tools/newtrain_hyperparam_v2.py)',
      run: id,
      chain: 'newtrain_hyperparam_v2.py',
      arm: prepared.arm,
      modules: prepared.modules,
      mcl: prepared.mcl,
      mclDisabled: !prepared.mcl,
      balanceStrength: prepared.balanceStrength,
      lambda0: prepared.lambda0,
      model: request.model,
      checkpoint: prepared.checkpoint,
      dataRoot: relative(root, prepared.dataRoot).split('\\').join('/'),
      datasetId: prepared.datasetId,
      order: prepared.order,
      seed: prepared.seed,
      epochs: prepared.epochs,
      imageSize: prepared.imageSize,
      batch: prepared.batch,
      lr0: prepared.lr0,
      freeze: prepared.freeze,
      nonstandardParams: prepared.nonstandard,
      fitOnly: prepared.fitOnly,
      // 补改意见 §5：产物里也要能看出「不算严格 A3」的具 体原因
      strictA3: (prepared.strictA3Problems ?? []).length === 0,
      strictA3Problems: prepared.strictA3Problems ?? [],
      // 预检查的输入指纹：训练产物里留一份，便于事后核对「跑的是审过的那份输入」
      preflightFingerprint: fingerprint,
      // §4.1：A3 的测试集取自历史清单（90 张），不是数据集文件夹里那批（run11 重划的）
      test: prepared.fromDataset ? prepared.testPlan : a3TestPlan(prepared, probe.parsed ?? null),
    }
    writeFileSync(join(folder, 'config.json'), JSON.stringify(config, null, 2))

    // --out 指向过程目录里的这一份 run：产物（stages/<作物>/checkpoints）与 train.log 同处一地，
    // 归档/复查都按 run 目录走，不再散落在交付包内部。
    const outDir = join(folder, 'newtrain')
    // 脚本要求 --out 全新（空目录可以，有内容会被拒绝），所以先建空目录再写命令。
    mkdirSync(outDir, { recursive: true })
    const args = [...prepared.args, '--out', outDir, '--json-out', join(folder, 'run-summary.json')]
    writeFileSync(join(folder, 'newtrain-command.json'), JSON.stringify({ python, cwd: resolve(newtrainScript, '..'), args }, null, 2))

    const env = {
      ...process.env,
      ...(prepared.fromDataset ? { SEEDS_TRAIN_INPUT: JSON.stringify(fingerprint), SEEDS_CNN_EPOCHS: String(prepared.cnnEpochs) } : {}),
      // 脚本自己会从 --order 设置 H_CLASSES；这里同步一份，便于外部工具核对。
      H_CLASSES: prepared.order.join(','),
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      OMP_NUM_THREADS: process.env.OMP_NUM_THREADS || '2',
      MKL_NUM_THREADS: process.env.MKL_NUM_THREADS || '2',
    }
    const stages = {}
    job = { id, state: 'running', model: request.model, output: relativeFolder, log: `${relativeFolder}/train.log`, config, chain: 'newtrain', newtrainStages: stages, newtrainOut: relative(root, outDir).split('\\').join('/') }
    const log = (options.createLogStream || createWriteStream)(join(folder, 'train.log'))
    let child
    try { child = start(python, args, { cwd: resolve(newtrainScript, '..'), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env }) }
    catch (error) { log.end(); job = { ...job, state: 'error', error: error.message }; return { ...job } }
    let buffer = ''
    child.stdout?.on('data', (chunk) => {
      buffer += chunk.toString()
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        let info = null
        try { info = JSON.parse(line) } catch { continue }
        if (!info || typeof info !== 'object') continue
        if (info.stage && job?.id === id) {
          stages[info.stage] = info
          job = { ...job, newtrainStages: { ...stages }, newtrainCurrent: info.stage, newtrainStatus: info.status }
        }
        if (info.run && job?.id === id) job = { ...job, newtrainFinal: info.final, newtrainStageCount: info.stages }
      }
    })
    child.stdout?.pipe(log, { end: false })
    child.stderr?.pipe(log, { end: false })
    child.once('error', (error) => { if (job?.id === id) job = { ...job, state: 'error', error: error.message }; log.end() })
    child.once('close', (code) => {
      log.end()
      if (job?.id !== id || job.state !== 'running') return
      job = { ...job, state: code === 0 ? 'done' : 'error', ...(code === 0 ? {} : { error: `新训练入口退出码 ${code}，请检查日志` }) }
    })
    return { ...job }
  }

  function launch(request) {
    refreshModels()
    if (job?.state === 'running') throw new Error('训练正在运行，请等待完成')
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('训练配置无效')
    if (request.mode === 'yolo') return launchYolo(request)
    if (request.mode === 'single') return launchSingle(request)
    if (request.mode === 'sequential') {
      // 开了模块 → 新入口；显式要 campaign 才走历史链；全关 → D10（d_gen_train.py）。
      const controls = controlsOf(request)
      if (!linkedRequested(controls.modules, controls.mcl)) return launchSequential(request)
      return executorOf(request) === 'campaign' ? launchCampaign(request) : launchNewtrain(request)
    }
    if (request.mode !== undefined && request.mode !== 'd7a') throw new Error('训练模式无效')
    const { model, epochs, imageSize, batch, lr0, freeze, replayRatio, wholeRatio, lambdaMode, alphaMode } = request
    const seed = seedOf(request)
    const selected = models.find((item) => item.id === model)
    if (!selected) throw new Error('请选择存在的 GL 起始权重')
    number(epochs, 'epochs', 1, 200, true)
    number(imageSize, 'imgsz', 320, 1280, true)
    if (imageSize % 32) throw new Error('imgsz 必须是 32 的倍数')
    number(batch, 'batch', 1, BATCH_MAX, true)
    number(lr0, 'lr0', 0.000001, 0.1)
    number(freeze, 'freeze', 0, 20, true)
    number(replayRatio, '回放总量比例', 0.01, 2)
    number(wholeRatio, '整图比例', 0, 1)
    if (!['auto', 'manual'].includes(lambdaMode) || !['auto', 'manual'].includes(alphaMode)) throw new Error('权重模式无效')
    const lambdas = lambdaMode === 'auto' ? { GL: 0, FQ: 0, HL: 0 } : request.lambdas
    const alphas = alphaMode === 'auto' ? { GL: 1, FQ: 1, HL: 1 } : request.alphas
    for (const [values, name, max] of [[lambdas, 'lambda', 1000], [alphas, 'alpha', 1]]) {
      if (!values || typeof values !== 'object' || Array.isArray(values) || Object.keys(values).sort().join() !== 'FQ,GL,HL') throw new Error(`${name} 需提供 GL/FQ/HL 三类值`)
      for (const route of routes.slice(0, 3)) number(values[route], `${route} ${name}`, 0, max)
    }
    const memory = resolve(cil, 'runs/MEMORY/D3/memory_manifest.json')
    const pir = resolve(cil, 'runs_d/PIR/PIR_B/REPLAY_DATA')
    // d_gen_train.py 随 B08 交付包迁移；其余依赖仍在旧工作区。
    const script = resolve(b08Code, 'cil_shared/d_gen_train.py')
    const stage = resolve(cil, 'run_d7a_stage.py')
    const initCheckpoint = resolve(root, selected.path)
    for (const path of [python, script, stage, memory, pir, initCheckpoint, ...routes.map((route) => resolve(root, `data/${route}/${route}_nc4_7to3_test175.yaml`))]) {
      if (!existsSync(path)) throw new Error(`训练输入缺失：${path}`)
    }
    const { runId: id, folder, relativeFolder } = createRunFolder()
    const config = { run: id, model, checkpoint: selected.path, seed, epochs, imageSize, batch, lr0, freeze, replayRatio, wholeRatio, lambdaMode, alphaMode, lambdas, alphas, dataset: '现有 NC4 分阶段 train/val，test 不参与', autoPolicy: 'CARC 未通过验收；自动 alpha 回退为整图 1，自动 lambda 回退为关闭蒸馏 0' }
    writeFileSync(join(folder, 'config.json'), JSON.stringify(config, null, 2))
    const args = ['-u', script, '--tag', id, '--method-key', 'D10', '--method-name', id, '--memory', memory, '--pir-root', pir, '--pir-whole-ratio', String(wholeRatio), '--pir-alpha-by-history', JSON.stringify(alphas), '--epochs', String(epochs), '--patience', String(Math.max(2, Math.floor(epochs / 3))), '--imgsz', String(imageSize), '--batch', String(batch), '--workers', '0', '--cache', 'disk', '--init-checkpoint', initCheckpoint]
    const env = { ...process.env, D_STAGE_ENTRY: stage, D_SEED: String(seed), D_LR0: String(lr0), D_FREEZE: String(freeze), PIR_REPLAY_RATIO: String(replayRatio), PIR_ALPHA_BY_HISTORY: JSON.stringify(alphas), D7A_LAMBDAS: JSON.stringify(Object.fromEntries(routes.slice(0, 3).map((route, index) => [index, lambdas[route]]))), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', D_RUN_ROOT: runRoot }
    job = { id, state: 'running', model, output: relativeFolder, log: `${relativeFolder}/train.log`, config }
    const log = (options.createLogStream || createWriteStream)(join(folder, 'train.log'))
    let child
    try { child = start(python, args, { cwd: cil, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env }) }
    catch (error) { log.end(); job = { ...job, state: 'error', error: error.message }; return { ...job } }
    child.stdout?.pipe(log, { end: false })
    child.stderr?.pipe(log, { end: false })
    child.once('error', (error) => { if (job?.id === id) job = { ...job, state: 'error', error: error.message }; log.end() })
    child.once('close', (code) => { log.end(); settle(id, code, id, ['GL', 'FQ', 'HL', 'HG']) })
    return { ...job }
  }

  return {
    // models / yoloModels 是 getter：页面每次读都拿最新一轮清单（归档完不用重启）。
    get models() { refreshModels(); return models },
    get yoloModels() { refreshModels(); return yoloModels },
    // 严格 A3 锁定起点的**实际解析结果**（页面要展示「用的是哪一份」）。
    // 不写死开发机路径：由 strictA3StartCandidates 按候选顺序解析；
    // 一个都不存在时返回 { found:false, checked:[...] }，让界面如实说「没找到」。
    strictA3Start: () => {
      const candidates = strictA3StartCandidates(root, options)
      const found = candidates.find((item) => existsSync(item)) || null
      return {
        id: STRICT_A3_START_ID,
        label: STRICT_A3_START_LABEL,
        path: found,
        relative: found ? relative(root, found).split('\\').join('/') : null,
        sha256: options.strictA3StartSha || COCO_BASELINE_SHA256,
        found: Boolean(found),
        checked: candidates,
      }
    },
    launch,
    plan,
    current: () => job,
    // 训练页要展示「campaign 链能不能跑」与数据池状态，供只读审计。
    // 同时把 Balance 滑条 ↔ λ 的映射和 MCL 门禁规则给页面，避免前端自己再算一遍。
    //
    // options.dataset：页面当前选中的数据集。传了就按它列池与类别表 —— 否则页面在
    // 开了算法模块后会一直显示 clean_source，让人误以为「选的数据集被忽略了」。
    linked: (options = {}) => {
      const dataSpec = campaignDataRootOf({ treeId: options.dataset })
      const names = poolClassNames(dataSpec.root)
      return {
        scripts: campaignAudit(),
        pools: campaignPools(dataSpec.root),
        // 本次数据池作为一份数据集的身份与类别表（`<数据根>/dataset.json`）。
        // 页面上的「nc=…」直接读这里，而不是拿四类去拼。
        poolDataset: {
          id: dataSpec.id,
          path: relative(root, dataSpec.root).split('\\').join('/'),
          nc: names.length,
          names,
          isDefault: dataSpec.isDefault,
        },
        mclEdgeShare: MCL_EDGE_SHARE,
        // 这里是**清单里的默认种子**（页面 seed 输入框的初值），不是本次请求的 seed。
        // 本次请求真正传下去的 seed 由 prepareCampaign 的返回值决定。
        seed: CAMPAIGN_SEED,
        defaults: { ...CAMPAIGN_DEFAULTS },
        balance: { key: BALANCE_KEY, lambdaMin: BALANCE_LAMBDA_MIN, lambdaDefault: BALANCE_LAMBDA_DEFAULT, lambdaMax: BALANCE_LAMBDA_MAX },
        mclRequires: [...MODULE_KEYS],
        moduleLabels: { ...MODULE_LABELS },
        // 文档 ARMS 表：页面据此显示「当前组合 = 哪个论文臂」，不在前端复写一遍规则。
        arms: Object.fromEntries(Object.entries(ARM_TABLE).map(([name, row]) => [name, { ...row }])),
        // 文档 §8.4 的两处语义耦合，页面直接展示，避免再出现「模块是捆绑的」这类误读。
        couplings: [
          'SeedSAM（f3d）开启后评价与反馈口径切到 f3d_final，会反向影响 Balance 动作与 final-best 选模',
          'MCL 复用 Balance 的 B_w / q_{w,c}，边样本计入原配额（非附加），所以必须三个基础模块全开',
          'Balance 关闭时 λ 严格为 0、教师不建立，因此 irpd 跟随 Balance（A1 有断言保护）',
        ],
      }
    },
  }
}
