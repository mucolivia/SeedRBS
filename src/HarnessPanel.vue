<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Bot, ChevronDown, ChevronRight, CircleStop, Eye, EyeOff, Languages, MessagesSquare, Plus, RotateCcw, Send, Settings2, Trash2, Wrench, X, Zap } from 'lucide-vue-next'
import { locale, t } from './i18n.js'
import { renderMarkdown, escapeHtml } from './markdown.js'

const props = defineProps({
  context: { type: String, default: '' },
  // 当前页签 id（training / annotation / data / measure / gwas）。
  // 用来「切到哪个板块就自动选哪个技能」—— 技能 frontmatter 里的 page 就是这几个值。
  page: { type: String, default: '' },
  // 外部（如 GWAS 页的「交给 Harness」）放进来的指令：打开面板后自动发送一次
  pendingPrompt: { type: String, default: '' },
})
const emit = defineEmits(['close', 'prompt-consumed'])

const STORAGE_KEY = 'seeds.harness.session.v2'
// ⚠ 2026-12-04：对话存储键升到 `.v2`，并**主动删除**旧键。
//
// 为什么：助手把每个对话（含完整提问/回答）存在浏览器 localStorage 里。
// 分发包本身不含这些数据，但开发机与收件人往往都用 `127.0.0.1:5178` 这个同源地址，
// 于是**开发过程中产生的对话会出现在别人的面板里** —— 实测在 Edge 里就能看到
// 「请先读一遍 harness/skills/…」这类记录。
//
// 处理方式：键名加版本号 + 每次进入面板时 `removeItem` 旧键。
// **不做迁移** —— 迁移等于把记录带过去，那就白改了。
// 隐私模式 / 禁用存储时 `removeItem` 会抛，吞掉即可（本来也没有可删的）。
const LEGACY_CONVERSATION_KEYS = [
  'seeds.harness.conversations',
  'seeds.harness.session',
  'seeds.harness.drafts',
]
function purgeLegacyConversations() {
  for (const key of LEGACY_CONVERSATION_KEYS) {
    try { localStorage.removeItem(key) } catch { /* 隐私模式忽略 */ }
  }
}
purgeLegacyConversations()

const CONVERSATIONS_KEY = 'seeds.harness.conversations.v2'
const SETTINGS_KEY = 'seeds.harness.settings'
const KEY_STORAGE = 'seeds.harness.key'
const KEY_SESSION = 'seeds.harness.key.session'
const REMEMBER_KEY = 'seeds.harness.remember'
// 草稿按对话分桶存：面板是 v-if 挂载的，收起时组件会被销毁，
// draft 这个 ref 跟着一起没。以前就得每次重打一遍。
// 存到 localStorage 后，收起→再打开、切对话、刷新页面都能捡回没发出去的字。
// 每条对话各存一份，避免在 A 对话里打的字跑到 B 对话里。
// 与对话一起升级到 `.v2`：旧草稿是按旧对话分桶的，留着就会「有草稿没对话」。
const DRAFTS_KEY = 'seeds.harness.drafts.v2'
const MAX_CONVERSATIONS = 20
const MAX_STORED_MESSAGES = 120
const MAX_DRAFT_LENGTH = 4000
// SSE 断线重连的退避区间
const RETRY_BASE_MS = 1000
const RETRY_MAX_MS = 10000

// 内部拆除 / 预期重启产生的那些「提示」不再展示。
// 历史对话里已经存过一批，载入时也按同一规则清掉。
//
// ⚠️ 必须声明在 cloneMessages() **之前**：setup 阶段第一件事就是
// `const messages = ref(cloneMessages(...))`，而它内部会调 isNoiseNote()。
// const 在声明前访问是 TDZ —— 刷新页面直接 ReferenceError（已经踩过）。
const NOISE_NOTES = [
  '模型设置已更新',
  '本轮已停止',
  '无客户端，回收进程',
  '服务关闭',
  '模型/强度已切换，运行时已重启；下一条消息会恢复上下文。',
]
function isNoiseNote(text) {
  const value = String(text ?? '')
  return NOISE_NOTES.some((item) => value === item || value === t(item))
}
const DEFAULT_SETTINGS = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high', language: 'auto' }
// Harness 回答用什么语言：auto 跟随界面语言，其余固定不变。
const LANGUAGE_OPTIONS = ['auto', 'zh', 'en']
// 标签用函数而不是常量对象：常量在模块加载时就固定了语言，切换语言不会更新。
// 「桌面账号（免 Key）」路由已于 2026-12-03 移除 —— 分发版不能用安装方的账号额度。
function providerLabelOf(id) {
  return ({ 'deepseek-official': t('API Key（官方）') })[id] ?? id
}
function effortLabelOf(id) {
  return ({ off: t('关闭思考'), low: t('低'), high: t('高'), max: t('最高') })[id] ?? id
}
// 「跟随界面」要翻译；两个具体语言也跟着界面语言走：
// 中文界面「中文 / English」，英文界面「Chinese / English」。
// i18n 的 key 就是中文原文，所以中文界面下 t('中文') 原样返回，不需要特殊处理。
function languageLabelOf(id) {
  return ({ auto: t('跟随界面'), zh: t('中文'), en: t('English') })[id] ?? id
}
const FALLBACK_MODELS = [
  { id: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro' },
]

// 每个对话「已经收到到哪一帧」。断线重连时带上 since 让服务端补发，
// 否则关掉网页期间 DSH 那一轮跑完的回复会永久丢失。
// 同时写进对话记录（localStorage）—— 关浏览器再打开也能续接，不然内存里的值一刷新就没了。
//
// 必须声明在 `conversations = ref(loadConversations())` **之前**：
// loadConversations() 会把持久化的 lastSeq 搬进来，声明在后就是 TDZ 错误。
const lastSeq = new Map()

const conversations = ref(loadConversations())
const sessionId = ref(initialSessionId(conversations.value))
const messages = ref(cloneMessages(recordOf(conversations.value, sessionId.value)?.messages))
const view = ref('chat')
const drafts = ref(loadDrafts())
const draft = ref(drafts.value[sessionId.value] ?? '')
const busy = ref(false)
const connection = ref('connecting')
const runtime = ref(null)
const route = ref(null)
const title = ref('')
const notice = ref('')
const scrollBox = ref(null)
const settings = ref(loadSettings())
const settingsDraft = ref({ ...settings.value })
const settingsMessage = ref('')
const applying = ref(false)
const keyVisible = ref(false)
const rememberKey = ref(readRememberKey())
const currentRecord = computed(() => conversations.value.find((conv) => conv.id === sessionId.value) ?? null)
// 相对时间的刷新脉冲：timeLabel() 读它，每 60 秒变一次，对话列表的
// 「刚刚 / 3 分钟前」才会自己往前走，而不是停在打开面板那一刻。
const nowTick = ref(0)
let tickTimer = null
// Harness 回答实际用哪种语言。
// 'auto' 时跟随界面语言 —— 界面切到英文，回答就默认是英文（用户明确要求的行为）。
// 显式选中文 / English 就是固定不变，跟界面无关。
const effectiveLanguage = computed(() => {
  const chosen = settings.value.language ?? DEFAULT_SETTINGS.language
  if (chosen === 'zh' || chosen === 'en') return chosen
  return locale.value === 'en' ? 'en' : 'zh'
})
// 每个对话一条 SSE 流。以前只有一条（`source`），切对话就 close 掉旧的一条，
// 于是「切走 = 那条对话的输出再也收不到」，加上切走时还主动发 /stop，
// 表现就是「同时只能跑一个对话，切出去第一个就被中断」。
// 现在每个打开过的对话各自保持一条流，事件按 convId 落到各自的记录里。
const sources = new Map()
let saveTimer = null
let draftTimer = null
// SSE 断线自愈：见 connectConversation() 里的 onerror 与 scheduleReconnect()
let retryTimer = null
let retryDelay = RETRY_BASE_MS

function newSessionId() {
  const suffix = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `session-${suffix}`
}

function readStorage(store, key) {
  try { return store.getItem(key) } catch { return null }
}

function safeParse(value) {
  try { return JSON.parse(value) } catch { return null }
}

function createRecord(id = newSessionId()) {
  return {
    id,
    title: '新对话',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    context: { enabled: true, extra: '' },
    messages: [],
  }
}

function loadConversations() {
  const stored = safeParse(readStorage(localStorage, CONVERSATIONS_KEY) ?? '')
  const list = Array.isArray(stored?.conversations)
    ? stored.conversations.filter((conv) => conv && typeof conv.id === 'string' && /^session-/.test(conv.id))
    : []
  if (list.length) {
    return list.map((conv) => {
      // 把上次记下的 seq 搬进内存表，供重连时续接（关浏览器后也能补发）。
      if (Number.isFinite(Number(conv.lastSeq)) && Number(conv.lastSeq) > 0) lastSeq.set(conv.id, Number(conv.lastSeq))
      return {
        ...createRecord(conv.id),
        ...conv,
        context: { enabled: true, extra: '', ...(conv.context ?? {}) },
        messages: Array.isArray(conv.messages) ? conv.messages : [],
      }
    })
  }
  // 兼容旧版只有单个 session id 的情况：为它建一个对话记录。
  const legacy = readStorage(localStorage, STORAGE_KEY)
  const id = legacy && /^session-[A-Za-z0-9-]{8,}$/.test(legacy) ? legacy : newSessionId()
  return [createRecord(id)]
}

function initialSessionId(list) {
  const stored = readStorage(localStorage, STORAGE_KEY)
  if (stored && list.some((conv) => conv.id === stored)) return stored
  return list[0].id
}

function recordOf(list, id) {
  return list.find((conv) => conv.id === id) ?? null
}

function cloneMessages(list) {
  if (!Array.isArray(list)) return []
  return list
    // 老记录里已经存过一批「模型设置已更新」之类的噪音提示，载入时一并清掉：
    // 否则用户升级后刷新，那几屏历史提示还在（截图里就是这么来的）。
    .filter((message) => !(message?.role === 'note' && isNoiseNote(message.text)))
    .map((message) => {
      const next = { ...message }
      // 刷新/切换时上一个进程已经结束，残留的“执行中”要如实降级。
      if (next.role === 'tool' && next.status === 'running') {
        next.status = 'error'
        next.result = next.result || t('（面板关闭前未取到结果）')
      }
      return next
    })
}

function rememberSession(value) {
  try { localStorage.setItem(STORAGE_KEY, value) } catch { /* 隐私模式下忽略 */ }
}

// 草稿：读的时候容错（旧数据/手改过的 JSON 都当成空），
// 写的时候只留非空的、且不超过最近 MAX_CONVERSATIONS 个对话。
function loadDrafts() {
  const raw = safeParse(readStorage(localStorage, DRAFTS_KEY) ?? '')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const draftsMap = {}
  for (const [id, text] of Object.entries(raw)) {
    if (typeof text === 'string' && text) draftsMap[id] = text.slice(0, MAX_DRAFT_LENGTH)
  }
  return draftsMap
}

function persistDrafts() {
  try {
    const keep = new Set(conversations.value.slice(0, MAX_CONVERSATIONS).map((conv) => conv.id))
    const payload = {}
    for (const [id, text] of Object.entries(drafts.value)) {
      if (keep.has(id) && typeof text === 'string' && text) payload[id] = text.slice(0, MAX_DRAFT_LENGTH)
    }
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(payload))
  } catch { /* 配额已满或隐私模式：本次会话内仍然可用 */ }
}

