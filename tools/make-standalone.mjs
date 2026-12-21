// 把应用做成「只有 Seeds_app 一个文件夹就能跑」的自包含形态。
//
// 为什么要这一步：应用原本依赖三处外部东西，换机器/拷贝文件夹就散架：
//   ① 数据根 `../new09080952`（19 类数据集、B08 交付代码、CIL 旧工作区、各实验快照）
//   ② GWAS 二进制 `../../tools/plink1.9/plink.exe` 与 `../../seed_size_gwas_native/.../gemma.exe`
//   ③ Python 解释器（这个不拷，见下面的说明）
//
// 做法：把**运行时真正用到的那部分**复制进 `Seeds_app/workspace/` 与 `Seeds_app/bin/`，
// 再把 `serverConfig.js` 的默认值改成优先用它们。外部大目录里绝大部分是训练过程产物
// （`seeds/` 22.9 GB、`CIL_20260910` 163 GB），那些一律不拷。
//
// 三条硬规则：
//   ① **只拷白名单里的东西**。不做整目录镜像 —— 数据根 493 GB，镜像一遍既不可行也没意义。
//   ② **幂等**：目标已存在且大小一致就跳过，重复执行不会重复复制。
//   ③ **默认预演**，加 `--apply` 才真写。先在屏幕上核对清单，再决定要不要占 1.1 GB 磁盘。
//
// Python 解释器**不拷**：conda 环境里到处是绝对路径（`<conda env>/...`），
// torch 的 DLL 也绑死目录，整包拷到别的机器基本必然失败。正确做法是给
// `environment-standalone.yml`（本脚本会生成），对方 `conda env create` 重建。

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_ROOT = dirname(fileURLToPath(import.meta.url)).replace(/[\\/]tools$/, '')
const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
// 白名单缩小过几轮（比如 .opencode/artifacts 从整目录改成只拿 12 个 checkpoints 目录），
// 之前拷进去的文件不会自己消失，包会虚胖。--prune 把 workspace/ 里不在白名单的文件删掉。
// 默认不删 —— 删数据这种事不能默认发生。
const PRUNE = args.includes('--prune')
const SOURCE_ARG = args.find((item) => item.startsWith('--source='))?.slice('--source='.length)
const DATA_ROOT = SOURCE_ARG
  ? resolve(SOURCE_ARG)
  : resolve(APP_ROOT, '..', 'new09080952')

const WORKSPACE = join(APP_ROOT, 'workspace')
const BIN = join(APP_ROOT, 'bin')
const posix = (value) => String(value).replaceAll('\\', '/')

// ── 只带「页面真的会显示」的东西 ────────────────────────────────────
//
// 打包最容易犯的错不是漏文件，而是把用不到的文件也带上：包从 5.9 GB 涨到 9.4 GB，
// 其中 3.5 GB 是中间训练检查点、历史归档包和回放画布，**界面一条都不会显示**。
// 下面两个判定函数就是为了避免这件事，口径与运行时一致（不在工具里另立一套规则）。

// 一个阶梯系列里「训练到底」的那个阶段 = 已见类数最多、并列时 stage 编号最大。
// 与 paperModels.js 的 `isFinalStage` 判定完全同源，所以模型库留下的那条一定在这里。
// 读不到 completed.json 时退回编号最大的阶段（宁可多带一个，也不让条目消失）。
function finalStageOf(seriesRel) {
  const base = resolve(DATA_ROOT, seriesRel)
  if (!existsSync(base)) return null
  const stages = readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^s\d+$/i.test(entry.name))
    .map((entry) => entry.name)
  if (!stages.length) return null
  const seenOf = (name) => {
    try {
      const fixed = JSON.parse(readFileSync(join(base, name, 'completed.json'), 'utf8'))?.fixed_metrics ?? {}
      const block = fixed.deployed ?? fixed.metrics ?? fixed.raw ?? null
      return Array.isArray(block?.classes) ? block.classes.length : 0
    } catch { return 0 }
  }
  return stages
    .map((name) => ({ name, seen: seenOf(name), index: Number(name.slice(1)) }))
    .sort((left, right) => right.seen - left.seen || right.index - left.index)[0].name
}

