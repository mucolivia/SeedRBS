<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { AlertTriangle, ChevronLeft, ChevronRight, FolderOpen, Image as ImageIcon, Pause, Play, RefreshCw, Ruler, Trash2, Eye, Pencil, BarChart3, ScanEye } from 'lucide-vue-next'
import { t } from './i18n.js'
import { gradeRows, metricColumns, numberOf, percentText, quantile } from './phenotypeGrade.js'
import GradePreview from './GradePreview.vue'

const props = defineProps({
  selectedModel: { type: Object, required: true },
  // 精简布局（表型测量页）：只去掉页面级的多余信息，面板本身的功能（checkpoint、
  // 参数、全部操作按钮）一个不少。仅影响外壳留白与结果框占位。
  compact: { type: Boolean, default: false },
})
const models = ref([])
const currentModel = computed(() => models.value.find((entry) => entry.id === props.selectedModel.id))
const checkpoints = computed(() => currentModel.value?.checkpoints ?? [])
const checkpoint = ref('')
// 当前权重的类别数（nc）：由服务端从训练目录的 data yaml 里读出，读不到时为 null。
const modelNc = computed(() => checkpoints.value.find((entry) => entry.id === checkpoint.value)?.nc ?? currentModel.value?.nc ?? null)
const ncHint = computed(() => (modelNc.value == null ? t('该权重的数据集 YAML 不可达，未能确定类别数') : t('该模型输出的类别数（nc）')))
// 文件夹只显示目录名：路径太长会把整行撑开。
function folderName(path) {
  if (!path) return ''
  const parts = String(path).split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] ?? ''
}
const source = ref('')
const output = ref('')
const imageSize = ref(props.selectedModel.params?.imageSize || props.selectedModel.resolution || 1280)
const confidence = ref(0.25)
const iou = ref(0.7)
const browser = ref(null)
const browserTarget = ref('source')
const job = ref(null)
const gallery = ref({ folder: '', images: [] })
const raw = ref({ files: [], archived: false })
const measurement = ref(null)
// 测量进度（后端按「描边预览张数 / 总张数」算）。以前只有 running/done，
// 页面上只能写「正在测量」，用户看不出到底跑到哪了。
const measureProgress = ref(null)
const galleryMode = ref('outlines')
const index = ref(0)
const playing = ref(false)
const message = ref('')
let pollTimer
let slideTimer
const currentImage = computed(() => gallery.value.images[index.value])

// ── 内置示例图 ────────────────────────────────────────────────────────
// 为什么需要：磁盘上的预测产物目录名固定（YOLO预测结果 / 描边结果 / 测量结果），
// 不含模型名；换模型不重跑就会看到上一个模型的结果。而且分级面板默认挂的是
// 最近一份归档，其中 `paper-GL118-Fig4-7` 那份**根本没有 _mm 列**（来源是外部
// CSV 导入），于是指标下拉只有 px —— 看起来就像「所有模型都是一张 px 图」。
//
// 约定：
//   · 图与元数据都在 `public/samples/phenotype/`（静态资源，build 会带走），
//     由 `tools/make_phenotype_sample.py` 生成；
//   · **只有登记在下面的模型才显示**，其余模型照旧是空占位；
//   · 示例图只在「还没有本次预测结果」时出现，不覆盖真实结果。
const PHENOTYPE_SAMPLES = {
  // A4 = 选图 + Balance/IRPD + SeedSAM + MCL v3.1，论文主结果那一条
  'paper:A4:s18': {
    label: 'A4 · MCL v3.1 · s18 · GL',
    // 分级叠加图：x 轴是 mm（三个尺寸指标共享一条毫米轴，未归一化）
    grade: {
      src: '/samples/phenotype/A4-s18-grade-mm.jpg',
      manifest: '/samples/phenotype/A4-s18-grade-mm.json',
    },
    // 描边 + 比例尺标注：看清「毫米是怎么来的」
    outline: {
      src: '/samples/phenotype/A4-s18-0000_mother_train_GL_26.jpg',
      manifest: '/samples/phenotype/A4-s18-0000_mother_train_GL_26.json',
    },
  },
}
const sampleSpecimen = computed(() => PHENOTYPE_SAMPLES[props.selectedModel?.id] ?? null)
// 两张示例各自读自己的元数据：分级图记 px_per_mm 分布与区间，描边图记逐实例 mm。
const sampleMeta = ref({ grade: null, outline: null })
watch(sampleSpecimen, async (sample) => {
  sampleMeta.value = { grade: null, outline: null }
  if (!sample) return
  const target = sample
  await Promise.all(['grade', 'outline'].map(async (kind) => {
    const spec = target[kind]
    if (!spec) return
    try {
      const response = await fetch(spec.manifest)
      if (!response.ok) return
      const data = await response.json()
      // 防止「换了示例图但元数据还是上一次的」
      if (sampleSpecimen.value === target) sampleMeta.value = { ...sampleMeta.value, [kind]: data }
    } catch { /* 元数据缺失不影响看图 */ }
  }))
}, { immediate: true })

async function api(url, options) {
  const response = await fetch(url, options)
  const text = await response.text()
  if (!response.ok) throw new Error(text || t('请求失败 {status}', { status: response.status }))
  return JSON.parse(text)
}

function move(offset) {
  if (gallery.value.images.length) index.value = (index.value + offset + gallery.value.images.length) % gallery.value.images.length
}

async function loadGallery(path, mode = 'outlines') {
  galleryMode.value = mode
  gallery.value = await api(`/api/prediction/gallery?path=${encodeURIComponent(mode === 'measurement' ? `${path}/测量结果` : path)}`)
  index.value = 0
  playing.value = gallery.value.images.length > 1
}

async function previewOutput() {
  message.value = ''
  try { await loadGallery(output.value) }
  catch (error) { message.value = error.message }
}

async function poll() {
  try {
    const data = await api('/api/prediction')
    job.value = data.job
    raw.value = data.raw
    measurement.value = data.measurement
    measureProgress.value = data.measureProgress ?? null
    if (job.value?.state !== 'running') {
      clearInterval(pollTimer)
      pollTimer = null
      if (job.value?.state === 'done' && job.value.model === props.selectedModel.id) await loadGallery(job.value.output)
      if (job.value?.state === 'error') message.value = job.value.error || t('预测失败')
    }
  } catch (error) { clearInterval(pollTimer); pollTimer = null; message.value = error.message }
}

async function pollMeasurement() {
  try {
    const data = await api('/api/prediction')
    measurement.value = data.measurement
    measureProgress.value = data.measureProgress ?? null
    if (measurement.value?.state === 'running') { setTimeout(pollMeasurement, 900); return }
    if (measurement.value?.state === 'done') {
      // 本次测量跑完了，就从归档切过来 —— 页面以后说的都是刚测的这份。
      // 必须记下 id：下载按钮靠它锁定「正在看的这一批」，
      // 否则再测一次之后同一个按钮会下到另一批的文件。
      measurementSource.value = { kind: 'live', id: measurement.value.id ?? '' }
      await loadGallery(job.value.output, 'measurement')
    } else message.value = measurement.value?.error || t('测量失败')
  } catch (error) { message.value = error.message }
}

