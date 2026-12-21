// GWAS 流水线：用户给 VCF + 表型表，程序转 PLINK → 算亲缘矩阵 → 逐性状 GEMMA LMM → 汇总。
//
// 设计原则：先校验再开跑。validate() 只读文件头与表型表，几秒内给出结论
// （样本能否对齐、哪些列能当性状、预估耗时），避免跑了两小时才报「第 37 行不匹配」。

import { spawn, spawnSync } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { createGunzip } from 'node:zlib'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { gwasCsvRootOf, gwasInputsRootOf, gwasRootOf, gwasRunRootOf, gwasVcfRootOf } from './dataLayout.js'
import { resolvePython } from './serverConfig.js'

const VCF_PATTERN = /\.vcf(\.gz)?$/i
const TABLE_PATTERN = /\.(csv|tsv|txt)$/i

// ── 读文件：支持 .gz ────────────────────────────────────────────
function openLines(file) {
  const raw = createReadStream(file)
  const stream = /\.gz$/i.test(file) ? raw.pipe(createGunzip()) : raw
  return createInterface({ input: stream, crlfDelay: Infinity })
}

// 读 VCF 头部，拿到样本名单。只看头部，不扫全文件。
export function readVcfHeader(file) {
  return new Promise((resolvePromise, rejectPromise) => {
    const lines = openLines(file)
    let sampleIds = null
    let fileformat = ''
    let metaLines = 0
    let done = false
    const finish = (error, value) => {
      if (done) return
      done = true
      lines.close()
      error ? rejectPromise(error) : resolvePromise(value)
    }
    lines.on('line', (line) => {
      if (line.startsWith('##fileformat=')) fileformat = line.slice('##fileformat='.length).trim()
      if (line.startsWith('##')) { metaLines += 1; return }
      if (line.startsWith('#CHROM')) {
        const fields = line.split('\t')
        // 前 9 列固定（#CHROM POS ID REF ALT QUAL FILTER INFO FORMAT），其后是样本
        sampleIds = fields.slice(9).filter((name) => name !== '')
        // 重复样本 ID 必须在这里拦住：GEMMA 按**位置**对应表型值，
        // 同一个 ID 出现两次会让同一材料被写入两行、结果里出现两份同名样本，
        // 事后完全分不清哪一行是它。以前完全不查，validate 一路绿灯。
        const duplicated = [...new Set(sampleIds.filter((name, index) => sampleIds.indexOf(name) !== index))]
        finish(null, { fileformat, metaLines, sampleIds, sampleCount: sampleIds.length, duplicated })
      } else if (line.trim()) {
        finish(new Error('VCF 缺少 #CHROM 表头行，文件格式不正确'))
      }
    })
    lines.on('close', () => {
      if (!done) finish(new Error('VCF 文件里找不到 #CHROM 表头行'))
    })
    lines.on('error', (error) => finish(error))
  })
}

// 按分隔符切一行 CSV，**识别引号包裹**。
//
// 为什么不能直接 `line.split(',')`：标准 CSV 里带引号的字段可以内含分隔符，
// 例如 `F,S01,1.1,"note, with comma"`。纯 split 会把它切成 5 段，
// 后面所有列**整体错位一格** —— 于是 `length` 那一列读到的是备注片段。
// 实测：5 列表头被拆成 6 格，而 traitsOf 按 index 取值，错位后取到什么全看数据，
// 恰好是数字就会被静默当成性状值（校验一路绿灯）。
//
// 引号内的 `""` 表示一个字面量双引号（CSV 惯例）。
export function splitDelimitedLine(line, delimiter = ',') {
  const cells = []
  let cell = ''
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') { cell += '"'; index += 1 }
        else quoted = false
      } else cell += char
      continue
    }
    if (char === '"' && cell.trim() === '') { quoted = true; cell = ''; continue }
    if (char === delimiter) { cells.push(cell); cell = ''; continue }
    cell += char
  }
  cells.push(cell)
  return cells.map((value) => value.trim())
}

// 读表型表：自动识别逗号/制表符分隔，返回表头、行、每列可用的样本数。
export function readPhenotypeTable(file) {
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  const rawLines = text.split(/\r?\n/).filter((line) => line.trim())
  if (rawLines.length < 2) throw new Error('表型表至少需要一行表头 + 一行数据')
  const delimiter = rawLines[0].includes('\t') ? '\t' : ','
  const header = splitDelimitedLine(rawLines[0], delimiter)
  const rows = rawLines.slice(1).map((line) => splitDelimitedLine(line, delimiter))
  // 列数必须与表头一致。不一致说明这一行的引号/分隔符有问题，
  // 继续按 index 取值会把甲列的数当成乙列的 —— 比直接报错危险得多。
  const mismatched = []
  rows.forEach((cells, index) => {
    if (cells.length !== header.length) mismatched.push({ line: index + 2, cells: cells.length, header: header.length })
  })
  return { delimiter, header, rows, lineCount: rows.length, mismatched }
}

// 挑出可作为性状的列：跳过 FID/IID 之类的标识列，且至少 3 个有效数值。
//
// `sampleIds` 可选：给了就**只在这些材料上**统计有效值。
// 这一点必须做——以前在全表上数，于是「只在没对上 VCF 的材料里有值」的列
// 也被列为可分析；等 GEMMA 真跑时那些材料全被丢掉，该性状实际**一个有效值都没有**，
// 结果是一个空的或畸形的关联分析，而校验早就放行了。
export function traitsOf(table, sampleIds = null) {
  const idColumns = new Set(['FID', 'IID', 'ID', 'SAMPLE', 'SAMPLE_ID', 'SEED', 'IMAGE', 'IMAGE_KEY'])
  const column = sampleColumnOf(table)
  const keep = Array.isArray(sampleIds) ? new Set(sampleIds) : null
  const traits = []
  for (let index = 0; index < table.header.length; index += 1) {
    const name = table.header[index]
    if (idColumns.has(name.toUpperCase())) continue
    let observed = 0
    let invalid = 0
    // 记录数值分布：用来识别「恒定性」列。
    // 所有材料取值都相同的性状在关联分析里没有任何变异可解释，
    // GEMMA 要么报错、要么给出一个无意义的 p。以前它照样被列为「可分析性状」。
    const distinct = new Set()
    for (const row of table.rows) {
      if (keep) {
        const id = row[column]
        if (!id || !keep.has(id)) continue
      }
      const value = row[index]
      if (value === undefined || value === '' || /^(NA|NaN|na|null|NULL|-9)$/.test(value)) continue
      if (Number.isFinite(Number(value))) {
        observed += 1
        if (distinct.size <= 1) distinct.add(Number(value))
      } else invalid += 1
    }
    if (observed >= 3 && invalid === 0 && distinct.size > 1) traits.push({ name, observed })
  }
  return traits
}