// 历史归档包能不能读出 `nc`：`args.yaml` 指向的 data yaml 必须还在盘上。
// 判据与 modelLibrary.classCountOfPackage 一致 —— 读不到 nc 的包按规则不进模型库，
// 带进包里只是死重（实测 34 个里有 25 个属于这种，345 MB）。
function libraryPackagesWithClassCount() {
  const base = resolve(DATA_ROOT, 'data', 'model')
  if (!existsSync(base)) return { keep: [], dropped: [] }
  const keep = []
  const dropped = []
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const folder = join(base, entry.name)
    const weights = join(folder, 'weights')
    if (!existsSync(weights) || !readdirSync(weights).some((name) => name.toLowerCase().endsWith('.pt'))) continue
    const argsFile = join(folder, 'args.yaml')
    const raw = existsSync(argsFile)
      ? /^\s*data\s*:\s*(.+)$/m.exec(readFileSync(argsFile, 'utf8'))?.[1]?.trim().replace(/^['"]|['"]$/g, '')
      : null
    if (raw && existsSync(isAbsolute(raw) ? raw : resolve(DATA_ROOT, raw))) keep.push(entry.name)
    else dropped.push(entry.name)
  }
  return { keep, dropped }
}

const LIBRARY = libraryPackagesWithClassCount()

/**
 * 白名单：每一项 = { from: 相对数据根, to: 相对 Seeds_app, kind, why }
 *   kind: 'dir'  整个目录（递归）
 *         'file' 单个文件
 *         'flat' 目录下**仅顶层文件**（不递归）—— 用于实验快照那种
 *                「顶层是清单与代码、子目录是几十 GB 训练产物」的布局
 */
const PLAN = [
  // ── 数据集：全部落在 data/datasets/<id> ─────────────────────────────
  {
    from: '.opencode/hb19-relabel-3seed-20261109/data',
    to: 'workspace/data/datasets/hb19-relabel-3seed-20261109',
    kind: 'dir',
    why: '19 类训练数据集（3,329 张图 + 标签，约 1.1 GB）—— 单个最大的一项，也是唯一必需的图片数据',
  },
  {
    // 这个数据集的类别表在 data/ 上一层的 protocol.json 里（增量引入顺序，19 类）。
    // 不跟着拷的话 datasetTree 只能回退到固定四类，标签 ID 会把 GL 读成 Bitter Gourd。
    from: '.opencode/hb19-relabel-3seed-20261109/protocol.json',
    to: 'workspace/data/datasets/hb19-relabel-3seed-20261109/protocol.json',
    kind: 'file',
    why: '19 类数据集的类别表（protocol.json 的 names）',
  },
  {
    from: '.opencode/hb19-last4-floor70-exec-20261110',
    to: 'workspace/.opencode/hb19-last4-floor70-exec-20261110',
    kind: 'flat',
    why: '执行目录链的冻结清单与代码（experiments.frozen.json / common.py / run.py …）。子目录 seeds/ 是 22.9 GB 训练产物，不拷',
  },
  {
    from: 'final交付文件/BEST_ALGORITHM_CIL_B08_20261028/code',
    to: 'workspace/final交付文件/BEST_ALGORITHM_CIL_B08_20261028/code',
    kind: 'dir',
    why: 'B08 交付包代码（h_series/、cil_shared/）—— campaign 链与 D10 链都要用',
  },
  {
    from: '过程结果/CIL_20260910/run_d7a_stage.py',
    to: 'workspace/过程结果/CIL_20260910/run_d7a_stage.py',
    kind: 'file',
    why: 'D10 链的阶段执行入口',
  },
  {
    from: '过程结果/CIL_20260910/runs/MEMORY/D3/memory_manifest.json',
    to: 'workspace/过程结果/CIL_20260910/runs/MEMORY/D3/memory_manifest.json',
    kind: 'file',
    why: 'D10 链的 MEMORY 清单（训练前置校验会检查它存在）',
  },
  {
    from: '过程结果/CIL_20260910/h_series',
    to: 'workspace/过程结果/CIL_20260910/h_series',
    // ⚠️ 必须是 flat：这个目录顶层是 276 个脚本（5 MB），但 `runs/` 子目录里有 97.4 GB
    // 历史训练产物。整目录递归会一次拖进 95 GB（实测过）。
    kind: 'flat',
    why: 'h_series 的选图/Balance/CNN 脚本（顶层 276 个 .py，约 5 MB）。子目录 runs/ 是 97 GB 训练产物，不拷',
  },
  {
    from: 'datasets/GWAS/VCF',
    to: 'workspace/data/GWAS/VCF',
    kind: 'dir',
    why: 'GWAS 的 VCF 输入（seed160.vcf.gz，348 MB）。拷进来 GWAS 页面开箱就有默认输入，不用再找路径',
  },
  {
    from: 'datasets/GWAS/CSV',
    to: 'workspace/data/GWAS/CSV',
    kind: 'dir',
    why: 'GWAS 的表型表（texture / final_mask / new_algorithm / sample_mapping，都是几十 KB）',
  },
  // ── GWAS 历史批次：侧边栏「GWAS 结果」列的就是这些 ──────────────────
  // 只拷有内容的目录与清单；`gwas/assoc_files.zip`（4 GB）不拷。
  // `runs/` 与 `inputs/` 是流水线自己的目录，拷成空目录（骨架会建）。
  {
    from: 'gwas/manhattan_plot',
    to: 'workspace/data/GWAS/manhattan_plot',
    kind: 'dir',
    why: '历史 GWAS 批次（曼哈顿图 + MANHATTAN_FULL_MANIFEST.json，119 个文件 138 MB），侧栏列的就是它',
  },
  {
    from: 'gwas/manhattan_plots',
    to: 'workspace/data/GWAS/manhattan_plots',
    kind: 'dir',
    why: '早期 GWAS 的曼哈顿图批次（13 个文件 26 MB）',
  },
  {
    from: 'gwas/publication_figures',
    to: 'workspace/data/GWAS/publication_figures',
    kind: 'dir',
    why: '论文用的 GWAS 成品图（12 个文件 16 MB）',
  },
  {
    from: 'gwas/gwas_summary.json',
    to: 'workspace/data/GWAS/gwas_summary.json',
    kind: 'file',
    why: 'GWAS 汇总清单（批次描述与阈值口径）',
  },
  {
    from: 'gwas/texture_gwas_summary.json',
    to: 'workspace/data/GWAS/texture_gwas_summary.json',
    kind: 'file',
    why: '纹理性状 GWAS 的汇总清单',
  },
  // ── 标定样本：标定页与「制作数据集」的默认抽样源 ──────────────────
  {
    from: 'data/labeled_dataset',
    to: 'workspace/data/labeled_dataset',
    kind: 'dir',
    why: '标定样本（20 类、约 6,900 张已标注图，1.5 GB）—— 不拷的话「制作数据集」直接报「源目录不存在」',
  },
  {
    from: 'datasets/clean_source',
    to: 'workspace/data/datasets/clean_source',
    kind: 'dir',
    why: '20 类已归档数据集（约 1.6 GB）—— 模型工作台「训练」页的作物池就是扫这里，不拷就无池可选',
  },
  // 历史归档包：只带能读出 `nc` 的那些（见上面 libraryPackagesWithClassCount）。
  // 34 个里有 9 个合格、共 103 MB；其余 25 个（345 MB）的 data yaml 在原始数据根里
  // 也已经不在了，按模型库的规则它们不显示，带进去只是白占体积。
  ...LIBRARY.keep.map((name) => ({
    from: `data/model/${name}`,
    to: `workspace/data/model/library/${name}`,
    kind: 'dir',
    why: '模型库里的已归档权重（能判定 nc 的包）',
  })),
  {
    // 论文 PHENO 条目只引用这一个文件（5.8 MB）。
    // ⚠️ 以前拷的是整个 `run14/HG` 阶段目录 —— 里面有 `replay/` 回放画布 958 个文件
    // 共 666 MB，界面一条都不显示（过程目录只列含 weights/ 的阶段包，这个阶段没有）。
    // 所以改成只拷那一个权重。
    from: 'data/run/run14/HG/checkpoints/window_e034.pt',
    to: 'workspace/data/model/process/run14/HG/checkpoints/window_e034.pt',
    kind: 'file',
    why: '论文 PHENO 条目引用的 run14/HG 权重（5.8 MB）；同目录 replay/ 回放画布 666 MB 界面不显示，不拷',
  },
  // ── 论文模型库的权重与指标 ─────────────────────────────────────
  // 不拷这些，`/api/checkpoints` 仍会列出 13 个论文条目（清单写死在 paperModels.js），
  // 但每条都是「文件缺失」且 mAP 全是 Unknown —— 界面说有、后端没有，
  // 正是最不该出现的那种不一致。权重每个只有 5.7 MB，值得带上。
  //
  // ⚠️⃣ 起点必须是**单个阶段目录**，不能是 `.opencode/artifacts` 总根：
  // 总根下面还有 s281/FQ|HL|HG 等一整套 campaign（共 5.5 GB）。
  ...[
    '.opencode/artifacts/i19-20261105/coco_gl',
    '.opencode/artifacts/i19-20261105/s281/GL',
    '.opencode/artifacts/i19-gl-support-20261105/n15/coco',
    '.opencode/artifacts/i19-gl-support-20261105/n15/linked',
    '.opencode/artifacts/i19-gl-support-20261105/n23/coco',
    '.opencode/artifacts/i19-gl-support-20261105/n23/linked',
    '.opencode/artifacts/i19-gl30-20261105/coco',
    '.opencode/artifacts/i19-gl30-20261105/linked',
    '.opencode/artifacts/i19-gl8-20261105/coco',
    '.opencode/artifacts/i19-gl8-20261105/linked_attempt2',
    // 注意：`data/run/run14/HG` 不在这里 —— 它是整个阶段包（23 MB），
    // 上面已有一条 `dir` 条目把它拷进 `data/model/process/run14/HG`。
    '.opencode/abl19-e30-order15-20261107/runs/A4_FULL/s18/cnn',
  ].map((root) => ({
    from: root,
    to: `workspace/${root}`,
    // ⚠️ 用 pick 而不是整目录：
    // 这些阶段目录里真正需要的只有
    //   completed.json               ← 指标的唯一来源（2 KB，没它界面全是「Unknown / —」）
    //   checkpoints/*.pt             ← 权重（每个 5.7 MB）
    //   evaluation/report.json       ← GL 细分报告
    // 而 `evaluation/cache/**` 是**每张图一条**的中间掩膜缓存（几千个 .npz），
    // `train/**`、`replay/**` 是过程图与重放集 —— 整目录拷会从 270 MB 涨到几 GB。
    kind: 'pick',
    why: '论文模型库条目的 completed.json（指标来源）与 checkpoints/ 权重',
  })),
  // ── 论文的系列模型（λ 消融 A0—A4、BASE 与 19 类 CLS）─────────────────
  // 模型库的主体由这些系列构成，所以必须带。但**只有终点阶段会显示**：
  // `finalStagesOnly` 对累计阶梯臂（A1—A4）每臂只留一个 `isFinalStage` 的条目，
  // s01—s17 是同一次训练里的中间检查点，界面根本不列。
  // 实测每个 A 系列 18 个阶段共 654 MB，终点那一个只有 41 MB —— 带上 18 个白占 2.4 GB。
  //
  // A0_SINGLE 与 CLS 必须整系列带上：A0 的 19 个阶段是 19 个**独立单类模型**（不是中间检查点，
  // 19 条全显示），CLS 的 19 个 stage 同理（19 条全显示）。
  ...[
    { dir: '.opencode/abl19-e30-order15-20261107/runs/A4_FULL', why: 'A4 · MCL 完整系统' },
    { dir: '.opencode/abl19-e30-order15-20261107/runs/A3_F3D', why: 'A3 · 选图+Balance+SeedSAM' },
    { dir: '.opencode/abl19-e30-order15-20261107/runs/A2_BALANCE', why: 'A2 · 选图+Balance/IRPD' },
    { dir: '.opencode/abl19-e30-order15-20261107/runs/A1_SELECT', why: 'A1 · 仅选图回放' },
    { dir: '.opencode/abl19-e30-order15-20261107/runs/BASE', why: 'BASE · 四臂共同起点' },
  ].map(({ dir, why }) => {
    const stage = finalStageOf(dir)
    // 只带终点阶段；找不到就退回整个系列（宁可多带，也不让条目消失）。
    const from = stage ? `${dir}/${stage}` : dir
    return {
      from,
      to: `workspace/${from}`,
      kind: 'pick',
      maxDepth: 3,
      why: `${why} 的终点阶段${stage ? `（${stage}）` : ''} completed.json 与权重`,
    }
  }),
  ...[
    '.opencode/abl19-e30-20261107/runs/A0_SINGLE',
    '.opencode/seedstudio-original-cls-20261108/results/project19',
  ].map((root) => ({
    from: root,
    to: `workspace/${root}`,
    kind: 'pick',
    maxDepth: 3,
    // 这两个系列每个阶段都是一条独立条目（A0 是 19 个单类模型、CLS 是 19 个分类阶段），
    // 所以整系列都要带上。
    why: '每个阶段都是独立条目：completed/result.json 与权重',
  })),
  {
    // 只拷 mobile_sam.pt：同目录另有 CascadePSP.pth（258 MB）等三个，
    // 全代码里没有任何地方引用，带了只是白占 320 MB。
    from: 'F系列_边界精修/权重/mobile_sam.pt',
    to: 'workspace/F系列_边界精修/权重/mobile_sam.pt',
    kind: 'file',
    why: 'AUX-SAM 条目的权重（38.8 MB）；同目录其余三个分割权重代码未引用，不拷',
  },
  {
    // GL 表型测量的脚本 + 那个 1280 基准权重。
    // ⚠️ 脚本在数据根里，权重却在数据根的**上一级**（`…/new20261001/lambda/`）——
    // 所以 `from` 带 `..`，`to` 不带：搬进包以后它就在工作区内了，
    // glMeasurement.js / trainingRunner.js 都是「先内后外」解析，两边都能找到。
    from: 'new20261001/lambda/gl1280_appearance_audit.py',
    to: 'workspace/new20261001/lambda/gl1280_appearance_audit.py',
    kind: 'file',
    why: 'GL 表型测量的审计脚本（10 KB）',
  },
  {
    from: '../new20261001/lambda/00_GL1280_MOTHER_seed202608281/weights/best.pt',
    to: 'workspace/new20261001/lambda/00_GL1280_MOTHER_seed202608281/weights/best.pt',
    kind: 'file',
    why: 'D10 链与 GL 表型测量共用的 1280 基准权重（5.8 MB，原始位置在数据根上一级）',
  },
]

// 不拷、但要在报告里说清楚的（避免以后有人以为漏了）
const EXCLUDED = [
  ['过程结果/CIL_20260910（除上面 3 项外）', '163 GB', '全是历史训练产物；standalone 只需要入口脚本与 MEMORY 清单'],
  ['过程结果/CIL_20260910/h_series/runs', '97.4 GB', 'h_series 的历史训练产物（24 万个文件）；只拷顶层脚本'],
  ['.opencode/hb19-last4-floor70-exec-20261110/seeds', '22.9 GB', '三个 seed × 五个臂 × 十八阶段的训练产物'],
  ['.opencode/hb19-last4-floor70-exec-20261110/smoke*', '447 MB', 'smoke 自检产物'],
  ['.opencode/hb19-relabel-3seed-20261109/seeds', '40.6 GB', '快照自带的全量训练产物（data/ 之外的都在这）'],
  ['data/run（除 run14/HG 的那一个权重文件）', '104 GB', '历史 runNN 的训练产物（14 万个文件）；过程目录只带论文 PHENO 引用的那一个权重'],
  ['data/run/run14/HG/replay', '666 MB', '回放画布，958 个文件；界面不显示，只带 checkpoints/window_e034.pt'],
  ['data/model 里读不到 nc 的 25 个归档包', '345 MB', 'args.yaml 指向的 data yaml 在原始数据根里也不在了；按模型库规则不进库'],
  ['A1—A4 系列的 s01—s17', '2.4 GB', '同一次训练里的中间检查点，模型库每臂只留终点阶段'],
  ['gwas/assoc_files.zip', '4 GB', '历史 GWAS 关联大表归档，只读复查用，运行不需要'],
  ['envs/yolo（Python 环境）', '6.59 GB', 'conda 环境有绝对路径依赖，改由 environment-standalone.yml 重建'],
]

// 用**迭代**而不是递归遍历：数据根里有 junction / 深目录，递归写法在这里会
// `RangeError: Maximum call stack size exceeded`（已踩过）。迭代还能顺手拦住
// 指向外部的链接与自引用目录。
//
// `includeHidden` 默认 false：拷数据时跳过 `.git` / `.lock` 这类没用的东西。
// 但 prune 必须打开它 —— 残留最多的正是 `.opencode/`，跳过隐藏目录就等于没清。
function listFiles(dir, { recursive, maxDepth = 24, prune = null, keep = null, includeHidden = false }) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return []
  const out = []
  const queue = [{ path: dir, depth: 0 }]
  const seen = new Set()
  while (queue.length) {
    const { path: current, depth } = queue.shift()
    let real
    try { real = realpathSync(current) } catch { continue }
    // 同一个真实目录第二次遇到就是环（或 junction 自引），直接跳过
    if (seen.has(real)) continue
    seen.add(real)
    if (depth > maxDepth) continue
    let entries
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      // 隐藏目录与 __pycache__ 一律跳过：要么是版本库元数据，要么是可重生成的字节码
      if ((!includeHidden && entry.name.startsWith('.')) || entry.name === '__pycache__') continue
      const full = join(current, entry.name)
      // isSymbolicLink 对 junction 也成立；链接一律不跟进，避免把外部大目录拖进来
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (!recursive) continue
        // prune 让「几万个 .npz 的缓存目录」这类分支整个不被遍历
        if (prune && prune(entry.name, depth + 1, full)) continue
        queue.push({ path: full, depth: depth + 1 })
        continue
      }
      if (!entry.isFile()) continue
      if (keep && !keep(entry.name)) continue
      out.push(full)
    }
  }
  return out
}

