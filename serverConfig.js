// 运行配置：把原来写死在代码里的机器相关路径集中到一份 config.json。
//
// 为什么需要这一层：项目原本有 6 处直接写 `D:/anaconda/envs/yolo/python.exe`，
// 数据目录默认 `../new09080952`。换台机器这些全都失效，而且报错方式是
// Python 的 traceback，不像人话。打包分发之前必须把这部分拆出来。
//
// 取值优先级（高 → 低）：
//   1. 进程环境变量（保留原来的 SEEDS_WORKSPACE_ROOT / YOLO_*_PYTHON 等，不破坏既有用法）
//   2. config.json
//   3. 内置默认值（等同改造前的行为，本机开发时无需任何配置即可跑）
//
// config.json 里的相对路径**相对配置文件所在目录**解析，不相对 cwd ——
// 否则从别的目录启动、或做成快捷方式之后就会找不到。
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { datasetsRootOf } from './dataLayout.js'
import { hasDatasetManifest } from './datasetTree.js'

export const PROJECT_ROOT = dirname(fileURLToPath(import.meta.url))
export const CONFIG_FILE = resolve(process.env.SEEDS_CONFIG || resolve(PROJECT_ROOT, 'config.json'))

// 自包含形态：数据根放在应用目录里的 `workspace/`（由 tools/make-standalone.mjs 生成）。
// 存在就用它 —— 这样整个 Seeds_app 文件夹可以单独拷走、不依赖外部数据目录。
//
// 注意这是**函数**而不是常量：它必须跟着调用时传的 root 走。
// 写成常量会让「拿临时目录做测试」也命中真实的 workspace（已踩过）。
export const standaloneRootOf = (root = PROJECT_ROOT) => resolve(root, 'workspace')
export const STANDALONE_ROOT = standaloneRootOf()
// GWAS 二进制也搬进应用目录了（`bin/`），默认先找这里。
export const BIN_ROOT = resolve(PROJECT_ROOT, 'bin')

// 六个 Python 用途各自可覆盖，但绝大多数人只有一个解释器。
// `python` 是通用的那一个；train/predict/test/measure/gwas 留作个别场景兜底。
export const PYTHON_ROLES = ['train', 'predict', 'test', 'measure', 'gwas']
const LEGACY_ENV = {
  train: ['YOLO_TRAIN_PYTHON'],
  predict: ['YOLO_PREDICT_PYTHON'],
  test: ['YOLO_TEST_PYTHON'],
  measure: ['GL_MEASURE_PYTHON'],
  gwas: ['GWAS_PYTHON', 'GL_MEASURE_PYTHON'],
}

// 本开发机上的解释器。它只当**候选**（排在探测清单第一位），不再是导出的常量默认值 ——
// 换台机器这个路径必然不存在，而 GWAS 出图 / 表型测量 / 训练都会因此直接失败，
// 报错还是「缺少 Python 解释器：D:/anaconda/...」这种让人以为程序坏了的文案。
// 为什么不把它从清单里删掉：它是**已知装了 torch/ultralytics** 的那个。
// 裸的系统 Python（PATH 上的 Python313 之类）虽然存在，但没装 ultralytics，
// 选它等于「自检通过、一跑就崩」，比找不到更糟。所以保留为第一候选，其他机器上会被跳过。
const KNOWN_GOOD_PYTHON = 'D:/anaconda/envs/yolo/python.exe'  // probe-candidate：不存在会被跳过，不会导致换机失败

/**
 * 在没有 config.json、也没有环境变量时，按候选清单挑一个**真实存在**的解释器。
 *
 * 为什么要探测：自包含包发给别人时，对方不一定把 conda 装在 D:/anaconda/envs/yolo，
 * 常见的是 `C:\Users\<name>\anaconda3\python.exe` 或 `E:\anaconda\python.exe`。
 * 与其让人先撞一次「找不到解释器」，不如在常见位置里找一个能用的。
 * 找不到就返回 DEFAULT_PYTHON 原值 —— 让自检如实标红，不假装就绪。
 */
