/**
 * DSH（DeepSeek Harness）桥接层。
 *
 * 把官方 SDK profile 的 stdio JSON-RPC 协议（`dsh --profile sdk`）包装成本机同源
 * 的 SSE + POST 接口，供前端右侧对话面板使用：
 *
 *   GET  /api/harness/events?session=<id>   SSE：hello / ready / status / event / log / error / exit
 *   POST /api/harness/prompt                { session, text, context? } → session/prompt
 *   POST /api/harness/stop                  { session } → 结束当前进程（弃用本轮，会话可 resume）
 *   POST /api/harness/reset                 { session } → 结束进程并丢弃该会话记录
 *   GET  /api/harness/health                运行时路径、模型与权限模式，便于排查
 *   GET  /api/harness/skills                四个页面技能（harness/skills/<id>/SKILL.md）
 *   GET  /api/harness/skills?id=<skill>     单个技能正文
 *
 * 协议要点（来自 @deepseek-ai/dsh-sdk-protocol 0.2.1-rc.2）：
 *   - 一行一个 JSON-RPC 2.0 帧，stdout 只承载协议（模型的日志行仍可能出现，需容错跳过）；
 *   - 请求：initialize / session/prompt / session/resume / session/wait /
 *           session/working-directory/get|set / shutdown；
 *   - 通知：session.event（{ sessionId, event }）/ session.status（running|idle）/ subagent.*；
 *   - 协议没有 cancel：放弃一轮只能结束进程，因此“停止”= kill + 下次 prompt 前 resume。
 */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { loadConfig } from './serverConfig.js'
import { createSeedToolsPatch } from './seedToolsIntegration.js'
import { SKILLS_DIR, listSkills, readSkill, skillBrief } from './harnessSkills.js'

/** Full local evaluation trace, but never credentials/authorization headers. */
export function redactHarnessTrace(value, key = '') {
  if (/api.?key|authorization|cookie|password|secret|access.?token|refresh.?token/i.test(key)) return '[REDACTED]'
  if (Array.isArray(value)) return value.map(item => redactHarnessTrace(item))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, redactHarnessTrace(v,k)]))
  if (typeof value === 'string') return value.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
  return value
}

/** 只转发面板需要渲染的事件；request/header 等大对象留在服务端。 */
const FORWARDED_EVENTS = new Set([
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'assistant/message',
  'assistant/attempt',
  'tool/call',
  'tool/result',
  'user/message',
  'session/title',
])

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/
const IDLE_DISPOSE_MS = 5 * 60 * 1000
const MAX_BODY_BYTES = 128 * 1024

// ── 断线期间的补发缓冲 ────────────────────────────────────────────
// 浏览器关页 / 切后台 / 网络抖动时 SSE 会断，而 DSH 那一轮还在服务端跑。
// 以前事件只广播给「此刻还活着的连接」，断开瞬间之后产生的事件就永久丢了，
// 用户重连回来只能看到半截对话 —— 看上去像「关掉网页就把任务中断了」。
// 现在每个会话留一段有界历史，重连时按 `since` 补发。
const HISTORY_FRAMES = 4000
// 只补发「对话内容」，不补发握手/就绪/设置这类一次性事件：
// ready / config / route 重放会让面板误以为运行时刚重启。
const REPLAYABLE_EVENTS = new Set(['event', 'log', 'error', 'exit', 'stopped', 'status', 'subagent'])

/** 面板可选择的路由。2026-12-03 起只保留官方 API Key 路由。
 *
 * 原有两个选项：`deepseek-account`（用桌面端的登录账号直接跑，无需 Key）与
 * `deepseek-official`（用户自备 API Key）。分发版本里保留前者等于把**安装方自己的
 * 账号额度**开放给任何收件人 —— 只要对方也能打开同一个 Harness 桌面端就能用。
 * 所以对外分发的一律只留 `deepseek-official`，由使用者自己填 Key。
 * 旧 config.json 里如果还写着 `deepseek-account`，统一按官方路由处理（需要 Key）。
 */