async function action(path) {
  message.value = ''
  try {
    if (path === 'raw/delete' && !confirm(t('确定删除 {n} 份原始 YOLO TXT？此操作无法撤销。', { n: raw.value.files.length }))) return
    const result = await api(`/api/prediction/${path}`, { method: 'POST' })
    if (path === 'measure') { measurement.value = result; setTimeout(pollMeasurement, 900) }
    else {
      raw.value = (await api('/api/prediction')).raw
      if (path === 'raw/view') message.value = t('已生成 {n} 份 Labelme JSON；原始 TXT 已移至 txt/ 备份。', { n: result.count })
      else message.value = t('已删除 {n} 份原始 TXT。', { n: result.count })
    }
  } catch (error) { message.value = error.message }
}

async function openLabelme() {
  try {
    const result = await api('/api/prediction/labelme', { method: 'POST' })
    message.value = t('Labelme 已启动，加载 {n} 张原图。', { n: result.imagesCount })
  } catch (error) { message.value = error.message }
}

function downloadMeasurements() {
  // 默认每张图占一行；材料级 GWAS 需先对齐材料编号。
  window.open(`/api/prediction/measurement/phenotypes.csv${csvQuery.value}`, '_blank', 'noopener')
}

function downloadFeatures() {
  // 逐实例明细，用于核对每个检出实例的尺寸/形状。
  window.open(`/api/prediction/measurement/features.csv${csvQuery.value}`, '_blank', 'noopener')
}

// ── 分级（按手选区间统计比例 + 出图）────────────────────────────
// 统计在前端实时算（改一个数字立刻出结果），画图才走后端（要 matplotlib）。
// 两边共用 src/phenotypeGrade.js 的区间定义与 features.csv，所以数字不会打架。
const rows = computed(() => measurement.value?.report?.rows ?? [])
const metricList = computed(() => metricColumns(measurement.value?.report?.features ?? []))

// ── 结果来源 ────────────────────────────────────────────────
// 分级只依赖一份 features.csv，没有理由非得「这次会话刚跑过测量」才能看。
// 所以默认读最近一次归档测量（data/measurements/<id>/），页面上标明来源；
// 一旦本次测量跑完，立刻换成本次结果（measurementSource.kind 变成 live）。
//
// ⚠ 2026-12-04：**自动挂归档只对登记过的模型开放**（当前只有 A4，
// 即 PHENOTYPE_SAMPLES 里那些）。
// 原因：`data/measurements/` 是全局目录，与当前选中的模型毫无关系 ——
// 以前 A1/A2/A3 一打开就看到同一张分级图，被误读成「所有模型的结果都一样」。
// 现在其它模型保持空面板，等真的跑完一次预测 + 测量再显示。
const measurementSource = ref(null)   // { kind:'archive', id, createdAt, images, instances, model } | { kind:'live' }
const archiveList = ref([])
const archiveLoading = ref(false)
const archiveError = ref('')

// 归档选择器的值：只有 archive 态才有值（live 态在 <option> 里显示「本次测量结果」）
const archiveId = computed(() => (measurementSource.value?.kind === 'archive' ? measurementSource.value.id : ''))
// live 结果也要带 id：以前只有归档态带 `?archive=`，live 态不带，
// 于是服务端只能取「内存里最近一次测量」。连着测两次之后
// （A 测完 → 又测了 B → 页面还显示 A），同一个下载按钮会从 A 变成 B 的文件。
// 带上测量任务 id 后，服务端先按 id 认「是不是当前这次」，不是就去归档找，
// 找不到就报错 —— 不会再静默换成另一批。
const measurementId = computed(() => {
  const source = measurementSource.value
  if (source?.kind === 'archive') return source.id
  if (source?.kind === 'live') return source.id ?? measurement.value?.id ?? ''
  return ''
})
const csvQuery = computed(() => {
  const id = measurementId.value
  return id ? `?archive=${encodeURIComponent(id)}` : ''
})
const sourceLabel = computed(() => {
  const source = measurementSource.value
  if (!source) return ''
  if (source.kind === 'live') return t('本次测量结果')
  return t('归档结果 {id}（{images} 张 / {n} 个实例）', {
    id: source.id, images: source.images ?? '?', n: source.instances ?? '?',
  })
})
// 归档不是当前模型跑的，就必须说出来 —— 否则那些数字会被当成这个模型的成绩。
const sourceModelMismatch = computed(() => {
  const source = measurementSource.value
  if (source?.kind !== 'archive' || !source.model) return null
  const current = props.selectedModel?.id
  return current && source.model !== current ? source.model : null
})

async function loadArchives() {
  try { archiveList.value = await api('/api/prediction/measurement/archives') }
  catch { archiveList.value = [] }
}

/**
 * 读一份归档测量结果当作当前数据源。
 *
 * 传空值时按「对当前模型最有意义」的那份挑：
 *   ① 优先同一模型跑的（manifest.model 与当前选中一致）；
 *   ② 其次优先有毫米列的（做过比例尺定标）；
 *   ③ 都没有就取最新一份。
 * 这样 A4 打开时看到的是能用 mm 的那份，而不是最新但只有像素的导入结果。
 *
 * 读不到不算错误：页面照旧显示「先跑一次预测」，只是没有默认数据。
 */
async function loadArchive(id = '') {
  archiveLoading.value = true
  archiveError.value = ''
  try {
    if (!archiveList.value.length) await loadArchives()
    const current = props.selectedModel?.id
    const candidates = archiveList.value
    const target = id
      || candidates.find((entry) => entry.model && entry.model === current)?.id
      || candidates.find((entry) => entry.hasMm)?.id
      || candidates[0]?.id
    if (!target) return false
    const summary = candidates.find((entry) => entry.id === target) ?? {}
    const report = await api(`/api/prediction/measurement/archive?id=${encodeURIComponent(target)}`)
    measurement.value = report
    measurementSource.value = {
      kind: 'archive', id: target,
      createdAt: summary.createdAt ?? null,
      images: report.report?.images ?? null,
      instances: report.report?.instances ?? null,
      model: summary.model ?? null,
    }
    return true
  } catch (error) {
    archiveError.value = error.message
    return false
  } finally { archiveLoading.value = false }
}


