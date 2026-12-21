// 「过程目录 → 模型库」的归档。
//
// 训练产物的两段式约定（见 runStore.js）：
//   ① 训练过程中所有阶段先落在 **过程目录** `data/run/runNN/<阶段>/<seed>/`；
//   ② 训练成功后只把**最终阶段**自动抄一份进 **模型库** `data/model/`。
//
// 问题在于第 ② 步只覆盖最终阶段，而且模型库清单（`paperModels.finalStagesOnly`）
// 只认论文交付路径 —— 于是中间阶段、以及自动归档出来的副本，**在模型库里根本选不到**，
// 想「拿刚训好的 FQ 当下一轮起点」就做不到，训练链到这一步就断了。
//
// 这个模块补的就是这一段：
//   · listProcess()      列出过程目录里每个 run 的每个阶段，标出「已归档 / 未归档」；
//   · archiveToLibrary() 把指定的 run + 阶段抄进 data/model/（沿用 runStore.archiveStage）；
//   · libraryEntries()   把 data/model 里归档出来的包变成**模型库条目**，
//                        这样它们会出现在左侧模型库、并能被选作下一轮的起始权重。
//
// 三条硬规则：
//   ① 归档是**复制**，不移动 —— 过程目录是训练现场，删了就没法复查。
//   ② 不改 runStore.archiveStage 的命名规则（`<runId>__<阶段>__<seed>`），
//      已有归档副本要保持同一个名字，否则重复归档会生成两份。
//   ③ 读不到 nc 就写 null，不猜。界面上显示 `—` 比显示一个错的类数好得多。
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { archiveStage, findPackages, listRuns, modelRootOf, runRootOf, stageNamePart, stageOfPath, STAGE_ORDER } from './runStore.js'
import { inside } from './datasetSets.js'

export const PROCESS_LABEL = '过程目录'
export const LIBRARY_LABEL = '模型库'

export function processRootOf(root) {
  return runRootOf(root)
}

export function libraryRootOf(root) {
  return modelRootOf(root)
}

const posix = (value) => String(value).replaceAll('\\', '/')

