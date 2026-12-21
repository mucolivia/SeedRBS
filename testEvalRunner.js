// 逐阶段 test 评估调度器。
//
// 设计：
//   · 扫描工作区中的 test 数据集 YAML，供页面选择；
//   · 从 data/run/ 聚合「可评估实验组」：同一实验名的各阶段 checkpoint 合成一组；
//   · 把评估任务交给 evaluate_stage_test.py（Ultralytics val on split=test），
//     输出逐阶段 per-class 5095 与 forgetting；
//   · 结果写入 data/test_eval/test-eval-<时间戳>-<序号>/，不覆盖历史。
//
// 该模块只读模型与数据，不修改 data/run 或 data/model。

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, createWriteStream } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { algorithmOf } from './checkpointLabels.js'
import { runRootOf } from './runStore.js'
import { DEFAULT_PYTHON } from './serverConfig.js'

export const STAGE_ORDER = ['FQ', 'HL', 'HG']
const ROUTES = ['GL', 'FQ', 'HL', 'HG']

/**
 * 什么算「一张测试图」——**必须与 evaluate_model_test.py 的 IMAGE_SUFFIXES 完全一致**。
 *
 * 踩过的坑：这里原来只认 `jpg|jpeg|png|webp`，而 Python 侧认
 * `jpg|jpeg|png|webp|bmp|tif|tiff`。于是同一个目录写法（`test: images/test`）的测试集，
 * 页面预检数出 1 张、实际评估加载器拿到 3 张（多出 bmp + tif）——
 * 页面显示的张数与真正参与评估的张数不是一回事，人却以为看的是同一份。
 *
 * 反过来更糟：清单写法（`test: test.txt`）这里**只要非空行就数**，
 * 而 Python 按扩展名过滤。清单里混进一行非图片路径时，预检会多数。
 *
 * 两侧必须同集合、同规则。改动这里时**同时**改 evaluate_model_test.py:IMAGE_SUFFIXES。
 */
export const TEST_IMAGE_SUFFIXES = ['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.tif', '.tiff']
const IMAGE_SUFFIX_RE = new RegExp(`(${TEST_IMAGE_SUFFIXES.map((ext) => ext.replace('.', '\\.')).join('|')})$`, 'i')
const isTestImage = (name) => IMAGE_SUFFIX_RE.test(String(name))

/**
 * 解析 yaml 里的 `test:` 到绝对路径。
 *
 * 目录写法与清单写法共用，供 `listTestSets` 与 `listTestImages` 调用。
 *
 * ⚠ **相对 `path:` 的基准不能想当然**。本项目的「制作数据集」写的是：
 *
 *     # <数据集根>/<作物>/<作物>.yaml
 *     path: .
 *     test: <作物>/images/test
 *
 * 这里的 `.` 指的是**数据集根**（训练时以数据集根为 cwd 启动），不是 yaml 所在目录。
 * 若按 yaml 目录解析，`test:` 会拼成 `<数据集根>/<作物>/<作物>/images/test` ——
 * 路径多一层，`existsSync` 为 false，整个自建集就从「模型测试」的列表里消失了。
 * 实测确认过：`metrifuse26_20261127/<作物>/<作物>.yaml` 全部解析成重复层级的路径。
 *
 * 因为 yaml 里**没有**任何字段能告诉我们 cwd 是什么，只能把两种候选都算出来，
 * 取「目标真实存在」的那个。都不存在时返回第一个候选，让调用方看到 existsSync=false。
 *
 * 候选顺序（前者更常见）：
 *   1. yaml 目录（Ultralytics 缺省 `path:` 时的语义）
 *   2. yaml 目录的**上一级**（本项目「path: .」= 数据集根 的约定）
 */
