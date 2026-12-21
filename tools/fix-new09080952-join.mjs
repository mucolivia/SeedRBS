// 修上一轮路径改写留下的系统性 bug：`ROOT / "new09080952" / ...` 这类拼接。
//
// 背景：
//   改写前 ROOT = Path(r"D:\deeplearning\...\share_paper_handoff_full_20260827")，
//   所以 ROOT / "new09080952" / "过程结果" / ... 指向开发机数据根下的子目录。
//   改写后 ROOT 被替换成 `_paths.PROJECT`（= 包根 Seeds_app），
//   于是这些拼接全部指向 Seeds_app/new09080952/... —— **这个目录不存在**。
//
// 正确映射（见 code/_paths.py）：
//   旧 <DEV> / "new09080952" / X  →  _paths.DATA_ROOT / X
//   其中 _paths.DATA_ROOT == _paths.WORKSPACE（包内 workspace/）
//
// 所以只需把所有 `<任意名字> / "new09080952"` 换成 `_paths.DATA_ROOT`：
//   ROOT / "new09080952" / "data"                        → _paths.DATA_ROOT / "data"
//   ROOT / "new09080952" / "过程结果" / "CIL_20260910"    → _paths.DATA_ROOT / "过程结果" / "CIL_20260910"
//   _WORKSPACE.parent / "new09080952" / ...              → _paths.DATA_ROOT / ...
//
// 用法：
//   node tools/fix-new09080952-join.mjs            # 预演
//   node tools/fix-new09080952-join.mjs --apply    # 写盘
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const apply = process.argv.includes('--apply')
const codeRoot = 'workspace/final交付文件/BEST_ALGORITHM_CIL_B08_20261028/code'

// `<ident> / "new09080952"`，ident 允许 .parent 链与下划线
const JOIN_PATTERN = /\b([A-Za-z_][\w.]*(?:\.parent)*)\s*\/\s*"new09080952"/g

// **不能盲目替换的文件**：它们的 `X / "new09080952"` 是「开发机旧布局的兜底候选」，
// 外面套着 `is_dir()` 判断，路径不存在只是被跳过，不是 bug。
// 典型：`_WORKSPACE.parent / "new09080952" / ...` —— _WORKSPACE 由本文件位置推导，
// 在自包含包里 _WORKSPACE = workspace，parent = 包根，这个候选自然不存在 → 跳过。
const SKIP_FILES = new Set([
  'checkpoint_adapter_audit.py',
])

// 这几个文件的 `CIL = Path(__file__).resolve().parent; ROOT = CIL.parents[2]`
// 推导出来的是 `final交付文件`，不是数据根 —— 它们假设文件在
// `<DEV>/new09080952/过程结果/CIL_20260910` 下，实际在 `code/cil_shared`。
// 这类必须连同 CIL/ROOT 一起改，不能只换拼接。
const NEEDS_CIL_REWRITE = new Set([
  'run_whole_quota_multiseed.py',
  'run_domain_pir_intervention.py',
  'package_b21_c4.py',
])

const report = []
let changedFiles = 0
let changedSites = 0
const missingBootstrap = []

function hasPathsImport(text) {
  return /^import _paths\b/m.test(text)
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
    if (SKIP_FILES.has(entry.name)) continue
    const original = readFileSync(full, 'utf8')
    if (!original.includes('new09080952')) continue
    let count = 0
    let text = original.replace(JOIN_PATTERN, () => {
      count += 1
      return '_paths.DATA_ROOT'
    })
    if (!count) continue
    const needsBootstrap = !hasPathsImport(text)
    report.push({ file: full, count, needsBootstrap, needsCil: NEEDS_CIL_REWRITE.has(entry.name) })
    changedFiles += 1
    changedSites += count
    if (needsBootstrap) missingBootstrap.push(full)
    if (apply) writeFileSync(full, text, 'utf8')
  }
}
walk(codeRoot)

console.log(`${apply ? '[已写盘]' : '[预演]'} 改动 ${changedFiles} 个文件，替换 ${changedSites} 处拼接`)
if (missingBootstrap.length) {
  console.log(`\n⚠ 其中 ${missingBootstrap.length} 个文件没有 import _paths，必须补引导块：`)
  for (const file of missingBootstrap.slice(0, 15)) console.log('   ' + file.split('\\').slice(-1)[0])
  if (missingBootstrap.length > 15) console.log(`   …另 ${missingBootstrap.length - 15} 个`)
}