function detectPython() {
  const candidates = []
  const seen = new Set()
  const push = (value) => {
    if (!value) return
    const text = String(value).trim().replaceAll('\\', '/')
    if (!text || seen.has(text.toLowerCase())) return
    seen.add(text.toLowerCase())
    candidates.push(text)
  }

  const home = process.env.USERPROFILE ?? process.env.HOME ?? ''
  const condaRoots = [
    home ? resolve(home, 'anaconda3') : '',
    home ? resolve(home, 'miniconda3') : '',
    'C:/anaconda3', 'C:/ProgramData/anaconda3',
    'D:/anaconda', 'D:/anaconda3', 'E:/anaconda', 'E:/anaconda3',  // probe-candidate：候选清单，逐个试
  ].filter(Boolean)

  // ① 本开发机上的解释器排第一：它是**已知装了 torch/ultralytics** 的那个。
  //    其他机器上这个路径不存在会被跳过，所以不影响移植。
  push(KNOWN_GOOD_PYTHON)
  // ② 各种 conda 的 yolo 环境（本项目推荐环境名）
  for (const base of condaRoots) push(`${base}/envs/yolo/python.exe`)
  // ③ conda 基础环境
  for (const base of condaRoots) push(`${base}/python.exe`)
  // ④ 最后才轮到 PATH 上的 python —— 能用就行，至少比没有强
  for (const dir of String(process.env.PATH ?? '').split(';')) {
    if (!dir) continue
    for (const exe of ['python.exe', 'python3.exe']) push(resolve(dir, exe))
  }
  // 名单全没命中时返回裸命令 `python`：交给 PATH 解析。
  // 为什么不返回那个开发机路径 —— 那会让收件人看到「缺少解释器：D:/anaconda/...」，
  // 以为程序坏了；而 `python` 至少有机会直接能用，找不到时报错也是「python 不在 PATH」。
  return candidates.find((path) => existsSync(path)) ?? 'python'
}

// 导出给各 runner 当最后兜底：**在模块加载时就探测**，所以它天然是本机真实存在的路径，
// 不会把开发机路径带到别的机器上。探测完全失败时它是 'python'（让 /api/environment 标红）。
export const DEFAULT_PYTHON = detectPython()

// 供训练器 / 预测器 / GWAS 等模块直接调用：
// 它们以前各自写死 `D:/anaconda/envs/yolo/python.exe`，或者只是把 options.python 兜底成
// DEFAULT_PYTHON，换台机器就是 `spawn ENOENT` —— 而 train.log 是 0 字节，看不出原因。
// 现在统一走这里：能探到就用探测值；探不到才退回 DEFAULT_PYTHON（让 /api/environment 标红）。
export function resolvePython(explicit) {
  const value = typeof explicit === 'string' ? explicit.trim() : ''
  if (value && existsSync(value)) return value
  return detectPython()
}

export function readConfigFile(path = CONFIG_FILE) {
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    // 配置写坏了不能让应用直接崩：当作没有配置，回退到默认值并留痕。
    console.warn(`[config] ${path} 不是合法 JSON，已忽略并使用默认配置`)
    return null
  }
}

function resolveFrom(base, value) {
  if (!value) return null
  const text = String(value).trim()
  if (!text) return null
  return isAbsolute(text) ? text : resolve(base, text)
}