function yamlScalar(text, key) {
  // yaml.dump 默认在 80 列处折行，长路径会被拆成两行：
  //     data: E:\...\stages\Bitter
  //       Gourd\training.yaml
  // 旧实现只用单行正则取第一条匹配，于是路径被截断成 `...\stages\Bitter`，
  // existsSync 必然失败 → 类数读不到。凡是**名字带空格的作物**（Bitter Gourd、
  // Bottle Gourd、Wax Gourd…）全部中招。现在把缩进续行拼回去。
  const lines = String(text ?? '').split(/\r?\n/)
  const pattern = new RegExp(`^(\\s*)${key}\\s*:\\s*(.*)$`)
  for (let index = 0; index < lines.length; index += 1) {
    const match = pattern.exec(lines[index])
    if (!match) continue
    const baseIndent = match[1].length
    let value = match[2].trim()
    // value 为空说明下一层是嵌套映射，不是折行的标量 → 当作读不到
    if (!value) return null
    const quoted = value.startsWith('"') || value.startsWith("'")
    for (let next = index + 1; next < lines.length; next += 1) {
      const line = lines[next]
      if (!line.trim()) break
      const indent = line.length - line.trimStart().length
      if (indent <= baseIndent) break                       // 回到同级 → 该键结束
      if (/^\s*[\w.-]+\s*:/.test(line)) break                // 新的键 → 不是续行
      value += line.trim()                                  // 折行续接（YAML 用空格拼）
      // 引号字符串闭合了就不用再拼
      if (quoted && (value.endsWith('"') || value.endsWith("'"))) break
    }
    return value.trim().replace(/^['"]|['"]$/g, '')
  }
  return null
}

// 权重的真实输出类数：从包内 args.yaml → data yaml 的 nc 读。
// 读不到返回 null（不是 4、也不是 0）—— 界面显示 `—`。
export function classCountOfPackage(root, packageFolder) {
  try {
    const argsFile = join(packageFolder, 'args.yaml')
    if (!existsSync(argsFile)) return null
    const dataPath = yamlScalar(readFileSync(argsFile, 'utf8'), 'data')
    // 两条路，顺序不能反：
    //   ① 包里自带的 `data.yaml` —— 打包时把 args.yaml 引用的那份抄了进来（见
    //      tools/make-standalone.mjs）。这是**唯一能跨机器拿到 nc** 的来源：
    //      args.yaml 里记的是训练那台机器的绝对路径，换台机器必然越界。
    //   ② args.yaml 的 `data` —— 只在它落在工作区内时才读（开发机上正常，包内几乎没有）。
    // 越界一律当读不到（返回 null，界面显示 `—`），而不是去读原机器上的文件。
    const local = join(packageFolder, 'data.yaml')
    const dataFile = existsSync(local) ? local : (dataPath ? resolve(root, dataPath) : null)
    if (!dataFile || !inside(root, dataFile) || !existsSync(dataFile)) return null
    const nc = yamlScalar(readFileSync(dataFile, 'utf8'), 'nc')
    return nc != null && Number.isFinite(Number(nc)) ? Number(nc) : null
  } catch { return null }
}

function ptFilesOf(folder) {
  const weights = join(folder, 'weights')
  if (!existsSync(weights)) return []
  try {
    return readdirSync(weights, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.pt'))
      .map((entry) => entry.name)
      .sort()
  } catch { return [] }
}

/** runStore 的归档命名：`<runId>__<阶段>__<seed>`（无 seed 时两段），阶段里的空格写成下划线。 */
export function archiveNameOf(root, runId, packageFolder, order = []) {
  const seedPart = relative(root, packageFolder).split(/[/\\]|__/).filter((part) => /^seed_\d+$/.test(part)).at(-1)
  const stage = stageOfPath(relative(root, packageFolder), order)
  return [runId, stage ? stageNamePart(stage) : null, seedPart].filter(Boolean).join('__')
}

/** 某个 run 在 config.json 里声明的训练顺序。 */
function declaredOrderOfRun(run) {
  const order = run?.config?.order
  return Array.isArray(order) ? order.filter((name) => typeof name === 'string' && name.trim()) : []
}

/**
 * 过程目录总览：每个 run 的每个阶段包，附「是否已在模型库里」。
 * 只读，供页面渲染「归档」列表。
 */
export function listProcess(root, { runId = '' } = {}) {
  const library = libraryRootOf(root)
  const runs = listRuns(root)
    .filter((run) => !runId || run.id === runId)
    .map((run) => {
      const runFolder = join(runRootOf(root), run.id)
      const declared = declaredOrderOfRun(run)
      const stages = findPackages(runFolder).map((packageFolder) => {
        const name = archiveNameOf(root, run.id, packageFolder, declared)
        const target = join(library, name)
        const ptFiles = ptFilesOf(packageFolder)
        const weights = ptFiles.map((file) => posix(relative(root, join(packageFolder, 'weights', file))))
        const best = weights.find((path) => /(^|\/)best\.pt$/i.test(path)) ?? weights[0] ?? null
        return {
          stage: stageOfPath(relative(root, packageFolder), declared),
          seed: /seed_\d+/.exec(relative(root, packageFolder).split(/[/\\]|__/).join(' '))?.[0] ?? null,
          path: posix(relative(root, packageFolder)),
          weights,
          best,
          hasWeights: ptFiles.length > 0,
          classCount: classCountOfPackage(root, packageFolder),
          // 归档目标与状态：界面上「已归档」要能点开看，不能只说一句「已完成」
          archiveName: name,
          archivePath: posix(relative(root, target)),
          archived: existsSync(target) && ptFilesOf(target).length > 0,
        }
      })
      // 阶段顺序以**这次运行声明的顺序**为准；不在声明里才退回协议四类。
      // 以前写死 {GL:0,FQ:1,HL:2,HG:3}，其余 15 个阶段全是 undefined→99，顺序完全丢失。
      const order = declared.length ? declared : STAGE_ORDER
      const rankOf = (stage) => {
        const index = order.findIndex((name) => String(name).toLowerCase() === String(stage ?? '').toLowerCase())
        return index < 0 ? 99 : index
      }
      stages.sort((left, right) => rankOf(left.stage) - rankOf(right.stage) || String(left.seed).localeCompare(String(right.seed)))
      return {
        id: run.id,
        path: posix(relative(root, runFolder)),
        experiment: run.experiment,
        family: run.family,
        createdAt: run.config?.createdAt ?? null,
        stages,
        archivedCount: stages.filter((stage) => stage.archived).length,
        pendingCount: stages.filter((stage) => !stage.archived).length,
      }
    })
  return {
    processRoot: posix(relative(root, processRootOf(root))),
    libraryRoot: posix(relative(root, libraryRootOf(root))),
    // 没有任何阶段包的 run 不列出：它既没有可归档的东西，卡片上也只能是空的。
    //
    // 这一条是为了自包含包里的 `data/run/run14`：它里面只有论文 PHENO 条目引用的
    // `HG/checkpoints`，不是本应用训练出来的（没有 completed.json，也不符合阶段包布局），
    // 不滤掉就会在「过程目录」里显示一张什么也没有的卡片。
    runs: runs.filter((run) => run.stages.length > 0),
  }
}

/**
 * 把过程目录里某个 run 的某个阶段归档进模型库。
 * 复用 runStore.archiveStage（命名与幂等规则保持一致），再补一份元信息。
 *
 * 为什么补元信息：archiveStage 写的 run.json 只有来源路径，没有 nc / 阶段 / 指标。
 * 模型库条目要显示「nc=19 / 阶段 FQ / e40」，这些得在归档时算好写下来，
 * 否则每次列表都要重新推一遍，还推不准（data yaml 可能已被删）。
 */
export function archiveToLibrary(root, { runId, stage, note = '' } = {}) {
  if (typeof runId !== 'string' || !/^run\d{2,}$/.test(runId)) throw new Error('run 编号不合法（应形如 run01）')
  const runFolder = join(runRootOf(root), runId)
  if (!existsSync(runFolder)) throw new Error(`过程目录里没有这个批次：${runId}`)
  // 阶段不再只允许协议四类：20 类链的阶段就是作物名。
  // 允许集合 = 该 run 声明过的顺序 ∪ 协议四类，否则正常批次会被“阶段只能取 GL / FQ / HL / HG”拦住。
  let declared = []
  try {
    const config = JSON.parse(readFileSync(join(runFolder, 'config.json'), 'utf8'))
    if (Array.isArray(config?.order)) declared = config.order.filter((name) => typeof name === 'string' && name.trim())
  } catch { declared = [] }
  const allowed = [...declared, ...STAGE_ORDER]
  const normalized = (value) => String(value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, ' ')
  if (!allowed.some((name) => normalized(name) === normalized(stage))) {
    throw new Error(`阶段 ${stage} 不在这个批次的训练顺序里（可选：${allowed.join(' / ')}）`)
  }
  const packages = findPackages(runFolder).filter((folder) => normalized(stageOfPath(relative(root, folder), declared)) === normalized(stage))
  if (!packages.length) throw new Error(`${runId} 里没有 ${stage} 阶段的训练包`)

  const archived = archiveStage(root, { runId, stage, order: declared, note })
  if (!archived) throw new Error(`归档失败：${runId} / ${stage}`)

  // 逐包补元信息：以「归档目标名」为准回填，保证和 runStore 的命名一致。
  const details = []
  for (const packageFolder of packages) {
    const name = archiveNameOf(root, runId, packageFolder, declared)
    const target = join(libraryRootOf(root), name)
    if (!existsSync(target)) continue
    const ptFiles = ptFilesOf(target)
    const weights = ptFiles.map((file) => posix(relative(root, join(target, 'weights', file))))
    const best = weights.find((path) => /(^|\/)best\.pt$/i.test(path)) ?? weights[0] ?? null
    const classCount = classCountOfPackage(root, packageFolder)
    const seed = /seed_\d+/.exec(relative(root, packageFolder).split(/[/\\]|__/).join(' '))?.[0] ?? null
    const meta = {
      id: name,
      sourceRun: runId,
      stage,
      seed,
      classCount,
      best,
      weights,
      sourcePath: posix(relative(root, packageFolder)),
      kind: 'archived-from-process',
      archivedAt: new Date().toISOString(),
      note: note || `${PROCESS_LABEL} ${runId} / ${stage} 归档`,
    }
    // 与 run.json 并存：run.json 保留 runStore 的原始语义（sourceRun 用于早停判定），
    // library.json 是本模块的补充元信息。两者冲突时以 run.json 为准。
    writeFileSync(join(target, 'library.json'), JSON.stringify(meta, null, 2), 'utf8')
    details.push({ ...meta, archivePath: posix(relative(root, target)) })
  }
  return { runId, stage, archived, details }
}

/** 某个归档包是不是「归档来的」（有 library.json 或 run.json 里的 archived 标记）。 */
function archivedMeta(target) {
  for (const name of ['library.json', 'run.json']) {
    const file = join(target, name)
    if (!existsSync(file)) continue
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'))
      if (data && typeof data === 'object') return data
    } catch { /* 坏文件就当没有 */ }
  }
  return null
}

/**
 * 模型库里由「归档」产生的条目，形状与 paperModels 的 listEntry 对齐，
 * 这样 /api/checkpoints 把它们并进论文目录后，左侧模型库、训练起始权重、
 * 预测页的模型下拉都能直接认。
 *
 * 只收**含 weights/*.pt 的目录**，且必须有归档元信息 —— 手工扔进 data/model 的
 * 杂项目录不该被当成模型。
 */
export function libraryEntries(root) {
  const library = libraryRootOf(root)
  if (!existsSync(library)) return []
  const entries = []
  for (const entry of readdirSync(library, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const target = join(library, entry.name)
    const ptFiles = ptFilesOf(target)
    if (!ptFiles.length) continue
    const meta = archivedMeta(target)
    if (!meta) continue
    const weights = ptFiles.map((file) => posix(relative(root, join(target, 'weights', file))))
    const best = weights.find((path) => /(^|\/)best\.pt$/i.test(path)) ?? weights[0]
    const classCount = typeof meta.classCount === 'number' ? meta.classCount : classCountOfPackage(root, target)
    // 空基线（未在本工作区训练过的初始权重，如 ultralytics 的 yolo11n-seg）：
    // 它的 role 是「训练起点 / 对照」，不是「一个能用的模型」，所以单独标一个 isBaseline，
    // 后面的名称 / 分组 / 无指标说明都跟着它走，并且 usableModelEntry 对它放行。
    const isBaseline = meta.kind === 'empty-baseline'
    // 交付模型（如 31 类 A4v31、19 类 MCL v3.1 三 seed）：论文/实验已经定稿的外部权重包。
    // 与「本地训练归档」区分开，是因为它们的用途相反：归档是「我刚训出来的」，
    // 交付模型是「拿去做对照与复现的定稿权重」。
    const isDelivered = meta.kind === 'delivered-model'
    const stage = typeof meta.stage === 'string' ? meta.stage : stageOfPath(entry.name)
    const seed = typeof meta.seed === 'string' ? meta.seed : (/seed_\d+/.exec(entry.name)?.[0] ?? null)
    // 类别表：以前这里写死成 `[]`，于是任何 nc>4 的条目都会被 usableModelEntry 挡在模型库外
    // （那条规则要求「多类必须说得出见过哪些类」）。交付的多类权重包自己带类别表，读它。
    const declaredClasses = Array.isArray(meta.classes)
      ? meta.classes.filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim())
      : []
    const declaredClassIds = Array.isArray(meta.seenClassIds)
      ? meta.seenClassIds.filter((id) => Number.isInteger(id))
      : declaredClasses.map((_, index) => index)
    let metrics = null
    try {
      const lines = readFileSync(join(target, 'results.csv'), 'utf8').trim().split(/\r?\n/)
      const headers = lines[0].split(',').map((value) => value.trim())
      const last = lines.at(-1).split(',').map((value) => value.trim())
      const metricIndex = headers.indexOf('metrics/mAP50-95(M)')
      const epochIndex = headers.indexOf('epoch')
      if (metricIndex >= 0) metrics = { map5095: Number(last[metricIndex]), epoch: epochIndex >= 0 ? Number(last[epochIndex]) : null }
    } catch { metrics = null }
    entries.push({
      id: `library:${entry.name}`,
      // 基线 / 交付模型自带人读的显示名（library.json 的 name）；训练归档仍用「阶段 · 目录名」
      name: (isBaseline || isDelivered) ? (meta.name || entry.name) : `${stage ?? '训练'} · ${entry.name}`,
      group: 'LIB',
      groupLabel: isBaseline ? '空基线' : (isDelivered ? '交付模型' : '本地训练归档'),
      family: 'LIB',
      algorithm: isBaseline ? '空基线' : (isDelivered ? '交付模型' : '本地训练归档'),
      stage,
      seed,
      epoch: Number.isFinite(metrics?.epoch) ? metrics.epoch : (Number.isFinite(meta.epoch) ? meta.epoch : null),
      plannedEpochs: Number.isFinite(meta.plannedEpochs) ? meta.plannedEpochs : null,
      completedEpochs: Number.isFinite(metrics?.epoch) ? metrics.epoch : (Number.isFinite(meta.epoch) ? meta.epoch : null),
      completion: isBaseline ? '空基线' : (isDelivered ? '已定稿' : '本地训练'),
      resolution: Number.isFinite(meta.imgsz) ? meta.imgsz : null,
      map5095: Number.isFinite(metrics?.map5095) ? metrics.map5095 : null,
      rawMap5095: null,
      runBestMap5095: Number.isFinite(metrics?.map5095) ? metrics.map5095 : null,
      ap95: null,
      rawAp95: null,
      map: Number.isFinite(metrics?.map5095) ? metrics.map5095 : null,
      boundary: null,
      nc: classCount,
      // 交付模型包自带类别表时用它；归档包没有就仍是空数组（旧行为）
      classes: declaredClasses,
      seenClasses: declaredClasses,
      seenClassIds: declaredClassIds,
      perClass: null,
      deployedPerClass: null,
      rawPerClass: null,
      balance: { enabled: null, irpd: null, lambdaByClass: null, lambdaValues: [], replayRatio: null, replayTotal: null, currentCount: null, feedbackMetric: null },
      allClasses: declaredClasses,
      allClassIds: declaredClassIds,
      metricNote: typeof meta.metricNote === 'string' ? meta.metricNote : null,
      code: posix(relative(root, target)),
      path: posix(relative(root, target)),
      checkpoint: best,
      weights,
      type: isBaseline ? '空基线' : (isDelivered ? '交付模型' : '本地训练归档'),
      status: '文件存在',
      description: meta.note ?? '',
      noScoreReason: Number.isFinite(metrics?.map5095)
        ? null
        : (isBaseline ? '空基线没有训练指标：它未在本工作区训练，只作为训练起始权重' : '这个归档包没有 results.csv，未记录 5095 指标'),
      protocol: isBaseline
        ? `外部导入的初始权重（${meta.importedFrom ?? '未记录来源'}）；未在本工作区训练，指标不参与论文口径统计`
        : (isDelivered
          ? `交付权重包：${meta.importedFrom ?? '未记录来源'}；SHA256 ${meta.sha256 ?? '未登记'}，指标口径见${meta.metricSource ?? '包内登记'}`
          : `由 ${meta.sourceRun ?? '过程目录'} 的 ${stage ?? '?'} 阶段归档；本地训练产物，不与论文交付权重混算`),
      thesis: typeof meta.thesis === 'string' ? meta.thesis : null,
      // 关键：标成库条目，左侧模型库才会列它
      isLibraryEntry: true,
      // 空基线：前端据此把它归到「单类上限」那档（基线属于对照，不跟联合权重混排），
      // 同时侧栏显示「未训练」而不是「e未知 ·」
      isBaseline,
      // GL 阶段权重可以当 B08 链的起点；其它阶段不行（链从 FQ 起）
      isGl: stage === 'GL',
      fixedGlTools: stage === 'GL',
      isSegmenter: true,
      isAuxiliary: false,
      params: { imageSize: Number.isFinite(meta.imgsz) ? meta.imgsz : null },
      pipeline: isBaseline
        ? ['空基线', entry.name]
        : (isDelivered
          ? ['交付模型', meta.family ?? null, stage ?? null].filter(Boolean)
          : ['本地训练归档', meta.sourceRun ?? null, stage ?? null].filter(Boolean)),
      sourceRun: meta.sourceRun ?? null,
      archivedAt: meta.archivedAt ?? null,
      isArchived: true,
      // 交付模型标记：详情页据此说明「这是定稿权重，不是本次刚训出来的」
      isDelivered,
    })
  }
  return entries.sort((left, right) => String(right.archivedAt ?? '').localeCompare(String(left.archivedAt ?? '')) || left.id.localeCompare(right.id))
}

/** 统计：给页面显示「过程目录 N 个批次 / 已归档 M 个包」。 */
export function summarize(root) {
  const process = listProcess(root)
  const entries = libraryEntries(root)
  return {
    processRoot: process.processRoot,
    libraryRoot: process.libraryRoot,
    runs: process.runs.length,
    pending: process.runs.reduce((sum, run) => sum + run.pendingCount, 0),
    archived: entries.length,
  }
}

// 一个条目到底能不能进模型库。
//
// 三条判据，各自对应一种**页面自相矛盾**的状态：
//
//   ⓪ 空基线（`isBaseline`）直接放行。它本来就没有「能识别哪些种子类」这回事 ——
//      未在本工作区训练过，nc 读不到、见过 0 类都是**事实**而不是数据缺失。
//      它的用途是训练起点 / 对照，和「一个拿来推理的模型」不是一回事，
//      下面两条判据对它没有意义。放行后它由前端归到「单类上限」那档。
//
//   ① `nc` 必须是正整数。读不到 nc 时页面只能写「不适用」，而「不适用」的权重
//      没法判断输出几类 —— 选它训练等于盲赌。这类条目通常也不是分割器（SAM 后端、
//      选图 CNN），或者归档包里没有任何声明类别数的文件（实测 34 个归档包里有 25 个
//      连 data yaml 都不在了，无从推断）。
//
//   ② `nc > 4` 时 `seenClasses` 不能为空。十九类增量链的 `nc` 恒为 19，
//      光看 nc 说明不了「这个阶段学到第几个类」；见过 0 类说明这批指标根本没落盘，
//      页面会显示「该阶段已见 0/19 类」—— 一个既不告诉你类别、也没有指标的空条目。
//      `nc <= 4` 时不加这条：固定四类桶与单类模型，nc 本身就是完整描述，
//      它们的逐类明细本来就不必存在（A0 的 19 个 nc=1 模型、本地归档的 nc=4 包）。
//
// 只在**进模型库**这一层过滤，不动 paperModelCatalog 与 libraryEntries 的原始输出：
// 详情页、统计、测试仍然要看得到全部条目，否则「为什么它不在库里」无从回答。
export function usableModelEntry(entry) {
  if (entry?.isBaseline) return true
  const nc = entry?.nc
  if (typeof nc !== 'number' || !Number.isFinite(nc) || nc < 1) return false
  if (nc > 4 && !(Array.isArray(entry.seenClasses) && entry.seenClasses.length)) return false
  return true
}

// ── 内部用：判断目录是不是「看起来像训练包」────────────────────────────
// 该函数目前未被导出使用，保留是因为 runStore.findPackages 的判定更严格
// （要求 weights/*.pt），而这里需要的是「有目录结构但没有权重」的失败态。
export function hasWeights(folder) {
  try { return statSync(join(folder, 'weights')).isDirectory() && ptFilesOf(folder).length > 0 } catch { return false }
}