// 每敲一个字都写 localStorage 会拖输入，攒 350ms 再落盘
function schedulePersistDraft() {
  clearTimeout(draftTimer)
  draftTimer = setTimeout(() => {
    drafts.value[sessionId.value] = draft.value
    persistDrafts()
  }, 350)
}

function schedulePersist() {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(persistConversations, 350)
}

function persistConversations() {
  try {
    const payload = {
      version: 1,
      conversations: conversations.value.slice(0, MAX_CONVERSATIONS).map((conv) => ({
        id: conv.id,
        title: conv.title,
        createdAt: conv.createdAt,
        updatedAt: conv.updatedAt,
        context: conv.context,
        // 断线续接位置：下次打开页面时从这一帧之后开始补发。
        lastSeq: lastSeq.get(conv.id) ?? 0,
        messages: compactMessages(conv.messages),
      })),
    }
    localStorage.setItem(CONVERSATIONS_KEY, JSON.stringify(payload))
  } catch { /* 配额已满或隐私模式：保留内存中的记录 */ }
}

function compactMessages(list) {
  const recent = list.slice(-MAX_STORED_MESSAGES)
  return recent.map((message) => {
    const next = { ...message }
    if (message.role === 'tool' && typeof next.result === 'string') next.result = next.result.slice(0, 800)
    // 面板关闭前没取到工具结果时占位。存的是已经渲染过的字符串，
    // 所以不会跟着语言切换 —— 这是历史记录，保持当时的样子更合理。
    if (next.text && next.role === 'assistant') next.text = next.text.slice(0, 4000)
    return next
  })
}

function deriveTitle(list) {
  const firstUser = list.find((message) => message.role === 'user' && message.text)
  if (!firstUser) return '新对话'
  const text = firstUser.text.replace(/\s+/g, ' ').trim()
  return text.length > 24 ? `${text.slice(0, 24)}…` : text
}

// 消息气泡的内容。assistant / note 走 Markdown 渲染（模型回复本来就带 markdown），
// user 保持纯文本 —— 用户敲的 `*` 只是 `*`，不该被当成斜体。
// 渲染结果是本地的白名单 HTML（见 markdown.js 顶部「安全模型」），可以安全地 v-html。
const messageHtml = computed(() => {
  const map = new Map()
  for (const message of messages.value) {
    const text = typeof message.text === 'string' ? message.text : ''
    if (message.role === 'user') {
      map.set(message.id, escapeHtml(text))
      continue
    }
    const html = renderMarkdown(text)
    // 渲染不出东西（空 / 纯空白）就退回转义后的原文，别让气泡变成空的
    map.set(message.id, html || escapeHtml(text))
  }
  return map
})

// 对话列表里那行时间。所有分支都过 t()，所以切换语言会跟着变
// （模板在 render 期间调用它，读 locale.value 自然建立响应式依赖）。
//
// 格式按语言分开写，而不是硬拼「M-D HH:mm」：
//   · 中文习惯「今天 10:37」「11-13 10:37」
//   · 英文用 11/13 10:37 更紧凑 —— 列表行后面还跟着「· 21 messages · 4c5e4a」，
//     面板只有 340px，「November 13」这种写法会把这行挤成省略号。
// 跨年时补上年份，否则去年的对话看起来像今年的。
function timeLabel(timestamp) {
  if (!timestamp) return ''
  // 读一下 nowTick：每 60 秒触发一次重算，否则「刚刚」会永远是「刚刚」。
  void nowTick.value
  const delta = Date.now() - timestamp
  if (delta < 60000) return t('刚刚')
  if (delta < 3600000) return t('{n} 分钟前', { n: Math.floor(delta / 60000) })
  const date = new Date(timestamp)
  const pad = (value) => String(value).padStart(2, '0')
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const today = new Date()
  if (date.toDateString() === today.toDateString()) return t('今天 {time}', { time: clock })
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  if (date.toDateString() === yesterday.toDateString()) return t('昨天 {time}', { time: clock })
  // 月和日都补零：「01-05 09:15」这种定宽列在列表里能对齐，
  // 只补日不补月会得到「1-05」，看着像两个不同格式拼在一起。
  return date.getFullYear() === today.getFullYear()
    ? t('{month}-{day} {time}', { month: pad(date.getMonth() + 1), day: pad(date.getDate()), time: clock })
    : t('{year}-{month}-{day} {time}', { year: date.getFullYear(), month: pad(date.getMonth() + 1), day: pad(date.getDate()), time: clock })
}

// 消息条数：英文里 1 是单数（1 message），不能直接套 {n} messages。
// 中文不用变（1 条 / 21 条 同一个写法），所以只是给英文准备的。
function messageCountLabel(count) {
  return count === 1 ? t('1 条') : t('{n} 条', { n: count })
}

function syncCurrentConversation() {
  const conv = currentRecord.value
  if (!conv) return
  conv.messages = messages.value.map((message) => ({ ...message }))
  conv.updatedAt = Date.now()
  // '新对话' 是**存储层的内部占位标记**，不是界面文案 —— 千万不要给它包上翻译函数，
  // 否则切一次语言，旧记录里的标题就再也匹配不上了。显示时再翻译（见模板）。
  if (!conv.title || conv.title === '新对话') conv.title = deriveTitle(messages.value)
  schedulePersist()
}

function loadSettings() {
  const stored = safeParse(readStorage(localStorage, SETTINGS_KEY) ?? '') ?? {}
  const apiKey = readStorage(localStorage, KEY_STORAGE) ?? readStorage(sessionStorage, KEY_SESSION) ?? ''
  const merged = { ...DEFAULT_SETTINGS, ...stored, apiKey }
  // 旧版本存下来的设置没有 language 字段，或被手改成别的值 —— 一律回落到 auto。
  if (!LANGUAGE_OPTIONS.includes(merged.language)) merged.language = DEFAULT_SETTINGS.language
  return merged
}

function readRememberKey() {
  return readStorage(localStorage, REMEMBER_KEY) === '1'
}

// 路由/模型/强度/输出语言常驻 localStorage；Key 按用户意愿写 localStorage 或仅存当前会话。
function persistSettings(next, remember) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      provider: next.provider,
      model: next.model,
      reasoningEffort: next.reasoningEffort,
      // 输出语言是纯前端设置（后端不参与），所以只存本地、不推给桥接层。
      language: next.language ?? DEFAULT_SETTINGS.language,
    }))
    if (remember) {
      localStorage.setItem(REMEMBER_KEY, '1')
      sessionStorage.removeItem(KEY_SESSION)
      if (next.apiKey) localStorage.setItem(KEY_STORAGE, next.apiKey)
      else localStorage.removeItem(KEY_STORAGE)
    } else {
      localStorage.removeItem(REMEMBER_KEY)
      localStorage.removeItem(KEY_STORAGE)
      if (next.apiKey) sessionStorage.setItem(KEY_SESSION, next.apiKey)
      else sessionStorage.removeItem(KEY_SESSION)
    }
  } catch { /* 隐私模式或配额：忽略 */ }
}

function readMode() {
  return readStorage(localStorage, 'seeds.harness.mode')
}

function writeMode(mode) {
  if (!mode) return
  try { localStorage.setItem('seeds.harness.mode', mode) } catch { /* 隐私模式忽略 */ }
}

