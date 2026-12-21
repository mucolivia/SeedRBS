// 把 B08 交付代码里写死的开发机绝对路径改成从 _paths.py 推导。
//
// 只处理**完整的 Path(...) 表达式**（含跨行），逐个映射到 _paths 里的符号，
// 并在第一次使用前插入一小段自包含的路径引导。
//
// 用法：
//   node tools/rewrite-python-paths.mjs            # 预演，只报改哪些
//   node tools/rewrite-python-paths.mjs --apply    # 真正写盘
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const apply = process.argv.includes('--apply')
const root = 'workspace/final交付文件/BEST_ALGORITHM_CIL_B08_20261028/code'

// 旧表达式（内部字符串归一化后） → 新表达式
const MAPPING = new Map([
  ['r"<DEV>"', '_paths.PROJECT'],
  ['r"<DEV>" r"\\new09080952\\过程结果\\CIL_20260910"', '_paths.CIL_20260910'],
  ['r"<DEV>\\new09080952\\过程结果\\CIL_20260910"', '_paths.CIL_20260910'],
  ['r"<DEV>\\new09080952\\过程结果\\CIL_20260910\\h_series"', '_paths.H_SERIES'],
  ['r"<DEV>\\new09080952\\过程结果\\CIL_20260910\\h_series\\runs\\cnn_poincare_20261019"', '_paths.H_SERIES / "runs" / "cnn_poincare_20261019"'],
  ['r"<DEV>\\new09080952"', '_paths.DATA_ROOT'],
  ['r"<DEV>" r"\\experiment_versions\\GL_MOTHER_V1_20260830\\scripts\\b3_2to1_runtime"', '_paths.RUNTIME_ROOT'],
  ['r"<DEV>\\experiment_versions" r"\\GL_MOTHER_V1_20260830\\scripts\\b3_2to1_runtime"', '_paths.RUNTIME_ROOT'],
  ['r"<DEV>" r"\\experiment_versions\\GL_MOTHER_V1_20260830\\scripts\\b3_2to1_runtime\\oat_stage_runner_v1.py"', '_paths.RUNTIME_ROOT / "oat_stage_runner_v1.py"'],
  ['r"<DEV>\\runs" r"\\NC4_HEADTRAIN_40EP_SINGLE_SEED_20260908\\B20\\GAP_ADAPTIVE_DKD\\HG" r"\\seed_202608281\\weights\\best.pt"',
    '_paths.PROJECT / "runs" / "NC4_HEADTRAIN_40EP_SINGLE_SEED_20260908" / "B20" / "GAP_ADAPTIVE_DKD" / "HG" / "seed_202608281" / "weights" / "best.pt"'],
  ['r"<DEV>\\runs" r"\\NC4_HEADTRAIN_40EP_SINGLE_SEED_20260908\\B20\\GAP_ADAPTIVE_DKD\\HG" r"\\seed_202608281\\oat_state.pt"',
    '_paths.PROJECT / "runs" / "NC4_HEADTRAIN_40EP_SINGLE_SEED_20260908" / "B20" / "GAP_ADAPTIVE_DKD" / "HG" / "seed_202608281" / "oat_state.pt"'],
  ['r"<DEV>" r"\\runs\\B1_NC4_DATA_20260907_7to3_RETEST50"', '_paths.PROJECT / "runs" / "B1_NC4_DATA_20260907_7to3_RETEST50"'],
])
const DEV = String.raw`D:\deeplearning\New project\share_paper_handoff_full_20260827`
const normalize = (inner) => inner.replace(/\s+/g, ' ').trim().replaceAll(DEV, '<DEV>')

const BOOTSTRAP = `# ── 路径引导（rewrite-python-paths 自动插入，勿手改）────────────────────────
# 以前这里写死开发机盘符（D: 下的 deeplearning 目录树），换台机器必然指不到。
# 现在从本文件位置往上找带 _paths.py 的目录（= code/），由它推出 workspace / 数据根。
import sys as _sys
from pathlib import Path as _Path
_seed_code_dir = next(
    (_p for _p in [_Path(__file__).resolve().parent, *_Path(__file__).resolve().parent.parents]
     if (_p / "_paths.py").is_file()),
    None,
)
if _seed_code_dir is not None and str(_seed_code_dir) not in _sys.path:
    _sys.path.insert(0, str(_seed_code_dir))
import _paths  # noqa: E402
`

const PATH_CALL = /Path\(\s*((?:r?"[^"]*"\s*)+)\)/g
const report = []
let changedFiles = 0
let changedExprs = 0

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) { walk(full); continue }
    if (!entry.name.endsWith('.py')) continue
    if (entry.name === '_paths.py') continue
    const original = readFileSync(full, 'utf8')
    if (!original.includes('deeplearning')) continue
    let count = 0
    let text = original.replace(PATH_CALL, (whole, inner) => {
      const key = normalize(inner)
      const replacement = MAPPING.get(key)
      if (!replacement) return whole
      count += 1
      return replacement
    })
    if (count === 0) continue
    // 第一次出现 _paths. 的行之前插入引导
    if (!text.includes('import _paths')) {
      const index = text.indexOf('_paths.')
      const lineStart = text.lastIndexOf('\n', index) + 1
      // 往上回溯到语句首（该行就是赋值语句的第一行，通常已经够）
      text = `${text.slice(0, lineStart)}${BOOTSTRAP}${text.slice(lineStart)}`
    }
    // 残留的开发机路径：只报告，不猜
    const leftovers = text.split(/\r?\n/).map((line, i) => ({ line: i + 1, text: line.trim() })).filter((row) => row.text.includes('deeplearning'))
    report.push({ file: full, count, leftovers })
    changedFiles += 1
    changedExprs += count
    if (apply) writeFileSync(full, text, 'utf8')
  }
}
walk(root)

console.log(`${apply ? '[已写盘]' : '[预演]'} 改动 ${changedFiles} 个文件，替换 ${changedExprs} 处表达式\n`)
const withLeft = report.filter((item) => item.leftovers.length)
console.log(`仍有开发机路径残留的文件：${withLeft.length}`)
for (const item of withLeft.slice(0, 25)) {
  console.log(`\n  ${item.file.split('\\').slice(-1)[0]}（替换 ${item.count} 处，残留 ${item.leftovers.length} 行）`)
  for (const left of item.leftovers.slice(0, 3)) console.log(`     L${left.line}  ${left.text.slice(0, 120)}`)
}
