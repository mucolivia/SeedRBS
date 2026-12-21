// 统计 B08 代码里**完整的多行表达式**（Path(...) 可能跨两行），只报告不改。
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = 'workspace/final交付文件/BEST_ALGORITHM_CIL_B08_20261028/code'
const DEV = String.raw`D:\deeplearning\New project\share_paper_handoff_full_20260827`
const found = new Map()

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) { walk(full); continue }
    if (!entry.name.endsWith('.py')) continue
    const text = readFileSync(full, 'utf8')
    // 跨行捕获：Path( 之后到配对右括号
    const re = /Path\(\s*((?:r?"[^"]*"\s*)+)\)/g
    let m
    while ((m = re.exec(text)) !== null) {
      const inner = m[1]
      if (!inner.includes('deeplearning')) continue
      const normalized = inner.replace(/\s+/g, ' ').trim()
      if (!found.has(normalized)) found.set(normalized, [])
      found.get(normalized).push(full.replace(root + '/', '').split('\\').pop())
    }
  }
}
walk(root)

console.log(`不同表达式 ${found.size} 种：\n`)
for (const [expr, files] of [...found.entries()].sort((a, b) => b[1].length - a[1].length)) {
  console.log(`${String(files.length).padStart(3)}×  ${expr.replaceAll(DEV, '<DEV>')}`)
}