const gradeMetric = ref('')
const gradeMin = ref('')
const gradeMax = ref('')
const gradeBusy = ref(false)
const gradeError = ref('')
const gradeChart = ref(null)   // { src, metric, metrics, normalize, min, max, preview }
const gradeShowRows = ref(false)
// 多性状叠图：主指标（gradeMetric）仍决定区间与统计，其余只作为对照曲线。
const gradeTraits = ref([])        // 选中的性状（不含主指标自身也无妨，后端会去重）
// **默认归一化**：打开页面就该看到几条曲线叠在一起的形状，而不是只有主指标的
// 一根原始单位柱形。窄幅性状（如 circularity 只有 0.876–0.928）在原始单位下
// 会被压成一条直线，归一化后形状才看得出来。
const gradeNormalize = ref(true)
const gradeTraitOpen = ref(false)
// 交互预览：出图后可进入，点性状按钮看单条曲线与该性状的数字。
const gradePreviewOpen = ref(false)

// 默认叠上去的几个性状（按优先级取前三个真正存在的）
const DEFAULT_OVERLAY = ['feret_max_mm', 'feret_min_mm', 'circularity', 'maturity_proxy']

// 选中的性状里去重并吸掉主指标，得到真正额外叠上去的曲线
const extraTraits = computed(() => gradeTraits.value.filter((name) => name && name !== gradeMetric.value))
const gradeIsMulti = computed(() => extraTraits.value.length > 0)
// 单位不一致时必须归一化，否则横轴会把 mm 和 0–1 的比例摆在一起
const gradeMixedUnits = computed(() => {
  const units = new Set([gradeMetric.value, ...extraTraits.value].map(unitOf))
  return units.size > 1
})

function unitOf(name) {
  if (!name) return ''
  if (/_mm2$/.test(name) || /^area_mm/.test(name)) return 'mm2'
  if (/_mm$/.test(name)) return 'mm'
  if (/_px$/.test(name) || /_px_mean$/.test(name)) return 'px'
  return 'ratio'
}

// 区间变了或性状变了，旧图就对不上了，先清掉避免看错
watch([gradeTraits, gradeNormalize], () => { gradeChart.value = null }, { deep: true })
// 换了数据来源（归档 ↔ 本次测量、或换另一份归档），旧图也一定对不上
watch(measurementSource, () => { gradeChart.value = null; gradeShowRows.value = false }, { deep: true })

function toggleTrait(name, checked) {
  if (name === gradeMetric.value) return
  const set = new Set(gradeTraits.value)
  if (checked) set.add(name)
  else set.delete(name)
  // 最多 12 条：再多颜色就分不清，后端也会拒。
  gradeTraits.value = [...set].slice(0, 11)
  // 只要还有叠加曲线就保持归一化：mm 与 0–1 的比例不能摆在同一根刻度上。
  if (gradeTraits.value.length > 0) gradeNormalize.value = true
}

/**
 * 摆好默认视图：主指标之外再叠三条对照曲线，并开归一化。
 *
 * 为什么要默认叠：只画主指标时「多性状」这个功能等于不存在，用户得先知道
 * 有个「叠加更多性状」的按钮才会去找。默认叠上、默认归一化，形状差异一眼可见。
 */
function applyDefaultTraits() {
  const list = metricList.value
  if (!list.length) { gradeTraits.value = []; return }
  const primary = list.includes(gradeMetric.value) ? gradeMetric.value : list[0]
  const overlay = DEFAULT_OVERLAY
    .filter((name) => name !== primary && list.includes(name))
    .slice(0, 3)
  gradeTraits.value = overlay
  gradeNormalize.value = overlay.length > 0
}

// 自动出图：「交互预览」按钮需要有图才有数据，不自动画的话新用户找不到入口。
let autoDrawTimer
let defaultsKey = ''
function scheduleAutoDraw() {
  clearTimeout(autoDrawTimer)
  autoDrawTimer = setTimeout(() => {
    if (gradeChart.value || gradeBusy.value || !gradeReady.value) return
    drawGradeChart()
  }, 320)
}

// 测量换了/首次出结果时，自动选一个「有物理单位优先」的指标，并预填一个居中区间：
// 全量区间等于「100%」，用户看不出差别，所以默认给中间 50% 的 IQR。
watch(metricList, (list) => {
  if (gradeMetric.value && list.includes(gradeMetric.value)) return
  gradeMetric.value = list[0] ?? ''
})
watch(gradeMetric, (metric) => {
  gradeChart.value = null
  gradeError.value = ''
  const values = rows.value.map((row) => numberOf(row[metric])).filter((value) => value !== null).sort((a, b) => a - b)
  if (!values.length) { gradeMin.value = ''; gradeMax.value = ''; return }
  gradeMin.value = String(roundNice(quantile(values, 25)))
  gradeMax.value = String(roundNice(quantile(values, 75)))
}, { immediate: true })

// 数据一就绪就摆好默认视图并自动出图（切归档 / 本次测量跑完都走这条）。
// 用 report 对象本身做去重键：同一份数据重复赋值不会把用户的选择重置掉。
let defaultsFor = null
watch(measurement, (value) => {
  if (value?.state !== 'done' || !value.report?.rows?.length) return
  if (defaultsFor === value.report) return
  defaultsFor = value.report
  applyDefaultTraits()
  scheduleAutoDraw()
})

// 区间边界取整到合适位数，避免输入框里出现 123.45678901
function roundNice(value) {
  if (!Number.isFinite(value)) return ''
  const magnitude = Math.abs(value)
  if (magnitude >= 100) return Math.round(value)
  if (magnitude >= 10) return Math.round(value * 10) / 10
  return Math.round(value * 100) / 100
}

const grade = computed(() => gradeRows(rows.value, {
  metric: gradeMetric.value,
  min: gradeMin.value === '' ? null : gradeMin.value,
  max: gradeMax.value === '' ? null : gradeMax.value,
}))

const gradeReady = computed(() => Boolean(gradeMetric.value) && grade.value.total > 0)
// 分级面板是否显示：三件事同时成立才显示 ——
//   ① 有一份 measurement 报告（live 或归档）；
//   ② 该报告对**当前选中的模型**成立：
//        · live  —— 必须是这个模型跑的（measurement.model 与选中一致）；
//        · archive —— 只对登记过示例的模型（PHENOTYPE_SAMPLES）开放，
//                     否则 A1/A2/A3 一打开就看到同一张全局归档的图；
//   ③ 指标与区间可用（gradeReady）。
// 以前只看 ①③，于是 A3 也能看到 A4/A0 那批全局归档的分级图。
const gradeSourceUsable = computed(() => {
  const source = measurementSource.value
  if (!source) return false
  if (source.kind === 'live') {
    const owner = measurement.value?.model ?? null
    return !owner || owner === props.selectedModel?.id
  }
  return Boolean(sampleSpecimen.value)
})
const gradeVisible = computed(() => measurement.value?.state === 'done' && gradeReady.value && gradeSourceUsable.value)
const gradeShare = computed(() => percentText(grade.value.inRange, grade.value.total))
// 「位置坐标」：区间两端落在分布的第几分位 —— 说明这个切法切在了哪
const gradeSpan = computed(() => {
  const { position, stats } = grade.value
  if (!stats.count) return ''
  const low = position.lower === null ? 0 : position.lowerPercentile
  const high = position.upper === null ? 100 : position.upperPercentile
  return t('区间覆盖第 {low}–{high} 百分位', {
    low: low.toFixed(1), high: high.toFixed(1),
  })
})