const PROVIDERS = ['deepseek-official']
/** 适配器接受的推理强度标识（见 dsh-llm-deepseek 的 reasoningEffort 联合类型）。 */
const REASONING_EFFORTS = ['off', 'low', 'high', 'max']
/**
 * Harness 回答的输出语言。由前端按「设置 + 界面语言」解析好后传下来，
 * 这里只负责把它变成一句约束。
 *
 * 为什么强调「标识符保留原文」：这个助手天天要说 deepseek-flash、mAP50-95、
 * data/run/train04、--selective 这些词，翻成中文就没法照着敲命令了。
 */
const OUTPUT_LANGUAGE = {
  zh: '始终用简体中文回答。模型名、指标名、文件路径、命令行与代码保持原文，不要翻译。',
  en: 'Always answer in English. Keep model names, metric names, file paths, shell commands and code exactly as written — do not translate them.',
}
/** 官方模型目录的默认两项；面板也允许手填其它 id。 */
const MODEL_CATALOG = [
  { id: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro' },
]

/** 对外只暴露配置摘要，API Key 永不出桥。 */
function maskConfig(config, restarted = false) {
  return {
    provider: config.provider,
    model: config.model,
    reasoningEffort: config.reasoningEffort ?? null,
    hasApiKey: Boolean(config.apiKey),
    restarted,
  }
}

function installPaths(configuredHome) {
  const configured = process.env.SEEDS_HARNESS_HOME ?? configuredHome
  const candidates = [configured, resolve(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness'), 'C:\\Program Files\\DeepSeek Harness']
    .filter(Boolean)
  const home = candidates.find((candidate) => existsSync(resolve(candidate, 'resources', 'app.asar')))
  if (!home) throw new Error('未找到 DeepSeek Harness 安装目录，请设置 SEEDS_HARNESS_HOME 指向安装根目录')
  const exe = process.env.SEEDS_HARNESS_EXE ?? resolve(home, 'DeepSeek Harness.exe')
  const cli = process.env.SEEDS_HARNESS_CLI
    ?? resolve(home, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
  return { home, exe, cli }
}

export function createHarnessBridge(options = {}) {
  const agentCwd = resolve(options.cwd ?? process.cwd())
  // 只认官方 Key 路由。旧配置里写成 deepseek-account 的，这里直接归一成 official，
  // 否则会出现「选项列表里没有它、却仍在用它跑」这种自相矛盾的状态。
  const requested = options.provider ?? process.env.SEEDS_HARNESS_PROVIDER ?? 'deepseek-official'
  const provider = requested === 'deepseek-official' ? requested : 'deepseek-official'
  const model = options.model ?? process.env.SEEDS_HARNESS_MODEL ?? 'deepseek-flash'
  const reasoningEffort = options.reasoningEffort ?? process.env.SEEDS_HARNESS_EFFORT ?? 'high'
  // 权限模式：本机实测 `workspace-write` 沙箱下 pwsh 无法启动（STATUS_DLL_INIT_FAILED），
  // 面板会连“列目录”都做不到，因此默认给 danger-full-access；要收紧就设
  // SEEDS_HARNESS_PERMISSION_MODE=workspace-write|read-only（接口仍只对本机同源开放）。
  const permissionMode = options.permissionMode ?? process.env.SEEDS_HARNESS_PERMISSION_MODE ?? 'danger-full-access'
  const profile = options.profile ?? process.env.SEEDS_HARNESS_PROFILE ?? 'sdk'
  const seedToolsEnabled = options.seedTools !== false && process.env.SEEDS_CIL_TOOLS !== '0'
  const traceRoot = resolve(options.traceRoot ?? resolve(agentCwd, 'output/harness-traces'))
  const toolsOutput = options.toolsOutput ?? resolve(agentCwd, 'output/seed-tools')
  // 来自 config.json 的 Key：面板齿轮里填的那份只活在本浏览器 localStorage，
  // 换机器 / 清缓存就没了；config.json 里这份是长期生效的兜底。
  const fileApiKey = typeof options.apiKey === 'string' ? options.apiKey : ''

  function defaultConfig() {
    return {
      provider,
      model,
      reasoningEffort,
      apiKey: fileApiKey || process.env.DEEPSEEK_API_KEY || '',
    }
  }

  let paths = null
  let pathsError = null
  try { paths = installPaths(options.home) } catch (error) { pathsError = error }

  /** @type {Map<string, any>} */
  const sessions = new Map()

  function describeRuntime() {
    return {
      ok: Boolean(paths),
      error: pathsError?.message ?? null,
      home: paths?.home ?? null,
      exe: paths?.exe ?? null,
      cli: paths?.cli ?? null,
      cwd: agentCwd,
      profile,
      provider,
      model,
      reasoningEffort,
      permissionMode,
      providers: PROVIDERS,
      reasoningEfforts: REASONING_EFFORTS,
      models: MODEL_CATALOG,
      defaultConfig: maskConfig(defaultConfig()),
      seedTools: { enabled: seedToolsEnabled, namespace: 'mcp__seed_cil__',
        restricted: Boolean(options.restrictedTools), fullTrainingSubmit: 'registered-approved-jobs-only' },
      traceRoot,
    }
  }

  function broadcast(record, event, payload) {
    // 每条事件带一个单调递增的 seq：SSE 帧里写成 `id:`，浏览器与前端都能据此续传。
    record.seq = (record.seq ?? 0) + 1
    const seq = record.seq
    // 防御：热重启或历史会话对象可能没有 history 字段，缺了就补一个空的。
    if (!Array.isArray(record.history)) record.history = []
    const frame = `id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
    if (REPLAYABLE_EVENTS.has(event)) {
      record.history.push({ seq, event, data: JSON.stringify(payload) })
      // 有界：只留最近 HISTORY_FRAMES 帧。超了就从最老的开始丢。
      if (record.history.length > HISTORY_FRAMES) record.history.splice(0, record.history.length - HISTORY_FRAMES)
    }
    for (const response of record.clients) {
      try { response.write(frame) } catch { record.clients.delete(response) }
    }
  }

  /** 把 since 之后的历史帧写给一条新连接。返回是否补发过。 */
  function replaySince(record, response, since) {
    if (!Number.isFinite(since) || since < 0) return false
    if (!Array.isArray(record.history)) return false
    // 客户端记的 seq 比服务端当前还大 → 说明服务端重启过（seq 归零），
    // 这时不能「什么都不补」，否则用户会以为整轮输出消失了。退回全量补发。
    const from = since > record.seq ? -1 : since
    const pending = record.history.filter((item) => item.seq > from)
    for (const item of pending) {
      try { response.write(`id: ${item.seq}\nevent: ${item.event}\ndata: ${item.data}\n\n`) } catch { return true }
    }
    return pending.length > 0
  }

  function appendMessage(record, kind, payload) {
    broadcast(record, kind, payload)
  }

  function trace(record, direction, payload) {
    if (!record.tracePath) return
    appendFileSync(record.tracePath, `${JSON.stringify({ time: new Date().toISOString(), direction, payload: redactHarnessTrace(payload) })}\n`, 'utf8')
  }

  function handleLine(record, line) {
    if (!line.trim()) return
    let message
    try { message = JSON.parse(line) } catch {
      // 适配器可能把诊断信息写到 stdout（例如模型清单日志），只当作日志转发。
      appendMessage(record, 'log', { text: line.slice(0, 500) })
      return
    }
    trace(record, 'runtime', message)
    if (message.method === undefined && message.id !== undefined) {
      const pending = record.pending.get(message.id)
      if (!pending) return
      record.pending.delete(message.id)
      if (message.error) {
        const error = new Error(message.error.message ?? 'DSH SDK 调用失败')
        error.code = message.error.code
        pending.reject(error)
      } else pending.resolve(message.result)
      return
    }
    if (message.method === 'session.event') {
      const event = message.params?.event
      if (!event) return
      // request/header 体积很大，只把“这一轮实际用了哪条路由”摘出来给面板核对。
      if (event.type === 'request/header') {
        const header = event.data?.header ?? {}
        const config = header.config ?? {}
        broadcast(record, 'route', {
          turn: event.data?.turn ?? null,
          provider: config.provider ?? null,
          model: config.model ?? null,
          reasoningEffort: config.reasoningEffort ?? null,
          maxTokens: config.maxTokens ?? null,
          tools: Array.isArray(header.tools) ? header.tools.length : null,
        })
        return
      }
      if (!FORWARDED_EVENTS.has(event.type)) return
      broadcast(record, 'event', { type: event.type, seq: event.seq, time: event.time, data: event.data })
      return
    }
    if (message.method === 'session.status') {
      record.busy = message.params?.status === 'running'
      broadcast(record, 'status', { status: message.params?.status })
      return
    }
    if (message.method === 'subagent.started' || message.method === 'subagent.finished') {
      broadcast(record, 'subagent', message.params)
    }
  }

  function request(record, method, params, timeoutMs = 90000) {
    if (!record.child) throw new Error('DSH 进程尚未启动')
    const id = record.nextId++
    const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    trace(record, 'client', { jsonrpc: '2.0', id, method, params })
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        record.pending.delete(id)
        rejectPromise(new Error(`DSH SDK ${method} 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      record.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolvePromise(value) },
        reject: (error) => { clearTimeout(timer); rejectPromise(error) },
      })
      record.child.stdin.write(`${frame}\n`)
    })
  }

  function teardownChild(record, reason) {
    const child = record.child
    record.child = null
    record.ready = null
    for (const pending of record.pending.values()) pending.reject(new Error(reason))
    record.pending.clear()
    if (!child) return
    try { child.kill() } catch { /* 进程可能已退出 */ }
  }

  // 主动拆进程的理由清单。这些不是「错误」，不该冒到界面上。
  // 与 teardownChild 的调用点一一对应，改那边记得同步这边。
  function isTeardownReason(message) {
    const text = String(message ?? '')
    return text === '模型设置已更新'
      || text === '本轮已停止'
      || text === '无客户端，回收进程'
      || text === '服务关闭'
  }
  function ensureSession(record) {
    if (record.ready) return record.ready
    record.ready = (async () => {
      const runtime = describeRuntime()
      if (!runtime.ok) throw new Error(runtime.error)
      const config = record.config
      mkdirSync(traceRoot, { recursive: true })
      record.tracePath = resolve(traceRoot, `${record.key}-${Date.now()}.jsonl`)
      const toolsPatch = seedToolsEnabled ? createSeedToolsPatch({ cwd: agentCwd,
        python: options.toolsPython ?? loadConfig().python.train, restricted: Boolean(options.restrictedTools),
        outputRoot: toolsOutput, registry: options.toolsRegistry }) : null
      record.toolsPatch = toolsPatch
      trace(record, 'metadata', { runtime: describeRuntime(), config: maskConfig(config), toolsPatch })
      const child = spawn(paths.exe, ['--expose-internals', paths.cli, '--profile', profile,
        ...(toolsPatch ? ['--patch', toolsPatch.path] : [])], {
        cwd: agentCwd,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          DSH_PERMISSION_MODE: permissionMode,
          // 面板里填的 Key 只注入本机子进程；未填写时沿用 DSH 自己保存的凭证。
          DEEPSEEK_API_KEY: config.apiKey || undefined,
          // 不继承父进程的交互式 profile，避免与 `dsh --profile sdk` 冲突。
          DSH_PROFILE: undefined,
          DSH_PROFILE_DIR: undefined,
          DSH_SESSION_ID: undefined,
          DSH_SHELL: undefined,
          DSH_WEB_URL: undefined,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      record.child = child
      record.nextId = 1
      child.stdin.on('error', () => { /* 进程已退出时写入会 EPIPE，忽略 */ })
      child.on('error', (error) => {
        if (record.child !== child) return
        appendMessage(record, 'error', { message: `启动 DSH 失败：${error.message}` })
        teardownChild(record, `启动 DSH 失败：${error.message}`)
      })
      child.on('exit', (code, signal) => {
        // 旧进程的退出事件不能拆掉已经顶替它的新进程（stop → 再次 prompt 的场景）。
        if (record.child !== child) return
        record.child = null
        record.ready = null
        record.busy = false
        for (const pending of record.pending.values()) pending.reject(new Error(`DSH 进程已退出（code=${code}）`))
        record.pending.clear()
        appendMessage(record, 'exit', { code, signal })
      })
      createInterface({ input: child.stdout }).on('line', (line) => handleLine(record, line))
      child.stderr.on('data', (chunk) => {
        const text = String(chunk).trim()
        if (text) trace(record, 'stderr', { text })
        if (text) appendMessage(record, 'log', { text: text.slice(0, 800) })
      })

      await request(record, 'initialize', {
        cwd: agentCwd,
        provider: config.provider,
        model: config.model,
        ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
      })
      try {
        await request(record, 'session/resume', { sessionId: record.key }, 30000)
        record.resumed = true
      } catch {
        // 新会话或历史不可读：保留同一 id，下一条 prompt 会创建它。
        record.resumed = false
      }
      broadcast(record, 'ready', {
        sessionId: record.key,
        resumed: record.resumed,
        provider: config.provider,
        model: config.model,
        reasoningEffort: config.reasoningEffort ?? null,
        hasApiKey: Boolean(config.apiKey),
        permissionMode,
        cwd: agentCwd,
        models: MODEL_CATALOG,
        providers: PROVIDERS,
        reasoningEfforts: REASONING_EFFORTS,
      })
    })().catch((error) => {
      record.ready = null
      // 「模型设置已更新」「本轮已停止」这类是**我们自己主动拆进程**的理由，
      // 不是启动失败。以前一律当错误事件发给面板，于是模型一改就冒出
      // 一条粉色的「模型设置已更新」，重连几次就攒成一屏重复提示。
      // 真正的启动失败才值得打扰用户。
      if (!isTeardownReason(error.message)) appendMessage(record, 'error', { message: error.message })
      throw error
    })
    return record.ready
  }

  async function prompt(record, text, context, language) {
    await ensureSession(record)
    const blocks = [{ type: 'text', text }]
    if (seedToolsEnabled) blocks.push({ type: 'text', text: '[类增量工具] 已注册 mcp__seed_cil__ 工具。先 catalog_query 或 module_help 查协议。四算法由程序执行，缓存决策不等于神经网络推理，synthetic 不是真实训练。MCL 版本必须明确。真实GPU仅能运行catalog中管理员预授权的一次性任务，使用精确spec哈希；历史paper-training仍禁止重启，禁止用shell绕过。提交不等于完成，用job_status查EXIT和产物，引用结果区分best/e30与raw/deployed。' })
    if (context) blocks.push({ type: 'text', text: `[界面上下文] ${context}` })
    // 输出语言放在最后一块：越靠后越贴近生成位置，模型更容易遵守。
    // 每轮都发（而不是只在建会话时发一次），因为切模型 / 重启 / resume 之后约束容易丢。
    const directive = OUTPUT_LANGUAGE[language]
    if (directive) blocks.push({ type: 'text', text: `[输出语言] ${directive}` })
    // 超时从 30s 放宽：DSH 冷启动 / 排队时 ACK 可能很慢，而这一轮其实已经在跑了。
    // 30s 就判失败会让用户看到「发送失败」并把原文放回输入框，然后一重发就变成两轮 ——
    // 表现正是「好像被打断了」，实际是客户端自己以为失败。
    try {
      const result = await request(record, 'session/prompt', { sessionId: record.key, contentBlocks: blocks }, 120000)
      return { messageId: result?.messageId ?? null, resumed: record.resumed }
    } catch (error) {
      // ACK 超时但这一轮确实在跑 → 如实返回「已受理」，不要报成发送失败。
      if (record.busy) return { messageId: null, resumed: record.resumed, accepted: true, lateAck: true }
      throw error
    }
  }

  function stop(record) {
    const wasRunning = record.child !== null
    teardownChild(record, '本轮已停止')
    record.busy = false
    broadcast(record, 'stopped', { wasRunning })
    return wasRunning
  }

  /** 更新本会话的模型设置；已在运行的子进程会重启，下一条消息按新设置 resume。 */
  function updateConfig(record, patch = {}) {
    const next = { ...record.config }
    if (patch.provider !== undefined && patch.provider !== null) {
      if (!PROVIDERS.includes(patch.provider)) throw new Error(`不支持的路由：${patch.provider}`)
      next.provider = patch.provider
    }
    if (patch.model !== undefined && patch.model !== null) {
      const modelId = String(patch.model).trim()
      if (!modelId || modelId.length > 120) throw new Error('模型 id 不能为空且不超过 120 字符')
      next.model = modelId
    }
    if (patch.reasoningEffort !== undefined) {
      if (patch.reasoningEffort === null || patch.reasoningEffort === '') next.reasoningEffort = null
      else if (!REASONING_EFFORTS.includes(patch.reasoningEffort)) throw new Error(`不支持的推理强度：${patch.reasoningEffort}`)
      else next.reasoningEffort = patch.reasoningEffort
    }
    if (patch.apiKey !== undefined) {
      if (patch.apiKey === null) next.apiKey = ''
      else {
        if (typeof patch.apiKey !== 'string' || patch.apiKey.length > 400) throw new Error('API Key 无效')
        next.apiKey = patch.apiKey.trim()
      }
    }
    const changed = next.provider !== record.config.provider
      || next.model !== record.config.model
      || (next.reasoningEffort ?? null) !== (record.config.reasoningEffort ?? null)
      || next.apiKey !== record.config.apiKey
    record.config = next
    let restarted = false
    if (changed && record.child) {
      teardownChild(record, '模型设置已更新')
      record.busy = false
      restarted = true
    }
    const masked = maskConfig(next, restarted)
    broadcast(record, 'config', masked)
    return { ...masked, changed }
  }

  function recordFor(key) {
    if (typeof key !== 'string' || !SESSION_ID_PATTERN.test(key)) throw new Error('无效的 session 标识')
    let record = sessions.get(key)
    if (!record) {
      record = {
        key,
        clients: new Set(),
        child: null,
        pending: new Map(),
        nextId: 1,
        ready: null,
        busy: false,
        resumed: false,
        idleTimer: null,
        // 事件序号与断线补发缓冲（见 broadcast / replaySince）
        seq: 0,
        history: [],
        config: defaultConfig(),
      }
      sessions.set(key, record)
    }
    return record
  }

  function scheduleIdleDispose(record) {
    if (!record.clients.size && record.child) {
      clearTimeout(record.idleTimer)
      record.idleTimer = setTimeout(() => {
        if (record.clients.size) return
        // **正在跑的那一轮不能被回收**。前端现在允许多个对话同时跑，
        // 切走的对话没有客户端订阅，但它的 turn 还在进行 —— 这时候杀进程
        // 就是「切出去第一个对话就断了」。忙的时候重新排一次，等它跑完再收。
        if (record.busy) { scheduleIdleDispose(record); return }
        teardownChild(record, '无客户端，回收进程')
      }, IDLE_DISPOSE_MS)
      record.idleTimer.unref?.()
    }
  }

  function subscribe(record, response) {
    clearTimeout(record.idleTimer)
    record.clients.add(response)
    return () => {
      record.clients.delete(response)
      scheduleIdleDispose(record)
    }
  }

  function dispose() {
    for (const record of sessions.values()) teardownChild(record, '服务关闭')
    sessions.clear()
  }

  return {
    describeRuntime,
    recordFor,
    subscribe,
    replaySince,
    ensureSession,
    prompt,
    // 技能注册表：四份 SKILL.md 在 harness/skills/ 下，Harness 的 cwd 就是这里，
    // 能直接读文件。列表给面板用（默认展示），正文给需要看全文的场合。
    skills: () => listSkills(agentCwd),
    readSkill: (id) => readSkill(agentCwd, id),
    skillBrief,
    wait: (record, timeoutMs = 300000) => request(record, 'session/wait', { sessionId: record.key }, timeoutMs),
    stop,
    updateConfig,
    dispose,
    get sessions() { return sessions },
  }
}

function localRequest(request) {
  const host = request.headers.host
  if (!host || !/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host)) return false
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)) return false
  const origin = request.headers.origin
  if (origin) {
    try { return new URL(origin).host === host } catch { return false }
  }
  const site = request.headers['sec-fetch-site']
  return site === undefined || site === 'same-origin' || site === 'none'
}

