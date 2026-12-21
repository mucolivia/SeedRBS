// 首启隔离：每个发布包带一个独有的 installId，浏览器里的旧状态不许跨包继承。
//
// 为什么需要这个模块
// ------------------
// 分发包与开发机用的是**同一个源**（`http://127.0.0.1:5178`）。浏览器的
// localStorage / sessionStorage 按源隔离，所以「同一个人在同一台机器、同一个浏览器」
// 打开新包时，上一份包（或开发时的自己）留下的这些东西会被**原封不动接管**：
//
//   · 助手面板的全部对话与草稿（提问、回答、工具调用记录）
//   · 填过并「记住」的 DeepSeek API Key
//   · 权限模式 `danger-full-access` —— 这条尤其不能继承，等于把开发机的宽松授权
//     悄悄带进别人的环境
//
// 打包脚本给每份包生成新的 `installId`（见 tools/package.ps1）。这里把它和
// 浏览器里记下的那个比对：**不一致就清空**，然后记下新的。于是：
//
//   · 收到新包 → installId 变了 → 对话、Key、权限模式全部归零
//   · 同一个包再次打开 → installId 没变 → 用户自己产生的记录照常保留
//   · 开发机（没有 config.json / installId 为空）→ 什么都不做，不误删自己的记录
//
// 清掉的键在下面三张表里列全，不靠「前缀匹配」—— 前缀匹配会连带干掉
// 面板宽度、是否展开这类纯外观偏好，用户会以为界面坏了。

const MARKER_KEY = 'seeds.install.id'

/** 跨包一律清空：对话、草稿、凭证、权限模式。**不含**纯外观偏好。 */
export const INSTALL_SCOPED_KEYS = [
  // 对话与草稿
  'seeds.harness.conversations.v2',
  'seeds.harness.session.v2',
  'seeds.harness.drafts.v2',
  // 旧版键（`.v2` 之前）—— 一并清，避免「清了新版却漏了旧版」
  'seeds.harness.conversations',
  'seeds.harness.session',
  'seeds.harness.drafts',
  // 凭证
  'seeds.harness.key',
  'seeds.harness.remember',
  // 设置里含 provider/model/reasoningEffort，属于「上一个人填过的」
  'seeds.harness.settings',
  // 权限模式：`danger-full-access` 绝不能继承
  'seeds.harness.mode',
]

/** 只存在 sessionStorage 里的凭证（未勾「记住」时的落点）。 */
export const INSTALL_SCOPED_SESSION_KEYS = [
  'seeds.harness.key.session',
]

/**
 * 判断某个 installId 是否代表「一份新安装」。
 *
 * 空 installId 一律返回 false：开发机没有 config.json，或用户自己在跑源码，
 * 这时**不能**清 —— 那会把开发者本人正在用的对话删掉。
 */
export function isNewInstall(incoming, stored) {
  const value = typeof incoming === 'string' ? incoming.trim() : ''
  if (!value) return false
  return value !== (typeof stored === 'string' ? stored.trim() : '')
}

/** 清空跨包状态。存储被禁用（隐私模式）时静默跳过，不抛。 */
export function purgeInstallScopedState(storage = globalThis.localStorage, session = globalThis.sessionStorage) {
  const removed = []
  for (const key of INSTALL_SCOPED_KEYS) {
    try {
      storage?.removeItem(key)
      removed.push(key)
    } catch { /* 隐私模式忽略 */ }
  }
  for (const key of INSTALL_SCOPED_SESSION_KEYS) {
    try {
      session?.removeItem(key)
      removed.push(key)
    } catch { /* 隐私模式忽略 */ }
  }
  return removed
}

/**
 * 首启闸门：比对 installId，需要时清空并记下新值。
 *
 * 返回 `{ purged, installId }` —— `purged=true` 表示这次真的清过东西，
 * 调用方可以据此提示「已重置，请填你自己的 API Key」。
 * 任何一步失败都不抛：清理失败不该让整个页面打不开。
 */
export async function runInstallGate({ fetchImpl = globalThis.fetch, storage = globalThis.localStorage, session = globalThis.sessionStorage } = {}) {
  let installId = ''
  try {
    const response = await fetchImpl('/api/app-install')
    if (response?.ok) installId = String((await response.json())?.installId ?? '')
  } catch { /* 接口拿不到就当开发机，不清 */ }

  let stored = ''
  try { stored = storage?.getItem(MARKER_KEY) ?? '' } catch { stored = '' }

  if (!isNewInstall(installId, stored)) return { purged: false, installId }

  const removed = purgeInstallScopedState(storage, session)
  try { storage?.setItem(MARKER_KEY, installId) } catch { /* 存不了就下次再清 */ }
  return { purged: removed.length > 0, installId, removed }
}
