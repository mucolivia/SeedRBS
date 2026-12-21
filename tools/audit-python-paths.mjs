// 一次性统计：B08 交付代码里「模块级硬编码绝对路径」的确切形态。
// 只读，不改文件。
import { readdirSync, readFileSync } from 'node:fs'
import { join, basename } from 'node:path'

const root = 'workspace/final交付文件/BEST_ALGORITHM_CIL_B08_20261028/code'
const shapes = new Map()
const files = new Map()

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) { walk(full); continue }
    if (!entry.name.endsWith('.py')) continue
    const lines = readFileSync(full, 'utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (!/[A-Za-z]:[\\/]+deeplearning/.test(line)) continue
      // 归类：赋值语句 vs 其它（拼接、注释、docstring）
      let shape = 'other'
      const assign = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(Path|str)?\(?\s*r?["']([A-Za-z]:)/.exec(line)
      if (assign) shape = `assign:${assign[1]}`
      else if (/^\s*[A-Za-z_][A-Za-z0-9_]*\s*=\s*/.test(line)) shape = 'assign-other'
      else if (/^\s*#/.test(line)) shape = 'comment'
      const key = `${shape}  ||  ${line.trim().slice(0, 100)}`
      shapes.set(key, (shapes.get(key) ?? 0) + 1)
      if (!files.has(full)) files.set(full, 0)
      files.set(full, files.get(full) + 1)
    }
  }
}
walk(root)

console.log(`涉及 ${files.size} 个文件\n`)
console.log('=== 形态统计 ===')
for (const [key, n] of [...shapes.entries()].sort((a, b) => b[1] - a[1])) console.log(`${String(n).padStart(4)}  ${key}`)