// 把原始配置 + 环境变量合成一份「拿来即用」的配置。
export function loadConfig({ file = CONFIG_FILE, env = process.env, root = PROJECT_ROOT } = {}) {
  const raw = readConfigFile(file) ?? {}
  const base = dirname(file)

  // 数据根目录：环境变量 > 配置 > 自包含 workspace/ > 项目同级 new09080952（改造前的默认值）
  //
  // `workspace/` 那一档是「只拷 Seeds_app 一个文件夹就能跑」的关键：
  // 它由 tools/make-standalone.mjs 生成，里面带 19 类数据集与训练所需的代码。
  // 排在同级 new09080952 之前，是因为自包含包的目标场景就是「没有那个外部目录」。
  const workspaceRoot =
    resolveFrom(root, env.SEEDS_WORKSPACE_ROOT) ||
    resolveFrom(base, raw.dataRoot ?? raw.workspaceRoot) ||
    (existsSync(standaloneRootOf(root)) ? standaloneRootOf(root) : resolve(root, '../new09080952'))

  const shared = resolveFrom(base, raw.python) || null
  const python = {}
  // 显式配置优先，但**存在性也要过一遍**：
  // 随包 config.json 里的 `python` 是打包那台机器的路径（或留空），换台机器必然指不到。
  // 以前这里照收不误，于是 GWAS 出图 / 表型测量 / 训练全部报
  // 「缺少 Python 解释器：D:/anaconda/envs/yolo/python.exe」——看起来像程序坏了，
  // 实际只是路径不对，而机器上可能装着能用的解释器。
  // 现在：配了但不存在 → 退回探测；探测也找不到才用那个不存在的值，
  // 让 /api/environment 如实标红（并说明配置里写的路径是哪个）。
  const configuredButMissing = []
  let fallback = null
  const pick = (...values) => {
    for (const value of values) {
      if (!value) continue
      if (existsSync(value)) return value
      configuredButMissing.push(value)
    }
    return null
  }
  for (const role of PYTHON_ROLES) {
    const fromEnv = pick(...LEGACY_ENV[role].map((name) => resolveFrom(root, env[name])))
    const fromFile = pick(resolveFrom(base, raw.pythonPaths?.[role]))
    const fromShared = pick(shared)
    const chosen = fromEnv || fromFile || fromShared
    if (chosen) { python[role] = chosen; continue }
    if (fallback === null) fallback = detectPython()
    python[role] = fallback
  }

  const port = Number(env.PORT ?? raw.port ?? 0) || 0
  const host = String(env.HOST ?? raw.host ?? '127.0.0.1')

  // Harness 助手（右侧面板）的路由与凭证。
  // 面板里填的 Key 只写浏览器 localStorage，换台机器 / 清缓存就没了；
  // 这里允许写进 config.json 或环境变量，作为「长期生效」的那一份。
  // 优先级与其它配置一致：环境变量 > config.json > 内置默认。
  const harnessRaw = raw.harness && typeof raw.harness === 'object' ? raw.harness : {}
  // 2026-12-03：不再提供「桌面账号（免 Key）」路由。
  // 旧 config.json 里写着 deepseek-account 的，一并归一成官方路由 ——
  // 否则会变成「选项里没它、却还在按它跑」的隐形状态。
  const rawProvider = String(env.SEEDS_HARNESS_PROVIDER ?? harnessRaw.provider ?? 'deepseek-official')
  const harness = {
    provider: rawProvider === 'deepseek-official' ? rawProvider : 'deepseek-official',
    model: String(env.SEEDS_HARNESS_MODEL ?? harnessRaw.model ?? 'deepseek-flash'),
    reasoningEffort: String(env.SEEDS_HARNESS_EFFORT ?? harnessRaw.reasoningEffort ?? 'high'),
    // Key 只从环境变量或 config.json 读，绝不回传给浏览器（maskConfig 只对外给 hasApiKey）。
    apiKey: String(env.DEEPSEEK_API_KEY ?? harnessRaw.apiKey ?? ''),
    permissionMode: String(env.SEEDS_HARNESS_PERMISSION_MODE ?? harnessRaw.permissionMode ?? 'danger-full-access'),
    profile: String(env.SEEDS_HARNESS_PROFILE ?? harnessRaw.profile ?? 'sdk'),
    home: resolveFrom(base, env.SEEDS_HARNESS_HOME ?? harnessRaw.home) || null,
  }

  // SeedShelf（种子标本架）接入配置。详见 seedshelfBridge.js 顶部说明。
  // 只用到匿名接口（上传 + 公开下载），**不需要账号**，所以没有 username/password。
  const shelfRaw = raw.seedshelf && typeof raw.seedshelf === 'object' ? raw.seedshelf : {}
  const seedshelf = {
    origin: String(env.SEEDSHELF_ORIGIN ?? shelfRaw.origin ?? 'https://seedrbs.smarttwig.cn').replace(/\/+$/, ''),
    timeoutMs: Number(env.SEEDSHELF_TIMEOUT_MS ?? shelfRaw.timeoutMs ?? 30000) || 30000,
  }

  return {
    workspaceRoot,
    dataRoot: resolve(workspaceRoot, 'data'),
    python,
    // 配了但盘上不存在的解释器路径：环境自检要据此给出「配置里写的那个路径不对」，
    // 而不是笼统地说「解释器不存在」（那会让人以为机器上没装 Python）。
    pythonConfiguredMissing: [...new Set(configuredButMissing)],
    port,
    host,
    harness,
    seedshelf,
    // 每份发布包独有的安装标识，用来隔离浏览器里的旧状态（对话 / API Key / 权限模式）。
    // 由 tools/package.ps1 在生成随包 config.json 时写入；源码运行时没有这一项，
    // 前端据此**什么都不清** —— 不能把开发者自己正在用的对话删掉。
    installId: typeof raw.installId === 'string' ? raw.installId.trim() : '',
    configFile: file,
    configured: Boolean(raw && Object.keys(raw).length),
  }
}

// 首启向导写回配置。只写用户真正填了的字段，不把默认值固化进去 ——
// 固化之后改默认值就再也影响不到老用户了。
export function writeConfigFile(patch, path = CONFIG_FILE) {
  const current = readConfigFile(path) ?? {}
  const next = { ...current, ...patch }
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

// 数据集的三个来源，与 datasetTree.js 的扫描根一致：
//   data/dataset/            新流程建集写这里
//   datasets/<id>/           归档数据集（需有 dataset.json；这里只探目录）
//   .opencode/<快照>/data/   历史快照
//
// 只做一层 readdir：自检要便宜；逐个作物数图是 /api/dataset-trees 的活。
// 顺便说一句，这里**不再**看 `data/dataset_manifest.json` —— 那是旧协议遗留，
// 当前流程根本不读它（只有已无入口的 GL 测试集面板用）。以前拿它当自检项，
// 会在数据集完全正常时报“制作数据集页会是空的”，是假警报。
export function datasetInventory(root) {
  const base = datasetsRootOf(root)
  const ids = []
  try {
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      // 与 datasetTree.datasetPathOf 同一道门槛：必须自己声明清单
      // （`dataset.json` 或 `protocol.json`），否则杂项目录会被当成数据集。
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      if (!hasDatasetManifest(join(base, entry.name))) continue
      ids.push(entry.name)
    }
  } catch { /* 目录还不存在 = 没有数据集 */ }
  return { ids, total: ids.length }
}