async function drawGradeChart() {
  gradeBusy.value = true
  gradeError.value = ''
  // 旧图一换，打开着的预览就是上一张的数据了，先关掉
  gradePreviewOpen.value = false
  try {
    const traits = [gradeMetric.value, ...extraTraits.value].filter(Boolean)
    const payload = {
      metric: gradeMetric.value,
      metrics: traits.length > 1 ? traits : undefined,
      normalize: gradeIsMulti.value ? gradeNormalize.value : undefined,
      min: gradeMin.value === '' ? null : Number(gradeMin.value),
      max: gradeMax.value === '' ? null : Number(gradeMax.value),
      // 看着哪一批就画哪一批。以前只有归档态传 archive，live 态省略 ——
      // 服务端于是取「内存里最近一次测量」，连续测两次之后
      // 页面显示 A、画出来的图却来自 B。measurementId 同时覆盖两种状态。
      archive: measurementId.value || undefined,
    }
    gradeChart.value = await api('/api/prediction/grade-chart', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    })
  } catch (error) { gradeError.value = error.message }
  finally { gradeBusy.value = false }
}

/**
 * 预览里拖动区间后回写：「应用为分级区间」把两个数带回来，并立刻重画。
 *
 * 为什么不在预览里直接调接口：拖动时每一下都出一张 PNG 又慢又闪。
 * 预览里实时算比例，只有确认了才落地成图，这样图与现在界面上的区间一定一致。
 */
function applyPreviewBand({ min, max }) {
  gradeMin.value = min === null || min === undefined ? '' : String(min)
  gradeMax.value = max === null || max === undefined ? '' : String(max)
  drawGradeChart()
}

// 坐标列展示成「(x, y)」，缺失时给 —，不要显示 0 假装测到了
function coord(value) {
  const number = numberOf(value)
  return number === null ? '—' : number.toFixed(0)
}

// 长短径优先用毫米（可跨图比较），没有定标就退回像素并带单位标注，
// 免得同一列里一半 mm 一半 px 却看不出来。朝向附在末尾，省一列宽度。
function feretSize(item) {
  const angle = numberOf(item.feret_angle_deg)
  const suffix = angle === null ? '' : ` @${angle.toFixed(0)}°`
  const maxMm = numberOf(item.feret_max_mm)
  const minMm = numberOf(item.feret_min_mm)
  if (maxMm !== null && minMm !== null) {
    return `${maxMm.toFixed(2)} × ${minMm.toFixed(2)} mm${suffix}`
  }
  const maxPx = numberOf(item.feret_max_px)
  const minPx = numberOf(item.feret_min_px)
  if (maxPx !== null && minPx !== null) {
    return `${maxPx.toFixed(0)} × ${minPx.toFixed(0)} px${suffix}`
  }
  return '—'
}

// 统计量按量级选位数：面积可能上万，圆度只有 0.xx。
// 一律 4 位有效数字，避免「0.8」把 0.8231 的差别抹掉。
function fmt(value) {
  const number = numberOf(value)
  if (number === null) return '—'
  if (number === 0) return '0'
  const magnitude = Math.abs(number)
  const digits = magnitude >= 1000 ? 0 : magnitude >= 100 ? 1 : magnitude >= 1 ? 2 : 3
  return number.toFixed(digits)
}

// ── 比例尺定标状态 ────────────────────────────────────────────
// _mm / _mm2 列只在该图找到右下角 1000μm 比例尺时才有值。
// 界面上必须说清楚「定了几张、多少 px/mm、有没有漏」，否则用户会拿
// 像素值和毫米值混着比较 —— 不同拍摄距离下那完全没有可比性。
const calibration = computed(() => {
  const report = measurement.value?.report?.scale_bar
  if (!report) return null
  const withBar = report.images_with_bar ?? 0
  const withoutBar = report.images_without_bar ?? 0
  const range = Array.isArray(report.px_per_mm_range) ? report.px_per_mm_range : null
  return {
    withBar,
    withoutBar,
    median: report.px_per_mm_median,
    // 同一批里放大倍数不一致时单独说明：这说明有人混了两次拍摄
    varies: Boolean(range && range.length === 2 && range[0] !== range[1]),
    range,
  }
})

const calibrationText = computed(() => {
  const info = calibration.value
  if (!info || !info.withBar) return t('未找到比例尺，本次只有像素值')
  const base = t('{n} 张已定标 · {px} px/mm', {
    n: info.withBar, px: Number(info.median).toFixed(1),
  })
  return info.varies
    ? `${base}${t('（范围 {min}–{max}，逐图不同）', { min: info.range[0].toFixed(1), max: info.range[1].toFixed(1) })}`
    : base
})

async function launch() {
  message.value = ''
  try {
    job.value = await api('/api/prediction', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: props.selectedModel.id, checkpoint: checkpoint.value, source: source.value, output: output.value, imageSize: imageSize.value, confidence: confidence.value, iou: iou.value }) })
    gallery.value = { folder: '', images: [] }
    if (job.value.state === 'running') pollTimer = setInterval(poll, 900)
    else message.value = job.value.error || t('预测未启动')
  } catch (error) { message.value = error.message }
}

async function browse(path) {
  try { browser.value = await api(`/api/prediction/browse?path=${encodeURIComponent(path || '')}`); message.value = '' }
  catch (error) {
    if (path && browserTarget.value === 'output' && !browser.value) {
      try {
        browser.value = await api('/api/prediction/browse')
        message.value = t('输出目录尚不存在：可手动输入新目录路径，预测开始时会创建；也可选择已有文件夹。')
        return
      } catch { /* Keep the original path error. */ }
    }
    message.value = error.message
  }
}

function selectFolder() {
  if (browserTarget.value === 'source') source.value = browser.value.path
  else output.value = browser.value.path
  browser.value = null
}