function sendJson(response, payload, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(payload))
}

async function readJson(request) {
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += Buffer.byteLength(chunk)
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text) return {}
  return JSON.parse(text)
}

function sessionKey(payload) {
  const key = payload?.session
  if (typeof key !== 'string' || !SESSION_ID_PATTERN.test(key)) throw new Error('无效的 session 标识')
  return key
}

/** 挂进 Vite 的 connect 中间件栈（dev 与 preview 都可调用）。 */
export function harnessApi(server, bridge) {
  server.middlewares.use('/api/harness', async (request, response) => {
    if (!localRequest(request)) {
      sendJson(response, { error: '仅允许本机同源访问 Harness 面板' }, 403)
      return
    }
    const url = new URL(request.url, 'http://localhost')
    try {
      if (request.method === 'GET' && url.pathname === '/health') {
        sendJson(response, bridge.describeRuntime())
        return
      }
      if (request.method === 'GET' && url.pathname === '/config') {
        const record = bridge.recordFor(sessionKey({ session: url.searchParams.get('session') }))
        sendJson(response, { config: maskConfig(record.config), runtime: bridge.describeRuntime() })
        return
      }
      if (request.method === 'GET' && url.pathname === '/skills') {
        // 单个技能带 `id` 参数时回正文，否则回列表。都只读。
        const id = url.searchParams.get('id')
        if (id) { sendJson(response, bridge.readSkill(id)); return }
        sendJson(response, { directory: SKILLS_DIR, skills: bridge.skills() })
        return
      }
      if (request.method === 'GET' && url.pathname === '/events') {
        const key = sessionKey({ session: url.searchParams.get('session') })
        const record = bridge.recordFor(key)
        // `since` = 客户端已经收到的最后一个 seq。带了就先把断线期间的事件补发出去，
        // 再挂上实时订阅 —— 这样「关掉网页 / 切后台」不会让那一轮的结果丢失。
        // 兼容两种来源：`?since=` 显式参数，以及浏览器 SSE 自动重连时发的 Last-Event-ID 头。
        const sinceRaw = url.searchParams.get('since') ?? request.headers['last-event-id']
        const since = sinceRaw === null || sinceRaw === undefined || sinceRaw === '' ? null : Number(sinceRaw)
        response.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no',
          Connection: 'keep-alive',
        })
        response.write(': harness stream\n\n')
        const replayed = bridge.replaySince(record, response, since)
        response.write(`event: hello\ndata: ${JSON.stringify({ sessionId: key, busy: record.busy, seq: record.seq, replayed, config: maskConfig(record.config), runtime: bridge.describeRuntime() })}\n\n`)
        const unsubscribe = bridge.subscribe(record, response)
        // 订阅后预热：面板一打开就启动运行时，首条消息不必再等初始化。
        bridge.ensureSession(record).catch(() => { /* 错误已通过 error 事件下发 */ })
        const heartbeat = setInterval(() => {
          try { response.write(': ping\n\n') } catch { /* 连接已断 */ }
        }, 15000)
        heartbeat.unref?.()
        request.on('close', () => {
          clearInterval(heartbeat)
          unsubscribe()
        })
        return
      }
      if (request.method !== 'POST') { sendJson(response, { error: '不支持的请求方法' }, 405); return }
      const payload = await readJson(request)
      const record = bridge.recordFor(sessionKey(payload))
      if (url.pathname === '/prompt') {
        const text = typeof payload.text === 'string' ? payload.text.trim() : ''
        if (!text) throw new Error('消息不能为空')
        const result = await bridge.prompt(
          record,
          text,
          typeof payload.context === 'string' ? payload.context : '',
          // 只接受 zh / en，别的值一律当作「不约束」（老版本前端不带这个字段）
          typeof payload.language === 'string' && ['zh', 'en'].includes(payload.language) ? payload.language : '',
        )
        sendJson(response, { ok: true, ...result })
        return
      }
      if (url.pathname === '/config') {
        const result = bridge.updateConfig(record, {
          provider: payload.provider,
          model: payload.model,
          reasoningEffort: payload.reasoningEffort,
          ...(payload.apiKey === undefined ? {} : { apiKey: payload.apiKey }),
        })
        sendJson(response, { ok: true, config: result })
        return
      }
      if (url.pathname === '/stop') {
        sendJson(response, { ok: true, stopped: bridge.stop(record) })
        return
      }
      if (url.pathname === '/reset') {
        bridge.stop(record)
        bridge.sessions.delete(record.key)
        sendJson(response, { ok: true })
        return
      }
      sendJson(response, { error: '未知的 Harness 接口' }, 404)
    } catch (error) {
      sendJson(response, { error: error.message }, 400)
    }
  })
}