/** 表型表里「看起来能用但其实不行」的列，附带原因 —— 报错时要说清为什么。 */
export function unusableTraitColumns(table, sampleIds = null) {
  const usable = new Set(traitsOf(table, sampleIds).map((item) => item.name))
  const idColumns = new Set(['FID', 'IID', 'ID', 'SAMPLE', 'SAMPLE_ID', 'SEED', 'IMAGE', 'IMAGE_KEY'])
  const column = sampleColumnOf(table)
  const keep = Array.isArray(sampleIds) ? new Set(sampleIds) : null
  const skipped = []
  for (let index = 0; index < table.header.length; index += 1) {
    const name = table.header[index]
    if (idColumns.has(name.toUpperCase()) || usable.has(name)) continue
    const distinct = new Set()
    let observed = 0
    for (const row of table.rows) {
      if (keep) {
        const id = row[column]
        if (!id || !keep.has(id)) continue
      }
      const value = row[index]
      if (value === undefined || value === '' || /^(NA|NaN|na|null|NULL|-9)$/.test(value)) continue
      if (Number.isFinite(Number(value))) {
        observed += 1
        if (distinct.size <= 1) distinct.add(Number(value))
      }
    }
    if (observed >= 3 && distinct.size <= 1) {
      skipped.push({ name, reason: '恒定性（所有材料取值相同），没有变异可解释', observed })
    }
  }
  return skipped
}

// 找出表型表里的样本 ID 列：优先 IID，其次第一列。
function sampleColumnOf(table) {
  const upper = table.header.map((name) => name.toUpperCase())
  const iid = upper.indexOf('IID')
  if (iid >= 0) return iid
  const fid = upper.indexOf('FID')
  if (fid >= 0) return fid
  return 0
}

