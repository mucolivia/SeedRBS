// 「选一个本机文件夹」—— 弹 Windows 自己的选择对话框，拿回真实绝对路径。
//
// 为什么不直接用浏览器的 `showDirectoryPicker()`：那个给的是文件句柄，
// 页面永远拿不到绝对路径。轻标注只要读写文件，够用；但 LabelMe 要起 python 进程、
// 转换/归档要按路径审计，都必须有绝对路径。
//
// 为什么不让用户在弹窗里点两次：选目录本来就该是一步操作，
// 之前的「工作区浏览器」只能一层层点，而且一出工作区就用不了。

/**
 * @param {string} [initial] 起始目录（不存在就退回「此电脑」）
 * @returns {Promise<string|null>} 选中的绝对路径；取消返回 null
 */
export async function pickNativeFolder(initial = '') {
  const response = await fetch('/api/pick-folder', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ initial }),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error ?? `选择目录失败：HTTP ${response.status}`)
  return payload.path ?? null
}

/**
 * 弹本机「打开文件」对话框挑一个文件（如 python 解释器）。
 *
 * 为什么不能复用 pickNativeFolder：选文件夹的对话框只能给目录，拿不到 python.exe；
 * 而以前那个自研的工作区浏览器从 D:/anaconda/envs 起、点到盘符就上不去，
 * 用户的实际感受就是「只能选 D 盘」。
 *
 * @param {object} [options]
 * @param {string} [options.initial] 起始位置（文件路径或目录都行）
 * @param {string} [options.filter] Windows 过滤器，如 `Python 解释器 (python.exe)|python.exe|所有文件 (*.*)|*.*`
 * @param {string} [options.title] 对话框标题
 * @returns {Promise<string|null>} 选中的绝对路径；取消返回 null
 */
export async function pickNativeFile({ initial = '', filter = '', title = '' } = {}) {
  const response = await fetch('/api/pick-file', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ initial, filter, title }),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error ?? `选择文件失败：HTTP ${response.status}`)
  return payload.path ?? null
}

/**
 * 把绝对路径转成「工作区内就用相对路径、工作区外用绝对路径」的形式。
 * 与后端 displayPath / rel() 的口径一致 —— 这样工作区内的既有行为完全不变。
 *
 * @param {string} absolute 选中的绝对路径
 * @param {string} workspaceRoot 工作区绝对路径
 */
export function pathForServer(absolute, workspaceRoot) {
  if (!absolute) return ''
  const normalized = String(absolute).replaceAll('\\', '/')
  const root = String(workspaceRoot ?? '').replaceAll('\\', '/').replace(/\/+$/, '')
  if (!root) return normalized
  const lower = normalized.toLowerCase()
  const lowerRoot = root.toLowerCase()
  if (lower === lowerRoot) return '.'
  if (lower.startsWith(`${lowerRoot}/`)) return normalized.slice(root.length + 1)
  return normalized
}
