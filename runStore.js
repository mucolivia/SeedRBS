// data/model/process/ 与 data/model/library/ 的两段式训练产物管理。
//
// 约定：
//   · 训练过程中的全部产物先落在过程目录 data/model/process/runNN/ —— 每个阶段
//     （GL/FQ/HL/HG）一个包，包内含 weights/、args.yaml、results.csv、train.log。
//   · 训练结束后只把「最终阶段」的包整体复制进模型库 data/model/library/，供模型工作台使用。
//     中间阶段留在过程目录里，要改参数重跑就去那里改。
//   · 实验复现工作台读过程目录，能看到每一个阶段。
//
// 一个「包」= 含有 weights/*.pt 的目录。

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'
import { modelLibraryRootOf, processRootOf } from './dataLayout.js'

export const STAGE_ORDER = ['GL', 'FQ', 'HL', 'HG']
const runIdPattern = /^run\d{2,}$/

export function runRootOf(root) {
  return processRootOf(root)
}

export function modelRootOf(root) {
  return modelLibraryRootOf(root)
}

export function isValidRunId(id) {
  return typeof id === 'string' && runIdPattern.test(id)
}

// 阶段名比对规则：忽略大小写，并把空格 / 下划线 / 连字符视为同一个分隔。
// 这样「Bitter Gourd」既能匹配目录名 `Bitter Gourd/`，也能匹配归档名 `Bitter_Gourd`。
function normalizeStage(value) {
  return String(value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, ' ')
}

// 归档名里的阶段段：空格换成下划线。
// 为什么改命名规则：归档目录名会进命令行、PowerShell 脚本、URL 参数，
// 带空格的 `run11__Bitter Gourd__seed_1` 每处都得加引号，忘一处就断。
// 换成下划线后用 normalizeStage 仍能反解回「Bitter Gourd」，两边不受影响。
export function stageNamePart(stage) {
  return String(stage ?? '').trim().replace(/\s+/g, '_')
}

// 下一个可用的 runNN（base 为 run 根目录，默认 data/run）
export function nextRunId(base) {
  const existing = existsSync(base) ? readdirSync(base) : []
  let index = 1
  while (existing.includes(`run${String(index).padStart(2, '0')}`)) index++
  return `run${String(index).padStart(2, '0')}`
}

// 从包路径推断所属阶段。
//
// 判定依据只有**已知的阶段名集合**，不靠「排除 run / train / data 这些容器词」的黑名单：
//   ① 本次运行自己声明的顺序（`config.json` 的 `order`）—— 20 类或自选顺序时唯一可靠的来源
//   ② 协议四类 `STAGE_ORDER` —— 老批次没有 `config.json` 时的兜底
// 容器词（`run01` / `seed_202608281` / `weights` / `train` …）本来就不在①或②里，
// 所以自然不会被当成阶段，不需要额外维护一张黑名单。
export function stageOfPath(path, order = []) {
  const parts = path.split(/[/\\]|__/).filter(Boolean)
  const declared = Array.isArray(order) ? order.filter((name) => typeof name === 'string' && name.trim()) : []
  for (const source of [declared, STAGE_ORDER]) {
    for (const part of parts) {
      const hit = source.find((name) => normalizeStage(name) === normalizeStage(part))
      if (hit) return hit
    }
  }
  return null
}

// 归档包 / 老包可能没把阶段写进路径，就退回包内 `run.json` 记录的 stage。
function stageFromRunJson(packageFolder) {
  try {
    const data = JSON.parse(readFileSync(join(packageFolder, 'run.json'), 'utf8'))
    return typeof data?.stage === 'string' && data.stage.trim() ? data.stage : null
  } catch { return null }
}

// 本次运行声明的训练顺序（`config.json` 的 `order`），没写就是空数组。
function declaredOrderOf(runFolder) {
  try {
    const config = JSON.parse(readFileSync(join(runFolder, 'config.json'), 'utf8'))
    return Array.isArray(config?.order) ? config.order.filter((name) => typeof name === 'string' && name.trim()) : []
  } catch { return [] }
}

// 递归找出目录下所有训练包（含 weights/*.pt 的目录）。
export function findPackages(folder, { maxDepth = 8 } = {}) {
  const packages = []
  function visit(current, depth) {
    if (!existsSync(current) || depth > maxDepth) return
    const weights = join(current, 'weights')
    if (existsSync(weights) && readdirSync(weights).some((name) => name.toLowerCase().endsWith('.pt'))) {
      packages.push(current)
      // 包内部的子目录不再当成独立包
      return
    }
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) visit(join(current, entry.name), depth + 1)
    }
  }
  visit(folder, 0)
  return packages
}

