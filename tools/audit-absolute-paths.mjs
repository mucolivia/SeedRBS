// 全量扫描「会进包」的文件里的硬编码绝对路径。
// 只读，不改任何东西。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = process.cwd()
const PATTERNS = [
  { name: '开发机数据根', re: /[A-Za-z]:[\\/]+deeplearning[\\/]+New project|D:\\deeplearning|D:\/deeplearning/ },
  { name: 'conda 解释器', re: /[A-Za-z]:[\\/]anaconda[\\/]/ },
  { name: 'E:/seeds 旧包', re: /[A-Za-z]:[\\/]seeds[\\/]/ },
  { name: '用户目录绝对路径', re: /C:[\\/]+Users[\\/]+Administrator/ },
  { name: 'oc19', re: /[A-Za-z]:[\\/]oc19/ },
  { name: '其它盘符绝对路径', re: /(?<![\w:/])[A-Za-z]:\\(?!deeplearning|anaconda|seeds|oc19|Users)/ },
]

const SKIP_DIRS = new Set(['node_modules', 'dist', 'release', 'backup', '.git', '__pycache__', '.oil-ui', 'output', 'runs', 'backups'])
const EXT = new Set(['.js', '.mjs', '.cjs', '.vue', '.py', '.ps1', '.cmd', '.bat', '.json', '.yml', '.yaml', '.md', '.txt', '.sh'])

// 文档里允许出现示例盘符路径（`C:\path\to\envs\yolo`、`D:\` 根目录），代码里不允许 ——
// 代码里出现任何写死的盘符都是移植隐患，文档里的则是「换成你自己的路径」的占位。
const isDoc = (file) => /\.(md|txt)$/i.test(file)
const DOC_EXEMPT = new Set(['其它盘符绝对路径'])

// 只扫「打包会带出去」的根：package.ps1 白名单 + 根目录文件
const PACKED_ROOTS = ['src', 'tools', 'seed_tools', 'harness', 'public', 'workspace', 'bin']

const targets = []
function walk(dir, depth = 0) {
  if (depth > 12) return
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) { walk(full, depth + 1); continue }
    const dot = entry.name.lastIndexOf('.')
    if (dot < 0 || !EXT.has(entry.name.slice(dot).toLowerCase())) continue
    targets.push(full)
  }
}
// 根目录：只取 .js（非测试）与 .py、几个配置文件
for (const entry of readdirSync(root, { withFileTypes: true })) {
  if (!entry.isFile()) continue
  if (/\.test\.js$/.test(entry.name)) continue
  if (/\.(js|mjs|py|ps1|cmd|json|yml|yaml|md)$/i.test(entry.name)) targets.push(join(root, entry.name))
}
for (const dir of PACKED_ROOTS) {
  try { if (statSync(join(root, dir)).isDirectory()) walk(join(root, dir)) } catch { /* 不存在 */ }
}

const byFile = new Map()
let total = 0
for (const file of targets) {
  let text
  try { text = readFileSync(file, 'utf8') } catch { continue }
  if (text.includes('\u0000')) continue // 二进制
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    for (const { name, re } of PATTERNS) {
      // 文档里的示例路径（`C:\path\to\envs\yolo`、`D:\` 根目录、`--source=D:\别的\数据根`）是占位，
      // 收件人本来就要把它们换成自己的路径，不是开发机痕迹。
      // 但对文档仍然禁掉「具体到这台机器」的那几类（deeplearning / anaconda / Users\Administrator ...）。
      if (isDoc(file) && DOC_EXEMPT.has(name)) continue
      if (!re.test(line)) continue
      total += 1
      const rel = relative(root, file).split('\\').join('/')
      if (!byFile.has(rel)) byFile.set(rel, [])
      byFile.get(rel).push({ line: i + 1, kind: name, text: line.trim().slice(0, 150) })
      break
    }
  }
}

const sorted = [...byFile.entries()].sort((a, b) => b[1].length - a[1].length)

// 历史运行回执（manifest / ledger / completed.json）里记的是**当时那台机器的真实路径**。
// 它们不会被 import、不会被 spawn，改了就失真，所以不计入「必须为 0」的判定，
// 但要单独列出来让人知道包里确实带着这些旧路径（出问题时容易被误认成现在的配置）。
const isHistoryRecord = (file) => /\.(json|jsonl)$/i.test(file) && /(manifest|ledger|completed|state|campaign|report|summary)/i.test(file)
const isToolItself = (file) => /tools\/(audit-absolute-paths|rewrite-python-paths|fix-new09080952-join|audit-python-exprs)\.mjs$/.test(file)