// ── 校验 ────────────────────────────────────────────────────────
// 只读两个文件的必要部分，返回能否开跑 + 具体数字 + 阻断性问题。
export async function validateInputs({ vcfPath, phenotypePath }) {
  const issues = []
  const warnings = []

  if (!existsSync(vcfPath)) throw new Error(`VCF 不存在：${vcfPath}`)
  if (!VCF_PATTERN.test(vcfPath)) issues.push('基因型文件名不是 .vcf / .vcf.gz')
  if (!statSync(vcfPath).isFile()) issues.push('基因型路径不是文件')

  const vcf = await readVcfHeader(vcfPath)
  if (!vcf.sampleCount) issues.push('VCF 里没有样本列（只有 9 个固定列）')
  // 重复样本 ID：GEMMA 按位置对应表型，同一 ID 出现两次会让同一材料被算两次，
  // 结果里出现两份同名样本，事后分不清哪行是它。
  if (vcf.duplicated?.length) {
    issues.push(`VCF 里有 ${vcf.duplicated.length} 个样本 ID 重复（如 ${vcf.duplicated.slice(0, 3).join('、')}）。GEMMA 按位置对应表型值，重复 ID 会让同一材料被算两次。`)
  }

  let table = null
  let traits = []
  let overlap = []
  let overlapSet = new Set()
  let phenotypeSamples = 0
  let missingInPhenotype = 0
  let duplicateCount = 0
  let headerDupList = []
  if (!phenotypePath) {
    issues.push('还没有选表型表：GWAS 必须有表型才能做关联')
  } else {
    if (!existsSync(phenotypePath)) throw new Error(`表型表不存在：${phenotypePath}`)
    if (!TABLE_PATTERN.test(phenotypePath)) issues.push('表型表文件名不是 .csv / .tsv / .txt')
    table = readPhenotypeTable(phenotypePath)
    // 重复列名：`line,line` 这种会让 `header.indexOf(name)` 永远只命中第一列，
    // 第二列被静默忽略；而用户以为选的是那一列。直接阻断。
    const headerDup = [...new Set(table.header.filter((name, index) => name && table.header.indexOf(name) !== index))]
    headerDupList = headerDup
    if (headerDup.length) {
      issues.push(`表型表有 ${headerDup.length} 个重复列名（如 ${headerDup.slice(0, 3).join('、')}）：按名字取列只会命中第一个，第二列会被静默忽略。请先改名去重。`)
    }
    // 列数对不上 = 这一行的引号或分隔符有问题，按 index 取值会读错列。
    // 直接阻断：宁可让用户去修表，也不能把甲列的数当乙列的送进 GEMMA。
    if (table.mismatched?.length) {
      const sample = table.mismatched.slice(0, 3).map((row) => `第 ${row.line} 行 ${row.cells} 格`).join('、')
      issues.push(`表型表有 ${table.mismatched.length} 行的列数与表头（${table.header.length} 列）不一致：${sample}。常见原因是字段里有逗号但没加引号，或引号未闭合。`)
    }

    const column = sampleColumnOf(table)
    const tableIds = table.rows.map((row) => row[column]).filter(Boolean)
    const uniqueIds = new Set(tableIds)
    phenotypeSamples = uniqueIds.size
    // 重复样本 ID 必须拦住：一行应只对应一份材料。同一个 IID 出现两行时，
    // 下游会把两份表型都写进 GEMMA，等于同一材料被算了两次，而校验一路绿灯。
    // 曾经的算法 `tableIds.length - new Set(overlap).size` 还会因为分子带重复、
    // 分母去重而算出一个**假的**「有 N 行不在 VCF 里」，把问题伪装成命名不匹配。
    const idCount = new Map()
    for (const id of tableIds) idCount.set(id, (idCount.get(id) ?? 0) + 1)
    const duplicated = [...idCount].filter(([, count]) => count > 1).map(([id]) => id)
    duplicateCount = duplicated.length
    if (duplicated.length) {
      issues.push(`表型表有 ${duplicated.length} 个样本 ID 重复（如 ${duplicated.slice(0, 3).join('、')}）：${tableIds.length} 行只对应 ${uniqueIds.size} 份材料。一行应只对应一份材料，请先去重。`)
    }
    const vcfSet = new Set(vcf.sampleIds)
    overlap = tableIds.filter((id) => vcfSet.has(id))
    overlapSet = new Set(overlap)
    missingInPhenotype = vcf.sampleIds.filter((id) => !overlapSet.has(id)).length
    if (!overlapSet.size) issues.push('表型表的样本 ID 与 VCF 样本完全对不上（检查是否同一套命名）')
    else if (overlapSet.size < 10) warnings.push(`只有 ${overlapSet.size} 个样本能对上，统计功效会很低`)
    if (missingInPhenotype) warnings.push(`${missingInPhenotype} 个 VCF 样本在表型表里没有记录，将按 NA 处理`)
    // 比对**唯一 ID**，不是行数：重复行属于上面那条 issue，不该在这里再算一遍。
    const extra = uniqueIds.size - overlapSet.size
    if (extra > 0) warnings.push(`表型表有 ${extra} 个样本不在 VCF 里，会被忽略`)

    // 性状必须**只在能对上 VCF 的材料上**统计有效值。
    // 以前在全表上数，于是「只在没对上的材料里有值」的列也被列为可分析 ——
    // 真跑时那些材料全被丢掉，该性状实际一个有效值都没有，得到一个空关联。
    traits = traitsOf(table, [...overlapSet])
    // 恒定性的列不算可分析，但要说清「为什么不列它」——
    // 用户看到自己表里有这一列、页面却说没有可用性状，会以为工具坏了。
    const constantCols = unusableTraitColumns(table, [...overlapSet])
    if (constantCols.length) {
      warnings.push(`${constantCols.length} 个列是恒定性（所有材料取值相同，如 ${constantCols.slice(0, 3).map((item) => item.name).join('、')}），没有变异可解释，已排除。`)
    }
    if (!traits.length) {
      const anyColumn = traitsOf(table)
      issues.push(anyColumn.length
        ? `表型表里能对上 VCF 的材料**没有任何一个性状有足够有效值**（全表统计时有 ${anyColumn.length} 列看起来可用，如 ${anyColumn.slice(0, 3).map((item) => item.name).join('、')}）。这些列的值都落在没对上的材料上，真跑会是空分析。`
        : (constantCols.length
          ? `表型表里没有可用性状列：${constantCols.length} 个列都是恒定性（取值全相同），其余列有效值不足 3 个。GWAS 需要性状在材料间有变异。`
          : '表型表里没有可用性状列（需要至少 3 个有效数值、且整列都是数字或 NA）'))
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    warnings,
    genotype: { path: vcfPath, sampleCount: vcf.sampleCount, fileformat: vcf.fileformat, duplicated: vcf.duplicated ?? [] },
    phenotype: table ? { path: phenotypePath, delimiter: table.delimiter === '\t' ? 'TAB' : '逗号', samples: phenotypeSamples, rows: table.lineCount, duplicates: duplicateCount, duplicatedColumns: headerDupList } : null,
    // matched 是**唯一材料数**，不是表型表行数：行数在 phenotype.rows，
    // 两者不等说明有重复 ID（会在 issues 里报出来）。
    matched: overlapSet.size,
    traits,
  }
}

// ── 运行 ────────────────────────────────────────────────────────
function run(command, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { windowsHide: true, ...options })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => { stdout = (stdout + chunk).slice(-8192) })
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8192) })
    child.once('error', rejectPromise)
    child.once('close', (code) => {
      if (code === 0) resolvePromise({ stdout, stderr })
      else rejectPromise(new Error(`${basename(command)} 退出码 ${code}${stderr ? `：${stderr.trim().split(/\r?\n/).slice(-3).join(' ')}` : ''}`))
    })
  })
}

// 流式统计 assoc.txt：SNP 数、最小 p、p<1e-5 数量、lead SNP。逐行读，不整文件进内存。
export function summarizeAssoc(file) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (!existsSync(file)) { rejectPromise(new Error(`关联结果不存在：${file}`)); return }
    const lines = openLines(file)
    let columns = null
    let nSnp = 0
    let pIndex = -1
    let minP = Infinity
    let below1e5 = 0
    let lead = null
    let invalidP = 0
    const indexOf = (name) => columns.indexOf(name)
    lines.on('line', (line) => {
      if (!line.trim()) return
      const cells = line.split(/\s+/)
      if (!columns) {
        columns = cells
        pIndex = indexOf('p_wald')
        if (pIndex < 0) pIndex = indexOf('p_score')
        if (pIndex < 0) pIndex = indexOf('p_lrt')
        if (pIndex < 0) throw new Error('关联结果里找不到 p 值列')
        return
      }
      const value = Number(cells[pIndex])
      if (!Number.isFinite(value)) return
      // ⚠ p 值必须在 (0, 1]。以前只判 `Number.isFinite`，于是
      // `-0.1`、`1.3`、`0` 这类不可能的值照样被当成有效结果计入 nSnp / minP，
      // 甚至会被选成 lead SNP —— 一份坏 assoc 也能得出「跑完了，最小 p 是 -0.1」。
      // 越界行一律跳过，并单独计数，让调用方能看出「这份结果里有脏值」。
      if (!(value > 0 && value <= 1)) {
        invalidP += 1
        return
      }
      nSnp += 1
      if (value < 1e-5) below1e5 += 1
      if (value < minP) {
        minP = value
        lead = { chr: cells[indexOf('chr')], rs: cells[indexOf('rs')], ps: Number(cells[indexOf('ps')]) }
      }
    })
    lines.on('close', () => resolvePromise({ nSnp, minP: nSnp ? minP : null, below1e5, lead, invalidP }))
    lines.on('error', rejectPromise)
  })
}