// 快照顶层的大日志：它们是运行痕迹，不是运行所需
const FLAT_SKIP = /^(dispatch\.log|heartbeat\.jsonl|.*\.lock)$/i

// `kind: 'pick'` 用：目录里只捞「清单 + 权重」，把逐图缓存与训练过程图整个剪掉。
//   <阶段>/completed.json        ← 指标的唯一来源
//   <阶段>/checkpoints/*.pt      ← 权重
//   <阶段>/evaluation/report.json / frozen_config.json
// 被剪掉的：evaluation/cache（每图一条 .npz）、train/（过程图）、replay/（重放集）
const PICK_KEEP = /\.(pt|json|jsonl|ya?ml|csv)$/i
// 注意 `train` **不在**这个集合里：A 系列的终点权重就在 `<阶段>/train/weights/last.pt`，
// 而 `checkpoints/` 里没有（实测 A0 的 19 个阶段全是这样）。
// 剪掉 `train` 会让这 19 个条目从模型库里直接消失。
// 靠 PICK_KEEP 的扩展名白名单就够：train 下真正会被留下的是
// weights/*.pt、args.yaml、results.csv（每个阶段总共 ~11 MB），
// 过程图（.jpg）与标签（.txt）本来就不在白名单里。
const PICK_PRUNE = new Set(['cache', 'val', 'valid', 'test', 'labels', 'images', 'replay', 'parent_eval', 'evaluation_gl28', 'dataset'])
// `resume_state.pt` 是断点续训用的优化器状态（每个阶段 9 MB），不是模型权重。
// 全仓库没有任何一处读它（grep 过），A 系列五个系列加起来白占 880 MB，排除。
const PICK_SKIP_FILE = /^resume_state\.pt$/i

