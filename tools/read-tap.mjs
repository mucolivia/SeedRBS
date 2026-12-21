// 读 TAP 输出里的用例结果（PowerShell 控制台会把中文转码，用文件更可靠）。
import { readFileSync } from 'node:fs'

const file = process.argv[2] ?? 'D:/tmp/sv2.txt'
const lines = readFileSync(file, 'utf8').split(/\r?\n/)
for (const line of lines) {
  if (/^(not ok|ok) /.test(line)) console.log(line)
  if (/^# (tests|pass|fail)/.test(line)) console.log(line)
}