watch(checkpoints, (list) => { checkpoint.value = list[0]?.id || '' })
watch(playing, (active) => { clearInterval(slideTimer); if (active) slideTimer = setInterval(() => move(1), 3000) })
onMounted(async () => {
  try {
    const data = await api('/api/prediction')
    models.value = data.models
    job.value = data.job
    raw.value = data.raw
    measurement.value = data.measurement
    measureProgress.value = data.measureProgress ?? null
    if (job.value?.state === 'running') pollTimer = setInterval(poll, 900)
    if (job.value?.state === 'done' && job.value.model === props.selectedModel.id) await loadGallery(job.value.output)
  } catch (error) { message.value = error.message }
  // 本次会话跑完过测量 → 直接用本次结果，**但必须是这个模型跑的**。
  // measureJob 记了 model；不是当前模型的（A3 测完切到 A4）就不能算数。
  // 否则只有**登记过示例的模型**（当前 A4）才自动挂一份归档：
  // `data/measurements/` 与当前选中的模型无关，所有模型都自动挂会让 A1/A2/A3
  // 一打开就看到同一张分级图，被误读成「所有模型结果一样」。
  // 其它模型保持空面板 —— 跑完一次预测 + 测量后 measurement 变 done，面板自然出现。
  const owner = measurement.value?.model ?? null
  if (measurement.value?.state === 'done' && (!owner || owner === props.selectedModel.id)) {
    // 同样要记 id：刷新页面后下载按钮也不能飘到别的批次。
    measurementSource.value = { kind: 'live', id: measurement.value.id ?? '' }
  } else if (sampleSpecimen.value) {
    await loadArchive()
  }
})
onBeforeUnmount(() => { clearInterval(pollTimer); clearInterval(slideTimer) })
</script>