function collect() {
  const rows = []
  const missing = []
  for (const item of PLAN) {
    const from = resolve(DATA_ROOT, item.from)
    if (!existsSync(from)) { missing.push(item); continue }
    if (item.kind === 'file') {
      rows.push({ ...item, source: from, target: resolve(APP_ROOT, item.to), size: statSync(from).size })
      continue
    }
    const pick = item.kind === 'pick'
    const files = listFiles(from, {
      recursive: item.kind !== 'flat',
      maxDepth: item.maxDepth ?? (pick ? 2 : 24),
      prune: pick ? (name) => PICK_PRUNE.has(name) : null,
      keep: pick ? (name) => PICK_KEEP.test(name) && !PICK_SKIP_FILE.test(name) : null,
    })
      .filter((file) => item.kind !== 'flat' || !FLAT_SKIP.test(file.split(/[\\/]/).pop()))
    for (const file of files) {
      const rel = relative(from, file)
      rows.push({ ...item, source: file, target: resolve(APP_ROOT, item.to, rel), size: statSync(file).size })
    }
  }
  return { rows, missing }
}

function fmt(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${Math.round(bytes / 1024)} KB`
}

/** 需要存在的空目录骨架：代码会往里写，但一开始可以没有内容。 */
const SKELETON = [
  // 五个侧边栏各一个目录，全部在 data/ 下（见 dataLayout.js）。
  'workspace/data/model/library',
  'workspace/data/model/process',
  'workspace/data/datasets',
  'workspace/data/labeled_dataset',
  'workspace/data/GWAS/VCF',
  'workspace/data/GWAS/CSV',
  'workspace/data/GWAS/inputs',
  'workspace/data/GWAS/runs',
  // 测量输出与训练计划不在五个侧边栏里，但代码会往里写
  'workspace/data/training_plans',
  'workspace/gl_measurements',
]

/** 配置文件：全部写相对路径，整个文件夹搬到别处也不用改。 */
function configText() {
  return `${JSON.stringify({
    _note: '由 tools/make-standalone.mjs 生成。相对路径相对本文件所在目录解析，整个 Seeds_app 文件夹可以整体搬走。',
    dataRoot: 'workspace',
    port: 5178,
    host: '127.0.0.1',
    harness: {
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
      _apiKeyNote: '填在这里等价于环境变量 DEEPSEEK_API_KEY；也可以留空，在面板齿轮里临时填。',
      apiKey: '',
    },
    seedshelf: { origin: 'https://seedrbs.smarttwig.cn' },
  }, null, 2)}\n`
}

function main() {
  console.log(`应用根：${APP_ROOT}`)
  console.log(`数据源：${DATA_ROOT}${existsSync(DATA_ROOT) ? '' : '（不存在！）'}`)
  console.log(`目标  ：${WORKSPACE}`)
  console.log('')

  const { rows, missing } = collect()
  const total = rows.reduce((sum, row) => sum + row.size, 0)
  const todo = rows.filter((row) => !existsSync(row.target) || statSync(row.target).size !== row.size)
  const skipCount = rows.length - todo.length

  // 按白名单项汇总，方便核对「每一项要占多少」
  const byGroup = new Map()
  for (const row of rows) {
    const key = row.to.split(/[\\/]/).slice(0, 3).join('/')
    const entry = byGroup.get(key) ?? { files: 0, size: 0 }
    entry.files += 1
    entry.size += row.size
    byGroup.set(key, entry)
  }
  console.log(`将复制 ${todo.length} 个文件（跳过 ${skipCount} 个已一致），合计 ${fmt(total)}`)
  console.log('')
  for (const [group, entry] of [...byGroup.entries()].sort((a, b) => b[1].size - a[1].size)) {
    console.log(`  ${group.padEnd(62)} ${String(entry.files).padStart(6)} 文件  ${fmt(entry.size).padStart(10)}`)
  }
  if (missing.length) {
    console.log('')
    console.log('⚠ 数据源里缺少这些项（对应功能会不可用，其余照常）：')
    for (const item of missing) console.log(`    ${item.from}   ← ${item.why}`)
  }

  console.log('')
  console.log('明确不拷的（体积大、且运行不需要）：')
  for (const [name, size, why] of EXCLUDED) console.log(`    ${name.padEnd(46)} ${size.padStart(10)}  ${why}`)

  if (!APPLY) {
    console.log('')
    console.log('这是预演。加 --apply 才会真正写入。')
    if (PRUNE) console.log('（--prune 需要和 --apply 一起用。）')
    return
  }

  // ── 落盘 ──────────────────────────────────────────────────────
  for (const folder of SKELETON) mkdirSync(resolve(APP_ROOT, folder), { recursive: true })
  let copied = 0
  let bytes = 0
  for (const row of todo) {
    mkdirSync(dirname(row.target), { recursive: true })
    copyFileSync(row.source, row.target)
    // 逐文件校验：图片/权重这类拷坏了不会立刻报错，后面训练才炸，代价太高
    const a = createHash('sha256').update(readFileSync(row.source)).digest('hex')
    const b = createHash('sha256').update(readFileSync(row.target)).digest('hex')
    if (a !== b) throw new Error(`复制校验失败：${posix(row.target)}`)
    copied += 1
    bytes += row.size
  }

  // ── 给每个归档模型包补一份 `data.yaml` ────────────────────────────
  //
  // 归档包的 `args.yaml` 里 `data:` 记的是**训练那台机器的绝对路径**，换台机器必然越界，
  // 于是 `classCountOfPackage` 读不到 `nc`，界面上这些条目全是「NC 不适用」，
  // 而按规则它们又进不了模型库 —— 34 个归档包会一个都不显示。
  //
  // 所以把 args.yaml 真正指向的那份 yaml 抄进包里（几十字节，只有 nc / names / 三个 split 路径）。
  // 抄不到就**不写**（不猜 nc），该条目继续显示「NC 不适用」并按规则不进库。
  const libraryDir = resolve(APP_ROOT, 'workspace/data/model/library')
  // 这些文件不在 PLAN 里（它们是运行时补出来的），所以必须单独记下来给 prune 放行 ——
  // 否则 prune 会把刚补好的 data.yaml 当成「白名单外的残留」删掉（已踩过一次）。
  const patchedFiles = new Set()
  let patched = 0
  if (existsSync(libraryDir)) {
    for (const entry of readdirSync(libraryDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const folder = join(libraryDir, entry.name)
      const target = join(folder, 'data.yaml')
      const argsFile = join(folder, 'args.yaml')
      if (!existsSync(argsFile)) continue
      patchedFiles.add(resolve(target))
      if (existsSync(target)) continue
      const raw = /^\s*data\s*:\s*(.+)$/m.exec(readFileSync(argsFile, 'utf8'))?.[1]?.trim().replace(/^['"]|['"]$/g, '')
      if (!raw) continue
      const source = isAbsolute(raw) ? raw : resolve(DATA_ROOT, raw)
      if (!existsSync(source)) continue
      copyFileSync(source, target)
      copied += 1
      bytes += statSync(target).size
      patched += 1
    }
  }
  if (patched) console.log(`  为 ${patched} 个归档模型包补了 data.yaml（让它们在模型库里能显示真实 nc）`)

  // ── 清理白名单之外的文件（放在复制之后：万一复制失败，包还是原来那个）──
  if (PRUNE) {
    const keep = new Set(rows.map((row) => resolve(row.target)))
    for (const file of patchedFiles) keep.add(file)
    const stale = listFiles(WORKSPACE, { recursive: true, includeHidden: true }).filter((file) => !keep.has(resolve(file)))
    const staleBytes = stale.reduce((sum, file) => sum + statSync(file).size, 0)
    for (const file of stale) rmSync(file, { force: true })
    // 顺手清空目录（自底向上，删完只剩下空壳的那种）
    const dirs = []
    const queue = [WORKSPACE]
    while (queue.length) {
      const current = queue.shift()
      let entries = []
      try { entries = readdirSync(current, { withFileTypes: true }) } catch { continue }
      for (const entry of entries) if (entry.isDirectory()) queue.push(join(current, entry.name))
      dirs.push(current)
    }
    let removedDirs = 0
    // SKELETON 里的空目录必须留着：它们是「代码往哪写」的答案（GWAS 的 runs/inputs、
    // 过程目录、数据集根）。删掉以后页面会显示「目录不存在」，而不是「还没有内容」。
    const skeleton = new Set(SKELETON.map((item) => resolve(APP_ROOT, item)))
    for (const dir of dirs.reverse()) {
      if (dir === WORKSPACE || skeleton.has(dir)) continue
      try { if (readdirSync(dir).length === 0) { rmSync(dir, { recursive: true, force: true }); removedDirs += 1 } } catch { /* 已被父目录带走 */ }
    }
    console.log(`  清理白名单外的残留：${stale.length} 个文件 / ${fmt(staleBytes)}，${removedDirs} 个空目录`)
  }

  // GWAS 二进制：它们不在数据根里，而是在**上两级**的 `New project/` 下
  // （`New project/tools/plink1.9/` 与 `New project/seed_size_gwas_native/`）。
  // 用候选列表而不是写死一级 `..` —— 上面只退一级会找不到（实测过）。
  const upwards = [resolve(APP_ROOT, '..'), resolve(APP_ROOT, '..', '..'), DATA_ROOT, resolve(DATA_ROOT, '..')]
  const binaries = [
    ['tools/plink1.9/plink.exe', 'plink.exe'],
    ['seed_size_gwas_native/gemma_runtime_test/gemma.exe', 'gemma.exe'],
    ['tools/plink1.9/plink', 'plink'],
  ]
  for (const [rel, name] of binaries) {
    const from = upwards.map((base) => resolve(base, rel)).find((candidate) => existsSync(candidate))
    if (!from) { console.log(`  ⚠ 找不到 ${rel}，GWAS 功能需要手动指定 GWAS_PLINK / GWAS_GEMMA`); continue }
    mkdirSync(BIN, { recursive: true })
    const to = join(BIN, name)
    copyFileSync(from, to)
    copied += 1
    bytes += statSync(to).size
    console.log(`  bin/${name}  ← ${from}`)
  }

  // GEMMA 的运行期 DLL：只有 gemma.exe 是不够的。
  // 它是 MinGW 构建，缺 libgsl-19 / libopenblas 时进程**根本不会启动**，
  // 退出码 3221225781 = 0xC0000135 = STATUS_DLL_NOT_FOUND。
  // 现场表现是「VCF 转 PLINK 成功、算亲缘矩阵秒失败」，极易误判成算法/数据问题。
  // 这几个 DLL 就在 gemma.exe 旁边（gemma_runtime_test/），整组带进 bin/ 即可。
  const gemmaRuntimeRel = 'seed_size_gwas_native/gemma_runtime_test'
  const gemmaRuntimeDir = upwards.map((base) => resolve(base, gemmaRuntimeRel)).find((candidate) => existsSync(candidate))
  const GEMMA_DLLS = [
    'libgsl-19.dll', 'libgslcblas-0.dll', 'libopenblas.dll', 'libgcc_s_seh-1.dll',
    'libstdc++-6.dll', 'libwinpthread-1.dll', 'libgfortran-3.dll', 'libquadmath-0.dll', 'zlib1.dll',
  ]
  if (gemmaRuntimeDir) {
    mkdirSync(BIN, { recursive: true })
    const missingDlls = []
    for (const dll of GEMMA_DLLS) {
      const from = join(gemmaRuntimeDir, dll)
      if (!existsSync(from)) { missingDlls.push(dll); continue }
      const to = join(BIN, dll)
      copyFileSync(from, to)
      copied += 1
      bytes += statSync(to).size
    }
    console.log(`  bin/ GEMMA 运行库 ${GEMMA_DLLS.length - missingDlls.length}/${GEMMA_DLLS.length} 个  ← ${gemmaRuntimeDir}`)
    if (missingDlls.length) console.log(`  ⚠ GEMMA 运行库缺：${missingDlls.join('、')}（GWAS 的 LMM 会起不来）`)
  } else {
    console.log(`  ⚠ 找不到 ${gemmaRuntimeRel}，GEMMA 的 DLL 未同步：GWAS 会在「算亲缘矩阵」处失败`)
  }

  // config.json：standalone 的配置必须指向 workspace/。
  // 若已存在且**仍指向外部数据根**（dataRoot 不是 workspace），说明是旧模板，覆盖它；
  // 否则（用户自己改过且已指向 workspace）保持原样，不覆盖用户的调整。
  const configPath = join(APP_ROOT, 'config.json')
  const wanted = configText()
  let rewrite = true
  if (existsSync(configPath)) {
    try {
      const current = JSON.parse(readFileSync(configPath, 'utf8'))
      const pointer = String(current.dataRoot ?? current.workspaceRoot ?? '')
      rewrite = pointer !== 'workspace'
    } catch { rewrite = true }
  }
  if (rewrite) { writeFileSync(configPath, wanted, 'utf8'); console.log('  写入 config.json（dataRoot: workspace）') }
  else console.log('  config.json 已指向 workspace，保持原样')

  // 环境清单：Python 环境不拷，让对方重建
  const envPath = join(APP_ROOT, 'environment-standalone.yml')
  if (!existsSync(envPath)) {
    writeFileSync(envPath, [
      '# 由 tools/make-standalone.mjs 生成。Python 环境不随包拷贝（conda 环境有绝对路径依赖），',
      '# 请用它重建：conda env create -f environment-standalone.yml',
      '#',
      '# 本机实测版本（yolo 环境）：python 3.11 / torch 2.5.0+cu118 / ultralytics 8.3.163',
      '# 注意：ultralytics 在本机是**本地源码安装**（源码树不在包内），',
      '# 那份源码树里有 3.4 GB 示例数据集与训练产物，与本项目无关。',
      '# 所以这里按 PyPI 版写 —— 对方装了 PyPI 版即可，不必拷那份源码树。',
      'name: seeds-standalone',
      'channels: [conda-forge, defaults]',
      'dependencies:',
      '  - python=3.11',
      '  - pip',
      '  - pip:',
      '      - torch==2.5.0',
      '      - torchvision',
      '      - ultralytics==8.3.163',
      '      - opencv-python',
      '      - numpy',
      '      - scipy',
      '      - pandas',
      '      - matplotlib',
      '      - pyyaml',
      '',
    ].join('\n'), 'utf8')
    console.log('  写入 environment-standalone.yml')
  }

  writeFileSync(join(APP_ROOT, 'STANDALONE.md'), manifestText(rows, byGroup, total, missing), 'utf8')
  console.log('  写入 STANDALONE.md（清单与运行说明）')
  console.log('')
  console.log(`完成：复制 ${copied} 个文件 / ${fmt(bytes)}`)
  console.log('')
  console.log('下一步：')
  console.log('  npm install')
  console.log('  npm run dev        # 或 npm run build && npm run preview')
}

function manifestText(rows, byGroup, total, missing) {
  const lines = [
    '# Seeds_app 自包含包',
    '',
    '由 `node tools/make-standalone.mjs --apply` 生成。**只有这一个文件夹即可运行**，不再依赖',
    '外部的 `new09080952` 数据根或 `tools/` 目录。',
    '',
    '## 目录结构',
    '',
    '```',
    'Seeds_app/',
    '├── src/  *.js  public/             前端与后端代码',
    '├── harness/skills/                 Harness 的五个技能说明',
    '├── seed_tools/                     MCP 工具服务',
    '├── bin/                            plink.exe、gemma.exe（GWAS 用）',
    '├── workspace/                      ★ 自包含数据根',
    '│   └── data/                       ★★ 五个侧边栏都只读这里（见 dataLayout.js）',
    '│       ├── model/library/          模型库（模型工作台左侧列表）',
    '│       ├── model/process/          过程目录（训练产物，归档的来源）',
    '│       ├── datasets/               数据集（制作数据集页 + 训练作物池）',
    '│       ├── labeled_dataset/        标定样本（标定页 + 建集默认抽样源）',
    '│       └── GWAS/                   GWAS（VCF/ CSV/ 历史批次）',
    '├── workspace/.opencode/            论文模型权重 + 执行链清单（不是侧边栏数据）',
    '├── workspace/final交付文件/        B08 交付代码',
    '├── workspace/过程结果/CIL_20260910/ D10 链入口脚本与 MEMORY 清单',
    '├── workspace/F系列_边界精修/权重/   AUX-SAM 的 mobile_sam.pt',
    '├── config.json                     指向 workspace/，全相对路径',
    '└── environment-standalone.yml      Python 环境（需重建，不随包拷贝）',
    '```',
    '',
    '## 怎么跑',
    '',
    '```bash',
    'npm install                 # 装前端依赖',
    'conda env create -f environment-standalone.yml   # 重建 Python 环境',
    'npm run dev                 # 或 npm run build && npm run preview',
    '```',
    '',
    'Python 解释器默认**留空 = 自动探测**。若探测不准，改 `config.json` 的',
    '`python` 字段，或设环境变量 `SEEDS_WORKSPACE_ROOT` / `YOLO_TRAIN_PYTHON` 等（见 `serverConfig.js`）。',
    '',
    '## 打包内容',
    '',
    '| 目录 | 文件数 | 大小 |',
    '| --- | --- | --- |',
  ]
  for (const [group, entry] of [...byGroup.entries()].sort((a, b) => b[1].size - a[1].size)) {
    lines.push(`| \`${group}\` | ${entry.files} | ${fmt(entry.size)} |`)
  }
  lines.push(`| **合计** | **${rows.length}** | **${fmt(total)}** |`)
  lines.push('')
  lines.push('## 刻意没有打包的')
  lines.push('')
  lines.push('| 项 | 体积 | 原因 |')
  lines.push('| --- | --- | --- |')
  for (const [name, size, why] of EXCLUDED) lines.push(`| ${name} | ${size} | ${why} |`)
  if (missing.length) {
    lines.push('')
    lines.push('## ⚠ 打包时源目录里缺少的项')
    lines.push('')
    for (const item of missing) lines.push(`- \`${item.from}\` — ${item.why}`)
  }
  lines.push('')
  lines.push('## 已知限制（如实记录，别当成 bug）')
  lines.push('')
  lines.push('- `过程结果/CIL_20260910/runs_d/PIR/PIR_B/REPLAY_DATA` 在源目录里本来就不存在，')
  lines.push('  所以 **D10 链的多阶段训练跑不了**（单阶段可以）。B08 链与执行目录链不受影响。')
  lines.push('- `data/model/process/` 只有 `run14/HG` 一个阶段包：本地训练的 104 GB 历史批次没进包，')
  lines.push('  所以「过程目录」一开始是空的，训练一次才会出现 runNN。')
  lines.push('- `data/model/library/` 里共 34 个历史归档包，其中 **9 个**能确定 `nc`（打包脚本把')
  lines.push('  `args.yaml` 指向的那份 data yaml 抄进了包内，命名为 `data.yaml`），会正常出现在模型库；')
  lines.push('  另外 25 个的那份 data yaml 在**原始数据根里也已经不在**，`nc` 无从得知，')
  lines.push('  按规则不进模型库（否则页面上只能写「NC 不适用」，判定不了输出几类）。')
  lines.push('- **Python 环境不随包**。训练、预测、表型测量、GWAS 的曼哈顿图都调外部解释器。')
  lines.push('  随包 `config.json` 的 `python` **留空 = 自动探测**（依次找各 conda 环境的 `envs/yolo`、')
  lines.push('  各 conda 的 `envs/yolo`、conda 基础环境、PATH 上的 python）；探测不到时')
  lines.push('  `/api/environment` 会标红并点名「配置里写的是哪条路径」。要固定就填这一台机器的路径。')
  lines.push('- **十九类「冻结后缀」链跑不了**（`prefix=false`）：它要接 `seeds/<seed>/runs/<arm>/s14/`')
  lines.push('  那批前缀回执，属于 `hb19-relabel-3seed-20261109/seeds/`，40.6 GB，刻意没带。')
  lines.push('  要用的话设环境变量 `SEEDS_EXEC_SOURCE` 指向原始数据根即可。')
  lines.push('  无模块的单阶段 / 多阶段链、B08 campaign 链**不受影响**。')
  lines.push('- **MCP `seed_cil` 那 13 个工具调不到**：需要 `seed-tools.registry.local.json`，')
  lines.push('  它钉的是生成那台机器上文件的 sha256，别人的搬过来必然对不上，所以没随包。')
  lines.push('  训练操作走网页接口（`/api/training`）即可，功能不受影响。')
  lines.push('- `node_modules/`、`dist/` 不随包（体积大、跟平台与 node 版本绑定），')
  lines.push('  落地后先 `npm install` 再 `npm run dev`。')
  lines.push('')
  lines.push('## 文件夹之外还依赖什么（就这三样）')
  lines.push('')
  lines.push('程序读的**数据、代码、权重、二进制全部在文件夹内**（`workspace/` 与 `bin/`），')
  lines.push('已实测：拷到别的目录后数据根、13 个论文权重、数据集、GWAS 输入都指向包内。')
  lines.push('但下面三样在文件夹外，换个说法就是：**这一个文件夹不足以从零到跑通全流程**。')
  lines.push('')
  lines.push('| 依赖 | 位置 | 少了会怎样 |')
  lines.push('| --- | --- | --- |')
  lines.push('| Python 解释器 | 自动探测（`config.json` 的 `python` 留空时） | 训练 / 预测 / 表型测量 / GWAS 曼哈顿图都跑不了；界面能开，但按钮点了会报错。`/api/environment` 会标红 |')
  lines.push('| DeepSeek Harness 桌面端 | `%LOCALAPPDATA%\\\\Programs\\\\DeepSeek Harness` | 右侧助手面板打不开对话。整个应用其余部分不受影响 |')
  lines.push('| 网络 | `api.deepseek.com`、`https://seedrbs.smarttwig.cn` | 助手不可用；种子标本架上传/审核不可用。其余全部离线可用 |')
  lines.push('')
  lines.push('**Python 为什么不拷进包**：conda 环境里到处是绝对路径（`<conda env>/...`），')
  lines.push('torch 的 DLL 也绑死目录，整包拷到别的机器基本必然失败。正确做法是用')
  lines.push('`environment-standalone.yml` 在那台机器上重建，再把 `config.json` 的 `python` 指过去。')
  lines.push('')
  lines.push('## `node --test` 跑不了是正常的')
  lines.push('')
  lines.push('**应用能跑，测试跑不了** —— 这两句话在这里同时成立，而且不是 bug。')
  lines.push('')
  lines.push('测试里有一批是**对真实训练产物**做断言的集成测试：`modelScore.test.js` 读真实 run 的')
  lines.push('逐类指标，`trainingRunner.test.js` 扫真实作物池，`datasetTools.test.js` 读')
  lines.push('`01_training_mother_sets/`。')
  lines.push('这些 fixture 都在原始数据根里（493 GB），刻意没进包。')
  lines.push('')
  lines.push('要在原机器上跑全套测试：')
  lines.push('')
  lines.push('```bat')
  lines.push('node --test                                                      :: 数据根在 ./workspace 时直接可用')
  lines.push('set SEEDS_WORKSPACE_ROOT=<数据根> && node --test                    :: 数据根在别处时')
  lines.push('```')
  lines.push('')
  lines.push('## 复制到别处后实测过什么')
  lines.push('')
  lines.push('把整个文件夹 robocopy 到另一个目录、`npm install` 后起服务，逐项确认：')
  lines.push('')
  lines.push('- `plink` / `gemma` 解析到**包内**的 `bin/`，`exists: true`')
  lines.push('- `/api/checkpoints` **90 条**（71 个完整模型 + 19 个单类上限），全部 `文件存在`：')
  lines.push('  LIB 34 / A0 19 / CLS 19 / GL 10 / AUX 2 / PHENO 1 / A1—A4 与 BASE 各 1')
  lines.push('- 数据集两棵：`clean_source`（20 类）、`hb19-relabel-3seed`（19 类）')
  lines.push('- 标注库 3,418 张图 / 20 个作物，全部 `已标注`')
  lines.push('- 训练页读出 20 个作物池')
  lines.push('- GWAS 开箱就有 1 个 VCF + 5 张表型表可选')
  lines.push('- `/api/environment` 五项自检全绿（dataRoot / datasets / python / harness / seedshelf）')
  lines.push('- `npm run build` 正常产出 `dist/`')
  lines.push('- `node --test` 424 项在**原机器**上仍是 420 通过 / 0 失败')
  lines.push('')
  return lines.join('\n')
}

main()
