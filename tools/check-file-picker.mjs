// 真弹一次「打开文件」对话框（7 秒后自动杀掉），用来确认 PowerShell 脚本本身没语法错。
// 干净的「超时」说明对话框确实被画出来了；脚本报错的话会立刻 close 并带 stderr。
import { pickFileWithDialog } from '../folderPicker.js'

const started = Date.now()
try {
  const picked = await pickFileWithDialog({
    initial: process.env.YOLO_TRAIN_PYTHON ?? 'python.exe',
    filter: 'Python 解释器 (python.exe)|python.exe|所有文件 (*.*)|*.*',
    title: '选择 Python 解释器',
    timeoutMs: 7000,
  })
  console.log(`返回：${JSON.stringify(picked)}（${Date.now() - started}ms）`)
} catch (error) {
  console.log(`抛错：${error.message}（${Date.now() - started}ms）`)
}