// 环境自检：告诉用户「为什么点不动」，而不是抛 Python traceback。
export function inspectEnvironment(config = loadConfig()) {
  const checks = []

  const dataOk = existsSync(config.workspaceRoot)
  checks.push({
    key: 'dataRoot',
    label: '数据根目录',
    value: config.workspaceRoot,
    ok: dataOk,
    hint: dataOk ? '' : '未找到数据根目录。模型库会是空的，训练与预测都无法使用。请在 config.json 里把 dataRoot 指向你的数据目录。',
  })

  if (dataOk) {
    const inventory = datasetInventory(config.workspaceRoot)
    checks.push({
      key: 'datasets',
      label: '数据集',
      value: `${inventory.total} 个（${inventory.ids.slice(0, 3).join(' / ')}${inventory.total > 3 ? ' …' : ''}）`,
      ok: inventory.total > 0,
      hint: inventory.total > 0
        ? ''
        : 'data/datasets/ 里没有任何数据集。制作数据集页会是空的；把数据集放进去（每个目录要自带 dataset.json 声明类别表），或把 config.json 的 dataRoot 指向已有数据目录。',
    })
  }

  const pythonOk = existsSync(config.python.train)
  // 配了但不存在时要说清「是配置里那个路径不对」，而不是「没装 Python」——
  // 换台机器时随包 config.json 里的 python 必然指不到，这句话决定用户去改哪里。
  const missingPython = config.pythonConfiguredMissing ?? []
  checks.push({
    key: 'python',
    label: 'Python 解释器',
    value: config.python.train,
    ok: pythonOk,
    hint: pythonOk
      ? (missingPython.length ? `config.json 里写的 ${missingPython.join(' / ')} 不存在，已自动改用当前找到的解释器。想固定用它就把 config.json 的 python 改成这一条。` : '')
      : `解释器路径不存在。训练、预测、测量、GWAS 都需要它${missingPython.length ? `；config.json 里写的是 ${missingPython.join(' / ')}` : ''}。请把 config.json 的 python 改成这台机器上装好 ultralytics 的 python.exe（或设环境变量 YOLO_TRAIN_PYTHON）。`,
  })

  // Harness 只有两个必要条件：装了 DeepSeek Harness 桌面端；走官方路由时得有 Key。
  const harness = config.harness ?? {}
  const harnessHome = harness.home ?? ''
  const harnessOk = harnessHome ? existsSync(harnessHome) : true
  const needsKey = harness.provider === 'deepseek-official' && !harness.apiKey
  checks.push({
    key: 'harness',
    label: 'Harness 助手',
    value: harnessOk
      ? `${harness.provider ?? 'deepseek-official'} · ${harness.model ?? 'deepseek-flash'}`
      : harnessHome,
    ok: harnessOk && !needsKey,
    hint: !harnessOk
      ? '找不到 DeepSeek Harness 安装目录。请安装桌面端，或在 config.json 的 harness.home 里填安装根目录。'
      : needsKey
        ? '当前是官方 API Key 路由但没有 Key。请在 config.json 的 harness.apiKey（或环境变量 DEEPSEEK_API_KEY）里填 sk-… 开头的 Key，或在面板齿轮里临时填写。'
        : '',
  })

  // SeedShelf 只走匿名接口（上传 + 公开下载），所以自检只看源地址是否合法。
  const seedshelf = config.seedshelf ?? {}
  const shelfOriginOk = /^https?:\/\/[^\s]+$/.test(String(seedshelf.origin ?? ''))
  checks.push({
    key: 'seedshelf',
    label: 'SeedShelf 种子标本架',
    value: seedshelf.origin ?? '',
    ok: shelfOriginOk,
    hint: shelfOriginOk
      ? ''
      : 'SeedShelf 源地址不合法。请在 config.json 的 seedshelf.origin 填 https://… 开头的地址。',
  })

  return { ok: checks.every((item) => item.ok), checks, config: { workspaceRoot: config.workspaceRoot, python: config.python } }
}