export function resolveTestTarget(yamlPath, text) {
  const match = /^test:\s*(.+)$/m.exec(text ?? '')
  if (!match) return null
  const declared = match[1].trim().replace(/^["']|["']$/g, '')
  const base = (/^path:\s*(.+)$/m.exec(text)?.[1] ?? '').trim().replace(/^["']|["']$/g, '')
  const absolute = resolve(yamlPath)
  const yamlDir = dirname(absolute)
  const listed = /\.txt$/i.test(declared)

  const targetUnder = (root) => (declared.startsWith('/') || /^[A-Za-z]:/.test(declared))
    ? resolve(declared)
    : resolve(root, declared)

  // 绝对 `path:` 就一条候选，不需要猜。
  if (base && (isAbsolute(base) || /^[A-Za-z]:/.test(base))) {
    return { target: targetUnder(resolve(base)), listed, baseDir: resolve(base) }
  }

  const roots = base
    ? [resolve(yamlDir, base), resolve(dirname(yamlDir), base)]
    : [yamlDir, dirname(yamlDir)]
  // 去重（`path: .` 时两个候选可能重复）
  const unique = [...new Set(roots)]
  for (const root of unique) {
    const target = targetUnder(root)
    if (existsSync(target)) return { target, listed, baseDir: root }
  }
  return { target: targetUnder(unique[0]), listed, baseDir: unique[0] }
}

/**
 * 一个 test 集的**成员清单**：目录写法的图片文件名，或清单写法里的图片路径。
 *
 * 为什么要单独一个函数：页面列表、预检张数、实际评估三者必须看同一份成员。
 * 以前三处各写一遍扫描逻辑，于是同一个 yaml 在页面上是 1 张、真正评估时是 3 张。
 * 现在只在这里算，谁都别自己数。
 *
 * 返回 `{ target, listed, images: string[] }`；`images` 已按扩展名过滤并去重。
 * 相对路径（`./x/y.jpg`、`x/y.jpg`）原样保留，用于显示；绝对路径也保留。
 */
export function listTestImages(yamlPath, text) {
  const resolved = resolveTestTarget(yamlPath, text)
  if (!resolved) return { target: null, listed: false, images: [] }
  const { target, listed } = resolved
  if (!existsSync(target)) return { target, listed, images: [] }
  try {
    if (listed) {
      const lines = readFileSync(target, 'utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      // 清单写法也要按扩展名过滤 —— Python 的 count_images 就是这么做的。
      // 不过滤的话，清单里混一行非图片路径就会让预检多数。
      return { target, listed: true, images: [...new Set(lines.filter(isTestImage))] }
    }
    const names = readdirSync(target, { withFileTypes: true })
      .filter((entry) => entry.isFile() && isTestImage(entry.name))
      .map((entry) => entry.name)
      .sort()
    return { target, listed: false, images: names }
  } catch {
    return { target, listed, images: [] }
  }
}

/**
 * 扫描可作为 test 的数据集 YAML：正文**声明了 `test:` 键**即可。
 *
 * 模块级导出 —— 「模型测试」（单个权重 × 一个 test 集）与「阶段测试」必须共用
 * 同一份清单。各写一份扫描逻辑的话，同一个 yaml 会出现「这页能选、那页选不到」，
 * 而用户无从判断哪份对。
 *
 * 张数直接取 `listTestImages()` 的成员数，与预检、评估同源。
 */
export function listTestSets(root) {
  const found = []
  const roots = [join(root, 'data'), join(root, '过程结果', 'CIL_20260910')]
  const seen = new Set()
  const visit = (folder, depth) => {
    if (!existsSync(folder) || depth > 3) return
    let entries
    try { entries = readdirSync(folder, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) { visit(path, depth + 1); continue }
      if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue
      // ⚠ 文件名**不再**要求含 `nc4`/`test`。
      // 那个旧条件让 `<作物>.yaml` 与 `dataset.yaml` 全被漏掉，实测出现
      // 「可用测试集 0 个」——yaml 明明在盘上且声明了 test:，页面却是空的。
      // 判据只看正文有没有 `test:` 键。
      const text = (() => { try { return readFileSync(path, 'utf8') } catch { return '' } })()
      if (!/^test:/m.test(text)) continue
      const absolute = resolve(path)
      if (seen.has(absolute)) continue
      seen.add(absolute)
      const { images } = listTestImages(absolute, text)
      // 一张图都数不到的（目录空 / 路径指不到）不作为可选测试集：
      // 列出来只会让人选中它、然后拿到一个没定义的成绩。
      if (!images.length) continue
      found.push({ id: relative(root, absolute).split(sep).join('/'), path: absolute, images: images.length })
    }
  }
  for (const base of roots) visit(base, 0)
  return found.sort((left, right) => left.id.localeCompare(right.id, 'zh-CN', { numeric: true }))
}


function readJson(file) {
  try { return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null } catch { return null }
}

// 收集某 run 目录下各阶段的 best.pt（支持 <阶段>/ 与 <阶段>/<seed>/ 两种层级）
function stageCheckpoints(runFolder) {
  const found = {}
  for (const stage of ['GL', ...STAGE_ORDER]) {
    const base = join(runFolder, stage)
    if (!existsSync(base)) continue
    const direct = join(base, 'weights', 'best.pt')
    if (existsSync(direct)) { found[stage] = direct; continue }
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const nested = join(base, entry.name, 'weights', 'best.pt')
      if (existsSync(nested)) { found[stage] = nested; break }
    }
  }
  return found
}

// 实验名归一：去掉末尾哈希与 seed，用于把被拆分到多个 run 的同一实验合并回一组。
// stripHash 需要同时兼容 `_hash`（下划线紧邻）与 `__hash`（独立分段）。
export function experimentKeyOf(name) {
  const segments = String(name ?? '')
    .replace(/__[a-f0-9]{6}$/i, '')
    .replace(/__seed_?\d+$/i, '')
    .replace(/_[a-f0-9]{6}$/i, '')
    .split('__')
    .filter((segment) => segment && !/^seed_\d+$/i.test(segment))
  return segments.join('__')
}

function lambdaOf(experiment) {
  const explicit = /(?:^|__)d?[a-z0-9_]*(?:l|lambda)(\d+)/i.exec(experiment)
  if (explicit) return Number(explicit[1])
  return null
}

export function createTestEvalRunner(root, options = {}) {
  const runRoot = options.runRoot || runRootOf(root)
  const outputRoot = options.outputRoot || join(root, 'data', 'test_eval')
  const script = options.script || resolve(import.meta.dirname, 'evaluate_stage_test.py')
  const python = options.python || process.env.YOLO_TEST_PYTHON || process.env.YOLO_TRAIN_PYTHON || DEFAULT_PYTHON
  // 自定义 checkpoint 可能引用训练期模块（instance_region_kd / d5_trainer 等）
  const extraPaths = (options.sysPaths || [join(root, '过程结果', 'CIL_20260910')]).filter((path) => existsSync(path))
  const start = options.spawn || spawn
  let job = null
  let sequence = 0

  // 扫描可作为 test 的数据集 YAML：名字含 nc4 且声明了 test
  // 实现在模块级 listTestSets()，这里只绑定当前 root —— 「测试」（单模型）与
  // 「阶段测试」共用同一份清单，各写一份扫描逻辑会让同一个 yaml 出现
  // 「这页能选、那页选不到」，而用户无从判断哪份对。
  function testSets() {
    return listTestSets(root)
  }

  // 聚合可评估实验组：同一实验名的多个 run 合并，检查是否具备 FQ/HL/HG 三阶段
  function groups() {
    if (!existsSync(runRoot)) return []
    const runs = readdirSync(runRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^run\d+$/.test(entry.name))
      .map((entry) => entry.name)
    const merged = new Map()
    for (const run of runs) {
      const runFolder = join(runRoot, run)
      const group = readJson(join(runFolder, 'group.json'))
      if (!group) continue
      const experiment = String(group.experiment ?? '')
      if (!experiment) continue
      const key = experimentKeyOf(experiment)
      const checkpoints = stageCheckpoints(runFolder)
      const stages = Object.keys(checkpoints)
      if (!stages.length) continue
      if (!merged.has(key)) {
        merged.set(key, { key, runs: [], stages: {}, imgsz: null, epochs: null, family: group.family ?? null })
      }
      const entry = merged.get(key)
      entry.runs.push(run)
      // 多 run 拆分时，同一阶段可能重复；保留第一个
      for (const [stage, path] of Object.entries(checkpoints)) {
        if (!entry.stages[stage]) entry.stages[stage] = path
      }
      const config = readJson(join(runFolder, stages.includes('HG') ? 'HG' : stages[0], 'run_config.json'))
        ?? readJson(join(runFolder, stages.includes('HG') ? 'HG' : stages[0], 'config.json'))
      if (entry.imgsz === null && config?.imgsz) entry.imgsz = Number(config.imgsz)
      if (entry.epochs === null && config?.epochs) entry.epochs = Number(config.epochs)
    }
    return [...merged.values()]
      .map((entry) => {
        const present = STAGE_ORDER.filter((stage) => entry.stages[stage])
        const missing = STAGE_ORDER.filter((stage) => !entry.stages[stage])
        return {
          key: entry.key,
          // 算法 / 系列名（B1 / D7A / ADAPT / PIRCARC …），前端用来折叠和筛选
          algorithm: algorithmOf(entry.key),
          runs: entry.runs,
          lambda: lambdaOf(entry.key),
          family: entry.family,
          imgsz: entry.imgsz,
          epochs: entry.epochs,
          // stages 供页面展示（阶段名数组）；checkpointPaths 供 launch 使用（阶段 → 绝对路径）
          stages: present,
          checkpointPaths: Object.fromEntries(present.map((stage) => [stage, entry.stages[stage]])),
          complete: missing.length === 0,
          missing,
        }
      })
      .sort((left, right) => (left.lambda ?? 1e9) - (right.lambda ?? 1e9) || left.key.localeCompare(right.key, 'zh-CN', { numeric: true }))
  }

  function catalog() {
    return { testSets: testSets(), groups: groups(), python, script: existsSync(script) }
  }

  function launch(request) {
    if (job?.state === 'running') throw new Error('已有 test 评估在运行中，请等待完成')
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('评估配置无效')
    const testRelative = typeof request.testYaml === 'string' ? request.testYaml.trim() : ''
    const sets = testSets()
    const testSet = sets.find((item) => item.id === testRelative || item.path === testRelative)
    if (!testSet) throw new Error('请选择已登记的 test 数据集')
    // 预检时看到的成员就是评估要加载的成员。写进 job.json 的 `test_images`
    // 由 evaluate_model_test.py / evaluate_stage_test.py 反过来校验，
    // 两边的张数或扩展名规则不一致时会在开机前就报错，而不是给出一个
    // 「页面上是 1 张、实际评估了 3 张」的成绩。
    const membership = listTestImages(testSet.path, (() => {
      try { return readFileSync(testSet.path, 'utf8') } catch { return '' }
    })())
    if (!membership.images.length) throw new Error('该 test 数据集当前没有任何图片，请检查 yaml 的 test: 指向')
    const imgsz = Number(request.imgsz ?? 1280)
    if (!Number.isInteger(imgsz) || imgsz < 256 || imgsz > 1920 || imgsz % 32) throw new Error('imgsz 必须是 32 的倍数且在 256–1920 之间')
    const batch = Number(request.batch ?? 16)
    if (!Number.isInteger(batch) || batch < 1 || batch > 64) throw new Error('batch 必须是 1–64 的整数')
    const keys = Array.isArray(request.keys) ? request.keys.filter((key) => typeof key === 'string' && key.trim()) : []
    if (!keys.length) throw new Error('请至少选择一个实验组')
    const available = new Map(groups().map((entry) => [entry.key, entry]))
    const selected = []
    for (const key of keys) {
      const entry = available.get(key)
      if (!entry) throw new Error(`未找到实验组：${key}`)
      const stageMap = {}
      for (const stage of STAGE_ORDER) {
        const path = entry.checkpointPaths?.[stage]
        if (path && existsSync(path)) stageMap[stage] = path
      }
      if (!Object.keys(stageMap).length) throw new Error(`实验组没有可用 checkpoint：${key}`)
      selected.push({ label: key, lambda: entry.lambda, stages: stageMap, extra: { imgsz: entry.imgsz, epochs: entry.epochs, runs: entry.runs } })
    }
    if (!existsSync(python)) throw new Error(`Python 解释器不存在：${python}`)
    if (!existsSync(script)) throw new Error(`评估脚本不存在：${script}`)

    mkdirSync(outputRoot, { recursive: true })
    const id = `test-eval-${Date.now()}-${++sequence}`
    const folder = join(outputRoot, id)
    mkdirSync(folder, { recursive: true })
    const jobFile = join(folder, 'job.json')
    writeFileSync(jobFile, JSON.stringify({
      test_yaml: testSet.path,
      // 预检认定的成员清单：Python 侧据此核对「实际加载的张数」是否与页面一致。
      // 两边规则不同（扩展名集合、是否过滤清单里的非图片行）时必须报错，
      // 不能静默给出一个与页面显示不符的成绩。
      test_images: membership.images,
      test_images_listed: membership.listed,
      imgsz,
      batch,
      workers: 0,
      device: String(request.device ?? '0'),
      output: folder.replaceAll('\\', '/'),
      sys_path: extraPaths,
      groups: selected,
    }, null, 2))

    const args = ['-u', script, '--job', jobFile]
    job = {
      id,
      state: 'running',
      testSet: testSet.id,
      imgsz,
      batch,
      groups: selected.map((entry) => entry.label),
      output: relative(root, folder).split(sep).join('/'),
      log: relative(root, join(folder, 'train.log')).split(sep).join('/'),
      startedAt: new Date().toISOString(),
    }
    const log = (options.createLogStream || createWriteStream)(join(folder, 'train.log'))
    let child
    try {
      child = start(python, args, { cwd: resolve(import.meta.dirname), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } })
    } catch (error) {
      log.end()
      job = { ...job, state: 'error', error: error.message }
      return { ...job }
    }
    child.stdout?.pipe(log, { end: false })
    child.stderr?.pipe(log, { end: false })
    child.once('error', (error) => {
      if (job?.id === id) job = { ...job, state: 'error', error: error.message }
      log.end()
    })
    child.once('close', (code) => {
      log.end()
      if (job?.id !== id || job.state !== 'running') return
      const metricsPath = join(folder, 'metrics.json')
      const metrics = readJson(metricsPath)
      job = {
        ...job,
        state: code === 0 ? 'done' : 'error',
        finishedAt: new Date().toISOString(),
        ...(code === 0 ? {} : { error: `评估退出码 ${code}，请检查日志` }),
        summary: metrics ? {
          groups: metrics.groups.length,
          errors: (metrics.errors ?? []).length,
          elapsed: metrics.elapsed_seconds,
        } : null,
        staleTest: true,
      }
    })
    return { ...job }
  }

  // 读取已完成任务的结果（逐阶段 5095 + forgetting）
  function result(id) {
    if (typeof id !== 'string' || !/^test-eval-\d+-\d+$/.test(id)) throw new Error('无效评估编号')
    const folder = join(outputRoot, id)
    if (!existsSync(folder)) throw new Error('评估不存在')
    const metrics = readJson(join(folder, 'metrics.json'))
    if (!metrics) throw new Error('评估尚未生成 metrics.json')
    return metrics
  }

  function history() {
    if (!existsSync(outputRoot)) return []
    return readdirSync(outputRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^test-eval-\d+-\d+$/.test(entry.name))
      .map((entry) => {
        const metrics = readJson(join(outputRoot, entry.name, 'metrics.json'))
        const jobDescription = readJson(join(outputRoot, entry.name, 'job.json'))
        return {
          id: entry.name,
          testSet: jobDescription?.test_yaml ?? null,
          imgsz: jobDescription?.imgsz ?? null,
          groups: jobDescription?.groups?.length ?? 0,
          completed: Boolean(metrics),
          finishedAt: metrics?.finished_at ?? null,
          elapsed: metrics?.elapsed_seconds ?? null,
          errors: metrics?.errors?.length ?? null,
        }
      })
      .sort((left, right) => right.id.localeCompare(left.id))
  }

  return { catalog, launch, result, history, current: () => job, routes: ROUTES, stages: STAGE_ORDER }
}