<template>
  <div class="prediction-workbench" :class="{ compact }">
    <div class="prediction-heading">
      <div><span class="eyebrow">SEGMENTATION OUTLINES</span><h2>{{ t('调用当前模型预测') }}</h2></div>
      <!-- 基础参数：只留 imgsz 与 nc（类别数），贴在标题右侧 -->
      <div class="base-params" :aria-label="t('基础参数')">
        <span class="base-label">{{ t('基础参数') }}</span>
        <label class="param-chip" :title="t('推理时的输入图像尺寸，须为 32 的倍数')">
          <span>imgsz</span>
          <input v-model.number="imageSize" type="number" min="320" max="2048" step="32" :aria-label="t('图像尺寸 imgsz')" />
        </label>
        <span class="param-chip readonly" :title="ncHint">
          <span>nc</span>
          <strong>{{ modelNc ?? '—' }}</strong>
        </span>
      </div>
    </div>
    <!-- 两个文件夹只在选中后显示目录名，不展开完整路径（完整路径放在悬停提示里） -->
    <div class="folder-bar">
      <button v-for="target in ['source', 'output']" :key="target" class="folder-chip" type="button"
        :class="{ filled: (target === 'source' ? source : output) }"
        :title="(target === 'source' ? source : output) || (target === 'source' ? t('选择输入文件夹') : t('选择输出文件夹'))"
        @click="browserTarget = target; browse(target === 'source' ? source : output)">
        <FolderOpen :size="15" />
        <span class="chip-label">{{ target === 'source' ? t('输入文件夹') : t('输出文件夹') }}</span>
        <strong class="chip-value">{{ folderName(target === 'source' ? source : output) || t('未选择') }}</strong>
        <ChevronRight :size="14" class="chip-go" />
      </button>
    </div>
    <div v-if="browser" class="prediction-browser"><div class="browser-heading"><strong>{{ browserTarget === 'source' ? t('选择输入文件夹') : t('选择输出文件夹') }}</strong><span>{{ browser.path }}</span></div><div class="prediction-actions"><button class="outline-button" type="button" :disabled="browser.parent === browser.path" @click="browse(browser.parent)"><ChevronLeft :size="15" />{{ t('上一级') }}</button><button class="outline-button" type="button" @click="browse(browser.path)"><RefreshCw :size="15" />{{ t('刷新') }}</button><button class="primary-button" type="button" @click="selectFolder"><FolderOpen :size="15" />{{ t('选择当前目录') }}</button><button class="outline-button" type="button" @click="browser = null">{{ t('取消') }}</button></div><div class="browser-folders"><button v-for="folder in browser.folders" :key="folder.path" type="button" @click="browse(folder.path)"><FolderOpen :size="15" />{{ folder.name }}</button></div></div>
    <div class="prediction-actions"><button class="primary-button" type="button" :disabled="!checkpoint || job?.state === 'running'" @click="launch"><Play :size="15" />{{ job?.state === 'running' ? t('正在预测') : t('开始预测') }}</button><button class="outline-button" type="button" :disabled="!job || job.state !== 'done' || job.model !== selectedModel.id" @click="loadGallery(job.output, 'outlines')"><Eye :size="15" />{{ t('查看描边图库') }}</button><button class="outline-button" type="button" :disabled="!raw.files.length || raw.archived" @click="action('raw/view')"><Eye :size="15" />{{ t('查看原始结果') }}</button><button class="outline-button" type="button" :disabled="!raw.files.length || raw.archived" @click="action('raw/delete')"><Trash2 :size="15" />{{ t('删除原始 TXT') }}</button><button class="outline-button" type="button" :disabled="!raw.archived" @click="openLabelme"><Pencil :size="15" />{{ t('用 Labelme 打开') }}</button><button class="outline-button" type="button" :disabled="!job || job.state !== 'done' || (!raw.files.length && !raw.archived) || measurement?.state === 'running'" @click="action('measure')"><Ruler :size="15" />{{ measurement?.state === 'running' ? t('正在测量 {done}/{total}', { done: measureProgress?.done ?? 0, total: measureProgress?.total ?? '?' }) : t('开始测量') }}</button><button class="outline-button" type="button" :disabled="measurement?.state !== 'done'" @click="downloadMeasurements">{{ t('下载逐图表型 CSV') }}</button><button class="outline-button" type="button" :disabled="measurement?.state !== 'done'" @click="downloadFeatures">{{ t('下载逐实例明细 CSV') }}</button></div>
    <p class="prediction-note">{{ t('本页导出轮廓测量值，不包含对人工真值的自动评价。phenotypes.csv 按图像输出，每张图片一行。用于材料级 GWAS 前，请按材料汇总逐图结果并核对 VCF 样本编号。') }}</p>
    <div v-if="job?.model === selectedModel.id" class="prediction-status" :class="job.state"><strong>{{ job.state === 'running' ? t('预测进行中') : job.state === 'done' ? t('预测已完成') : t('预测失败') }} · {{ t('{done}/{total} 张', { done: job.completed, total: job.total }) }}</strong><div class="progress-track"><span :style="{ width: `${job.total ? 100 * job.completed / job.total : 0}%` }"></span></div><small>{{ job.output }}</small></div>
    <!-- 换模型后必须说清楚「现在看到的是谁的图」。
         预测产物目录是固定的（output/YOLO预测结果、描边结果、测量结果），**不含模型名**，
         所以不重新跑预测就去看图库，看到的还是上一个模型的描边 —— 而界面又不显示
         旧状态（上面那条 v-if 已把它藏起来），很容易被当成「所有模型结果都一样」。
         以前「查看描边图库」只校验 job.state==='done'，正是这个误解的来源。 -->
    <p v-else-if="job?.state === 'done'" class="prediction-note prediction-stale" role="status">
      <AlertTriangle :size="14" />
      <span>{{ t('磁盘上的描边结果来自另一个模型（{model}）。换模型后请重新点「开始预测」，否则看到的是旧结果。', { model: job.model }) }}</span>
    </p>
    <p v-if="currentModel?.note" class="prediction-note">{{ currentModel.note }}</p><p v-if="message" role="alert" class="prediction-note prediction-error">{{ message }}</p>
    <div v-if="gallery.images.length" class="prediction-gallery"><div class="gallery-heading"><strong>{{ gallery.folder }}</strong><span>{{ galleryMode === 'measurement' ? t('测量结果') : t('描边结果') }} · {{ index + 1 }}/{{ gallery.images.length }} · {{ currentImage.name }}</span></div><div class="gallery-viewer"><button type="button" :title="t('上一张')" @click="move(-1)"><ChevronLeft :size="22" /></button><img :src="currentImage.src" :alt="currentImage.name" /><button type="button" :title="t('下一张')" @click="move(1)"><ChevronRight :size="22" /></button></div><div class="thumbnail-strip"><button v-for="(image, position) in gallery.images" :key="image.name" type="button" :class="{ current: index === position }" @click="index = position"><img :src="image.src" :alt="image.name" /><span>{{ image.name }}</span></button></div><button class="outline-button" type="button" @click="playing = !playing"><Pause v-if="playing" :size="15" /><Play v-else :size="15" />{{ playing ? t('暂停轮播') : t('自动轮播') }}</button></div>
    <!-- 内置示例：只在「该模型有登记、且还没有本次预测结果」时显示。
         上方那张是分级叠加图（x 轴 mm），下面是描边 + 比例尺标注。
         两张都标「示例」，不冒充本次结果。 -->
    <figure v-else-if="sampleSpecimen" class="sample-specimen">
      <figcaption class="sample-head">
        <span class="sample-badge">{{ t('示例') }}</span>
        <strong>{{ t('分级叠加图：三个尺寸指标共用一条毫米轴') }}</strong>
        <em>{{ sampleSpecimen.label }}</em>
      </figcaption>
      <!-- 不用 loading="lazy"：这个面板在独立滚动容器里，浏览器会把懒加载的图
           判定成“未进视口”而一直不加载（实测 currentSrc 为空、naturalWidth=0）。
           两张图共约 1.2 MB，且本来就是要人一眼看到的，没有延迟加载的价值。 -->
      <img :src="sampleSpecimen.grade?.src" :alt="t('示例图：A4 分级叠加图，x 轴为毫米')" />
      <figcaption class="sample-foot">
        <template v-if="sampleMeta.grade">
          <span>{{ t('区间 {min}–{max} mm 命中 {percent}%（{inside}/{total} 个实例）· 比例尺 {px} px/mm', {
            min: sampleMeta.grade.band?.min,
            max: sampleMeta.grade.band?.max,
            percent: sampleMeta.grade.band?.percent,
            inside: sampleMeta.grade.band?.inside,
            total: sampleMeta.grade.band?.total,
            px: sampleMeta.grade.scaleBar?.px_per_mm_median,
          }) }}</span>
          <span v-if="sampleMeta.grade.scaleBar?.varies" class="sample-warn">
            {{ t('该批 px/mm 在 {lo}–{hi} 之间浮动（逐图定标），不是单一系数。', {
              lo: sampleMeta.grade.scaleBar.px_per_mm_min,
              hi: sampleMeta.grade.scaleBar.px_per_mm_max,
            }) }}
          </span>
        </template>
        <span class="sample-warn">{{ t('该图仅作界面示例，正式指标以运行产物为准。') }}</span>
      </figcaption>

      <figcaption class="sample-head sample-head--second">
        <span class="sample-badge">{{ t('示例') }}</span>
        <strong>{{ t('描边与自动比例尺定标') }}</strong>
      </figcaption>
      <img :src="sampleSpecimen.outline?.src" :alt="t('示例图：A4 描边与比例尺定标')" />
      <figcaption class="sample-foot">
        <template v-if="sampleMeta.outline">
          <span>{{ t('比例尺 {px} px/mm（{um} μm/px）· 检出 {n} 个实例', {
            px: sampleMeta.outline.scaleBar?.px_per_mm,
            um: sampleMeta.outline.scaleBar?.um_per_px?.toFixed(1),
            n: sampleMeta.outline.instanceCount,
          }) }}</span>
        </template>
        <span class="sample-warn">{{ t('该图仅作界面示例，正式指标以运行产物为准。') }}</span>
      </figcaption>
    </figure>
    <!-- 精简模式：结果框始终占位，跑完预测后原地换成描边结果 -->
    <div v-else-if="compact" class="prediction-gallery gallery-placeholder" :aria-label="t('预测结果')">
      <ImageIcon :size="30" :stroke-width="1.6" class="placeholder-icon" />
      <strong>{{ job?.state === 'running' ? t('正在预测，结果稍后显示在这里') : t('预测结果会显示在这里') }}</strong>
      <span>{{ t('选好输入与输出文件夹，点「开始预测」') }}</span>
    </div>

    <!-- 定标状态：说清楚这次是像素还是毫米，以及定了几张 -->
    <p v-if="gradeVisible && calibration" class="calibration-note" :class="{ warn: !calibration.withBar || calibration.withoutBar }">
      <Ruler :size="14" />
      <span>{{ calibrationText }}</span>
      <em v-if="calibration.withoutBar">{{ t('另有 {n} 张没有比例尺，只有像素值，不能与已定标的行直接比较', { n: calibration.withoutBar }) }}</em>
    </p>

    <!-- 分级：按手选区间看比例、看区间落在分布的哪一段、看命中实例的坐标 -->
    <section v-if="gradeVisible" class="grade-block" :aria-label="t('分级')">
      <div class="grade-head">
        <h3><BarChart3 :size="15" />{{ t('分级') }}</h3>
      </div>

      <!-- 结果来源：默认挂最近一次归档，跑完本次测量后自动切过来 -->
      <div class="grade-source" :class="{ archived: measurementSource?.kind === 'archive' }">
        <FolderOpen :size="13" />
        <span>{{ sourceLabel }}</span>
        <select
          v-if="archiveList.length"
          :value="archiveId" :aria-label="t('切换归档测量结果')"
          :disabled="archiveLoading"
          @change="loadArchive($event.target.value)"
        >
          <option v-if="!archiveId" value="">{{ t('本次测量结果') }}</option>
          <option v-for="item in archiveList" :key="item.id" :value="item.id">{{ item.id }}</option>
        </select>
        <em v-if="measurementSource?.kind === 'archive'">{{ t('硬盘上的历史结果，重跑一次测量会自动切到本次结果') }}</em>
        <em v-else-if="measurementSource?.kind === 'live'">{{ t('可切到任意一份归档结果对照') }}</em>
      </div>
      <!-- 归档不是当前模型跑的，就必须写出来。否则这些数字会被当成这个模型的成绩。 -->
      <p v-if="sourceModelMismatch" class="prediction-note prediction-stale" role="status">
        <AlertTriangle :size="14" />
        <span>{{ t('这份归档由 {model} 产生，不是当前选中的模型。看数值可以，比较能力不行。', { model: sourceModelMismatch }) }}</span>
      </p>
      <p v-if="archiveError" class="prediction-note prediction-error">{{ archiveError }}</p>

      <div class="grade-controls">
        <label class="compact-input grade-metric">
          <span>{{ t('指标') }}</span>
          <select v-model="gradeMetric">
            <option v-for="name in metricList" :key="name" :value="name">{{ name }}</option>
          </select>
        </label>
        <label class="compact-input grade-edge">
          <span>{{ t('下限') }}</span>
          <input v-model="gradeMin" type="number" step="any" :placeholder="t('留空 = 不限')" />
        </label>
        <label class="compact-input grade-edge">
          <span>{{ t('上限') }}</span>
          <input v-model="gradeMax" type="number" step="any" :placeholder="t('留空 = 不限')" />
        </label>
        <button class="outline-button" type="button" :disabled="gradeBusy || !gradeReady" @click="drawGradeChart">
          <RefreshCw :size="15" :class="{ spin: gradeBusy }" />
          {{ gradeBusy ? t('绘图…') : gradeChart ? t('重新绘图') : t('绘制比例图') }}
        </button>
        <!-- 交互预览常驻在控件行：藏在图下面的话找不到入口。没图时禁用并说明原因 -->
        <button
          class="outline-button grade-preview-button" type="button"
          :disabled="!gradeChart?.preview"
          :title="gradeChart?.preview ? t('打开交互预览') : t('先绘制一张图，交互预览才有数据')"
          @click="gradePreviewOpen = true"
        >
          <ScanEye :size="15" />{{ t('交互预览') }}
        </button>
        <button class="outline-button" type="button" @click="gradeTraitOpen = !gradeTraitOpen">
          {{ gradeTraitOpen ? t('收起多性状') : t('叠加更多性状（{n}）', { n: extraTraits.length }) }}
        </button>
      </div>

      <!-- 多性状叠图：一张图里每个性状一条曲线，各自一种颜色 -->
      <div v-if="gradeTraitOpen" class="grade-traits">
        <p class="grade-traits-hint">{{ t('勾选要一起看的性状。主指标决定区间与统计，其余只作为对照曲线。') }}</p>
        <div class="grade-traits-list">
          <label v-for="name in metricList" :key="name" class="grade-trait" :class="{ primary: name === gradeMetric }">
            <input
              type="checkbox" :value="name"
              :checked="name === gradeMetric || gradeTraits.includes(name)"
              :disabled="name === gradeMetric"
              @change="toggleTrait(name, $event.target.checked)"
            />
            <span>{{ name }}</span>
            <em v-if="name === gradeMetric">{{ t('主指标') }}</em>
          </label>
        </div>
        <label v-if="gradeIsMulti" class="grade-normalize">
          <input v-model="gradeNormalize" type="checkbox" />
          {{ t('按各自 min–max 归一化（单位不同时必选）') }}
        </label>
        <p v-if="gradeIsMulti && gradeMixedUnits && !gradeNormalize" class="grade-traits-warn">
          <AlertTriangle :size="13" />{{ t('这些性状单位不同，横轴会混在一起：只能比形状，或勾上归一化。') }}
        </p>
      </div>

      <!-- 实时结果：改一个数字就跟着变，不用点按钮 -->
      <div class="grade-live">
        <div class="grade-share">
          <strong>{{ gradeShare }}</strong>
          <span>{{ t('{in} / {total} 个实例落在区间内', { in: grade.inRange, total: grade.total }) }}</span>
        </div>
        <ul class="grade-facts">
          <li><span>{{ t('区间') }}</span><code>{{ gradeMetric }} ∈ [{{ gradeMin === '' ? '−∞' : gradeMin }}, {{ gradeMax === '' ? '+∞' : gradeMax }}]</code></li>
          <li><span>{{ t('位置') }}</span><em>{{ gradeSpan }}</em></li>
          <li><span>{{ t('分布') }}</span><em>{{ t('中位 {median} · IQR {q1}–{q3} · 全距 {min}–{max}', { median: fmt(grade.stats.median), q1: fmt(grade.stats.q1), q3: fmt(grade.stats.q3), min: fmt(grade.stats.min), max: fmt(grade.stats.max) }) }}</em></li>
          <li><span>{{ t('均值') }}</span><em>{{ t('{mean} ± {sd}（1 SD）', { mean: fmt(grade.stats.mean), sd: fmt(grade.stats.sd) }) }}</em></li>
        </ul>
      </div>

      <p v-if="grade.invalid" class="grade-note">{{ t('另有 {n} 行该指标为空（NA），已排除，未计入分母。', { n: grade.invalid }) }}</p>
      <p v-if="gradeError" class="prediction-note prediction-error" role="alert">{{ gradeError }}</p>

      <div v-if="gradeChart?.src" class="grade-figure">
        <img :src="gradeChart.src" :alt="t('分级比例图')" />
        <p v-if="!gradeIsMulti" class="grade-caption">{{ t('每种类别一种颜色（同一区间内可直接比较）；图内同时给出 N、均值 ± SD、中位数 [IQR] 与频数 f，可直接引用。') }}</p>
      </div>

      <button v-if="grade.matches.length" class="outline-button grade-toggle" type="button" @click="gradeShowRows = !gradeShowRows">
        {{ gradeShowRows ? t('收起命中实例') : t('查看命中实例与坐标（{n}）', { n: grade.matches.length }) }}
      </button>
      <div v-if="gradeShowRows && grade.matches.length" class="stage-table-wrap grade-table">
        <table class="stage-table">
            <thead><tr><th>{{ t('图片') }}</th><th>{{ t('实例') }}</th><th>{{ t('类别') }}</th><th>{{ t('指标值') }}</th><th>{{ t('长径 × 短径') }}</th><th>{{ t('长/短') }}</th><th>{{ t('质心 (x, y)') }}</th><th>{{ t('外接框原点') }}</th></tr></thead>
            <tbody>
              <tr v-for="item in grade.matches" :key="`${item.image}-${item.instance_id}`">
                <th>{{ item.image }}</th>
                <td>{{ item.instance_id }}</td>
                <td>{{ item.class_id }}</td>
                <td>{{ fmt(item.value) }}</td>
                <td>{{ feretSize(item) }}</td>
                <td>{{ fmt(item.feret_ratio) }}</td>
                <td><code>({{ coord(item.centroid_x) }}, {{ coord(item.centroid_y) }})</code></td>
                <td><code>({{ coord(item.bbox_x) }}, {{ coord(item.bbox_y) }})</code></td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 交互预览：点性状按钮，其余曲线淡出、下面换成该性状的数字 -->
    <GradePreview
      :payload="gradeChart?.preview ?? null" :open="gradePreviewOpen"
      @close="gradePreviewOpen = false"
      @apply="applyPreviewBand"
    />
  </div>
