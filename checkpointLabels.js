import { posix } from 'node:path'

// 算法编号出现在分段开头，或整段就是编号（可带 _ / - 后缀）。
const SEGMENT_HEAD = /^([BDF]\d+[a-z]?)(?=[_\-]|$)/i

// 从路径里找算法编号。
// 关键约束：内嵌匹配只认 `__` 或 `/` 分段的**开头**，否则 pir15_all1280_l0_b0_s202608282
// 里的参数 b0 会被误判成算法 B0。
function findToken(paths) {
  for (const path of paths) {
    const normalized = String(path ?? '').replaceAll('\\', '/')
    // 1) 斜杠分段：.../runs/B1/...、.../runs_d/d6d/...
    for (const part of normalized.split('/').toReversed()) {
      const head = SEGMENT_HEAD.exec(part)
      if (head) return head[1].toUpperCase()
    }
    // 2) 扁平名分段：CIL_x__runs_d__d8_lws20__D8_LWS20__FQ__seed_N → d8
    for (const part of normalized.split('__').toReversed()) {
      const head = SEGMENT_HEAD.exec(part)
      if (head) return head[1].toUpperCase()
    }
  }
  return null
}

const IGNORED_SEGMENT = /^(GL|FQ|HL|HG|weights|checkpoints|data|model|src|runs|runs_d|run|CIL_\d+|过程结果|new\d+)$/i

// 无法识别算法编号时，用「实验名」代替裸文件名，避免整库显示成 best.pt。
// 结果必须是一个有意义的实验标识，不能退化成像 "过程结果/xxx"、"run" 这种路径残片。
function experimentNameOf(hints) {
  for (const hint of hints) {
    const text = String(hint ?? '').trim()
    if (!text) continue
    const segments = text
      .replaceAll('\\', '/')
      .split(/\/|__/)
      .map((segment) => segment.trim())
      .filter((segment) => segment && !IGNORED_SEGMENT.test(segment) && !/^[a-f0-9]{6}$/i.test(segment))
    if (!segments.length) continue
    const label = segments.slice(0, 2).join('/')
    // 至少要有 3 个字符且不是纯容器名，才认为是一个实验标识
    if (label.length >= 3) return label
  }
  return null
}

// 第三参数兼容两种调用：字符串数组（路径线索）或 { hints, experiment, family }。
function normalizeOptions(input) {
  if (Array.isArray(input)) return { hints: input.filter(Boolean), experiment: null, family: null }
  if (input && typeof input === 'object') {
    return { hints: (input.hints ?? []).filter(Boolean), experiment: input.experiment ?? null, family: input.family ?? null }
  }
  return { hints: [], experiment: null, family: null }
}

export function checkpointLabel(path, experiments = [], options = []) {
  const { hints, experiment, family } = normalizeOptions(options)
  const token = findToken([path, ...hints])
  const currentParts = path.replaceAll('\\', '/').split('/')

  if (!token) {
    if (currentParts.includes('F系列_边界精修') && currentParts.at(-1) === 'mobile_sam.pt') return 'F2a · MobileSAM 提示精修'
    // 归组/迁移包：优先用 run.json 里记录的实验名（可能不含 B/D/F 编号，如 DOMAIN_BUDGET_*）。
    const named = experiment?.trim() || experimentNameOf(hints)
    if (named) return family ? `${family} · ${named}` : named
    return posix.basename(currentParts.join('/'))
  }

  const match = experiments.find((entry) => entry.algorithm.replaceAll('-', '').toUpperCase() === token)
    ?? experiments.find((entry) => entry.algorithm.toUpperCase() === token)
    // 目录里常只写算法前缀（D2/D5），而实验档案里是变体全名（D2-B/D5-C/D5-D）。
    // 先按前缀匹配所有变体，若恰好只有一个就用它；多个变体时留给 variantOf 区分。
    ?? (() => {
      const variants = experiments.filter((entry) => entry.algorithm.toUpperCase().startsWith(`${token}-`))
      return variants.length === 1 ? variants[0] : null
    })()
    ?? experiments.find((entry) => entry.algorithm === ({ B3: 'B3FAIR-disk', D4: 'D4-EIR', D8: 'D8-LwS20', D10: 'D10-Lite' })[token])
  const base = match
    ? `${token} · ${match.name.split(' · ').slice(1).join(' · ')}`
    : token === 'D7A'
      ? 'D7A · 实例区域知识蒸馏'
      : `${token} · 算法简称待确认`
  // 同一算法常有多个变体（D2 的三种回放比例、D5 的两种蒸馏方法等）。
  // 若不加区分，模型库里会出现多条同名条目，无法区分是哪个配置。
  const variant = variantOf(path, hints, token)
  return variant ? `${base} · ${variant}` : base
}