// 与 tools/package.ps1 的扫描保持同一套判定，否则两个工具会给出矛盾结论。
const COMMENT_LINE = /^(#|\/\/|\/\*|\*|REM\b|<!--)/
const isComment = (text) => COMMENT_LINE.test(String(text ?? '').trim())
const isProbeCandidate = (text) => /probe-candidate/.test(String(text ?? ''))

// Windows **系统标准路径**：任何 Windows 机器都一样，写死不算移植缺陷。
//   C:\Windows\...          系统目录（字体等）
//   C:\Program Files\...    程序安装目录（DeepSeek Harness 等）
//   %WINDIR% / %ProgramFiles% 环境变量形式
const SYSTEM_PATH = /["']?(?:[A-Za-z]:[\\/]+Windows|[A-Za-z]:[\\/]+Program Files(?: \(x86\))?|%(?:WINDIR|SystemRoot|ProgramFiles(?:\(x86\))?)%)/i
const isSystemPath = (text) => SYSTEM_PATH.test(String(text ?? ''))

const shouldIgnore = (hit) => isComment(hit.text) || isProbeCandidate(hit.text) || isSystemPath(hit.text)

// 分三档，与 package.ps1 一致：运行时代码 / 训练交付代码 / 开发工具。
const isRuntimeCode = (file) => /^src\//.test(file) || (/^[^/]+\.(js|py)$/.test(file) && !/\.test\.js$/.test(file))
const isTrainingCode = (file) => /^workspace\/final交付文件\/.*\.py$/.test(file) && !/\/runs\//.test(file)
const isDevTool = (file) => /^tools\//.test(file) || /^seed_tools\//.test(file) || /^harness\//.test(file)

const pick = (predicate) => sorted
  .filter(([file]) => !isHistoryRecord(file) && !isToolItself(file) && predicate(file))
  .map(([file, hits]) => [file, hits.filter((hit) => !shouldIgnore(hit))])
  .filter(([, hits]) => hits.length)

const runtimeHits = pick(isRuntimeCode)
const trainingHits = pick(isTrainingCode)
const toolHits = pick(isDevTool)
// 文档（.md / .txt）也要扫：示例配置、命令行里写死开发机路径，收件人照着敲一样会失败。
// 以前这里只列了代码后缀，于是 HARNESS_SETUP.md 里的 `D:/anaconda/...` 一路漏到了发布包。
const otherHits = pick((file) => !isRuntimeCode(file) && !isTrainingCode(file) && !isDevTool(file) && /\.(js|mjs|cjs|vue|py|ps1|cmd|sh|md|txt)$/i.test(file))

function report(title, list, fatal) {
  const mark = list.length === 0 ? '✅' : (fatal ? '❌' : 'ℹ')
  console.log(`\n${mark} ${title}：${list.length} 个文件`)
  for (const [file, hits] of list.slice(0, 20)) {
    console.log(`  ${String(hits.length).padStart(3)}  ${file}`)
    for (const hit of hits.slice(0, 2)) console.log(`        L${hit.line} ${hit.text}`)
  }
  return list.length
}

console.log('=== 硬编码开发机路径（与 package.ps1 同一套判定）===')
const fatalCount = report('运行时代码（收件人一用就炸）', runtimeHits, true)
  + report('训练交付代码（训练会跑）', trainingHits, true)
report('开发工具（仅本机调试，不影响收件人）', toolHits, false)
report('其它代码', otherHits, false)

const historyCount = sorted.filter(([file]) => isHistoryRecord(file)).length
const historyLines = sorted.filter(([file]) => isHistoryRecord(file)).reduce((sum, [, hits]) => sum + hits.length, 0)
console.log(`\n=== 历史运行回执（只读，不需要改）===${''}`)
console.log(`  ${historyCount} 个文件、${historyLines} 行。这些是当时的真实环境记录，改了就失真。`)

// 退出码：代码里还有硬编码就非 0，方便 CI / 打包脚本拦截
// 退出码：只有「运行时代码 / 训练交付代码」里有硬编码才算失败。
// 开发工具按开发机数据根工作，收件人不会执行，列出只是提示。
process.exitCode = fatalCount ? 1 : 0
