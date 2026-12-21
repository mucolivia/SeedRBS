// 一次性验证：原生目录选择器的**解析链路**（不真弹窗）。
// 真弹窗需要人工点击，不能放进自动化测试；这里只喂假的 spawn，
// 确认 PICKED: / CANCELLED / 无输出三种情况都被正确处理。
import { EventEmitter } from 'node:events'
import { pickFolderWithDialog } from '../folderPicker.js'

const fake = (output, { code = 0, delay = 5 } = {}) => () => {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => {}
  setTimeout(() => {
    if (output) child.stdout.emit('data', Buffer.from(output, 'utf8'))
    child.emit('close', code)
  }, delay)
  return child
}

const lines = []
const picked = await pickFolderWithDialog({ spawn: fake('PICKED:D:\\照片\\待标注\r\n') })
lines.push(`选中：${JSON.stringify(picked)}`)

const cancelled = await pickFolderWithDialog({ spawn: fake('CANCELLED') })
lines.push(`取消：${JSON.stringify(cancelled)}`)

try {
  await pickFolderWithDialog({ spawn: fake('') })
  lines.push('空输出：没抛错（不符合预期）')
} catch (error) {
  lines.push(`空输出：抛错 → ${error.message}`)
}

try {
  await pickFolderWithDialog({ spawn: fake('anything'), platform: 'linux' })
  lines.push('非 Windows：没抛错（不符合预期）')
} catch (error) {
  lines.push(`非 Windows：抛错 → ${error.message}`)
}

console.log(lines.join('\n'))