// 从上位实验名里取「算法 / 系列」分组名，用于把 275 个实验折叠成几十个文件夹。
// 有 B/D/F 编号就用编号（B1 / D7A / F2）；没有就退回实验名首段（ADAPT / PIRCARC / h_series），
// 这样无编号的历史实验不会全部挤进同一个「其它」。
export function algorithmOf(name) {
  const text = String(name ?? '').trim()
  if (!text) return '未标注'
  // run01__GL 这类只留了批次号、看不出算法的一次性批次
  if (/^run\d+(__|_|$)/i.test(text)) return '未标注'
  for (const segment of text.split(/[/\s]|__/)) {
    const trimmed = segment.trim()
    if (!trimmed || /^[a-f0-9]{6}$/i.test(trimmed)) continue
    const match = SEGMENT_HEAD.exec(trimmed)
    if (match) return match[1].toUpperCase()
  }
  const cleaned = text.replace(/^CIL_\d+__/, '').replace(/^runs?_?d?__/, '')
  const tokens = cleaned.split(/[_/\s]+/).filter((token) => token && !/^\d+$/.test(token))
  if (!tokens.length) return '未标注'
  // g_series / h_series 这类保留两段，其余只取首段
  if (tokens[0].length <= 2 && tokens[1] === 'series') return `${tokens[0]}_${tokens[1]}`
  return tokens[0].toUpperCase()
}

// 从实验名里提取变体标识：优先取 `D2__D2_25_75` 冒号后的内容，
// 其次取去掉算法编号后的实验名尾部。
const NOISE_SEGMENT = /^(best|last|epoch\d+|model|weights|checkpoints|train|seed_?\d+|s\d+|[a-f0-9]{6})\.?(pt)?$/i
function variantOf(path, hints, token) {
  const sources = [path, ...(hints ?? [])]
  for (const source of sources) {
    const text = String(source ?? '').replaceAll('\\', '/')
    for (const part of text.split('/')) {
      // 体量上的干扰段：文件名、权重目录名、纯 seed/哈希
      if (!part || NOISE_SEGMENT.test(part) || /\.(pt|pth)$/i.test(part)) continue
      // 形式：D2__D2_25_75（双下划线分隔的「短名__全名」）
      const doubleUnderscore = /^([A-Za-z0-9_\-.]+)__([A-Za-z0-9_\-.]+)$/.exec(part)
      if (doubleUnderscore) {
        const [, shortName, fullName] = doubleUnderscore
        if (shortName.toUpperCase().startsWith(token)) {
          const rest = fullName.replace(/^[A-Za-z0-9]+_/, '').toLowerCase()
          if (rest && !NOISE_SEGMENT.test(rest)) return rest
        }
        continue
      }
      // 形式：D2_25_75（单段，直接去掉算法编号）
      const single = new RegExp(`^${token}[_-](.+)$`, 'i').exec(part)
      if (single) {
        const rest = single[1].toLowerCase()
        // 过滤掉纯 seed / 纯哈希这类无信息后缀
        if (!NOISE_SEGMENT.test(rest)) return rest
      }
    }
  }
  return null
}
