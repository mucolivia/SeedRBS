// 把交付代码里写死的 `D:\anaconda\envs\...\python.exe` / `labelme.exe` 改成运行时推导。
//
// 为什么必须修：这些常量会被拼进 subprocess 的 argv（或子进程环境），
// 换台机器那个盘符/环境名必然不存在，报错形如「FileNotFoundError: D:\anaconda\...」，
// 看起来像脚本坏了。上一轮只修了 `D:\deeplearning`，漏掉了 `D:\anaconda` 这一整类。
//
// 替换规则（保守，只动明确的形态，不动注释）：
//   PY = r"D:\anaconda\envs\<任意>\python.exe"       → PY = sys.executable
//   X = Path(r"D:\anaconda\envs\<任意>\python.exe")  → X = Path(sys.executable)
//   X = Path(r"D:\anaconda\envs\labelme\Scripts\labelme.exe")
//       → X = Path(shutil.which("labelme") or "labelme")
// 缺 shutil / sys 导入的会补上。
//
// 用法：
//   node tools/fix-anaconda-hardcode.mjs            # 预演
//   node tools/fix-anaconda-hardcode.mjs --apply    # 写盘
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const apply = process.argv.includes('--apply')
const codeRoot = 'workspace/final交付文件/BEST_ALGORITHM_CIL_B08_20261028/code'

// `NAME = r"D:\anaconda\...\python.exe"`（可带 Path(...) 包裹、单双引号）
const PY_ASSIGN = /^(\s*)([A-Za-z_]\w*)\s*=\s*(Path\()?r?["']D:[\\/]+anaconda[\\/][^"']*[\\/]python(?:w)?\.exe["']\)?(\s*(?:#.*)?)$/gm
// labelme 可执行文件
const LABELME_ASSIGN = /^(\s*)([A-Za-z_]\w*)\s*=\s*(Path\()?r?["']D:[\\/]+anaconda[\\/][^"']*labelme\.exe["']\)?(\s*(?:#.*)?)$/gm

const report = []
let files = 0
let sites = 0

function needsImport(text, name) {
  return !new RegExp(`^import ${name}\\b|^import .*\\b${name}\\b|^from ${name} import`, 'm').test(text)
}

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '__pycache__' || entry.name === 'runs') continue
      walk(full)
      continue
    }
    if (!entry.name.endsWith('.py') || entry.name === '_paths.py') continue
    const original = readFileSync(full, 'utf8')
    if (!original.includes('anaconda')) continue
    let count = 0
    let text = original
      .replace(PY_ASSIGN, (whole, indent, name, _p, tail) => {
        count += 1
        return `${indent}${name} = sys.executable${tail ?? ''}`
      })
      .replace(LABELME_ASSIGN, (whole, indent, name, _p, tail) => {
        count += 1
        return `${indent}${name} = Path(shutil.which("labelme") or "labelme")${tail ?? ''}`
      })
    if (!count) continue
    // 补导入：放在 `from __future__` 之后的第一段 import 里
    const needShutil = /shutil\.which\(/.test(text) && needsImport(text, 'shutil')
    const needSys = /sys\.executable/.test(text) && needsImport(text, 'sys')
    if (needShutil || needSys) {
      const lines = text.split('\n')
      const anchor = lines.findIndex((line) => /^import |^from .+ import /.test(line))
      const inserts = []
      if (needShutil) inserts.push('import shutil')
      if (needSys) inserts.push('import sys')
      if (anchor >= 0) lines.splice(anchor, 0, ...inserts)
      else {
        const futureAt = lines.findIndex((line) => line.startsWith('from __future__'))
        lines.splice(futureAt >= 0 ? futureAt + 1 : 0, 0, '', ...inserts)
      }
      text = lines.join('\n')
    }
    report.push({ file: full, count, added: [needShutil && 'shutil', needSys && 'sys'].filter(Boolean) })
    files += 1
    sites += count
    if (apply) writeFileSync(full, text, 'utf8')
  }
}
walk(codeRoot)

console.log(`${apply ? '[已写盘]' : '[预演]'} 改动 ${files} 个文件、${sites} 处`)
for (const item of report) {
  const added = item.added.length ? `  +import ${item.added.join(',')}` : ''
  console.log(`  ${item.file.split('\\').slice(-1)[0]}  (${item.count} 处)${added}`)
}