</template>
<style scoped>
/* 内置示例图：与结果画廊同一块位置，但视觉上明确区分「这是示例不是本次结果」 */
.sample-specimen { margin: 0; display: grid; gap: 8px; padding: 10px; border: 1px solid #dfe9d6; border-radius: 10px; background: #f8fbf4; }
.sample-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; font-size: 11.5px; color: #3f5a48; }
.sample-head strong { font-size: 12px; color: var(--forest); }
.sample-head em { font-style: normal; color: #7b8b74; font-size: 10.5px; }
.sample-head--second { margin-top: 6px; padding-top: 10px; border-top: 1px solid #e6ece0; }
.sample-badge { padding: 1px 7px; border-radius: 999px; background: #e4efd9; color: #3f5a48; font-size: 10px; letter-spacing: .04em; }
.sample-specimen img { width: 100%; height: auto; display: block; border-radius: 8px; background: #fff; }
.sample-foot { display: grid; gap: 3px; font-size: 10.5px; color: #6b7a6a; }
.sample-warn { color: #8a7a3f; }

/* 换模型后的旧结果提示：橙色细条，与绿色的成功提示区分开 */
.prediction-stale { display: flex; align-items: flex-start; gap: 6px; padding: 6px 10px; border: 1px solid #e8d9b8; border-radius: 8px; background: #fdf8ec; color: #7d6224; font-size: 11px; }
.prediction-stale svg { flex: none; margin-top: 1px; }

/* ── 分级 ── */
/* 与上方结果区用一条上边框隔开；整页是无卡片布局，这里也不套卡片 */
.grade-block { display: grid; gap: 14px; padding-top: 16px; margin-top: 6px; border-top: 1px solid #e6ece0; }
.grade-head { display: flex; align-items: baseline; gap: 12px; }
.grade-head h3 { display: flex; align-items: center; gap: 7px; margin: 0; font-size: 13px; color: #2f4a38; }
.grade-head h3 svg { color: var(--forest); }

/* 结果来源：归档用浅黄，本次测量用浅绿，一眼看出现在看的是哪份数据 */
.grade-source {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px;
  padding: 5px 9px; border: 1px solid #dfe9d6; border-radius: 8px;
  background: #f4f8ef; font-size: 10.5px; color: #4d6653;
}
.grade-source.archived { border-color: #ecdfbc; background: #fdf8ec; color: #6f5a33; }
.grade-source svg { flex: none; opacity: .75; }
.grade-source select {
  padding: 2px 6px; border: 1px solid #dde6d5; border-radius: 6px;
  background: #fff; color: #34503c; font-size: 10.5px;
}
.grade-source em { font-style: normal; color: #97a394; }
.grade-source.archived em { color: #a8906a; }

.grade-controls { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px; }
.grade-metric { min-width: 0; max-width: 240px; }
.grade-metric select { width: 100%; padding: 7px 9px; border: 1px solid #dde6d5; border-radius: 8px; background: #fff; color: #34503c; font-size: 12px; }
.grade-edge { min-width: 0; max-width: 130px; }

/* 实时结果：左侧大号百分比，右侧逐项事实 */
.grade-live { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 18px; padding: 12px 14px; border: 1px solid #e4ebdc; border-radius: 12px; background: #fbfdf8; }
.grade-share { display: grid; gap: 2px; min-width: 132px; }
.grade-share strong { font-size: 30px; line-height: 1.05; font-variant-numeric: tabular-nums; color: var(--forest); }
.grade-share span { font-size: 10.5px; color: #7b8b74; }
.grade-facts { display: grid; gap: 4px; flex: 1; min-width: 240px; margin: 0; padding: 0; list-style: none; }
.grade-facts li { display: flex; gap: 10px; align-items: baseline; font-size: 10.5px; color: #466350; }
.grade-facts li > span { flex: none; width: 66px; color: #8a9789; }
.grade-facts code { font-size: 10.5px; color: #2f4a38; word-break: break-all; }
.grade-facts em { font-style: normal; color: #34503c; font-variant-numeric: tabular-nums; }

.grade-note { margin: 0; font-size: 10px; color: #8a6726; }
.grade-figure { display: grid; gap: 6px; }.grade-figure img { display: block; width: 100%; height: auto; border: 1px solid #e4ebdc; border-radius: 10px; background: #fff; }
/* 图注和「交互预览」按钮同一行，按钮不被图注挤到下一行 */
.grade-caption { margin: 0; font-size: 10px; color: #98a396; line-height: 1.7; }
/* 预览按钮是入口，不该跟着其它按钮一起被挤成两行 */
.grade-preview-button { white-space: nowrap; }
.grade-toggle { justify-self: start; }
.grade-table { max-height: 420px; overflow: auto; }
.grade-table td code { font-size: 10px; color: #34503c; }

.spin { animation: grade-spin 1s linear infinite; }
@keyframes grade-spin { to { transform: rotate(360deg); } }

/* ── 定标状态 ── */
/* 一行提示，不占地方但必须显眼：像素/毫米混用会直接毁掉跨图比较 */
.calibration-note { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; margin: 0; padding: 8px 11px; border: 1px solid #cce9dd; border-radius: 8px; background: #f4fbf7; color: #217458; font-size: 10.5px; line-height: 1.6; }
.calibration-note > svg { flex: none; }
.calibration-note em { font-style: normal; color: #8a6726; }
.calibration-note.warn { border-color: #f0dcb4; background: #fffaf0; color: #8a6726; }

/* ── 多性状叠图 ── */
.grade-traits { display: grid; gap: 8px; padding: 10px 12px; border: 1px solid #e4ebdc; border-radius: 10px; background: #fbfdf8; }
.grade-traits-hint { margin: 0; font-size: 10px; color: #8a9789; }
.grade-traits-list { display: flex; flex-wrap: wrap; gap: 6px 14px; max-height: 132px; overflow-y: auto; }
.grade-trait { display: inline-flex; align-items: center; gap: 5px; font-size: 10.5px; color: #34503c; cursor: pointer; white-space: nowrap; }
.grade-trait em { font-style: normal; padding: 0 5px; border-radius: 999px; background: #e5f0e0; color: #4d7350; font-size: 9px; font-weight: 700; }
.grade-trait.primary { color: #7b8b74; cursor: default; }
.grade-normalize { display: inline-flex; align-items: center; gap: 6px; font-size: 10.5px; color: #34503c; cursor: pointer; }
.grade-traits-warn { display: flex; align-items: center; gap: 5px; margin: 0; font-size: 10px; color: #8a6726; }
.grade-traits-warn svg { flex: none; }
</style>