function fileIfExists(path) {
  return existsSync(path) && statSync(path).isFile() ? path : null
}

function ptFilesOf(packageFolder) {
  const weights = join(packageFolder, 'weights')
  if (!existsSync(weights)) return []
  return readdirSync(weights, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.pt'))
    .map((entry) => entry.name)
    .sort()
}

// 描述一个 run：各阶段包、权重、指标文件。
export function describeRun(root, id) {
  if (!isValidRunId(id)) return null
  const folder = join(runRootOf(root), id)
  if (!existsSync(folder)) return null
  // 先把声明顺序读出来：阶段名、排序、presentStages 全部以它为准。
  // 以前三处都写死 GL/FQ/HL/HG，20 类链的其余 15 个阶段 stage=null、排序也全乱。
  const declared = declaredOrderOf(folder)
  const rankOf = (stage) => {
    const inRun = declared.findIndex((name) => normalizeStage(name) === normalizeStage(stage))
    if (inRun >= 0) return inRun
    const protocol = STAGE_ORDER.findIndex((name) => normalizeStage(name) === normalizeStage(stage))
    return protocol >= 0 ? 1000 + protocol : 2000
  }
  const stages = findPackages(folder).map((packageFolder) => {
    const files = ptFilesOf(packageFolder)
    const results = fileIfExists(join(packageFolder, 'results.csv'))
    let lastEpoch = null
    let metric = null
    if (results) {
      try {
        const lines = readFileSync(results, 'utf8').trim().split(/\r?\n/)
        const headers = lines[0].split(',').map((value) => value.trim())
        const last = lines.at(-1).split(',').map((value) => value.trim())
        const epochIndex = headers.indexOf('epoch')
        const metricIndex = headers.indexOf('metrics/mAP50-95(M)')
        if (epochIndex >= 0) lastEpoch = Number(last[epochIndex])
        if (metricIndex >= 0) metric = Number(last[metricIndex])
      } catch { /* 忽略无法解析的 CSV */ }
    }
    const stagePath = relative(root, packageFolder)
    return {
      stage: stageOfPath(stagePath, declared) ?? stageFromRunJson(packageFolder),
      seed: /seed_\d+/.exec(stagePath.split(/[/\\]|__/).join(' '))?.[0] ?? null,
      path: stagePath.split(sep).join('/'),
      weights: files.map((name) => `${stagePath.split(sep).join('/')}/weights/${name}`),
      hasWeights: files.length > 0,
      hasArgs: existsSync(join(packageFolder, 'args.yaml')),
      hasResults: Boolean(results),
      lastEpoch,
      map5095: Number.isFinite(metric) ? metric : null,
    }
  })
  // 按**本次声明的顺序**排，当同一阶段有多个 seed 时再按 seed 名字排（保证刷新不会乱跳）。
  stages.sort((left, right) => rankOf(left.stage) - rankOf(right.stage)
    || String(left.seed ?? '').localeCompare(String(right.seed ?? ''), 'zh-CN', { numeric: true }))
  let config = null
  try { config = JSON.parse(readFileSync(join(folder, 'config.json'), 'utf8')) } catch { config = null }
  // 历史归组批次用 group.json 记录实验名与家族
  let group = null
  try { group = JSON.parse(readFileSync(join(folder, 'group.json'), 'utf8')) } catch { group = null }
  return {
    id,
    path: relative(root, folder).split(sep).join('/'),
    stages,
    stagesCount: stages.length,
    // 以前这里是 STAGE_ORDER.filter(...)，只会保留协议四类，20 类的其余 15 个全被丢弃。
    // 现在直接取实际存在的阶段（已按声明顺序排好）。
    presentStages: [...new Set(stages.map((item) => item.stage).filter(Boolean))],
    declaredOrder: declared,
    experiment: group?.experiment ?? config?.experiment ?? null,
    family: group?.family ?? null,
    config,
  }
}

export function listRuns(root) {
  const base = runRootOf(root)
  if (!existsSync(base)) return []
  return readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isValidRunId(entry.name))
    .map((entry) => describeRun(root, entry.name))
    .filter(Boolean)
    .sort((left, right) => left.id.localeCompare(right.id, 'zh-CN', { numeric: true }))
}