// 创建流水线。默认工具路径按数据根向上两级推断，可用环境变量覆盖。
//
// 目录约定（全在 `data/GWAS/` 下，见 dataLayout.js）：
//   data/GWAS/VCF/     基因型 VCF（页面选择器的默认起点）
//   data/GWAS/CSV/     表型表 CSV / TSV（同上）
//   data/GWAS/inputs/  旧的输入目录，保留可用，但不再是默认
//   data/GWAS/runs/    每次运行的产物（geno.bed/bim/fam、output/*.assoc.txt、*.manhattan.png、manifest.json）
//   data/GWAS/...      历史批次（如 manhattan_plot/20261026_full）保持原位，侧栏照样能列出来
//
// 为什么把 VCF 与 CSV 分开成两个固定文件夹：两者扩展名完全不同，混在一个目录里时
// 选择器必须先建一份全量清单再按 kind 过滤，而用户每次都得从头翻一遍找上次那份。
// 固定下来之后，页面打开就能直接定位到「该放哪、已经有什么」。
export function createGwasPipeline(workspaceRoot, options = {}) {
  const gwasRoot = gwasRootOf(workspaceRoot)
  const inputsRoot = gwasInputsRootOf(workspaceRoot)
  const outputRoot = options.outputRoot || gwasRunRootOf(workspaceRoot)
  const vcfRoot = gwasVcfRootOf(workspaceRoot)
  const csvRoot = gwasCsvRootOf(workspaceRoot)
  // GWAS 两个二进制：默认顺序是「自包含 bin/ → 旧的相邻目录」。
  //
  // `Seeds_app/bin/` 是 tools/make-standalone.mjs 拷进来的（plink.exe 35 MB、
  // gemma.exe 1.5 MB），这样整个应用文件夹单独拷走也能跑 GWAS。
  // 旧的 `../../tools/...` 保留作回退：老开发机上数据根仍在外面的场景不能坏。
  const binRoot = resolve(import.meta.dirname, 'bin')
  const firstExisting = (candidates) => candidates.find((path) => existsSync(path)) ?? candidates[0]
  const plink = options.plink || process.env.GWAS_PLINK || firstExisting([
    resolve(binRoot, 'plink.exe'),
    resolve(binRoot, 'plink'),
    resolve(workspaceRoot, '../../tools/plink1.9/plink.exe'),
  ])
  const gemma = options.gemma || process.env.GWAS_GEMMA || firstExisting([
    resolve(binRoot, 'gemma.exe'),
    resolve(binRoot, 'gemma'),
    resolve(workspaceRoot, '../../seed_size_gwas_native/gemma_runtime_test/gemma.exe'),
  ])
  const python = resolvePython(options.python || process.env.GWAS_PYTHON || process.env.GL_MEASURE_PYTHON)
  // 执行器接缝：默认用真进程。测试里可以注入一个假的，
  // 用来跑「产物为空 → 不能标 done」这类只能靠真实流程才暴露的分支。
  const spawnRun = options.runner || run
  const plotScript = resolve(import.meta.dirname, 'plot_manhattan.py')
  const VCF = /\.vcf(\.gz)?$/i
  const TABLE = /\.(csv|tsv|txt)$/i
  let job = null
  // 并发锁：`start()` 必须在**第一个 await 之前**把它置上。
  // 单靠 `job?.state === 'running'` 挡不住并发 —— 两个请求都能在 job 还是 null 时通过检查。
  let running = false
  let runningId = ''

  const rel = (target) => relative(workspaceRoot, target).split('\\').join('/')

  // 首次访问时把目录建好，省得用户自己建。
  // 两个缓存目录一定要建：页面默认就落在那里，不建就会变成「打开选择器直接报目录不存在」。
  function ensureFolders() {
    for (const folder of [gwasRoot, inputsRoot, outputRoot, vcfRoot, csvRoot]) {
      try { mkdirSync(folder, { recursive: true }) } catch { /* 权限不足就算了，后续操作会报错 */ }
    }
  }

  // 「文件在」不等于「能跑」。GEMMA 是 MinGW 构建，缺 libgsl-19 / libopenblas 这类
  // 运行期 DLL 时进程根本不会启动，退出码是 0xC0000135（STATUS_DLL_NOT_FOUND）：
  //   有符号 = -1073741515，无符号 = 3221225781。
  // 以前 tools 报告只看 existsSync，于是「校验 ok=true」之后一跑就崩，报错还长得像算法错。
  // 现在真去启动一次，把可加载性单独报出来。探测本身很便宜（<100ms），结果缓存 30s。
  const LOAD_PROBE_TTL_MS = 30000
  const DLL_MISSING_CODES = new Set([-1073741515, 3221225781])
  const loadProbes = new Map()
  function probeLoadable(exePath, args) {
    const key = `${exePath}|${args.join(' ')}`
    const cached = loadProbes.get(key)
    if (cached && Date.now() - cached.at < LOAD_PROBE_TTL_MS) return cached.value
    let value
    if (!existsSync(exePath)) {
      value = { loadable: false, reason: '文件不存在', exitCode: null }
    } else {
      try {
        const result = spawnSync(exePath, args, { timeout: 8000, windowsHide: true, encoding: 'utf8' })
        const code = typeof result.status === 'number' ? result.status : null
        if (result.error && result.error.code === 'ENOENT') {
          value = { loadable: false, reason: '无法启动（ENOENT）', exitCode: null }
        } else if (DLL_MISSING_CODES.has(code)) {
          // 这就是本次要治的那个错误：补 bin/ 下的 DLL 才能修
          value = { loadable: false, reason: '缺少运行期 DLL（0xC0000135），需把 bin/ 里的 libgsl-19 / libopenblas 等一并带走', exitCode: code }
        } else if (typeof result.stdout === 'string' && result.stdout.trim()) {
          // 有输出 = 进程真的跑起来了（GEMMA 的 -h 退出码不标准，不能只看退出码）
          value = { loadable: true, reason: null, exitCode: code }
        } else if (result.error) {
          value = { loadable: false, reason: result.error.message, exitCode: code }
        } else {
          value = { loadable: true, reason: null, exitCode: code }
        }
      } catch (error) {
        value = { loadable: false, reason: error.message, exitCode: null }
      }
    }
    loadProbes.set(key, { at: Date.now(), value })
    return value
  }

  function toolReport() {
    const plinkState = probeLoadable(plink, ['--version'])
    const gemmaState = probeLoadable(gemma, ['-h'])
    return {
      plink: { path: plink, exists: existsSync(plink), ...plinkState },
      gemma: { path: gemma, exists: existsSync(gemma), ...gemmaState },
      python: { path: python, exists: existsSync(python) },
      plotScript: { path: plotScript, exists: existsSync(plotScript) },
      // 能跑完整 LMM 的前提：两个二进制都真的加载得起来
      ready: Boolean(plinkState.loadable && gemmaState.loadable && existsSync(python) && existsSync(plotScript)),
      folders: {
        root: rel(gwasRoot),
        inputs: rel(inputsRoot),
        runs: rel(outputRoot),
        vcf: rel(vcfRoot),
        csv: rel(csvRoot),
      },
    }
  }

  // 输入缓存：两个固定目录里现成的文件，加上「上一次真正跑过的输入」。
  // 后者从各次运行的 manifest.json 里读 —— 那是唯一记录过 vcf/phenotype 实际路径的地方，
  // 不另存一份，免得页面记的和真实跑过的又对不上。
  function cachedInputs() {
    ensureFolders()
    const listOf = (dir, pattern, kind) => {
      if (!existsSync(dir)) return []
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
      return entries
        .filter((entry) => entry.isFile() && pattern.test(entry.name))
        .map((entry) => {
          const full = join(dir, entry.name)
          let size = 0
          try { size = statSync(full).size } catch { size = 0 }
          return { name: entry.name, path: rel(full), size, kind }
        })
        .sort((left, right) => right.size - left.size || left.name.localeCompare(right.name))
    }

    // 上一次用过的输入：取 createdAt 最新、且两个字段都在、且文件还在盘上的那一条。
    let last = null
    if (existsSync(outputRoot)) {
      const stamp = (entry) => {
        try { return String(JSON.parse(readFileSync(join(outputRoot, entry, 'manifest.json'), 'utf8')).createdAt ?? '') } catch { return '' }
      }
      const ids = readdirSync(outputRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
      ids.sort((left, right) => stamp(right).localeCompare(stamp(left)))
      for (const id of ids) {
        let manifest
        try { manifest = JSON.parse(readFileSync(join(outputRoot, id, 'manifest.json'), 'utf8')) } catch { continue }
        const vcfPath = typeof manifest.vcf === 'string' ? manifest.vcf : ''
        const phenotypePath = typeof manifest.phenotype === 'string' ? manifest.phenotype : ''
        if (!vcfPath || !phenotypePath) continue
        // 路径失存就别回填：页面直接填一个不存在的路径比空着更坑
        if (!existsSync(resolve(workspaceRoot, vcfPath)) || !existsSync(resolve(workspaceRoot, phenotypePath))) continue
        last = { run: id, vcf: vcfPath, phenotype: phenotypePath, createdAt: manifest.createdAt ?? null }
        break
      }
    }

    return {
      folders: { vcf: rel(vcfRoot), csv: rel(csvRoot), inputs: rel(inputsRoot), runs: rel(outputRoot) },
      vcf: listOf(vcfRoot, VCF, 'vcf'),
      csv: listOf(csvRoot, TABLE, 'table'),
      last,
    }
  }

  // 画曼哈顿图。assoc 可以是绝对路径，也可以是 gwas/runs/<id>/output/xxx.assoc.txt 这种相对路径。
  async function manhattan(request) {
    ensureFolders()
    const input = typeof request?.assoc === 'string' ? request.assoc.trim() : ''
    if (!input) throw new Error('请给出 assoc 结果文件路径')
    const assocPath = resolve(workspaceRoot, input)
    if (!existsSync(assocPath)) throw new Error(`assoc 文件不存在：${assocPath}`)
    if (!existsSync(python)) throw new Error(`缺少 Python 解释器：${python}（可用 GWAS_PYTHON 覆盖）`)
    if (!existsSync(plotScript)) throw new Error(`缺少绘图脚本：${plotScript}`)

    const title = typeof request?.title === 'string' && request.title.trim() ? request.title.trim() : basename(assocPath).replace(/\.assoc\.txt$/i, '')
    // 默认图就落在 assoc 旁边（即 gwas/runs/<id>/output/）
    const outputPath = request?.output
      ? resolve(workspaceRoot, request.output)
      : join(dirname(assocPath), `${basename(assocPath).replace(/\.assoc\.txt$/i, '')}.manhattan.png`)
    mkdirSync(dirname(outputPath), { recursive: true })

    const args = [plotScript, '--assoc', assocPath, '--output', outputPath, '--title', title]
    // 阈值：不传就交给 plot_manhattan.py **自动按 Bonferroni（0.05/可分析 SNP 数）算并画红线**。
  // 以前这里不传、脚本默认 0 = 不画线，于是出图脚注写 "no threshold"、图上也没有参考线，
  // 与技能文档「红色虚线阈值」不一致（已踩过）。要真的不要线，显式传 threshold: 0。
  if (Number.isFinite(request?.threshold) && request.threshold > 0) args.push('--threshold', String(request.threshold))
  else if (request?.threshold === 0) args.push('--threshold', '0')
    if (Number.isFinite(request?.maxPoints) && request.maxPoints > 0) args.push('--max-points', String(request.maxPoints))

    const { stdout } = await run(python, args, { cwd: workspaceRoot })
    // 脚本最后一行是 JSON 汇总
    const lastLine = stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? '{}'
    let summary = {}
    try { summary = JSON.parse(lastLine) } catch { summary = { raw: lastLine } }
    return {
      output: outputPath,
      relative: relative(workspaceRoot, outputPath).split('\\').join('/'),
      title,
      url: `/api/gwas/manhattan-image?path=${encodeURIComponent(relative(workspaceRoot, outputPath).split('\\').join('/'))}`,
      ...summary,
    }
  }

  async function start(request) {
    // ⚠ 并发锁必须在**任何 await 之前**同步占住。
    //
    // 以前是 `if (job?.state === 'running') throw` + 之后才 `job = {...}`，
    // 而中间隔着 `await validateInputs(...)`。两个请求同时到达时都看到 job 为 null，
    // 双双通过检查；随后各自跑自己的 IIFE，却**共用同一个 `job` 变量**：
    //   · A 的 `writeManifest(folderA, job)` 写进去的是已经被 B 换掉的快照 → 清单写错批次
    //   · B 的 `results` 数组里混进了 A 追加的行 → 一份清单引用两批结果
    // 现在改成同步占锁 + 每次写入都核对 id。
    if (running) throw new Error(`已有 GWAS 任务在运行${runningId ? `（${runningId}）` : ''}，请等待完成`)
    running = true
    let claimedId = ''
    try {
      const vcfPath = resolve(workspaceRoot, request.vcf)
      const phenotypePath = resolve(workspaceRoot, request.phenotype)
      const report = await validateInputs({ vcfPath, phenotypePath })
      if (!report.ok) throw new Error(report.issues.join('；'))
      for (const tool of [plink, gemma]) {
        if (!existsSync(tool)) throw new Error(`缺少可执行文件：${tool}`)
      }

      const wanted = Array.isArray(request.traits) && request.traits.length ? request.traits : report.traits.map((trait) => trait.name)
      const registered = new Set(report.traits.map((trait) => trait.name))
      const traits = wanted.filter((name) => registered.has(name))
      if (!traits.length) throw new Error('没有选中任何有效性状')

      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
      const id = request.name?.trim() ? request.name.trim().replace(/[^\w-]/g, '_') : `gwas-${stamp}`
      const folder = join(outputRoot, id)
      // 目录已存在就拒绝，**不管里面有没有 manifest.json**。
      //
      // 以前只判 manifest.json：一次失败的运行可能留下 geno.bed/fam + output/kinship
      // 却没写成 manifest（写清单是最后一步，中途崩就没了）。这种「残骸目录」被复用后，
      // 新一批会往同一个目录里写，旧的 assoc / 旧的曼哈顿图混进来 ——
      // 历史侧栏还会把旧图挂到这次运行名下，看起来像「这次跑出来的」。
      // GWAS 跑一次很贵，覆盖等于毁掉上次的产物，所以要求换个 name 或先移走。
      if (existsSync(folder) && readdirSync(folder).length) {
        throw new Error(
          `结果目录已存在且非空：${id}。`
          + `里面可能是上一次运行的残留（旧 assoc、旧曼哈顿图会被挂到这次结果上）。`
          + `请换一个 name，或先移走 data/GWAS/runs/${id}。`,
        )
      }
      mkdirSync(folder, { recursive: true })
      claimedId = id
      runningId = id

      // 本次运行的**本地快照**。所有更新都走 update()，它只在本 job 仍归自己时才写回，
      // 于是「任务被替换后旧任务还在写状态」这种串台不会发生。
      let snapshot = {
        id, folder, vcf: request.vcf, phenotype: request.phenotype, traits,
        stage: '准备', state: 'running', progress: 0, steps: [], results: [], report,
      }
      const update = (patch) => {
        if (job?.id !== id) return
        snapshot = { ...snapshot, ...patch }
        job = snapshot
      }
      job = snapshot

      const table = readPhenotypeTable(phenotypePath)
      const sampleColumn = sampleColumnOf(table)
      const phenotypeById = new Map()
      for (const row of table.rows) {
        const id2 = row[sampleColumn]
        if (id2) phenotypeById.set(id2, row)
      }

      ;(async () => {
        const results = []
        try {
          // 1. VCF → PLINK
          update({ stage: 'VCF 转 PLINK', progress: 5 })
          const bfile = join(folder, 'geno')
          await spawnRun(plink, ['--vcf', vcfPath, '--make-bed', '--out', bfile, '--double-id', '--allow-extra-chr', '--silent'], { cwd: folder })
          // PLINK 生成的 .fam 第 6 列是 -9（表型缺失）。GEMMA 读 fam 时会把它当表型，
          // 全缺失就报 "number of analyzed individuals equals 0" 直接退出码 3。
          // 真表型我们始终用 -p 单独提供，所以这里随便填一个非缺失值即可。
          const famLines = readFileSync(`${bfile}.fam`, 'utf8').split(/\r?\n/).filter((line) => line.trim())
          writeFileSync(`${bfile}.fam`, `${famLines.map((line) => {
            const cells = line.split(/\s+/)
            while (cells.length < 6) cells.push('0')
            cells[5] = '1'
            return cells.join(' ')
          }).join('\n')}\n`, 'ascii')
          update({ progress: 25, steps: [...snapshot.steps, { name: 'VCF 转 PLINK', state: 'done' }] })

          // 2. 按 PLINK 的 .fam 顺序排列表型值（GEMMA 按位置对应，不会按 ID 匹配）
          const famIds = readFileSync(`${bfile}.fam`, 'utf8').split(/\r?\n/).filter((line) => line.trim()).map((line) => line.split(/\s+/)[1])
          const vectors = new Map()
          for (const trait of traits) {
            const column = table.header.indexOf(trait)
            vectors.set(trait, famIds.map((sampleId) => {
              const row = phenotypeById.get(sampleId)
              const value = row?.[column]
              if (value === undefined || value === '' || /^(NA|NaN|na|null|NULL|-9)$/.test(value)) return 'NA'
              return Number.isFinite(Number(value)) ? String(Number(value)) : 'NA'
            }))
          }
          writeFileSync(join(folder, 'samples.txt'), `${famIds.join('\n')}\n`, 'ascii')

          // 3. 亲缘矩阵
          update({ stage: '计算亲缘矩阵', progress: 30 })
          await spawnRun(gemma, ['-bfile', bfile, '-gk', '1', '-o', 'kinship'], { cwd: folder, env: { ...process.env, PATH: `${dirname(gemma)};${process.env.PATH || ''}` } })
          const kinship = join(folder, 'output', 'kinship.cXX.txt')
          if (!existsSync(kinship)) throw new Error('亲缘矩阵没有生成')
          update({ progress: 40, steps: [...snapshot.steps, { name: '亲缘矩阵', state: 'done' }] })

          // 4. 逐性状跑 LMM
          for (let index = 0; index < traits.length; index += 1) {
            const trait = traits[index]
            update({ stage: `关联分析 ${trait}（${index + 1}/${traits.length}）`, progress: 40 + Math.round((index / traits.length) * 55) })
            const pheno = join(folder, `pheno_${trait}.txt`)
            writeFileSync(pheno, `${vectors.get(trait).join('\n')}\n`, 'ascii')
            const name = `gwas_${trait}`
            await spawnRun(gemma, ['-bfile', bfile, '-p', pheno, '-k', kinship, '-lmm', '4', '-o', name], { cwd: folder, env: { ...process.env, PATH: `${dirname(gemma)};${process.env.PATH || ''}` } })
            const assoc = join(folder, 'output', `${name}.assoc.txt`)
            const summary = await summarizeAssoc(assoc)
            results.push({ trait, assoc: relative(workspaceRoot, assoc).split('\\').join('/'), ...summary })
            update({ results: [...results] })
          }

          // ⚠ 一个 SNP 结果都没有时**不能算完成**。
          //
          // 以前只有「GEMMA 进程退出码非 0」才判失败。产物为空（表型全 NA、
          // 样本对不上、性状列全被过滤）时 GEMMA 可能正常退出但 assoc 里没有可用行，
          // 于是 `nSnp` 全是 0，任务仍然显示 `done` —— 用户看到绿色对勾，
          // 点进去却没有任何结果，会以为是自己不会看。
          const usable = results.filter((row) => Number(row.nSnp) > 0)
          if (!usable.length) {
            throw new Error(
              `全部 ${traits.length} 个性状都没有可用的 SNP 结果（assoc 为空或没有有效行）—— 这不是「跑完了」。`
              + '请检查表型表在能对上 VCF 的材料上是否真有数值，必要时重新 validate。',
            )
          }
          const skipped = results.filter((row) => !(Number(row.nSnp) > 0)).map((row) => row.trait)
          if (skipped.length) {
            update({ steps: [...snapshot.steps, { name: `无结果性状 ${skipped.length} 个（${skipped.slice(0, 3).join('、')}）`, state: 'warn' }] })
          }
          update({ stage: '完成', state: 'done', progress: 100, steps: [...snapshot.steps, { name: '关联分析', state: 'done' }] })
          writeManifest(folder, snapshot)
        } catch (error) {
          update({ state: 'error', error: error.message })
          writeManifest(folder, snapshot)
        } finally {
          // 只有本次任务仍持锁时才释放，避免把后来者的锁解掉
          if (runningId === id) { running = false; runningId = '' }
        }
      })()

      return { ...snapshot }
    } catch (error) {
      // 启动阶段就失败（校验不过、目录冲突…）：立刻还锁，否则之后再也起不来
      if (runningId === claimedId || !claimedId) { running = false; runningId = '' }
      throw error
    }
  }

  // 把一次运行的元信息落盘，历史侧边栏靠它列举。
  function writeManifest(folder, snapshot) {
    try {
      const traits = (snapshot.results ?? []).map((row) => ({
        trait: row.trait,
        assoc: row.assoc,
        nSnp: row.nSnp,
        minP: row.minP,
        below1e5: row.below1e5,
        lead: row.lead,
      }))
      writeFileSync(join(folder, 'manifest.json'), JSON.stringify({
        schema: 'seeds_gwas_run_v1',
        id: snapshot.id,
        createdAt: new Date().toISOString(),
        state: snapshot.state,
        error: snapshot.error ?? null,
        vcf: snapshot.vcf,
        phenotype: snapshot.phenotype,
        samples: snapshot.report?.matched ?? null,
        genotypeSamples: snapshot.report?.genotype?.sampleCount ?? null,
        traits,
      }, null, 2), 'utf8')
    } catch { /* 写不进就算了，不影响运行结果 */ }
  }

  // ── 历史结果 ──────────────────────────────────────────────────
  // 侧边栏数据源，三类都收：
  //   A) 新流水线产物  <workspace>/gwas/runs/<id>/manifest.json
  //   B) 旧批次的清单  <workspace>/gwas/**/MANHATTAN_FULL_MANIFEST.json（如 20261026_full）
  //   C) 没有任何清单、只有一堆图片的目录（兜底，按文件名推性状）
  function history() {
    ensureFolders()
    const runs = []

    // A）新跑的结果
    if (existsSync(outputRoot)) {
      for (const entry of readdirSync(outputRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const folder = join(outputRoot, entry.name)
        const manifestPath = join(folder, 'manifest.json')
        let manifest = null
        if (existsSync(manifestPath)) {
          try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) } catch { manifest = null }
        }
        const figures = figuresIn(folder)
        const traits = manifest?.traits?.length
          ? manifest.traits.map((row) => ({
            trait: row.trait,
            assoc: row.assoc ?? null,
            minP: row.minP ?? null,
            lead: row.lead?.rs ?? null,
            image: figures.get(row.trait) ?? null,
          }))
          : [...figures.entries()].map(([trait, image]) => ({ trait, assoc: null, minP: null, lead: null, image }))
        if (!traits.length) continue
        runs.push({
          id: manifest?.id ?? entry.name,
          source: 'pipeline',
          label: manifest?.id ?? entry.name,
          createdAt: manifest?.createdAt ?? null,
          // 没有 manifest.json 就**不知道**这次跑到哪一步 —— 不能默认写 'done'。
          // 残留目录（中途崩溃、只留下 assoc 与图）以前会被显示成「完成」，
          // 用户点进去看到的数字无法判断是不是完整结果。现在标 'unknown'，
          // 前端据 state 显示「未登记」而不是打勾。
          state: manifest?.state ?? 'unknown',
          error: manifest?.error ?? null,
          samples: manifest?.samples ?? null,
          vcf: manifest?.vcf ?? null,
          phenotype: manifest?.phenotype ?? null,
          folder: relative(workspaceRoot, folder).split('\\').join('/'),
          traits,
          figureCount: figures.size,
        })
      }
    }

    // B）旧批次清单 + C）裸图片目录
    if (existsSync(gwasRoot)) {
      for (const manifestPath of findFiles(gwasRoot, /^MANHATTAN.*MANIFEST\.json$/i, 3)) {
        try {
          const data = JSON.parse(readFileSync(manifestPath, 'utf8'))
          const folder = dirname(manifestPath)
          const traits = (data.traits ?? []).map((row) => ({
            trait: row.trait,
            assoc: row.source ?? null,
            minP: row.min_p ?? null,
            lead: row.lead_snp ?? null,
            validity: row.validity ?? null,
            hits: row.bonferroni_hits ?? null,
            image: row.png ? imageRef(row.png) : (figuresIn(folder).get(row.trait) ?? null),
          }))
          // 清单里没写样本数时，从 source_scope 里抠一个 n=98
          const scope = String(data.source_scope ?? '')
          const sampleMatch = scope.match(/(\d+)\s+(?:matched\s+)?genotypes/i)
          runs.push({
            id: `batch-${basename(folder)}`,
            source: 'batch',
            label: basename(folder),
            createdAt: data.generated_at ?? null,
            state: 'done',
            error: null,
            samples: sampleMatch ? Number(sampleMatch[1]) : null,
            vcf: null,
            phenotype: null,
            folder: relative(workspaceRoot, folder).split('\\').join('/'),
            scope,
            threshold: data.bonferroni_alpha ?? null,
            traits,
            figureCount: traits.filter((row) => row.image).length,
          })
        } catch { /* 单个清单坏了就跳过 */ }
      }

      // C）没有清单的图片目录
      // 已经被 B 覆盖的目录、以及只为「装子目录」而存在的父目录都要跳过，
      // 否则 manhattan_plot 会连同它的 4 个子目录一起被重复列好几遍。
      // gwas/runs 与 gwas/inputs 是流水线自己的目录，也不该当成历史批次。
      const covered = new Set(runs.map((run) => run.folder))
      const skip = new Set([
        relative(workspaceRoot, outputRoot).split('\\').join('/'),
        relative(workspaceRoot, inputsRoot).split('\\').join('/'),
      ])
      const allDirs = findDirs(gwasRoot, 2).map((dir) => relative(workspaceRoot, dir).split('\\').join('/'))
      const parents = new Set()
      for (const dir of allDirs) {
        const parts = dir.split('/')
        for (let index = 1; index < parts.length; index += 1) parents.add(parts.slice(0, index).join('/'))
      }
      for (const rel of allDirs) {
        if (covered.has(rel) || parents.has(rel) || skip.has(rel)) continue
        // 子目录里已经有清单列过了，就别再从父目录重复一遍
        if ([...covered].some((folder) => folder.startsWith(rel + '/'))) continue
        const dir = resolve(workspaceRoot, rel)
        const figures = figuresIn(dir)
        if (figures.size < 2) continue
        runs.push({
          id: `figs-${basename(dir)}`,
          source: 'figures',
          label: basename(dir),
          createdAt: null,
          state: 'done',
          error: null,
          samples: null,
          vcf: null,
          phenotype: null,
          folder: rel,
          traits: [...figures.entries()].map(([trait, image]) => ({ trait, assoc: null, minP: null, lead: null, image })),
          figureCount: figures.size,
        })
      }
    }

    // 新的排前面
    runs.sort((left, right) => String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')))
    return runs
  }

  // 目录里的曼哈顿图，key 是性状名（从文件名里去掉后缀猜测）
  function figuresIn(folder) {
    const figures = new Map()
    if (!existsSync(folder)) return figures
    const walk = (dir, depth) => {
      if (depth > 2) return
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) { walk(full, depth + 1); continue }
        if (!/\.(png|pdf)$/i.test(entry.name)) continue
        if (!/manhattan/i.test(entry.name)) continue
        if (/\.pdf$/i.test(entry.name)) continue // 只列 PNG，PDF 在详情里给路径
        // 从文件名还原性状名。要同时兼容几种命名：
        //   gwas_seed_area.manhattan.png        （本页流水线产物）
        //   instance_count_manhattan_full.png   （旧批次）
        //   confidence_mean_manhattan.png       （旧的一版）
        const trait = entry.name
          .replace(/\.png$/i, '')
          .replace(/[._-]manhattan([._-].*)?$/i, '')  // 去掉 manhattan 及其后的后缀
          .replace(/^gwas_/i, '')                      // 去掉流水线加的前缀
          .trim()
        if (!trait) continue
        if (!figures.has(trait)) figures.set(trait, imageRef(full))
      }
    }
    walk(folder, 0)
    return figures
  }

  // 路径 → 可直接给 <img> 用的代理地址
  function imageRef(absolutePath) {
    const rel = relative(workspaceRoot, absolutePath).split('\\').join('/')
    return { path: rel, url: `/api/gwas/history-image?path=${encodeURIComponent(rel)}` }
  }

  function findFiles(dir, pattern, depth) {
    const found = []
    const walk = (current, level) => {
      if (level > depth) return
      let entries
      try { entries = readdirSync(current, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        const full = join(current, entry.name)
        if (entry.isDirectory()) walk(full, level + 1)
        else if (pattern.test(entry.name)) found.push(full)
      }
    }
    walk(dir, 0)
    return found
  }

  function findDirs(dir, depth) {
    const found = []
    const walk = (current, level) => {
      if (level > depth) return
      let entries
      // 注意这里是 current 而不是外层 dir，否则每层都会重新扫根目录
      try { entries = readdirSync(current, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const full = join(dir, entry.name)
        found.push(full)
        walk(full, level + 1)
      }
    }
    walk(dir, 0)
    return found
  }

  return { validate: validateInputs, start, manhattan, history, inputs: cachedInputs, current: () => job, tools: toolReport }
}
