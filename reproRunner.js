// 实验复现重跑调度器。
//
// 目标：让「实验复现」页里任何一个实验组都能一键重跑，用来自证结论可复现。
//
// 依据：data/run 里每个阶段包都保存了 Ultralytics 写下的 args.yaml（该次训练的完整超参）
// 以及部分实验的 run_config.json（自定义蒸馏/回放参数）。重跑 = 用同一份超参重新训练。
//
// 三个诚实分级（不夸大可复现性）：
//   · exact      —— 原始 runner 脚本仍在，可原样调用（含自定义 loss）
//   · hyperparam —— 原脚本不在，只能用 repro_train.py 复现 Ultralytics 侧的全部超参；
//                   自定义蒸馏项（λ、FBCD、UACD 等）无法参与，指标不会与原件一致
//   · blocked    —— 起始权重或数据集 YAML 找不到，不能重跑
//
// 路径修复：归档时原始路径被改建，按以下规则还原（每条都写进 plan，透明可查）
//   1) 来源索引：run.json 的 sourceRun 记录迁移前目录 → 反查 data/run、data/model 现址
//   2) 数据重定位：new20261001/data_xxx → new20261001/lambda/data_xxx
//
// 只读模型与数据集；重跑产物写 data/repro/，不碰 data/run、data/model。

import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { algorithmOf } from './checkpointLabels.js'
import { modelRootOf, runRootOf } from './runStore.js'
import { DEFAULT_PYTHON } from './serverConfig.js'

export const STAGE_ORDER = ['GL', 'FQ', 'HL', 'HG']
const STAGE_PREFERENCE = ['HG', 'HL', 'FQ', 'GL']

function readJson(file) {
  try { return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null } catch { return null }
}

// args.yaml 是 Ultralytics 打印的扁平 mapping，逐行 key: value 即可。
// 注意：带引号的值（如 device: '0'）保持字符串，不能当成数字 —— Ultralytics 用 '0'/'cpu' 表示设备。
export function parseArgsYaml(text) {
  const out = {}
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line || /^\s/.test(line) || /^[#-]/.test(line)) continue
    const index = line.indexOf(':')
    if (index < 0) continue
    const key = line.slice(0, index).trim()
    const rawValue = line.slice(index + 1).trim()
    const quoted = /^['"]/.test(rawValue)
    const raw = rawValue.replace(/^['"]|['"]$/g, '')
    if (!key) continue
    if (!raw || raw === 'null') { out[key] = null; continue }
    if (quoted) { out[key] = raw; continue }
    if (raw === 'true' || raw === 'false') { out[key] = raw === 'true'; continue }
    if (raw === '[]') { out[key] = []; continue }
    if (raw.startsWith('[') && raw.endsWith(']')) { out[key] = raw.slice(1, -1).split(',').map((item) => item.trim()).filter(Boolean); continue }
    if (/^-?\d+$/.test(raw)) { out[key] = Number(raw); continue }
    if (/^-?\d*\.\d+$/.test(raw)) { out[key] = Number(raw); continue }
    out[key] = raw
  }
  return out
}

// 没有 args.yaml 时，从 run_config.json 合成一份 Ultralytics 超参。
// 只取 train() 认识的通用训练参数；自定义蒸馏项（λ、FBCD 等）无法参与，会在 mode 里说明。
const SYNTH_KEYS = ['epochs', 'imgsz', 'batch', 'lr0', 'freeze', 'seed', 'patience', 'workers', 'cache', 'amp', 'optimizer', 'device', 'deterministic', 'close_mosaic', 'mask_ratio', 'overlap_mask', 'cos_lr', 'lrf', 'momentum', 'weight_decay']
function synthesizeParams(config) {
  if (!config || typeof config !== 'object') return null
  const params = {}
  for (const key of SYNTH_KEYS) {
    const value = config[key]
    if (value === null || value === undefined) continue
    if (key === 'amp' && typeof value === 'string') { params[key] = value.toLowerCase() === 'true'; continue }
    if (key === 'cache' && typeof value === 'string') { params[key] = value === 'false' ? false : value; continue }
    params[key] = value
  }
  return Object.keys(params).length ? params : null
}

// 实验名归一：去掉末尾哈希与 seed，把同一配置的多个 run 合成一组。
// 形如 `..._l10_e80__D7A_..._L10_E80__seed__a1b2c3` 要连剥两层（哈希 → seed），
// 因此反复剥离直到不再变化。
export function reproGroupKeyOf(name) {
  let key = String(name ?? '').trim()
  for (let round = 0; round < 4; round += 1) {
    const next = key
      .replace(/__[a-f0-9]{6}$/i, '')
      .replace(/_[a-f0-9]{6}$/i, '')
      .replace(/__seed_?\d+$/i, '')
      .replace(/__seed$/i, '')
      .trim()
    if (next === key) break
    key = next
  }
  return key
}

// 原路径 → 现址。key 统一为「相对数据根的小写反斜杠路径」。
function provenanceKey(root, value) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  const relativePath = /^[A-Za-z]:/.test(text) ? relative(root, text) : text
  return relativePath.replaceAll('/', '\\').replace(/^\\+/, '').toLowerCase()
}

// 找出 run 目录下所有带 weights/*.pt 的包。
// 归档形态不统一：<stage>/weights、<stage>/<seed>/weights、甚至 <hash>/weights（无阶段目录）。
// 因此递归查找，阶段名先看目录名，再看 group.json 里记录的 stage。
function stagePackages(runFolder, group) {
  const declaredStages = new Map()
  for (const pkg of group?.packages ?? []) {
    if (pkg?.name && pkg?.stage) declaredStages.set(pkg.name, String(pkg.stage).toUpperCase())
  }
  const found = []
  const visit = (current, depth) => {
    if (depth > 4) return
    const weights = join(current, 'weights')
    if (existsSync(weights) && readdirSync(weights).some((name) => name.toLowerCase().endsWith('.pt'))) {
      const segments = relative(runFolder, current).split('\\').filter(Boolean)
      const direct = segments.find((segment) => STAGE_ORDER.includes(segment.toUpperCase()))
      const byGroup = [...declaredStages.entries()].find(([name]) => segments.some((segment) => name.includes(segment)))?.[1] ?? null
      found.push({ stage: direct ? direct.toUpperCase() : byGroup, folder: current })
      return
    }
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== 'weights' && entry.name !== 'checkpoints') visit(join(current, entry.name), depth + 1)
    }
  }
  visit(runFolder, 0)
  return found
}