// 读取包内 run.json 记录的原始路径；迁移/归档包必须沿用，否则早停判定会失配。
function originalSourceRun(packageFolder) {
  try {
    const data = JSON.parse(readFileSync(join(packageFolder, 'run.json'), 'utf8'))
    return typeof data?.sourceRun === 'string' && data.sourceRun.trim() ? data.sourceRun : null
  } catch { return null }
}

// 把某阶段的全部 seed 包各复制一份进 data/model/。
// 命名：<runId>__<阶段>__<seed>（无 seed 时 <runId>__<阶段>），阶段里的空格写成下划线。
// 同一阶段有多个 seed 时全部归档，不做「挑一个」的隐式决策。
// 返回归档后的相对路径数组；找不到该阶段包时返回 null。
export function archiveStage(root, { runId, stage, order = [], note = '' }) {
  if (!isValidRunId(runId) || typeof stage !== 'string' || !stage.trim()) return null
  const runFolder = join(runRootOf(root), runId)
  if (!existsSync(runFolder)) return null
  // 允许的阶段 = 本次运行声明的顺序 ∪ 协议四类。
  // 用「已知阶段名集合」而不是 STAGE_ORDER 白名单：否则 20 类链只能归档 GL/FQ/HL/HG 四个。
  const declared = Array.isArray(order) && order.length ? order.filter(Boolean) : declaredOrderOf(runFolder)
  const allowed = [...declared, ...STAGE_ORDER]
  if (!allowed.some((name) => normalizeStage(name) === normalizeStage(stage))) return null
  const candidates = findPackages(runFolder).filter((folder) => normalizeStage(stageOfPath(relative(root, folder), declared)) === normalizeStage(stage))
  if (!candidates.length) return null
  const archived = []
  const modelRoot = modelRootOf(root)
  mkdirSync(modelRoot, { recursive: true })
  const stagePart = stageNamePart(stage)
  for (const packageFolder of candidates) {
    const seedPart = relative(root, packageFolder).split(/[/\\]|__/).filter((part) => /^seed_\d+$/.test(part)).at(-1)
    const targetName = [runId, stagePart, seedPart].filter(Boolean).join('__')
    const target = join(modelRoot, targetName)
    // 幂等：重复归档同一 seed 时覆盖旧副本，不再生成 __2 之类的重名目录。
    if (existsSync(target)) rmSync(target, { recursive: true, force: true })
    mkdirSync(target, { recursive: true })
    for (const entry of readdirSync(packageFolder, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name === 'run.json') continue
      copyFileSync(join(packageFolder, entry.name), join(target, entry.name))
    }
    const weightsSource = join(packageFolder, 'weights')
    if (existsSync(weightsSource)) {
      mkdirSync(join(target, 'weights'), { recursive: true })
      for (const entry of readdirSync(weightsSource, { withFileTypes: true })) {
        if (entry.isFile()) copyFileSync(join(weightsSource, entry.name), join(target, 'weights', entry.name))
      }
    }
    writeFileSync(join(target, 'run.json'), JSON.stringify({
      id: basename(target),
      sourceRun: originalSourceRun(packageFolder) ?? relative(root, packageFolder).split(sep).join('/'),
      runPath: relative(root, packageFolder).split(sep).join('/'),
      kind: 'archived-final-stage',
      // 显式记录阶段名：模型库里的归档包没有 config.json，靠路径反解容易出错，
      // 写进去就不依赖命名规则了（stageNamePart 把空格换成下划线后仍能从这里取到原名）。
      stage,
      seed: seedPart ?? null,
      archivedAt: new Date().toISOString(),
      note: `由 ${runId} 的 ${stage} 阶段归档${note ? `；${note}` : ''}。中间阶段保留在 data/run/${runId}/。`,
    }, null, 2))
    archived.push(relative(root, target).split(sep).join('/'))
  }
  return archived
}

// 训练完成后调用：只归档最终阶段的全部 seed，中间阶段留在 data/run/。
export function archiveFinalStage(root, { runId, order }) {
  const declared = Array.isArray(order) ? order.filter(Boolean) : []
  const finalStage = declared.length ? declared.at(-1) : STAGE_ORDER.at(-1)
  return { stage: finalStage, archived: archiveStage(root, { runId, stage: finalStage, order: declared }) ?? [] }
}
