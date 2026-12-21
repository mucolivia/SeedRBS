// 本机原生文件夹选择器（Windows）。
//
// 为什么需要它：轻标注用的是浏览器 `showDirectoryPicker()`，它给的是**文件句柄**，
// 浏览器出于隐私永远不会告诉页面绝对路径 —— 所以那个方案只能「读写文件」，
// 没法把路径交给要在服务端启动的进程。
//
// LabelMe 与「后处理（转换 / 归档）」必须拿到**真实绝对路径**（要 spawn python、
// 要按路径审计），因此它们需要的是「弹出 Windows 的选文件夹对话框，把路径带回来」。
// 之前它们用的是自己写的工作区浏览器（只能在工作区里点），用户的实际感受是
// 「只能选某个盘 / 某个工作区」。
//
// 实现方式：临时起一个 PowerShell（-STA，FolderBrowserDialog 要求 STA 线程），
// 选完把路径打到 stdout。**不落盘、不写注册表**，选完即退。

import { spawn } from 'node:child_process'

// 顶层窗口句柄不能直接拿到，用 TopMost 保证对话框不被浏览器盖住。
// 中文路径要能往返：PowerShell 的 stdout 默认走系统 OEM 代码页（简中是 936），
// Node 端按 utf8 解码就会变成乱码，所以脚本第一件事是把 OutputEncoding 钉成 UTF-8。
// 起始目录、标题、过滤器都通过环境变量传（而不是拼进脚本文本），中文与引号都不用转义。
const PRELUDE = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`

const FOLDER_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
${PRELUDE}
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '选择文件夹（LabelMe 源目录 / 转换目录 / 归档源目录）'
$dialog.ShowNewFolderButton = $true
$dialog.RootFolder = [System.Environment+SpecialFolder]::MyComputer
# 有初始目录就定位过去，省得每次从「此电脑」开始翻
if ($env:SEEDS_PICK_INITIAL -and (Test-Path -LiteralPath $env:SEEDS_PICK_INITIAL)) {
  try { $dialog.SelectedPath = $env:SEEDS_PICK_INITIAL } catch { }
}
$form = New-Object System.Windows.Forms.Form
$form.TopMost = $true
$form.WindowState = 'Minimized'
$form.ShowInTaskbar = $false
$result = $dialog.ShowDialog($form)
$form.Dispose()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.Write('PICKED:' + $dialog.SelectedPath)
} else {
  [Console]::Out.Write('CANCELLED')
}
`.trim()

// 选「文件」的脚本。Python 解释器就要这一种：要在任意盘里挑一个 python.exe，
// 选文件夹的对话框只能给目录，还得再猜目录里哪个 exe 才是解释器。
const FILE_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
${PRELUDE}
$dialog = New-Object System.Windows.Forms.OpenFileDialog
$dialog.Title = $env:SEEDS_PICK_TITLE
$dialog.Filter = $env:SEEDS_PICK_FILTER
$dialog.CheckFileExists = $true
$dialog.RootFolder = [System.Environment+SpecialFolder]::MyComputer
# InitialDirectory 必须是**目录**；传进来的可能是一个文件的完整路径
if ($env:SEEDS_PICK_INITIAL) {
  $start = $env:SEEDS_PICK_INITIAL
  if (Test-Path -LiteralPath $start -PathType Leaf) { $start = Split-Path -Parent $start }
  if ($start -and (Test-Path -LiteralPath $start)) {
    try { $dialog.InitialDirectory = $start } catch { }
  }
}
$form = New-Object System.Windows.Forms.Form
$form.TopMost = $true
$form.WindowState = 'Minimized'
$form.ShowInTaskbar = $false
$result = $dialog.ShowDialog($form)
$form.Dispose()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.Write('PICKED:' + $dialog.FileName)
} else {
  [Console]::Out.Write('CANCELLED')
}
`.trim()

/**
 * 起一个 PowerShell 弹对话框，把 stdout 里 PICKED: 后面的内容带回来。
 * 目录对话框与文件对话框共用这一段：两边各写一遍必然有一边忘了修。
 *
 * @param {string} script 完整的 PowerShell 脚本
 * @param {Record<string, string>} env 额外环境变量
 * @param {object} options
 * @param {string} options.label 文案里用的名词（「目录」/「文件」）
 */
function runDialog(script, env, { label, timeoutMs, spawn: start, platform }) {
  // 只有 Windows 有这套；别的平台直接报清楚，不要静默失败
  if (platform !== 'win32') {
    return Promise.reject(new Error(`本机原生${label}选择器目前只支持 Windows；请手填路径`))
  }
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const args = ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded]
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    const child = start('powershell.exe', args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* 已退出 */ }
      // 文案用真实超时值，不写死「5 分钟」—— 别处传更短的超时会自相矛盾
      rejectPromise(new Error(`等待选择${label}超时（${Math.max(1, Math.round(timeoutMs / 60000))} 分钟）。也可以直接手填路径。`))
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-2000) })
    child.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectPromise(new Error(`无法启动${label}选择器：${error.message}`))
    })
    child.once('close', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const text = stdout.trim()
      if (text.startsWith('PICKED:')) {
        // 末尾可能有 \r\n；只取 PICKED: 之后的部分并去掉换行
        const value = text.slice('PICKED:'.length).replace(/[\r\n]+$/, '').trim()
        return resolvePromise(value || null)
      }
      if (text.includes('CANCELLED')) return resolvePromise(null)
      rejectPromise(new Error(`${label}选择器没有返回结果${stderr ? `：${stderr.trim()}` : ''}`))
    })
  })
}

/**
 * 弹一个原生「选择文件夹」对话框，返回绝对路径；用户取消返回 null。
 *
 * @param {object} options
 * @param {string} [options.initial] 打开时的起始目录（不存在就退回「此电脑」）
 * @param {number} [options.timeoutMs] 超时（默认 5 分钟；用户可能真的在慢慢翻）
 * @param {(cmd: string, args: string[], opts: object) => import('node:child_process').ChildProcess} [options.spawn]
 * @returns {Promise<string|null>}
 */
export function pickFolderWithDialog({ initial = '', timeoutMs = 5 * 60 * 1000, spawn: start = spawn, platform = process.platform } = {}) {
  return runDialog(FOLDER_SCRIPT, { SEEDS_PICK_INITIAL: String(initial ?? '') }, {
    label: '目录', timeoutMs, spawn: start, platform,
  })
}

/**
 * 弹一个原生「打开文件」对话框，返回绝对路径；用户取消返回 null。
 *
 * @param {object} options
 * @param {string} [options.initial] 起始位置（整个文件路径或目录都行；只取它的父目录）
 * @param {string} [options.filter] Windows 过滤器语法，如 `Python 解释器 (python.exe)|python.exe|所有文件 (*.*)|*.*`
 * @param {string} [options.title] 对话框标题
 * @param {number} [options.timeoutMs] 超时
 * @returns {Promise<string|null>}
 */
export function pickFileWithDialog({
  initial = '',
  filter = '所有文件 (*.*)|*.*',
  title = '选择文件',
  timeoutMs = 5 * 60 * 1000,
  spawn: start = spawn,
  platform = process.platform,
} = {}) {
  return runDialog(FILE_SCRIPT, {
    SEEDS_PICK_INITIAL: String(initial ?? ''),
    // 过滤器里的 | 是 Windows 的分隔符，原样传；因为走环境变量，不需要转义
    SEEDS_PICK_FILTER: String(filter ?? ''),
    SEEDS_PICK_TITLE: String(title ?? '选择文件'),
  }, { label: '文件', timeoutMs, spawn: start, platform })
}