// 随机 id：刷新后从 localStorage 恢复的记录不会和新消息撞 key。
function nextId() {
  return `m${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

function push(message) {
  // 连续两条一模一样的提示只留一条。
  //
  // 为什么要这条：模型一改，桥会连发两个事件（exit + config=restarted），
  // 每次 SSE 重连又会重放一遍，最后整个对话区只剩几屏重复的「提示」。
  // 去重是最后一道防线 —— 真正的根因是上面那两个监听不再主动推提示。
  if (message.role === 'note' && isNoiseNote(message.text)) return
  const last = messages.value[messages.value.length - 1]
  if (message.role === 'note' && last?.role === 'note' && last.text === message.text && last.tone === message.tone) return
  messages.value.push({ id: nextId(), ...message })
}

// ── 会话作用域的状态读写 ──────────────────────────────────────────
// 前台对话用组件级的 ref（模板直接绑），后台对话写回它自己的记录。
// 这样「切到别的对话」不会把原来那个的 busy / 收流打断。
function convById(id) {
  return conversations.value.find((conv) => conv.id === id) ?? null
}

/** 往指定对话追加一条消息（活动对话走 messages.value，后台对话写回记录）。 */
function appendTo(convId, message) {
  if (message.role === 'note' && isNoiseNote(message.text)) return
  const active = convId === sessionId.value
  const conv = active ? null : convById(convId)
  const list = active ? messages.value : conv?.messages
  if (!Array.isArray(list)) return
  const last = list[list.length - 1]
  if (message.role === 'note' && last?.role === 'note' && last.text === message.text && last.tone === message.tone) return
  list.push({ id: nextId(), ...message })
  if (!active && conv) {
    conv.updatedAt = Date.now()
    // 后台对话有新内容就打个未读点，否则用户不知道那边出了结果
    conv.unread = true
    schedulePersist()
  }
}

function setBusy(convId, value) {
  if (convId === sessionId.value) busy.value = value
  const conv = convById(convId)
  if (conv) conv.busy = value
}

function setConnection(convId, value) {
  if (convId === sessionId.value) connection.value = value
  const conv = convById(convId)
  if (conv) conv.connection = value
}

/** 活动对话的提示走 notice，后台对话的提示落进它的消息里（否则会丢）。 */
function noteFor(convId, text, tone = 'warn') {
  if (convId === sessionId.value) { notice.value = text; return }
  appendTo(convId, { role: 'note', tone, text })
}

// 内部拆除 / 预期重启产生的那些「提示」不再展示（NOISE_NOTES 与 isNoiseNote
// 声明在 setup 顶部，原因见那里的注释）。这里只是 push 的去重 + 过滤入口。

function updateTool(callId, patch, convId = sessionId.value) {
  const active = convId === sessionId.value
  const list = active ? messages.value : (convById(convId)?.messages ?? [])
  const target = [...list].reverse().find((message) => message.role === 'tool' && message.callId === callId)
  if (target) Object.assign(target, patch)
  if (!active && target) schedulePersist()
}

function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

function toolDetail(name, args) {
  const payload = typeof args === 'string' ? safeParse(args) : args
  if (!payload || typeof payload !== 'object') return String(args ?? '').slice(0, 160)
  const preferred = ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description']
  for (const key of preferred) {
    if (typeof payload[key] === 'string' && payload[key].trim()) return payload[key].trim().slice(0, 200)
  }
  return JSON.stringify(payload).slice(0, 200)
}

function handleEvent(payload, convId = sessionId.value) {
  switch (payload.type) {
    case 'turn/start':
      setBusy(convId, true)
      return
    case 'turn/end': {
      setBusy(convId, false)
      const reason = payload.data?.reason
      if (reason && reason.kind === 'error') {
        appendTo(convId, { role: 'note', tone: 'error', text: t('运行失败：{message}', { message: reason.error?.message ?? t('未知错误') }) })
      }
      return
    }
    case 'assistant/message': {
      const text = textOf(payload.data?.message?.content)
      if (text) appendTo(convId, { role: 'assistant', text })
      return
    }
    case 'tool/call':
      if (typeof payload.data?.name !== 'string') return
      appendTo(convId, {
        role: 'tool',
        callId: payload.data.callId,
        name: payload.data.name,
        detail: toolDetail(payload.data.name, payload.data.arguments),
        status: 'running',
        result: '',
      })
      return
    case 'tool/result': {
      const callId = payload.data?.message?.toolCallId ?? payload.data?.message?.callId ?? payload.data?.message?.source?.callId
      const text = textOf(payload.data?.message?.content)
      updateTool(callId, { status: payload.data?.message?.isError ? 'error' : 'done', result: text.slice(0, 4000) }, convId)
      return
    }
    case 'session/title':
      if (payload.data?.title) {
        // 标题只改那条对话自己的记录；活动对话再顺带更新页头。
        const conv = convById(convId)
        if (conv) conv.title = payload.data.title
        if (convId === sessionId.value) title.value = payload.data.title
        schedulePersist()
      }
      return
    default:
  }
}

function applyRuntimeConfig(payload) {
  if (!runtime.value) { runtime.value = { ...payload }; return }
  runtime.value = { ...runtime.value, ...payload }
}

async function pushConfig(next) {
  const response = await fetch('/api/harness/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      session: sessionId.value,
      provider: next.provider,
      model: next.model,
      reasoningEffort: next.reasoningEffort,
      apiKey: next.apiKey ?? '',
    }),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error ?? t('保存设置失败'))
  if (payload.config) applyRuntimeConfig(payload.config)
  return payload.config ?? null
}

// 连接前对齐设置：本地有 Key 或与服务端不同才推送，否则采用服务端默认（可能来自环境变量）。
async function syncSettings() {
  try {
    const response = await fetch(`/api/harness/config?session=${encodeURIComponent(sessionId.value)}`)
    const payload = await response.json()
    if (!response.ok) return
    const server = payload.config ?? {}
    const stored = settings.value
    const differs = stored.provider !== server.provider
      || stored.model !== server.model
      || (stored.reasoningEffort ?? null) !== (server.reasoningEffort ?? null)
    if (differs || stored.apiKey) await pushConfig(stored)
    else settings.value = { ...stored, provider: server.provider, model: server.model, reasoningEffort: server.reasoningEffort ?? 'high' }
  } catch { /* 服务端暂时不可用则保留本地设置 */ }
}

function openSettings() {
  settingsDraft.value = { ...settings.value }
  settingsMessage.value = ''
  keyVisible.value = false
  view.value = 'settings'
}

function clearKey() {
  settingsDraft.value = { ...settingsDraft.value, apiKey: '' }
  keyVisible.value = false
}

async function applySettings() {
  const next = { ...settingsDraft.value, model: (settingsDraft.value.model ?? '').trim() }
  if (!next.model) { settingsMessage.value = t('请选择或填写模型 id'); return }
  applying.value = true
  settingsMessage.value = ''
  try {
    const config = await pushConfig(next)
    settings.value = next
    // 推成功就记下签名：紧随其后的运行时重启/重连不要再推一遍
    lastPushedSignature = settingsSignature(next)
    route.value = null
    persistSettings(next, rememberKey.value)
    view.value = 'chat'
    notice.value = config?.restarted
      ? t('设置已应用：运行时已重启，会话上下文会在下一条消息恢复。')
      : t('设置已保存，下一条消息生效。')
  } catch (error) {
    settingsMessage.value = error.message
  } finally {
    applying.value = false
  }
}

// 底部下拉快速切换：只改模型或推理强度，其余设置保持不变。
async function quickConfig(patch) {
  if (busy.value) return
  const next = { ...settings.value, ...patch }
  try {
    await pushConfig(next)
    settings.value = next
    lastPushedSignature = settingsSignature(next)
    persistSettings(next, rememberKey.value)
    route.value = null
  } catch (error) {
    push({ role: 'note', tone: 'error', text: t('切换失败：{message}', { message: error.message }) })
  }
}

function settingsDiffer(server) {
  if (!server) return false
  const current = settings.value
  if (server.provider !== current.provider) return true
  if (server.model !== current.model) return true
  if ((server.reasoningEffort ?? null) !== (current.reasoningEffort ?? null)) return true
  return Boolean(current.apiKey) && !server.hasApiKey
}

// 设置的指纹：用来判断「这套设置是不是已经推过了」。
// 认 model / provider / effort 三个字段，但不认 Key 内容 —— Key 只能看有没有，
// 拿明文进签名会把它写进日志与内存里的多余位置。
function settingsSignature(current) {
  return [current.provider, current.model, current.reasoningEffort ?? '', current.apiKey ? 'k' : ''].join('|')
}
// 本次面板会话里最近一次推给后端的设置签名。重连时不重复推。
let lastPushedSignature = ''

function connect() {
  connectConversation(sessionId.value)
}

/**
 * 给一个对话建立（或重建）SSE 流。**不关别人的流** —— 那正是「多对话同时跑」的前提。
 * 每条流的所有监听都把 convId 关进闭包，事件只落到自己的对话记录里。
 */
function connectConversation(convId) {
  const existing = sources.get(convId)
  if (existing) { existing.close(); sources.delete(convId) }
  setConnection(convId, 'connecting')
  // 带上 since：服务端会把断线期间（含关掉网页那段时间）的事件先补发再挂实时流。
  // 用 Last-Event-ID 头也行，但 EventSource 不允许手设 header，所以走查询参数。
  const since = lastSeq.get(convId)
  const url = `/api/harness/events?session=${encodeURIComponent(convId)}${Number.isFinite(since) ? `&since=${since}` : ''}`
  const stream = new EventSource(url)
  sources.set(convId, stream)
  // 每个具名事件的回调开头都先记 seq，断线重连才知道从哪儿续。
  const track = (raw) => {
    const value = Number(raw?.lastEventId)
    if (!Number.isFinite(value) || value <= 0) return
    const previous = lastSeq.get(convId) ?? 0
    if (value > previous) {
      lastSeq.set(convId, value)
      // 落盘（350ms 去抖）：关浏览器再打开时要能从这一帧之后续接。
      schedulePersist()
      return
    }
    // value < previous：服务端重启过（seq 从 0 重新数）。这时必须跟着退回去，
    // 否则会一直拿一个过大的 since 去请求，每次都触发服务端的「全量补发」兜底。
    if (value < previous) {
      lastSeq.set(convId, value)
      schedulePersist()
    }
  }
  stream.addEventListener('hello', async (raw) => {
    track(raw)
    const payload = safeParse(raw.data) ?? {}
    if (convId === sessionId.value) {
      applyRuntimeConfig({ ...(payload.runtime ?? {}), ...(payload.config ?? {}) })
      setConnection(convId, 'ready')
    }
    // 服务端在 hello 里带上这条会话「此刻是否在跑」。切回来时靠它把 busy 恢复出来，
    // 否则正在跑的对话看起来像已经跑完了（输入框可用、停止按钮消失）。
    setBusy(convId, Boolean(payload.busy))
    // 只在「本地设置真的变了」时推一次。
    //
    // 以前这里是 `if (settingsDiffer(...)) pushConfig(...)`：只要客户端有 Key、服务端没有，
    // settingsDiffer 就恒为 true，于是**每次 SSE 重连都重推一次** → 桥重启运行时 →
    // 发 exit + config 两个事件 → 面板各推一条「提示」→ 运行时又挂 → 再重连。
    // 用户看到的是一屏重复的「模型/强度已切换」与「模型设置已更新」。
    //
    // 现在用签名拦：同一套设置只推一次；推失败了也不再在重连时死循环重试（用户改设置就会变签名）。
    // 而且只对**当前对话**做这件事：后台对话重连不该去改全局的模型设置。
    if (convId !== sessionId.value) return
    const signature = settingsSignature(settings.value)
    const mustSync = settingsDiffer(payload.config) && signature !== lastPushedSignature
    if (mustSync) {
      lastPushedSignature = signature
      try { await pushConfig(settings.value) } catch { /* 保留服务端设置，等用户手动改 */ }
    }
  })
  stream.addEventListener('config', (raw) => {
    if (convId !== sessionId.value) return
    applyRuntimeConfig(safeParse(raw.data) ?? {})
    // 这里以前会推一条「模型/强度已切换，运行时已重启」。已按用户要求删掉：
    // 改设置本来就会重启运行时，重启是**预期行为**不是事件；每重连一次就攒一条，
    // 最后满屏都是重复的「提示」。
  })
  stream.addEventListener('route', (raw) => {
    if (convId === sessionId.value) route.value = safeParse(raw.data) ?? null
  })
  stream.addEventListener('ready', (raw) => {
    const payload = safeParse(raw.data) ?? {}
    if (convId === sessionId.value) {
      runtime.value = payload
      setConnection(convId, 'ready')
      retryDelay = RETRY_BASE_MS
      const previousMode = readMode()
      writeMode(payload.permissionMode)
      const count = convId === sessionId.value ? messages.value.length : (convById(convId)?.messages.length ?? 0)
      if (payload.resumed) {
        noteFor(convId, previousMode && payload.permissionMode && previousMode !== payload.permissionMode
          ? t('已恢复该对话；它仍在用旧权限模式（{previous}），新建对话才会使用 {current}。', { previous: previousMode, current: payload.permissionMode })
          : t('已恢复该对话的模型上下文。'), 'info')
      } else if (count) {
        noteFor(convId, t('服务端未找到该会话，只显示本地保存的对话记录。'), 'warn')
      }
    } else if (!payload.resumed) {
      noteFor(convId, t('服务端未找到该会话，只显示本地保存的对话记录。'), 'warn')
    }
  })
  stream.addEventListener('status', (raw) => {
    track(raw)
    const payload = safeParse(raw.data) ?? {}
    setBusy(convId, payload.status === 'running')
  })
  stream.addEventListener('event', (raw) => {
    track(raw)
    const payload = safeParse(raw.data)
    if (!payload) return
    try { handleEvent(payload, convId) }
    catch (error) { appendTo(convId, { role: 'note', tone: 'warn', text: t('事件渲染失败：{message}', { message: error.message }) }) }
  })
  stream.addEventListener('log', (raw) => {
    track(raw)
    const payload = safeParse(raw.data) ?? {}
    if (payload.text && /error|失败|denied|exception/i.test(payload.text)) {
      appendTo(convId, { role: 'note', tone: 'warn', text: payload.text })
    }
  })
  stream.addEventListener('error', (raw) => {
    track(raw)
    const payload = safeParse(raw?.data ?? '')
    if (payload?.message) appendTo(convId, { role: 'note', tone: 'error', text: payload.message })
  })
  stream.addEventListener('stopped', () => {
    setBusy(convId, false)
    appendTo(convId, { role: 'note', tone: 'warn', text: t('已停止本轮。上下文仍保留，下一条消息会自动恢复。') })
  })
  stream.addEventListener('exit', (raw) => {
    const payload = safeParse(raw.data) ?? {}
    setBusy(convId, false)
    if (payload.code !== 0 && payload.code !== null) {
      appendTo(convId, { role: 'note', tone: 'error', text: t('DSH 进程退出（code={code}）', { code: payload.code }) })
    }
  })
  stream.onopen = () => {
    // 连上了就把退避重置，避免一次抖动之后一直是慢重试
    retryDelay = RETRY_BASE_MS
    if (convId === sessionId.value && connection.value === 'offline') setConnection(convId, 'connecting')
  }
  stream.onerror = () => {
    // EventSource 断线后默认会自己重连（此时 readyState 是 CONNECTING）。
    // 但一旦变成 CLOSED，浏览器已经放弃，必须自己接上去 ——
    // 否则输入框会一直处于「连接中断」状态，看上去就是「Harness 用不了」。
    if (sources.get(convId) !== stream) return
    if (stream.readyState === EventSource.CLOSED) {
      setConnection(convId, 'offline')
      // 只给当前对话安排重连：后台对话的流断了自己会重试，
      // 而且不该抢占前台的退避定时器（那是全局唯一的一个）。
      if (convId === sessionId.value) scheduleReconnect()
      return
    }
    setConnection(convId, 'connecting')
  }
}

// 断线重连：1s → 2s → 4s → 8s → 10s 封顶，连上就重置。
function scheduleReconnect() {
  if (retryTimer) return
  const delay = retryDelay
  retryTimer = setTimeout(() => {
    retryTimer = null
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS)
    connect()
  }, delay)
}

// 手动重连（状态条旁边的按钮）
function reconnectNow() {
  clearTimeout(retryTimer)
  retryTimer = null
  retryDelay = RETRY_BASE_MS
  connectConversation(sessionId.value)
}

// ── 对话管理：每个对话一个 DSH 会话，记录存 localStorage，可切换/新建/删除 ──

async function switchConversation(id) {
  if (!id) return
  if (id === sessionId.value) { view.value = 'chat'; return }
  // ⚠️ 这里**不再**对离开的对话发 /stop。
  // 以前只要旧对话在跑就发 stop，等于「切出去就把第一个中断」——
  // 但每个对话在服务端本来就是独立的 DSH 进程，同时跑多个是正常的。
  // 现在它继续跑，输出继续落到它自己的记录里（它的 SSE 流一直开着）。
  syncCurrentConversation()
  sessionId.value = id
  rememberSession(id)
  const conv = recordOf(conversations.value, id)
  messages.value = cloneMessages(conv?.messages)
  title.value = conv?.title && conv.title !== '新对话' ? conv.title : ''
  notice.value = ''
  route.value = null
  // 把这条对话自己的状态恢复出来（而不是一律当成空闲）：
  // 后台还在跑的对话切回来应该继续显示「运行中」。
  busy.value = Boolean(conv?.busy)
  connection.value = conv?.connection ?? 'connecting'
  if (conv) conv.unread = false
  view.value = 'chat'
  await syncSettings()
  // 已经有流就不重建：重建会把服务端刚推过来的历史事件顺序打乱。
  if (!sources.has(id)) connectConversation(id)
}

function createConversation() {
  const record = createRecord()
  conversations.value.unshift(record)
  persistConversations()
  switchConversation(record.id)
}

async function deleteConversation(id) {
  fetch('/api/harness/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: id }),
  }).catch(() => {})
  // 删掉的对话要把它的流一起关掉，否则那条 EventSource 会一直挂着
  sources.get(id)?.close()
  sources.delete(id)
  const index = conversations.value.findIndex((conv) => conv.id === id)
  if (index >= 0) conversations.value.splice(index, 1)
  // 对话删了，它的草稿也不该留着
  if (id in drafts.value) {
    delete drafts.value[id]
    persistDrafts()
  }
  if (!conversations.value.length) conversations.value.push(createRecord())
  persistConversations()
  if (id !== sessionId.value) return
  const next = conversations.value[0]
  sessionId.value = next.id
  rememberSession(next.id)
  messages.value = cloneMessages(next.messages)
  title.value = ''
  notice.value = ''
  route.value = null
  busy.value = Boolean(next.busy)
  connection.value = next.connection ?? 'connecting'
  if (!sources.has(next.id)) connectConversation(next.id)
}

function updateContext(patch) {
  const conv = currentRecord.value
  if (!conv) return
  conv.context = { enabled: true, extra: '', ...conv.context, ...patch }
  conv.updatedAt = Date.now()
  schedulePersist()
}

// 这条消息要带上的上下文：界面上下文（可关）+ 该对话的附加说明。
function outboundContext() {
  const conv = currentRecord.value
  const extra = (conv?.context?.extra ?? '').trim()
  const withUi = conv?.context?.enabled !== false
  return [withUi ? props.context : '', extra].filter(Boolean).join('\n')
}

async function send() {
  const text = draft.value.trim()
  if (!text || busy.value) return
  // 选中的技能：说明摆在正文前面，气泡上标出技能名。
  // 气泡里只显示用户自己打的字 + 一个技能标签 —— 把一百多字的技能说明也回显进去会把气泡撑成一屏。
  const skill = activeSkillInfo.value
  const outbound = skill ? `${skillPreamble(skill)}\n\n${text}` : text
  draft.value = ''
  notice.value = ''
  // 事件流断了就先接回去，否则发出去的消息永远等不到回复（事件不回放）。
  if (connection.value === 'offline') reconnectNow()
  push({ role: 'user', text, ...(skill ? { skill: skill.id, skillTitle: skill.title } : {}) })
  busy.value = true
  try {
    const response = await fetch('/api/harness/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: sessionId.value, text: outbound, context: outboundContext(), language: effectiveLanguage.value }),
    })
    const payload = await response.json()
    if (!response.ok) throw new Error(payload.error ?? t('发送失败'))
  } catch (error) {
    busy.value = false
    // 发失败就把原文放回输入框：这段字是用户打的，不该因为后端拒绝就消失。
    // 只有当输入框还空着（用户没开始写新的）才回填，不覆盖后来的输入。
    if (!draft.value.trim()) draft.value = text
    push({ role: 'note', tone: 'error', text: t('发送失败：{message}', { message: error.message }) })
  }
}

// 外部塞进来的指令：等运行时空闲后自动发一次，发完通知父组件清空，避免重发。
//
// ⚠ 助手正在跑时必须**排队**，不能静默丢掉。
// 以前 flushPendingPrompt() 一开头 `if (busy.value) return`，而定时器已经烧掉了 ——
// 于是「助手忙的时候点交给 Harness 运行」这条委托就这么没了：
// 面板不报错、不排队、也不重试，用户以为已经交代出去了。
let autoSendTimer
let queueRetryTimer
const pendingHeld = ref('')   // 因为忙而暂时发不出去的那条，用来提示用户
const MAX_QUEUE_WAIT_MS = 10 * 60 * 1000
let queuedAt = 0

function scheduleRetry() {
  clearTimeout(queueRetryTimer)
  queueRetryTimer = setTimeout(() => {
    if (!props.pendingPrompt) return
    if (busy.value) {
      if (queuedAt && Date.now() - queuedAt > MAX_QUEUE_WAIT_MS) {
        // 等太久了，明确告知并保留待发内容，让用户自己决定什么时候发
        pendingHeld.value = ''
        notice.value = t('助手长时间忙碌，这条委托还没发出去。已填在输入框里，请稍后手动发送。')
        const text = (props.pendingPrompt ?? '').trim()
        emit('prompt-consumed')
        draft.value = text
        return
      }
      scheduleRetry()
      return
    }
    flushPendingPrompt()
  }, 1500)
}

async function flushPendingPrompt() {
  const text = (props.pendingPrompt ?? '').trim()
  if (!text) return
  if (busy.value) {
    // 排队：不清空 draft、不发 consumed。等 busy 变 false 时由 watch(busy) 继续。
    if (!queuedAt) queuedAt = Date.now()
    pendingHeld.value = text
    notice.value = t('助手正在处理上一轮，这条委托已排队，本轮结束后自动发出。')
    clearTimeout(queueRetryTimer)
    scheduleRetry()
    return
  }
  clearTimeout(queueRetryTimer)
  queuedAt = 0
  pendingHeld.value = ''
  view.value = 'chat'
  draft.value = ''
  emit('prompt-consumed')
  await nextTick()
  draft.value = text
  send()
}

// 助手跑完这一轮就立刻发排队的委托 —— 比反复轮询更快也更好读。
watch(busy, (nowBusy) => {
  if (nowBusy || !props.pendingPrompt) return
  clearTimeout(autoSendTimer)
  autoSendTimer = setTimeout(() => { flushPendingPrompt() }, 400)
})

watch(() => props.pendingPrompt, (value) => {
  if (!value) return
  clearTimeout(autoSendTimer)
  // 给面板一点时间挂上 SSE 与运行时，否则第一条消息会和初始化撞上
  autoSendTimer = setTimeout(() => { flushPendingPrompt() }, 1200)
})

// 切板块 = 换技能。用户从训练切到 GWAS，技能跟着变，不用每轮手动点。
// 只在页签真的变了时才同步（immediate 交给 loadSkills 里那次调用），
// 免得别的 props 变动把用户手动取消的选择又按回去。
watch(() => props.page, (next, previous) => {
  if (next === previous) return
  syncSkillToPage()
})

onMounted(() => { if (props.pendingPrompt) flushPendingPrompt() })
onBeforeUnmount(() => clearTimeout(autoSendTimer))

async function stop() {
  try {
    await fetch('/api/harness/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: sessionId.value }),
    })
  } catch (error) {
    push({ role: 'note', tone: 'error', text: t('停止失败：{message}', { message: error.message }) })
  } finally {
    busy.value = false
  }
}

function onKeydown(event) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    send()
  }
}

const modelLabel = computed(() => runtime.value?.model ?? settings.value.model)
const effortValue = computed(() => runtime.value?.reasoningEffort ?? settings.value.reasoningEffort ?? '')
const effortLabel = computed(() => (effortValue.value ? effortLabelOf(effortValue.value) : t('默认强度')))
const modelOptions = computed(() => runtime.value?.models?.length ? runtime.value.models : FALLBACK_MODELS)
const effortOptions = computed(() => runtime.value?.reasoningEfforts?.length ? runtime.value.reasoningEfforts : ['off', 'low', 'high', 'max'])
const providerOptions = computed(() => runtime.value?.providers?.length ? runtime.value.providers : ['deepseek-official'])
const needsKey = computed(() => {
  // 只剩官方 Key 路由，「有没有配 Key」就是唯一判据。
  const hasKey = runtime.value?.hasApiKey ?? Boolean(settings.value.apiKey)
  return !hasKey
})
const runtimeLabel = computed(() => `${modelLabel.value} · ${effortLabel.value}`)
// 设置页里「输出语言」旁边的小字：选了「跟随界面」时，把当前实际生效的语言说出来，
// 否则用户看不到 auto 到底解析成了什么。
const effectiveLanguageDraftLabel = computed(() => {
  const chosen = settingsDraft.value.language ?? DEFAULT_SETTINGS.language
  const resolved = chosen === 'zh' || chosen === 'en' ? chosen : (locale.value === 'en' ? 'en' : 'zh')
  if (chosen !== 'auto') return ''
  return t('当前：{lang}', { lang: t(resolved === 'en' ? 'English' : '中文') })
})

// 每一项多给一行说明。语言本名（中文 / English）任何界面下都保持原样 ——
// 用户是靠这两个字认自己母语的；但光看「中文」不知道是「回答用中文」还是「界面用中文」，
// 所以说明文字跟随界面语言，英文界面下也能看懂。
function languageHintOf(id) {
  return ({
    auto: t('界面是中文就答中文，切到 English 就答英文'),
    zh: t('始终用简体中文回答'),
    en: t('始终用英文回答'),
  })[id] ?? ''
}

// 输出语言改用应用内下拉。原生 select 收起时能上色，**展开的列表却完全由系统绘制**：
// 灰色高亮条、直角、无内边距，和面板其它控件是两套观感（用户 2026-11-14 圈出来要求改）。
//
// 两个定位上的坑：
//   ① `.harness-settings` 是 `overflow-y: auto` 的滚动容器 → 绝对定位的子元素会被它裁掉；
//   ② `.harness-panel` 带 `container-type: inline-size`，它会成为 fixed 后代的包含块。
// 所以菜单 teleport 到 body，用 fixed + 每次打开时按触发按钮的 rect 算位置，
// 下方空间不够就向上弹。
const languageOpen = ref(false)
const languageTrigger = ref(null)
const languageMenu = ref(null)
const languageMenuStyle = ref({})
const LANGUAGE_MENU_HEIGHT = 182

function positionLanguageMenu() {
  const trigger = languageTrigger.value
  if (!trigger) return
  const rect = trigger.getBoundingClientRect()
  const style = { left: `${Math.round(rect.left)}px`, minWidth: `${Math.round(rect.width)}px` }
  const below = window.innerHeight - rect.bottom - 10
  if (below < LANGUAGE_MENU_HEIGHT && rect.top > LANGUAGE_MENU_HEIGHT + 10) {
    style.bottom = `${Math.round(window.innerHeight - rect.top + 6)}px`
  } else {
    style.top = `${Math.round(rect.bottom + 6)}px`
  }
  languageMenuStyle.value = style
}

function toggleLanguage() {
  languageOpen.value = !languageOpen.value
  if (languageOpen.value) positionLanguageMenu()
}

function closeLanguage() { languageOpen.value = false }

function pickLanguage(id) {
  languageOpen.value = false
  if (LANGUAGE_OPTIONS.includes(id)) settingsDraft.value.language = id
}

// 菜单是 fixed 定位，页面或设置区一滚就会飘 —— 打开期间跟着重算位置。
function onLanguageViewportChange() {
  if (languageOpen.value) positionLanguageMenu()
}
watch(languageOpen, (open) => {
  if (open) {
    window.addEventListener('resize', onLanguageViewportChange)
    window.addEventListener('scroll', onLanguageViewportChange, true)
  } else {
    window.removeEventListener('resize', onLanguageViewportChange)
    window.removeEventListener('scroll', onLanguageViewportChange, true)
  }
})

// 底部「模型 + 推理强度」合成一个胶囊按钮 + 弹层（参照参考图那种形态）。
// 原来是两个原生 select 并排：面板只有 380px，两栏平分后每栏不到 170px，
// 「deepseek-flash」直接被浏览器自己的省略号吃掉，看不出选的是哪个模型。
// 改成胶囊后一行显示完整路由，模型列表与强度滑条放进弹层里展开，
// 弹层向上弹（footer 在最底下），不会被面板裁掉。
const configOpen = ref(false)
const modelMenuOpen = ref(false)
const configRoot = ref(null)
// 拖滑条时先用本地值画，松手才提交：range 的 input 事件每次像素级移动都会触发，
// 如果直接接 quickConfig，等于每一帧都往后端推一次配置、重启一次运行时。
const effortDrag = ref(null)
const effortIndex = computed(() => {
  const at = effortOptions.value.indexOf(effortValue.value)
  return at < 0 ? 0 : at
})
const effortShown = computed(() => (effortDrag.value === null ? effortIndex.value : effortDrag.value))
const effortShownLabel = computed(() => effortLabelOf(effortOptions.value[effortShown.value] ?? effortValue.value))

function onEffortInput(event) {
  const at = Number(event.target.value)
  effortDrag.value = Number.isFinite(at) ? at : null
}

async function commitEffort() {
  const at = effortDrag.value
  effortDrag.value = null
  const next = at === null ? null : effortOptions.value[at]
  if (!next || next === effortValue.value) return
  await quickConfig({ reasoningEffort: next })
}

function pickModel(id) {
  modelMenuOpen.value = false
  if (!id || id === modelLabel.value) return
  quickConfig({ model: id })
}

// 恢复默认：只回模型与强度，provider 和 Key 不动（那属于凭证，不能跟着一起回滚）。
function resetConfig() {
  quickConfig({ model: DEFAULT_SETTINGS.model, reasoningEffort: DEFAULT_SETTINGS.reasoningEffort })
}

function closeConfig() {
  configOpen.value = false
  modelMenuOpen.value = false
}

// 点面板其它地方就收起弹层。用 pointerdown 而不是 click：
// click 要等抬起，拖完滑条松手时会把刚打开的面板又关掉。
function onDocumentPointer(event) {
  // 输出语言菜单与模型配置层各自收起
  if (languageOpen.value
    && !languageTrigger.value?.contains(event.target)
    && !languageMenu.value?.contains(event.target)) {
    closeLanguage()
  }
  if (!configOpen.value) return
  if (configRoot.value?.contains(event.target)) return
  closeConfig()
}
const headerTitle = computed(() => {
  if (title.value) return title.value
  const stored = currentRecord.value?.title
  return stored && stored !== '新对话' ? stored : ''
})
const routeLabel = computed(() => {
  const current = route.value
  if (!current?.model) return ''
  const effort = current.reasoningEffort ? ` · ${current.reasoningEffort}` : ''
  return `${current.provider ?? ''} · ${current.model}${effort}`
})
const routeMismatch = computed(() => {
  const current = route.value
  if (!current?.model || current.model === modelLabel.value) return ''
  return t('实际路由：{provider} · {model}（与当前设置的 {current} 不同）', { provider: current.provider ?? '', model: current.model, current: modelLabel.value })
})

// ── 页面的技能（harness/skills/<id>/SKILL.md）──────────────────────────────
// 技能是**面板头部下方单独一条**：一格一个技能，从左到右排，对应各个页面。
// 点一下选中，选中的那个自动挂到下一轮消息上（发送时把技能说明摆在正文前面）。
//
// 「切到哪个板块就自动选哪个技能」：`syncSkillToPage()` 按 props.page 找 page 字段
// 匹配的技能。这样用户从训练切到 GWAS，技能自己跟着变，不用每轮手动点。
//
// 选中的技能不会立刻发出去 —— 只是挂在这条消息上，所以误点不会发出一堆字。
const skills = ref([])
const skillsError = ref('')
// 技能从哪个目录读的（接口回的 `directory`）。面板要写明来源，
// 免得和 Harness 桌面端自己的会话技能混起来 —— 那是两套，本页只列磁盘这份。
const skillsDirectory = ref('')
const activeSkill = ref('')

const activeSkillInfo = computed(() => skills.value.find((skill) => skill.id === activeSkill.value) ?? null)

// 技能二级菜单的展开状态：**默认展开**（用户要求），折叠后记住。
// 存 localStorage 是因为面板会被 v-if 销毁重建，不记的话每次打开都回到展开。
const SKILL_OPEN_KEY = 'seeds.harness.skillsOpen'
const skillsOpen = ref(readSkillsOpen())

function readSkillsOpen() {
  try {
    const stored = localStorage.getItem(SKILL_OPEN_KEY)
    // 只有明确存过 '0' 才算收起 —— 没存过（第一次用）就是展开
    return stored === null ? true : stored === '1'
  } catch { return true }
}

function toggleSkills() {
  skillsOpen.value = !skillsOpen.value
  try { localStorage.setItem(SKILL_OPEN_KEY, skillsOpen.value ? '1' : '0') } catch { /* 隐私模式忽略 */ }
}

async function loadSkills() {
  skillsError.value = ''
  try {
    const response = await fetch('/api/harness/skills')
    if (!response.ok) throw new Error(await response.text())
    const data = await response.json()
    skills.value = data.skills ?? []
    // 接口会回 `directory`（相对路径，如 harness/skills）。面板上要说明
    // 「这五个是从这个目录读的」，否则会与 Harness 桌面端自己的会话技能混淆。
    skillsDirectory.value = data.directory ?? ''
    syncSkillToPage()
  } catch (failure) {
    skills.value = []
    skillsError.value = failure.message
  }
}

// 当前页签 → 技能。找不到就保持原样（不清空），因为「面板开着时页面没切」不该丢选择。
function syncSkillToPage() {
  const page = props.page
  if (!page) return
  const match = skills.value.find((skill) => skill.page === page)
  if (match) activeSkill.value = match.id
}

function pickSkill(id) {
  // 再点同一个就取消，这样可以临时不带技能
  activeSkill.value = activeSkill.value === id ? '' : id
}

// 发给模型时摆在正文前面的那段：让 Harness 先读文件再干活。
function skillPreamble(skill) {
  if (!skill) return ''
  const apis = (skill.apis ?? []).map((item) => `  - ${item}`).join('\n')
  return [
    `请先读一遍 ${skill.path}（${skill.title}的技能说明），再按里面的约束回答我。`,
    '',
    `这个技能讲的是：${skill.summary}`,
    skill.whenToUse ? `适用的情形：${skill.whenToUse}` : '',
    apis ? `涉及接口：\n${apis}` : '',
    '',
    '读完之后：先把我这次的问题对应到技能里的哪一节，再动手；',
    '如果技能里的规则和现场情况不符（例如目录里没有它说的文件），直接说清楚，不要硬套。',
  ].filter((line) => line !== '').join('\n')
}

// ── 面板宽度拖拽：写入 CSS 变量并持久化，刷新后保持 ──
const WIDTH_KEY = 'seeds.harness.width'
const MIN_WIDTH = 300
const dragging = ref(false)
function readWidth() {
  try {
    const stored = Number(localStorage.getItem(WIDTH_KEY))
    return Number.isFinite(stored) && stored >= MIN_WIDTH ? stored : 380
  } catch { return 380 }
}
function applyWidth(width) {
  const capped = Math.max(MIN_WIDTH, Math.min(Math.round(width), Math.round(window.innerWidth * 0.72)))
  document.documentElement.style.setProperty('--harness-width', `${capped}px`)
  try { localStorage.setItem(WIDTH_KEY, String(capped)) } catch { /* 隐私模式忽略 */ }
  return capped
}
function startResize(event) {
  event.preventDefault()
  dragging.value = true
  document.body.classList.add('harness-resizing')
  const move = (moveEvent) => applyWidth(window.innerWidth - moveEvent.clientX)
  const done = () => {
    dragging.value = false
    document.body.classList.remove('harness-resizing')
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', done)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', done)
}

function scrollToBottom() {
  nextTick(() => {
    if (scrollBox.value) scrollBox.value.scrollTop = scrollBox.value.scrollHeight
  })
}

watch(messages, () => {
  scrollToBottom()
  syncCurrentConversation()
}, { deep: true })

// 输入时存草稿；切换对话时换成新对话自己的草稿。
// 两个 watch 的顺序无所谓的：draft 的 watch 写的是「当时的 sessionId」，
// 而 sessionId 变化前 draft 已经就不再变动，所以不会把 A 的字写进 B。
watch(draft, () => { schedulePersistDraft() })
watch(sessionId, (id) => {
  draft.value = drafts.value[id] ?? ''
})

onMounted(async () => {
  applyWidth(readWidth())
  rememberSession(sessionId.value)
  await syncSettings()
  // 技能先拉：它是空状态的默认内容，晚到会让面板先闪一下别的再换掉
  await loadSkills()
  connect()
  scrollToBottom()
  // 60 秒拉一次，让列表里的「刚刚 / N 分钟前」自己往前走
  clearInterval(tickTimer)
  tickTimer = setInterval(() => { nowTick.value += 1 }, 60000)
  window.addEventListener('beforeunload', persistConversations)
  document.addEventListener('pointerdown', onDocumentPointer)
})

onBeforeUnmount(() => {
  // 每个对话一条流，收起面板时全部关掉 —— 服务端那边订阅归零后会安排回收
  // （正在跑的那条不会被回收，见 harnessBridge 的 scheduleIdleDispose）。
  for (const stream of sources.values()) stream.close()
  sources.clear()
  // 面板收起后不能再重连，否则会一直悄悄刷 /api/harness/events
  clearTimeout(retryTimer)
  retryTimer = null
  clearInterval(tickTimer)
  tickTimer = null
  clearTimeout(saveTimer)
  persistConversations()
  // 收起面板会直接销毁组件（App.vue 里是 v-if），所以离开前必须把草稿落盘，
  // 否则防抖窗口里的那几个字就随组件一起没了。
  clearTimeout(draftTimer)
  drafts.value[sessionId.value] = draft.value
  persistDrafts()
  window.removeEventListener('beforeunload', persistConversations)
  document.removeEventListener('pointerdown', onDocumentPointer)
  // 输出语言菜单开着的时候被收起：把跟着重算位置的监听一起摘掉，别留给下个实例
  window.removeEventListener('resize', onLanguageViewportChange)
  window.removeEventListener('scroll', onLanguageViewportChange, true)
  // 排队的委托重试计时器也要清掉，否则组件销毁后还在定时访问 props
  clearTimeout(queueRetryTimer)
})
</script>

<template>
  <aside class="harness-panel" :aria-label="t('DeepSeek Harness 助手')">
    <button class="harness-resizer" :class="{ dragging }" type="button" :title="t('拖拽调整面板宽度')" :aria-label="t('拖拽调整面板宽度')" @pointerdown="startResize"></button>
    <header class="harness-header">
      <div class="harness-heading">
        <span class="harness-mark"><Bot :size="24" /></span>
        <div class="harness-heading-copy">
          <div class="harness-title-row">
            <strong>{{ t('Harness 助手') }}</strong>
            <!-- 这里曾经有一个常驻的状态胶囊（空闲 / 运行中 / 连接中），用户要求删掉：
                 平时它永远写着「空闲」，属于噪音。真正需要告知的是断线，
                 那种情况由下面这个「重连」按钮自己表达 —— 只在 offline 时出现。
                 运行中也不必用胶囊说：消息区有「正在执行」，发送键会变成「停止」。 -->
            <button v-if="connection === 'offline'" type="button" class="harness-retry" :title="t('立即重新连接 Harness 事件流')" @click="reconnectNow"><RotateCcw :size="12" />{{ t('重连') }}</button>
          </div>
        </div>
      </div>
      <div class="harness-actions">
        <button type="button" :class="{ active: view === 'conversations' }" :aria-pressed="view === 'conversations'" :title="t('对话列表')" :aria-label="t('对话列表')" @click="view = view === 'conversations' ? 'chat' : 'conversations'"><MessagesSquare :size="15" /></button>
        <button type="button" :title="t('新建对话')" :aria-label="t('新建对话')" @click="createConversation"><Plus :size="15" /></button>
        <button type="button" :class="{ active: view === 'settings' }" :aria-pressed="view === 'settings'" :title="t('模型与凭证设置')" :aria-label="t('模型与凭证设置')" @click="view === 'settings' ? view = 'chat' : openSettings()"><Settings2 :size="15" /></button>
        <button type="button" :title="t('收起面板')" :aria-label="t('收起面板')" @click="emit('close')"><X :size="15" /></button>
      </div>
    </header>

    <!-- 技能：可折叠的二级菜单，**默认展开**。
         标题行（「技能」+ 当前选中的那个 + 箭头）点一下折叠/展开，展开后是小框列表。
         折叠状态记住到 localStorage：用户收起过就一直收着，不必每次重收。
         点小框选中，再点取消；切换板块时自动选中该板块的技能（syncSkillToPage）。
         选中的技能挂在下一轮消息上，发送时技能说明摆在正文前面。 -->
    <section v-if="skills.length || skillsError" class="harness-skill-section" :aria-label="t('技能')">
      <button
        type="button"
        class="harness-skill-toggle"
        :aria-expanded="skillsOpen"
        :title="skillsOpen ? t('收起技能') : t('展开技能')"
        @click="toggleSkills"
      >
        <ChevronRight :size="12" class="harness-skill-chevron" :class="{ open: skillsOpen }" aria-hidden="true" />
        <span class="harness-skill-toggle-label">{{ t('技能') }}</span>
        <span class="harness-skill-toggle-current">{{ activeSkillInfo ? t(activeSkillInfo.title) : t('未选择') }}</span>
      </button>
      <div v-if="skillsOpen" class="harness-skill-strip" role="group">
        <button
          v-for="skill in skills"
          :key="skill.id"
          type="button"
          class="harness-skill-box"
          :class="{ active: skill.id === activeSkill }"
          :aria-pressed="skill.id === activeSkill"
          :title="`${skill.summary}\n${skill.path}`"
          @click="pickSkill(skill.id)"
        >
          <span class="harness-skill-box-title">{{ t(skill.title) }}</span>
        </button>
      </div>
      <!-- 说清「这五个是从哪读的」：应用只扫磁盘上的 harness/skills/，
           而 Harness 桌面端自己的会话注册表里可能有别的技能（讲义答题、沙箱修复之类）。
           两套不是一回事，混在一起会让人以为「我明明有五个技能，页面怎么显示另外五个」。 -->
      <p v-if="skillsOpen && skills.length" class="harness-skill-source">{{ t('本页只列 {dir}/ 下的技能；Harness 桌面端自己的会话技能不在这里显示。', { dir: skillsDirectory || 'harness/skills' }) }}</p>
      <p v-if="skillsError" class="harness-skill-strip-error">{{ t('读技能失败：{error}', { error: skillsError }) }}</p>
    </section>

    <section v-if="view === 'conversations'" class="harness-conversations" :aria-label="t('对话列表')">
      <div class="harness-view-head">
        <div><strong>{{ t('对话') }}</strong><small>{{ t('{n} 个 · 每个对话独立上下文', { n: conversations.length }) }}</small></div>
        <button type="button" class="harness-new" @click="createConversation"><Plus :size="13" />{{ t('新建') }}</button>
      </div>

      <div class="harness-conv-list">
        <div v-for="conv in conversations" :key="conv.id" class="harness-conv" :class="{ current: conv.id === sessionId, running: conv.busy && conv.id !== sessionId }">
          <button type="button" class="harness-conv-main" @click="switchConversation(conv.id)">
            <strong>{{ conv.title === '新对话' ? t('未命名对话') : conv.title }}</strong>
            <small>
              {{ timeLabel(conv.updatedAt) }} · {{ messageCountLabel(conv.messages.length) }} · {{ conv.id.replace(/^session-/, '').slice(0, 6) }}
              <!-- 后台还在跑 / 有没看过的新结果：不给标记的话，用户切走以后
                   完全不知道那个对话跑完没有（这也是以前「只能跑一个」的错觉来源之一）。 -->
              <em v-if="conv.busy" class="harness-conv-flag running">{{ t('运行中') }}</em>
              <em v-else-if="conv.unread" class="harness-conv-flag unread">{{ t('新结果') }}</em>
            </small>
          </button>
          <button type="button" class="harness-conv-delete" :title="t('删除对话（同时释放服务端会话）')" :aria-label="t('删除对话 {title}', { title: conv.title })" @click.stop="deleteConversation(conv.id)"><Trash2 :size="13" /></button>
        </div>
      </div>

      <div v-if="currentRecord" class="harness-conv-context">
        <div class="harness-view-head sub">
          <div><strong>{{ t('当前对话的上下文') }}</strong><small>{{ t('会拼在每条消息后面发送') }}</small></div>
        </div>
        <label class="harness-check">
          <input type="checkbox" :checked="currentRecord.context?.enabled !== false" @change="updateContext({ enabled: $event.target.checked })" />
          <span>{{ t('附带界面上下文（当前页签 / 选中权重 / 数据根目录）') }}</span>
        </label>
        <label class="harness-field">
          <span>{{ t('附加说明') }}</span>
          <textarea rows="3" :value="currentRecord.context?.extra ?? ''" :placeholder="t('例如：这个对话只讨论数据集与标注，不要改代码')" @input="updateContext({ extra: $event.target.value })"></textarea>
        </label>
        <p class="harness-settings-note">{{ t('这两项只影响发给模型的内容，不改变界面当前状态。') }}</p>
      </div>
    </section>

    <section v-else-if="view === 'settings'" class="harness-settings" :aria-label="t('模型与凭证设置')">
      <!-- 标题行只留标题：原来的副标题小字与右侧当前路由徽标已按用户要求删除。
           副标题是解释性文案；徽标与下面「认证方式」下拉里选中的值重复。 -->
      <div class="harness-view-head">
        <div><strong>{{ t('模型与凭证') }}</strong></div>
      </div>

      <label class="harness-field">
        <span>{{ t('认证方式') }}</span>
        <select v-model="settingsDraft.provider" :disabled="providerOptions.length <= 1">
          <option v-for="item in providerOptions" :key="item" :value="item">{{ providerLabelOf(item) }}</option>
        </select>
      </label>

      <label class="harness-field">
        <span>{{ t('API Key') }}</span>
        <div class="harness-key">
          <input
            v-model="settingsDraft.apiKey"
            :type="keyVisible ? 'text' : 'password'"
            placeholder="sk-…"
            autocomplete="off"
            spellcheck="false"
          />
          <button type="button" :title="keyVisible ? t('隐藏 Key') : t('显示 Key')" :aria-label="keyVisible ? t('隐藏 Key') : t('显示 Key')" @click="keyVisible = !keyVisible"><component :is="keyVisible ? EyeOff : Eye" :size="15" /></button>
          <button type="button" :title="t('清除 Key')" @click="clearKey">{{ t('清除') }}</button>
        </div>
      </label>

      <label class="harness-check">
        <input v-model="rememberKey" type="checkbox" />
        <span>{{ t('记住 Key') }}</span>
      </label>

      <label class="harness-field">
        <span>{{ t('模型') }}</span>
        <input v-model="settingsDraft.model" list="harness-model-options" placeholder="deepseek-flash" autocomplete="off" spellcheck="false" />
        <datalist id="harness-model-options">
          <option v-for="item in modelOptions" :key="item.id" :value="item.id">{{ item.label }}</option>
        </datalist>
      </label>

      <label class="harness-field">
        <span>{{ t('推理强度') }}</span>
        <select v-model="settingsDraft.reasoningEffort">
          <option v-for="item in effortOptions" :key="item" :value="item">{{ effortLabelOf(item) }} · {{ item }}</option>
        </select>
      </label>

      <!-- 输出语言：管的是 Harness 回答用哪种语言说，不影响界面本身的语言。
           用应用内下拉而不是原生 select —— 原生展开列表由系统绘制，
           灰底高亮、直角、无内边距，和面板其它控件完全两套观感。 -->
      <div class="harness-field">
        <span>{{ t('输出语言') }} <em>{{ effectiveLanguageDraftLabel }}</em></span>
        <button
          ref="languageTrigger"
          class="harness-select-trigger"
          :class="{ open: languageOpen }"
          type="button"
          :aria-expanded="languageOpen"
          aria-haspopup="listbox"
          :aria-label="t('输出语言')"
          @click="toggleLanguage"
          @keydown.esc="closeLanguage"
        >
          <Languages :size="14" class="harness-select-glyph" aria-hidden="true" />
          <span class="harness-select-value">{{ languageLabelOf(settingsDraft.language) }}</span>
          <ChevronDown :size="13" class="harness-select-caret" :class="{ flip: languageOpen }" aria-hidden="true" />
        </button>
      </div>
      <Teleport to="body">
        <div
          v-if="languageOpen"
          ref="languageMenu"
          class="harness-select-menu"
          role="listbox"
          :aria-label="t('输出语言')"
          :style="languageMenuStyle"
          @keydown.esc="closeLanguage"
        >
          <button
            v-for="item in LANGUAGE_OPTIONS"
            :key="item"
            type="button"
            role="option"
            :aria-selected="settingsDraft.language === item"
            :class="{ active: settingsDraft.language === item }"
            @click="pickLanguage(item)"
          >
            <span class="harness-select-name">{{ languageLabelOf(item) }}</span>
            <small class="harness-select-hint">{{ languageHintOf(item) }}</small>
          </button>
        </div>
      </Teleport>
      <!-- 两段说明小字已按用户要求删除（输出语言的含义 / 应用后会重启运行时）。 -->
      <p v-if="settingsMessage" class="harness-settings-error" role="alert">{{ settingsMessage }}</p>
      <div class="harness-settings-actions">
        <button type="button" class="harness-save" :disabled="applying" @click="applySettings">{{ applying ? t('保存中…') : t('应用设置') }}</button>
        <button type="button" class="harness-cancel" @click="view = 'chat'">{{ t('取消') }}</button>
      </div>
    </section>

    <template v-else>
      <div ref="scrollBox" class="harness-messages">
        <!-- 空对话时什么都不渲染：介绍框、快捷指令卡片、占位提示句都已删掉。
             用户要求「这个地方留白就可以了」——「能干什么」由头部下方那条技能菜单回答，
             消息区空着反而更干净，也不会把输入框往下挤。 -->

        <div v-if="notice" class="harness-notice">{{ notice }}</div>

        <div v-for="message in messages" :key="message.id" class="harness-message" :class="[message.role, message.tone]">
          <template v-if="message.role === 'tool'">
            <details class="harness-tool" :class="message.status">
              <summary>
                <Wrench :size="13" />
                <code>{{ message.name }}</code>
                <span class="harness-tool-detail">{{ message.detail }}</span>
                <span class="harness-tool-state">{{ message.status === 'running' ? t('执行中') : message.status === 'error' ? t('失败') : t('完成') }}</span>
              </summary>
              <pre v-if="message.result">{{ message.result }}</pre>
            </details>
          </template>
          <template v-else>
            <span class="harness-role">
              {{ message.role === 'user' ? t('我') : message.role === 'note' ? t('提示') : 'Harness' }}
              <!-- 这条消息带了哪个技能：只显示名字，技能说明在发送时已拼在正文前面，不必回显 -->
              <em v-if="message.skill" class="harness-msg-skill" :title="message.skill">{{ t('技能') }} · {{ t(message.skillTitle) }}</em>
            </span>
            <!-- 内容由 markdown.js 渲染成白名单 HTML（先转义再套格式），可以安全 v-html -->
            <div class="harness-text" :class="{ 'harness-markdown': message.role !== 'user' }" v-html="messageHtml.get(message.id)"></div>
          </template>
        </div>

        <div v-if="busy" class="harness-thinking"><span></span><span></span><span></span>{{ t('正在执行') }}</div>
      </div>

      <footer class="harness-composer">
        <textarea
          v-model="draft"
          rows="2"
          :placeholder="t('输入指令，Enter 发送 · Shift+Enter 换行')"
          @keydown="onKeydown"
        ></textarea>
        <!-- 不因为断线就禁用输入框：事件流只负责收，发是另一个请求。
             断线时照样能打字，发出去会先自动重连。 -->
        <p v-if="needsKey" class="harness-warning">{{ t('当前是 API Key 路由但还没填 Key。三种填法：① 面板齿轮里临时填（只存本浏览器）；② config.json 的 harness.apiKey；③ 环境变量 DEEPSEEK_API_KEY（优先级最高）。') }}</p>
        <p v-if="routeMismatch" class="harness-warning">{{ routeMismatch }}</p>
        <div class="harness-composer-row">
          <!-- 模型 + 推理强度：一个胶囊 + 向上弹的配置层。
               胶囊上一行就能读完「模型 · 强度」，展开后再分别改，
               不再让两个 select 在 380px 面板里互相挤成省略号。 -->
          <div ref="configRoot" class="harness-quick" :class="{ open: configOpen }">
            <button
              class="harness-quick-trigger"
              type="button"
              :disabled="busy"
              :aria-expanded="configOpen"
              aria-haspopup="dialog"
              :aria-label="t('模型与推理强度')"
              :title="routeLabel ? t('实际路由 {label}', { label: routeLabel }) : t('切换模型与推理强度')"
              @click="configOpen ? closeConfig() : (configOpen = true)"
            >
              <Zap :size="13" class="harness-quick-glyph" aria-hidden="true" />
              <span class="harness-quick-label">{{ modelLabel }}</span>
              <span class="harness-quick-sep" aria-hidden="true">·</span>
              <span class="harness-quick-effort">{{ effortLabel }}</span>
              <ChevronDown :size="13" class="harness-quick-caret" :class="{ flip: configOpen }" aria-hidden="true" />
            </button>

            <div v-if="configOpen" class="harness-config" role="dialog" :aria-label="t('模型与推理强度')" @keydown.esc="closeConfig">
              <div class="harness-config-head">
                <span class="harness-config-glyph" aria-hidden="true"><Zap :size="14" /></span>
                <button
                  class="harness-config-model"
                  type="button"
                  :disabled="busy"
                  :aria-expanded="modelMenuOpen"
                  @click="modelMenuOpen = !modelMenuOpen"
                >
                  {{ modelLabel }}<ChevronRight :size="13" :class="{ 'is-open': modelMenuOpen }" aria-hidden="true" />
                </button>
                <button class="harness-config-reset" type="button" :disabled="busy" :title="t('恢复默认模型与强度')" :aria-label="t('恢复默认模型与强度')" @click="resetConfig">
                  <RotateCcw :size="13" />
                </button>
              </div>

              <!-- 模型列表：id 是真实路由名，label 是产品名，两个都给，免得对不上 -->
              <div v-if="modelMenuOpen" class="harness-config-models">
                <button
                  v-for="item in modelOptions"
                  :key="item.id"
                  type="button"
                  :class="{ active: item.id === modelLabel }"
                  :disabled="busy"
                  @click="pickModel(item.id)"
                >
                  <span>{{ item.label }}</span>
                  <code>{{ item.id }}</code>
                </button>
              </div>

              <div class="harness-config-effort">
                <div class="harness-config-effort-head">
                  <span>{{ t('推理强度') }}</span>
                  <strong>{{ effortShownLabel }}</strong>
                </div>
                <input
                  class="harness-effort-range"
                  type="range"
                  min="0"
                  :max="Math.max(effortOptions.length - 1, 0)"
                  step="1"
                  :value="effortShown"
                  :disabled="busy || effortOptions.length < 2"
                  :aria-label="t('推理强度')"
                  :aria-valuetext="effortShownLabel"
                  @input="onEffortInput"
                  @change="commitEffort"
                />
                <!-- 档位圆点：pass 过的实心，当前档放大。滑条本身在深色主题下不明显，靠这行标刻度。 -->
                <div class="harness-effort-dots" aria-hidden="true">
                  <i v-for="(item, index) in effortOptions" :key="item" :class="{ passed: index <= effortShown, current: index === effortShown }"></i>
                </div>
              </div>
            </div>
          </div>
          <button v-if="busy" type="button" class="harness-stop" @click="stop"><CircleStop :size="15" />{{ t('停止') }}</button>
          <button v-else type="button" class="harness-send" :disabled="!draft.trim()" @click="send"><Send :size="15" />{{ t('发送') }}</button>
        </div>
      </footer>
    </template>
  </aside>
</template>