export function createReproRunner(root, options = {}) {
  const runRoot = options.runRoot || runRootOf(root)
  const modelRoot = options.modelRoot || modelRootOf(root)
  const outputRoot = options.outputRoot || join(root, 'data', 'repro')
  const script = options.script || resolve(import.meta.dirname, 'repro_train.py')
  const python = options.python || process.env.YOLO_TRAIN_PYTHON || DEFAULT_PYTHON
  const start = options.spawn || spawn
  let job = null
  let sequence = 0
  let indexCache = null

  // 来源索引：sourceRun（迁移前目录） → 当前包目录。data/run 与 data/model 都扫。
  function provenance() {
    if (indexCache) return indexCache
    const index = new Map()
    const scan = (base) => {
      if (!existsSync(base)) return
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const stack = [join(base, entry.name)]
        while (stack.length) {
          const current = stack.pop()
          const record = readJson(join(current, 'run.json'))
          const key = provenanceKey(root, record?.sourceRun)
          if (key && !index.has(key)) index.set(key, current)
          for (const child of readdirSync(current, { withFileTypes: true })) {
            if (child.isDirectory() && !['weights', 'checkpoints'].includes(child.name)) stack.push(join(current, child.name))
          }
        }
      }
    }
    scan(runRoot)
    scan(modelRoot)
    indexCache = index
    return index
  }

  // 数据集 YAML 的重定位规则。归档时 new20261001/data_* 被移进了 new20261001/lambda/data_*。
  function dataRelocations(declared) {
    const text = String(declared ?? '')
    if (!text) return []
    const guesses = new Set()
    const normalized = text.replaceAll('/', '\\')
    const match = /new20261001\\data_([^\\]+)\\/i.exec(normalized)
    if (match) {
      const tail = normalized.slice(normalized.toLowerCase().indexOf(`new20261001\\data_${match[1]}`.toLowerCase()) + 'new20261001'.length)
      guesses.add(normalized.replace(/new20261001\\/i, `new20261001\\lambda\\`))
      guesses.add(join(root, 'new20261001', 'lambda', tail.replace(/^\\+/, '')))
    }
    // 同名 YAML 回退：data/<crop>/<name>.yaml 是迁移后的正式训练集
    const base = normalized.split('\\').pop()
    const crop = /^([A-Z]{2})_/i.exec(base ?? '')
    if (base) {
      guesses.add(join(root, 'data', (crop?.[1] ?? '').toUpperCase(), base))
    }
    return [...guesses].filter(Boolean)
  }

  // 解析一项路径：先看声明路径是否有效，再用来源索引 / 重定位规则修复。
  function resolvePath(declared, { allowProvenance = false } = {}) {
    const text = String(declared ?? '').trim()
    if (!text) return { declared: null, resolved: null, status: 'absent', rule: null }
    const absolute = /^[A-Za-z]:/.test(text) ? text : resolve(root, text)
    if (existsSync(absolute)) return { declared: text, resolved: absolute, status: 'ok', rule: null }
    if (allowProvenance) {
      const key = provenanceKey(root, absolute).replace(/\\weights\\[^\\]+$/, '')
      const hit = provenance().get(key)
      if (hit) {
        const weights = readdirSync(join(hit, 'weights')).filter((name) => name.toLowerCase().endsWith('.pt')).sort()
        const preferred = weights.find((name) => name.toLowerCase() === 'best.pt') ?? weights[0]
        if (preferred) return { declared: text, resolved: join(hit, 'weights', preferred), status: 'relocated', rule: 'run.json.sourceRun 来源索引' }
        return { declared: text, resolved: hit, status: 'missing', rule: null }
      }
    }
    for (const guess of dataRelocations(text)) {
      if (existsSync(guess)) return { declared: text, resolved: guess, status: 'relocated', rule: '归档重定位规则' }
    }
    return { declared: text, resolved: null, status: 'missing', rule: null }
  }

  // 汇总所有实验组的复现信息。
  function groups() {
    if (!existsSync(runRoot)) return []
    const runs = readdirSync(runRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^run\d+$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => Number(left.slice(3)) - Number(right.slice(3)))
    const merged = new Map()
    for (const run of runs) {
      const folder = join(runRoot, run)
      const group = readJson(join(folder, 'group.json'))
      const experiment = group?.experiment
      if (!experiment) continue
      const key = reproGroupKeyOf(experiment)
      if (!key) continue
      const entry = merged.get(key) ?? { key, runs: [], packages: [] }
      entry.runs.push(run)
      entry.packages.push(...stagePackages(folder, group).map((pkg) => ({ ...pkg, run })))
      merged.set(key, entry)
    }

    return [...merged.values()].map((entry) => {
      const present = STAGE_ORDER.filter((stage) => entry.packages.some((pkg) => pkg.stage === stage))
      // 复现挑最深的阶段：最终阶段最能代表该实验结论
      const stage = STAGE_PREFERENCE.find((name) => present.includes(name)) ?? present[0] ?? null
      const pkg = (stage ? entry.packages.find((item) => item.stage === stage) : null) ?? entry.packages[0] ?? null
      const argsFile = pkg ? join(pkg.folder, 'args.yaml') : null
      const archived = argsFile && existsSync(argsFile) ? parseArgsYaml(readFileSync(argsFile, 'utf8')) : null
      const config = pkg ? (readJson(join(pkg.folder, 'run_config.json')) ?? readJson(join(pkg.folder, 'config.json'))) : null
      // 没有 args.yaml 时，用 run_config.json 里记录的超参合成一份，仍可做超参级复现
      const synthesized = !archived && config ? synthesizeParams(config) : null
      const effective = archived ?? synthesized
      const model = resolvePath(effective?.model ?? config?.source_checkpoint, { allowProvenance: true })
      const data = resolvePath(effective?.data ?? config?.data_yaml)
      const runnerPath = config?.runner ?? null
      const runner = runnerPath ? resolvePath(runnerPath) : { declared: null, resolved: null, status: 'absent', rule: null }

      const reasons = []
      if (!effective) reasons.push('该阶段包既没有 args.yaml 也没有 run_config.json，读不到原始超参')
      if (effective && model.status === 'missing') reasons.push('起始权重已不在磁盘上')
      if (effective && data.status === 'missing') reasons.push('训练数据集 YAML 已不在磁盘上')
      if (effective && model.status === 'absent') reasons.push('归档没有记录起始权重')
      if (effective && data.status === 'absent') reasons.push('归档没有记录训练数据集')

      const ready = Boolean(effective) && ['ok', 'relocated'].includes(model.status) && ['ok', 'relocated'].includes(data.status)
      const mode = !ready ? 'blocked' : runner.resolved && archived ? 'exact' : 'hyperparam'
      if (ready && mode === 'hyperparam') reasons.push('原始训练脚本不可用，只能复现 Ultralytics 超参；自定义蒸馏项不会参与')
      if (ready && synthesized) reasons.push('该阶段包没有 args.yaml，超参由 run_config.json 合成')

      return {
        key: entry.key,
        algorithm: algorithmOf(entry.key),
        runs: entry.runs,
        stages: present,
        stage,
        packagePath: pkg ? relative(root, pkg.folder).split('\\').join('/') : null,
        argsYaml: argsFile && existsSync(argsFile) ? argsFile : null,
        params: synthesized,
        mode,
        ready,
        reasons,
        epochs: effective?.epochs ?? null,
        imgsz: effective?.imgsz ?? null,
        seed: effective?.seed ?? null,
        model,
        data,
        runner,
        custom: config ? Object.fromEntries(Object.entries(config).filter(([name, value]) => /^(lambda|distill|fbcd|uacd|gap_dkd|similarity|orthogonal|cls_distill|replay|adapter|method|unknown_domain)/.test(name) && value !== null)) : null,
      }
    }).sort((left, right) => {
      const rank = (name) => {
        const match = /^([BDF])(\d+)([A-Z]*)$/.exec(name ?? '')
        return match ? [{ B: 0, D: 1, F: 2 }[match[1]], Number(match[2])] : [9, 9999]
      }
      const a = rank(left.algorithm)
      const b = rank(right.algorithm)
      return a[0] - b[0] || a[1] - b[1] || left.algorithm.localeCompare(right.algorithm) || left.key.localeCompare(right.key, 'zh-CN', { numeric: true })
    })
  }

  function catalog() {
    const all = groups()
    const ready = all.filter((entry) => entry.ready)
    return {
      groups: all,
      python,
      script: existsSync(script),
      summary: {
        total: all.length,
        ready: ready.length,
        exact: ready.filter((entry) => entry.mode === 'exact').length,
        hyperparam: ready.filter((entry) => entry.mode === 'hyperparam').length,
        blocked: all.length - ready.length,
      },
      job,
    }
  }

  function plan(key) {
    const entry = groups().find((item) => item.key === key)
    if (!entry) throw new Error(`未找到实验组：${key}`)
    return entry
  }

  function launch(request) {
    if (job?.state === 'running') throw new Error(`已有复现任务在运行：${job.id}，请等待完成`)
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('复现配置无效')
    const keys = Array.isArray(request.keys) ? request.keys.filter((key) => typeof key === 'string' && key.trim()) : []
    if (!keys.length) throw new Error('请至少选择一个实验组')
    if (!existsSync(python)) throw new Error(`Python 解释器不存在：${python}`)
    if (!existsSync(script)) throw new Error(`复现脚本不存在：${script}`)

    const epochsOverride = request.epochs === undefined || request.epochs === null || request.epochs === '' ? null : Number(request.epochs)
    if (epochsOverride !== null && (!Number.isInteger(epochsOverride) || epochsOverride < 1 || epochsOverride > 500)) throw new Error('重跑 epoch 必须是 1–500 的整数')

    const all = groups()
    const selected = []
    for (const key of keys) {
      const entry = all.find((item) => item.key === key)
      if (!entry) throw new Error(`未找到实验组：${key}`)
      if (!entry.ready) throw new Error(`实验组不可复现：${key} —— ${entry.reasons.join('；')}`)
      selected.push(entry)
    }

    mkdirSync(outputRoot, { recursive: true })
    const id = `repro-${Date.now()}-${++sequence}`
    const folder = join(outputRoot, id)
    mkdirSync(folder, { recursive: true })
    const planFile = join(folder, 'plan.json')
    const logFile = join(folder, 'train.log')
    writeFileSync(planFile, `${JSON.stringify({
      id,
      createdAt: new Date().toISOString(),
      root,
      epochsOverride,
      items: selected.map((entry) => ({
        key: entry.key,
        algorithm: entry.algorithm,
        runs: entry.runs,
        stage: entry.stage,
        packagePath: entry.packagePath,
        mode: entry.mode,
        epochs: entry.epochs,
        seed: entry.seed,
        imgsz: entry.imgsz,
        model: entry.model,
        data: entry.data,
        runner: entry.runner,
        custom: entry.custom,
        reasons: entry.reasons,
      })),
    }, null, 1)}\n`, 'utf8')

    const args = [script]
    for (const entry of selected) {
      args.push('--item', JSON.stringify({
        key: entry.key,
        stage: entry.stage,
        argsYaml: entry.argsYaml ?? null,
        params: entry.params ?? null,
        model: entry.model.resolved,
        data: entry.data.resolved,
        epochs: epochsOverride ?? entry.epochs,
        seed: entry.seed,
      }))
    }
    args.push('--project', folder, '--name', 'runs')
    // 预检模式：只校验路径与超参能否装配，不真正训练
    if (request.dryRun === true) args.push('--dry-run')

    const stream = createWriteStream(logFile, { flags: 'a' })
    const child = start(python, args, { cwd: root, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
    child.stdout?.pipe(stream)
    child.stderr?.pipe(stream)
    child.on('close', (code) => {
      if (job?.id !== id) return
      job = { ...job, state: code === 0 ? 'done' : 'error', exitCode: code, ...(code === 0 ? {} : { error: `复现退出码 ${code}，请查看日志` }) }
    })

    job = {
      id,
      state: 'running',
      count: selected.length,
      keys: selected.map((entry) => entry.key),
      modes: [...new Set(selected.map((entry) => entry.mode))],
      epochsOverride,
      dryRun: request.dryRun === true,
      plan: relative(root, planFile).split('\\').join('/'),
      log: relative(root, logFile).split('\\').join('/'),
      output: relative(root, folder).split('\\').join('/'),
      startedAt: new Date().toISOString(),
    }
    return job
  }

  return { catalog, groups, plan, launch, current: () => job, script, python }
}
