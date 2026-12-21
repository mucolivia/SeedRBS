<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Activity, BookOpen, Box, ChevronDown, ChevronLeft, ChevronRight, Database, Dna, FileText, Layers3, Pencil, RotateCcw, Search, SlidersHorizontal, Sparkles } from 'lucide-vue-next'
import WorkspaceToolbar from './WorkspaceToolbar.vue'
import DatasetWorkbench from './DatasetWorkbench.vue'
import DatasetLibrary from './DatasetLibrary.vue'
import AnnotationGuide from './AnnotationGuide.vue'
import AnnotationWorkbench from './AnnotationWorkbench.vue'
import LabeledLibrary from './LabeledLibrary.vue'
import ProcessLibrary from './ProcessLibrary.vue'
import GwasWorkbench from './GwasWorkbench.vue'
import GwasHistory from './GwasHistory.vue'
import GlTestWorkbench from './GlTestWorkbench.vue'
import { FEATURES } from './featureFlags.js'
import TrainingWorkbench from './TrainingWorkbench.vue'
import ModelDetail from './ModelDetail.vue'
import PredictionWorkbench from './PredictionWorkbench.vue'
import HarnessPanel from './HarnessPanel.vue'
import SeedShelfWorkbench from './SeedShelfWorkbench.vue'
import LocaleSwitch from './LocaleSwitch.vue'
import UserGuide from './UserGuide.vue'
import { runInstallGate } from './installGate.js'
import { t, tName, locale } from './i18n.js'

const models = ref([])

const selectedId = ref('')
const emptyModel = computed(() => ({ id: '', name: t('读取 checkpoint 中…'), code: '', type: t('实际 checkpoint'), status: t('读取中'), description: '', checkpoint: null, params: {}, pipeline: [] }))
const selectedModel = computed(() => models.value.find((model) => model.id === selectedId.value) ?? models.value[0] ?? emptyModel.value)// Harness 面板默认收起；用户上次的展开/收起状态写入 localStorage 并在这里恢复。
const HARNESS_OPEN_KEY = 'seeds.harness.open'
function readHarnessOpen() {
  try { return localStorage.getItem(HARNESS_OPEN_KEY) === '1' } catch { return false }
}
function rememberHarnessOpen(value) {
  try { localStorage.setItem(HARNESS_OPEN_KEY, value ? '1' : '0') } catch { /* 隐私模式忽略 */ }
}
const harnessOpen = ref(readHarnessOpen())
// User Guide：**不再开局就弹**（已按用户要求改）。它现在是纯手动打开的说明页，
// 顶部导航最右边那个「User Guide」按钮可以随时调出来。
// 这里不用 ref(true) 了 —— 一进页面就盖住主内容，用户每次都得多关一次。
const guideOpen = ref(false)
// 训练页侧栏的两个视图：模型库（能用什么）/ 过程目录（刚训完还没归档的）。
// 两者是同一件事的两个入口，摆在同一个侧栏里切换，不用在训练页底部另开一块。
const sideView = ref('models')
const harnessContext = computed(() => {
  const labels = { training: t('训练'), data: t('制作数据集'), annotation: t('标定'), measure: t('表型测量'), gwas: t('GWAS 分析') }
  const model = selectedModel.value
  // 数据根不再写死为 `../new09080952`：自包含包里它是 `workspace/`。
  // 拿不到就当不知道，不要编一个路径出来 —— 这句话会原样发给模型当上下文。
  const root = dataRoot.value ? t('数据根目录：{root}。', { root: dataRoot.value }) : ''
  return t('当前页签：{tab}；当前选中权重：{model}（{path}）；代码目录：Seeds_app。{root}', {
    tab: labels[activeTab.value] ?? activeTab.value,
    model: model?.name ?? t('无'),
    path: model?.path ?? model?.checkpoint ?? t('未选择'),
    root,
  })
})
const selectedExperiment = computed(() => null)
const selectedEvidence = computed(() => null)
const decodedExperiment = computed(() => null)
const stageSummary = computed(() => null)
const meanForgetting = computed(() => null)
const classForgettingSummary = computed(() => Object.fromEntries(['GL', 'FQ', 'HL'].map((stage) => {
  const values = Object.values(selectedExperiment.value?.classForgetting ?? {}).map((row) => row[stage]).filter((value) => value !== undefined)
  return [stage, values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null]
})))
// 首页已按需求删除：打开就是模型工作台。之前的 home 页只是一个导航门面，
// 而六个页签本身已经表达了全部功能，多一跳反而多余。
const activeTab = ref('training')
const resourcePanels = ref({ training: true, test: FEATURES.glTestPanel, annotation: true, data: true, measure: true, gwas: true })
// 标定页的「历史标注库」不提供收起（用户要求）：它永远展开，
// 所以这一项不读 resourcePanels，直接返回 true；其它页仍然可展开/收起。
const resourcePanelOpen = computed(() => (activeTab.value === 'annotation' ? true : (resourcePanels.value[activeTab.value] ?? false)))
const search = ref('')
// 模型库条目由后端标记 isLibraryEntry；兼容旧数据时退回「name 不以 .pt 结尾」的判断。
const libraryModels = computed(() => models.value.filter((model) => (model.isLibraryEntry ?? !/\.pt$/i.test(model.name))))
// 模型库分两个「文件夹」（二级菜单）：
//
//   · 完整模型   —— 多类联合权重（A1—A4 的 19 类全量、BASE、GL 五档、EverSeedNet、表型源、辅助）
//   · 单类上限   —— A0 的 19 个独立 nc=1 模型，是「每类单独训练能到多少」的上限基线
//
// 为什么要分：这两类混在一个扁平列表里时，A0 的 19 条会占掉一半以上的位置，
// 而它们的用途完全不同 —— 一个拿来用，一个拿来做对照。
//
// 判据用**权重的真实输出类数 nc**，不用组名：nc 是权重的客观属性，组名以后可能调整。
// 老数据没有 nc 字段时退回 group === 'A0'。
//
// 空基线（`isBaseline`，如 yolo11n-seg 初始权重）也归「单类上限」：
// 它和 A0 一样是**对照用的参照点**，不是可直接使用的联合权重。用户明确要求放这一档。
const modelFolders = computed(() => {
  const full = []
  const single = []
  for (const model of libraryModels.value) {
    const nc = typeof model.nc === 'number' ? model.nc : null
    if (model.isBaseline) single.push(model)
    else if (nc === 1 || (nc === null && model.group === 'A0')) single.push(model)
    else full.push(model)
  }
  return [
    { key: 'full', label: t('完整模型'), hint: t('多类联合权重'), models: full },
    { key: 'single', label: t('单类上限'), hint: t('每类一个 nc=1 模型，外加空基线对照'), models: single },
  ]
})
const activeFolder = ref('full')
const activeFolderModels = computed(() => modelFolders.value.find((folder) => folder.key === activeFolder.value)?.models ?? [])
// 工具栏「当前模型」只能选可推理的分割器：SAM 后端、选图结构 CNN、EverSeedNet 分类权重
// 都不具备分割输出，选进来会让训练/预测口径对不上。
// 注意这里读的是全库而不是当前文件夹 —— 切换文件夹不该让已经选中的可用模型从工具栏消失。
const selectableModels = computed(() => libraryModels.value.filter((model) => model.isSegmenter !== false))
// 模型库展示论文当前使用的权重（A1—A4 / BASE / A0 / GL 五档 / EverSeedNet / 表型源 / 辅助）。
// 筛选维度也改成论文的组织方式：组别 → 阶段 → epoch，不再用 B/D 系列的系列号与算法编号。
const filters = ref({ group: '', groupLabel: '', stage: '', epoch: '', metric: '' })
const filterFields = computed(() => [
  { key: 'groupLabel', label: t('组别') },
  { key: 'stage', label: t('阶段') },
  { key: 'epoch', label: t('epoch') },
])
const sortByMap = ref(false)
// 模型名 / 论文位置是服务端拼出来的中文复合串（「A4 · MCL 完整系统 · Bottle Gourd」），
// 侧栏、页标题、面包屑、筛选选项都要走 tName 逐段翻译，否则切英文后仍是一片中文。
// 筛选按钮的值必须是原始中文（用来和 model[key] 比对），只有显示文案走 tName。
function filterOptions(key) {
  const seen = new Map()
  // 筛选选项只看当前文件夹 —— 否则「单类上限」里会出现 A4 / GL 之类根本不在本文件夹的组别
  for (const model of activeFolderModels.value) {
    const value = String(model[key] ?? t('未知'))
    if (!seen.has(value)) seen.set(value, tName(value))
  }
  return [...seen.entries()]
    .map(([value, label]) => ({ value, label }))
    .sort((left, right) => left.label.localeCompare(right.label, locale.value === 'en' ? 'en' : 'zh-CN', { numeric: true }))
}
function chooseFilter(key, value) {
  filters.value[key] = value
}
function resetFilters() {
  for (const key of Object.keys(filters.value)) filters.value[key] = ''
  search.value = ''
  sortByMap.value = false
}
const filteredModels = computed(() => {
  const needle = search.value.toLowerCase()
  const result = activeFolderModels.value.filter((model) => {
    // 搜索同时匹配中文原名和英文译名，切到英文后按 "MCL Full" 也能搜到
    if (!`${model.name} ${tName(model.name)} ${model.code} ${model.path}`.toLowerCase().includes(needle)) return false
    if (!filterFields.value.every(({ key }) => !filters.value[key] || String(model[key] ?? t('未知')) === filters.value[key])) return false
    return !filters.value.metric || (filters.value.metric === t('有指标') ? model.map5095 != null : model.map5095 == null)
  })
  return sortByMap.value ? result.sort((left, right) => (right.map5095 ?? -1) - (left.map5095 ?? -1)) : result
})
// 计数跟着当前文件夹走：「56/56」里含 19 个单类模型，看上去像是在数同一类东西
const modelCountLabel = computed(() => `${filteredModels.value.length}/${activeFolderModels.value.length}`)
// 切换文件夹时把筛选与搜索清掉：上一个文件夹的组别值在新文件夹里可能一条都不匹配，
// 会表现为「切过去一片空白，但不提示为什么」。
watch(activeFolder, () => {
  resetFilters()
})
watch(filteredModels, (visible) => {
  if (visible.length && !visible.some((model) => model.id === selectedId.value)) selectedId.value = visible[0].id
})
const glModelId = computed(() => models.value.find((model) => model.fixedGlTools)?.id ?? '')
function metric(value) { return value === null || value === undefined ? t('未评测') : value.toFixed(5) }
const notification = ref('')
const config = ref({})
const datasetId = ref('default')
const generatedSets = ref([])
// 真实数据根（由 /api/workspace 提供）。只用于拼「界面上下文」，取不到就空着。
const dataRoot = ref('')

onMounted(async () => {
  document.addEventListener('click', closeSubmenu)
  document.addEventListener('keydown', onDocumentKeydown)
  // 首启闸门必须在**任何** local/sessionStorage 读取之前跑完：
  // 新包要先把上一个人留下的对话、记住的 API Key、权限模式清掉，
  // 否则面板一挂载就会把旧状态读进内存并显示出来。
  // 先于 reloadCheckpoints / reloadWorkspace 执行，且 await —— 顺序不能反。
  let purged = false
  try {
    purged = (await runInstallGate()).purged
  } catch { /* 闸门失败不影响页面：宁可不清理，也不能打不开 */ }
  await Promise.all([reloadCheckpoints(), reloadWorkspace()])
  // 提示必须放在加载**之后**：`selectedModel` 变化时有个 watcher 会清空 notification
  // （为了让切模型时旧提示消失），而模型一加载完就会触发一次 —— 先设就会被立刻抹掉。
  if (purged) notification.value = t('检测到新的安装包，已清空上一位使用者留下的助手对话与 API Key，请填你自己的 Key。')
})

async function reloadWorkspace() {
  try {
    const response = await fetch('/api/workspace')
    if (!response.ok) return
    dataRoot.value = (await response.json()).root ?? ''
  } catch { /* 拿不到就不写路径，不编造 */ }
}

// 重读模型库清单。训练页把过程目录的阶段归档进 data/model 之后会 emit 一次，
// 侧栏必须跟着刷新 —— 否则「归档了但左侧还是看不到」看起来像归档没生效。
async function reloadCheckpoints({ keepSelection = true } = {}) {
  try {
    const checkpointResponse = await fetch('/api/checkpoints')
    if (!checkpointResponse.ok) throw new Error(t('checkpoint 清单接口不可用'))
    const list = await checkpointResponse.json()
    // 保留当前选中项：归档只新增条目，不该把用户正在看的权重换掉
    const previous = keepSelection ? selectedId.value : ''
    models.value = list
    if (previous && list.some((model) => model.id === previous)) selectedId.value = previous
    else selectedId.value = libraryModels.value[0]?.id ?? ''
  } catch (error) { notification.value = t('读取模型资料失败：{error}', { error: error.message }) }
}
onBeforeUnmount(() => {
  document.removeEventListener('click', closeSubmenu)
  document.removeEventListener('keydown', onDocumentKeydown)
  window.removeEventListener('scroll', placeSubmenu, true)
  window.removeEventListener('resize', placeSubmenu)
})

watch(activeTab, async (tab) => {
  if (tab !== 'training') return
  try {
    const response = await fetch('/api/generated-sets')
    if (!response.ok) throw new Error(t('数据集目录不可用'))
    generatedSets.value = await response.json()
    if (datasetId.value !== 'default' && !generatedSets.value.some((item) => item.id === datasetId.value)) datasetId.value = 'default'
  } catch (error) { notification.value = t('读取数据集失败：{error}', { error: error.message }) }
})

watch(selectedModel, (model) => {
  config.value = { ...model.params }
  notification.value = ''
}, { immediate: true })

// `notification` 以前只被赋值、**从未在模板里渲染** —— 于是「读取模型资料失败」
// 这类错误全都静默消失了，用户只看到界面不对但不知道为什么。
// 现在加了一条横幅（见模板 .app-notice），并统一在这里自动收起：
// 不自动消失的话，一条旧错误会一直挂在页面上，用户会以为是当前状态。
let notificationTimer = null
watch(notification, (text) => {
  if (notificationTimer) { clearTimeout(notificationTimer); notificationTimer = null }
  if (!text) return
  notificationTimer = setTimeout(() => { notification.value = '' }, 8000)
})
onBeforeUnmount(() => { if (notificationTimer) clearTimeout(notificationTimer) })

function resetConfig() {
  config.value = { ...selectedModel.value.params }
  notification.value = t('已恢复此方案的默认配置草稿。')
}

function exportConfig() {
  const selectedSet = generatedSets.value.find((item) => item.id === datasetId.value)
  const dataset = selectedSet
    ? { id: selectedSet.id, manifest: `generated_datasets/${selectedSet.id}/dataset.json`, source: selectedSet.source, splits: Object.fromEntries(['train', 'val', 'test'].map((split) => [split, `generated_datasets/${selectedSet.id}/${split}`])) }
    : { id: 'default', manifest: 'data/datasets/<id>/dataset.json', splits: Object.fromEntries(['train', 'val', 'test'].map((split) => [split, `data/datasets/<id>/<crop>/images/${split}`])) }
  const payload = { model: selectedModel.value.name, checkpoint: selectedModel.value.checkpoint, parameters: config.value, dataset, note: '配置草稿；尚未连接训练后端' }
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `${selectedModel.value.id}-config.json`
  link.click()
  URL.revokeObjectURL(url)
  notification.value = t('配置草稿已导出；未启动训练。')
}

const parameterLabels = {
  imageSize: ['输入图像尺寸', 'imgsz', 'px'],
  confidence: ['检测置信度阈值', 'conf', '0–1'],
  iou: ['NMS IoU 阈值', 'iou', '0–1'],
  maxDet: ['每图最大检测数', 'max_det', '个'],
  maskThreshold: ['Mask 二值化阈值', 'mask threshold', '0–1'],
  roiSize: ['局部重解码尺寸', 'ROI imgsz', 'px'],
  blendWeight: ['基线软场融合权重', 'base weight', '0–1'],
  guidedRadius: ['引导滤波半径', 'radius', 'px'],
  guidedEpsilon: ['引导滤波正则项', 'epsilon', ''],
}

// 页面分工：模型工作台只管训练，表型测量只管预览（推理与轮廓可视化）。
const navigation = computed(() => [
  { key: 'model', label: t('模型工作台'), icon: Layers3, tab: 'training' },
  { key: 'annotation', label: t('标定'), icon: Pencil, tab: 'annotation' },
  { key: 'data', label: t('制作数据集'), icon: Database, tab: 'data' },
  { key: 'measure', label: t('表型测量'), icon: Activity, tab: 'measure' },
  { key: 'gwas', label: t('GWAS 分析'), icon: Dna, tab: 'gwas' },
])
const activeNavigation = computed(() => ['data', 'annotation', 'measure', 'gwas'].includes(activeTab.value) ? activeTab.value : 'model')
function navigationActive(item) {
  return activeNavigation.value === item.key
}
// GWAS 侧栏选中的曼哈顿图：由侧栏（.sidebar 列）传给右侧内容区的预览弹窗
const gwasPreview = ref(null)
// 侧栏句柄：本地跑完 GWAS 后让它重新扫一遍
const gwasHistory = ref(null)

// 制作数据集：侧栏要展示已有数据集，而数据在 DatasetWorkbench 里 ——
// 所以子组件用事件把状态推上来，操作意图再作为 prop 传回去。
const datasetLibraries = ref([])
const datasetLibraryLoading = ref(false)
const datasetLibraryRemoving = ref('')
const datasetViewing = ref(null)      // 侧栏点「查看」→ 内容区弹详情
// 侧栏不再提供「下载数据集」：它靠 Compress-Archive 打包，目录一旦被并发改动
// （手动删除 / 重建）就会报「找不到路径」，而且会把 GB 级 zip 读进内存。
// 数据集就在 data/datasets/<id>/ 里，需要拷贝时直接取目录即可。
const datasetRemove = ref(null)       // 侧栏点「删除」
const datasetRefresh = ref(0)         // 侧栏点「刷新」

// Harness 不在导航条里，单独放到页头右上角。
function toggleHarness() {
  harnessOpen.value = !harnessOpen.value
  rememberHarnessOpen(harnessOpen.value)
}
// GWAS 页把任务交给 Harness：打开面板，并把指令交给它自动发送。
const pendingHarnessPrompt = ref('')
function delegateToHarness(prompt) {
  if (!prompt) return
  // 上一条委托还没被面板消费掉时**不要覆盖**。
  // 以前直接赋值：连着点两次「交给 Harness 运行」，第一条就无声消失了 ——
  // 用户以为交待了两件事，实际只发出去一件。
  if (pendingHarnessPrompt.value) {
    notification.value = t('上一条交给助手的委托还没发出去（等它空下来会发）。这条没有提交，请稍后再试。')
    return
  }
  harnessOpen.value = true
  rememberHarnessOpen(true)
  pendingHarnessPrompt.value = prompt
}
function clearHarnessPrompt() { pendingHarnessPrompt.value = '' }

// 导航的二级菜单：标定（三种标注方式）与模型工作台（详细信息 / 训练）共用同一套。
// 默认单击就是第一项（标定→轻标注，模型工作台→详细信息），要另一项再从菜单里选。
const annotationMode = ref('light') // light | labelme | convert
const modelMode = ref('detail')     // detail | train
// 当前展开的二级菜单属于哪个导航项：'' | 'annotation' | 'model'
const openSubmenu = ref('')
const submenuBtn = ref(null)         // 触发菜单的按钮，用来定位
// 每个带二级菜单的导航项各自登记的按钮。必须按 key 分开存：
// 以前两个项共用一个 :ref 回调赋值，后渲染的那个会把前一个覆盖掉，
// 于是「模型工作台」的菜单钉到了「标定」下面（三角尖也跟着跑）。
const submenuAnchors = new Map()
function registerSubmenuAnchor(key, element) {
  if (element) submenuAnchors.set(key, element)
  else submenuAnchors.delete(key)
}
const submenuStyle = ref({})
const annotationMenuOpen = computed(() => openSubmenu.value === 'annotation')
// 菜单项只保留名称（用户要求去掉下面那行注释小字，否则窄屏会被截成「少量图像，浏览…」）。
const SUBMENU_ITEM_WIDTH = 100
const SUBMENU_COLUMN_WIDTH = 168
const SUBMENU_BREAKPOINT = 640
const annotationModes = computed(() => [
  { key: 'light', label: t('轻标注') },
  { key: 'labelme', label: 'LabelMe' },
  { key: 'convert', label: t('后处理') },
  // SeedShelf（种子标本架）：把标注好的「图片 + YOLO polygon」推上去。
  // 放在标定菜单里而不是新增一个顶级导航 —— 页头已经为英文溢出收得很紧，
  // 再加一项会让 1101–1289 这段的中英文排版都吃紧。
  { key: 'shelf', label: t('种子标本架') },
])
const modelModes = computed(() => [
  { key: 'detail', label: t('详细信息') },
  { key: 'train', label: t('训练') },
])
// 有二级菜单的导航项（其余项点击即切换页面）
function hasSubmenu(item) {
  return item?.key === 'annotation' || item?.key === 'model'
}
const submenuModes = computed(() => (openSubmenu.value === 'annotation' ? annotationModes.value : modelModes.value))
const submenuActiveKey = computed(() => (openSubmenu.value === 'annotation' ? annotationMode.value : modelMode.value))
// 传给 Harness 面板的「当前页面」标识，用来决定自动选哪个技能。
//
// 标定的四个子页（轻标注 / LabelMe / 后处理 / 种子标本架）共用同一份技能说明 ——
// 它们是同一个页面的三个动作，而「标签从样本读」与「归档写进样本」本来就互相衔接，
// 拆成两份反而讲散（用户明确要求合并）。所以这里直接沿用 activeTab。
const harnessPage = computed(() => activeTab.value)
const submenuLabel = computed(() => (openSubmenu.value === 'annotation' ? t('标定方式') : t('模型工作台模块')))
// 菜单挂在 body 上（导航条窄屏下有 overflow-x: auto，会把内部绝对定位的子元素裁掉），
// 所以用 fixed 坐标钉在按钮下沿，并把小尖角对准按钮中心。
function placeSubmenu() {
  const element = submenuBtn.value
  if (!element) return
  const rect = element.getBoundingClientRect()
  const count = submenuModes.value.length
  const preferred = window.innerWidth <= SUBMENU_BREAKPOINT ? SUBMENU_COLUMN_WIDTH : count * SUBMENU_ITEM_WIDTH + 12
  const width = Math.min(preferred, window.innerWidth - 16)
  const left = Math.min(Math.max(8, rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 8)
  submenuStyle.value = {
    position: 'fixed',
    left: `${Math.round(left)}px`,
    top: `${Math.round(rect.bottom + 7)}px`,
    width: `${Math.round(width)}px`,
    '--arrow-x': `${Math.round(rect.left + rect.width / 2 - left)}px`,
    '--submenu-columns': String(count),
  }
}
// 选中二级菜单项：按当前菜单归属写回对应模式，然后关菜单。
function chooseSubmenuMode(key) {
  if (openSubmenu.value === 'annotation') {
    annotationMode.value = key
    activeTab.value = 'annotation'
  } else if (openSubmenu.value === 'model') {
    modelMode.value = key
    activeTab.value = 'training'
  }
  openSubmenu.value = ''
}
// 点菜单以外的地方收起。
// 注意：点导航按钮的那一次 click 也会冒泡到 document，所以用 skipNextOutsideClick 跳过这一次。
let skipNextOutsideClick = false
function closeSubmenu(event) {
  if (!openSubmenu.value) return
  if (skipNextOutsideClick) { skipNextOutsideClick = false; return }
  if (event?.target?.closest?.('.nav-submenu')) return
  openSubmenu.value = ''
}
function onDocumentKeydown(event) { if (event.key === 'Escape') openSubmenu.value = '' }
// 菜单开着时跟着按钮走（滚动 / 改变窗口大小）
watch(openSubmenu, async (open) => {
  if (open) {
    await nextTick()
    placeSubmenu()
    window.addEventListener('scroll', placeSubmenu, true)
    window.addEventListener('resize', placeSubmenu)
  } else {
    window.removeEventListener('scroll', placeSubmenu, true)
    window.removeEventListener('resize', placeSubmenu)
  }
})

function navigate(item) {
  if (item.model === 'gl') {
    if (!glModelId.value) return
    selectedId.value = glModelId.value
  }
  // 判断「是不是同一个页面」必须在改 activeTab 之前，否则永远是同页
  const wasTab = activeTab.value
  activeTab.value = item.tab
  // 有二级菜单的导航项（标定 / 模型工作台）：点它就挂出菜单。
  //   · 从别的页面进来 → 回到该页的第一个模块（标定→轻标注，模型→详细信息）；
  //   · 已经在本页 → 保留当前模块，菜单的选中态才和内容区一致；
  //   · 已经在本页且菜单开着 → 再点就收起。
  if (hasSubmenu(item)) {
    // 菜单要钉在**这一项**的按钮下沿（三角尖对准按钮中心），所以取自己的锚点。
    // 以前这里读的是共用的 submenuBtn，而两个导航项都挂着同一个 :ref 回调，
    // 后渲染的那个（标定）会把前一个（模型工作台）覆盖掉 —— 于是点「模型工作台」
    // 菜单却钉在「标定」下面。现在按 item.key 各存一份，谁也不会盖谁。
    submenuBtn.value = submenuAnchors.get(item.key) ?? submenuBtn.value
    const sameTab = wasTab === item.tab
    if (!sameTab) {
      if (item.key === 'annotation') annotationMode.value = 'light'
      else modelMode.value = 'detail'
    }
    const reopening = !sameTab || openSubmenu.value !== item.key
    openSubmenu.value = reopening ? item.key : ''
    // 这一次 click 会冒泡到 document，标记一下别让 closeSubmenu 刚开就关掉
    skipNextOutsideClick = reopening
  } else {
    openSubmenu.value = ''
  }
}
</script>

<template>
  <div class="workspace" :class="{ 'harness-open': harnessOpen, 'resource-collapsed': !resourcePanelOpen }">
    <header class="site-header">
      <a class="site-brand" href="#" :aria-label="t('种子视觉实验室')" @click.prevent="activeTab = 'training'; openSubmenu = ''">
        <span class="brand-symbol"><img src="/seed-vision-logo.png" alt="" width="44" height="46" /></span>
        <span><strong>{{ t('种子视觉实验室') }}</strong><small>SEED VISION · PHENOTYPING & DISCOVERY</small></span>
      </a>
      <nav class="site-navigation" :aria-label="t('工作台主导航')">
        <div v-for="item in navigation" :key="item.key" class="nav-slot" :class="{ 'has-submenu': hasSubmenu(item) && openSubmenu === item.key }">
          <button :ref="hasSubmenu(item) ? (el) => registerSubmenuAnchor(item.key, el) : undefined" type="button" :disabled="item.model === 'gl' && !glModelId" :title="item.model === 'gl' && !glModelId ? t('固定 GL 权重不在当前文件清单中') : item.label" :class="{ active: navigationActive(item) }" :aria-current="navigationActive(item) ? 'page' : undefined" :aria-haspopup="hasSubmenu(item) ? 'menu' : undefined" :aria-expanded="hasSubmenu(item) ? openSubmenu === item.key : undefined" @click="navigate(item)"><component :is="item.icon" :size="15" /><span>{{ item.label }}</span><ChevronDown v-if="hasSubmenu(item)" class="nav-submenu-caret" :size="12" aria-hidden="true" /></button>
        </div>
      </nav>
      <!-- 语言切换 + Harness + User Guide 都在页头右侧，不占导航位置。
           User Guide 放最后 —— 用户要求它在导航栏最右边。 -->
      <div class="header-actions">
        <LocaleSwitch />
        <button class="harness-toggle" type="button" :class="{ active: harnessOpen }" :aria-pressed="harnessOpen" :title="t('打开或收起 DeepSeek Harness 助手')" @click="toggleHarness">
          <Sparkles :size="15" /><span>Harness</span>
        </button>
        <button class="guide-toggle" type="button" :title="t('打开 User Guide')" :aria-label="t('打开 User Guide')" @click="guideOpen = true">
          <BookOpen :size="15" /><span>{{ t('User Guide') }}</span>
        </button>
      </div>
    </header>
    <!-- 导航的二级菜单（标定 / 模型工作台共用）：挂在 body 上，用 fixed 定位钉在触发按钮下沿。
         导航条在窄屏下有 overflow-x: auto，会把内部绝对定位的子元素裁掉，所以必须 teleport 出去。 -->
    <Teleport to="body">
      <div v-if="openSubmenu" class="nav-submenu" :style="submenuStyle" role="menu" :aria-label="submenuLabel">
        <button
          v-for="mode in submenuModes"
          :key="mode.key"
          type="button"
          role="menuitemradio"
          :aria-checked="submenuActiveKey === mode.key"
          :class="{ on: submenuActiveKey === mode.key }"
          @click="chooseSubmenuMode(mode.key)"
        >
          <strong>{{ mode.label }}</strong>
        </button>
      </div>
    </Teleport>

    <!-- 侧栏：四页共用同一条栅格列（制作数据集 → 已有数据集 / 标定 → 历史标注库 / GWAS → 结果 / 其余 → 模型库） -->
    <aside
      v-show="resourcePanelOpen"
      id="workspace-resources"
      class="sidebar"
      :aria-label="activeTab === 'data' ? t('已有数据集') : activeTab === 'gwas' ? t('GWAS 结果') : activeTab === 'annotation' ? t('历史标注库') : (activeTab === 'training' && sideView === 'process' ? t('过程目录') : t('模型资源库'))"
    >
      <!-- 训练页的侧栏视图切换：模型库 / 过程目录。
           放在所有分支之前、aside 的最前面 —— 它控制的是下面渲染哪一个，
           自己不能属于任何一个分支（否则切过去就消失了）。 -->
      <div v-if="activeTab === 'training'" class="side-view-switch" role="tablist" :aria-label="t('侧栏视图')">
        <button type="button" role="tab" :aria-selected="sideView === 'models'" :class="{ active: sideView === 'models' }" @click="sideView = 'models'">{{ t('模型库') }}</button>
        <button type="button" role="tab" :aria-selected="sideView === 'process'" :class="{ active: sideView === 'process' }" @click="sideView = 'process'">{{ t('过程目录') }}</button>
      </div>
      <DatasetLibrary
        v-if="activeTab === 'data'"
        :datasets="datasetLibraries"
        :loading="datasetLibraryLoading"
        :removing="datasetLibraryRemoving"
        @view="datasetViewing = $event"
        @remove="datasetRemove = $event"
        @refresh="datasetRefresh = Date.now()"
      />
      <GwasHistory v-else-if="activeTab === 'gwas'" ref="gwasHistory" @preview="gwasPreview = $event" />
      <LabeledLibrary v-else-if="activeTab === 'annotation'" />
      <!-- 训练页的两个侧栏视图：模型库（有什么能用）/ 过程目录（刚训完还没归档的）。
           ⚠️ 切换器必须在这两个分支**之外**：一开始写在模型库分支里，
           结果切到过程目录后切换器自己也不见了，用户就切不回去了。 -->
      <ProcessLibrary v-else-if="activeTab === 'training' && sideView === 'process'" @refresh="reloadCheckpoints" />
      <template v-else>
      <div class="sidebar-content">
        <div class="sidebar-section-title"><span>{{ t('模型库') }}</span><span class="count">{{ modelCountLabel }}</span></div>
        <!-- 二级菜单：两个文件夹。
             完整模型 = 多类联合权重（A1—A4 全量 / BASE / GL / 分类 / 表型 / 辅助）
             单类上限 = A0 的 19 个独立 nc=1 模型
             不分的话 A0 的 19 条会占掉列表一半以上，而它们只用来做对照。 -->
        <div class="model-folders" role="tablist" :aria-label="t('模型库分类')">
          <button
            v-for="folder in modelFolders"
            :key="folder.key"
            type="button"
            role="tab"
            :aria-selected="activeFolder === folder.key"
            :aria-pressed="activeFolder === folder.key"
            :class="{ active: activeFolder === folder.key }"
            :title="folder.hint"
            @click="activeFolder = folder.key"
          >
            <span>{{ folder.label }}</span>
            <em>{{ folder.models.length }}</em>
          </button>
        </div>
        <label class="search-box"><Search :size="14" /><input v-model="search" type="search" :placeholder="t('按模型名称筛选')" :aria-label="t('按模型名称筛选')" /></label>
        <details class="model-filters">
          <summary><SlidersHorizontal :size="14" />{{ t('筛选') }}</summary>
          <fieldset v-for="field in filterFields" :key="field.key" class="filter-group">
            <legend>{{ field.label }}</legend>
            <div class="filter-options"><button type="button" :class="{ active: !filters[field.key] }" :aria-pressed="!filters[field.key]" @click="chooseFilter(field.key, '')">{{ t('全部') }}</button><button v-for="option in filterOptions(field.key)" :key="option.value" type="button" :class="{ active: filters[field.key] === option.value }" :aria-pressed="filters[field.key] === option.value" @click="chooseFilter(field.key, option.value)">{{ option.label }}</button></div>
          </fieldset>
          <fieldset class="filter-group"><legend>{{ t('文件 mAP50–95') }}</legend><div class="filter-options"><button v-for="value in ['', t('有指标'), t('未知')]" :key="value" type="button" :class="{ active: filters.metric === value }" :aria-pressed="filters.metric === value" @click="filters.metric = value">{{ value || t('全部') }}</button></div></fieldset>
          <div class="filter-actions"><button type="button" :aria-pressed="sortByMap" :class="{ active: sortByMap }" @click="sortByMap = !sortByMap"><Activity :size="13" />{{ t('mAP 降序') }}</button><button type="button" :title="t('重置筛选')" :aria-label="t('重置筛选')" @click="resetFilters"><RotateCcw :size="14" /></button></div>
        </details>
        <div class="model-list-scroll">
          <div class="model-list">
            <button v-for="model in filteredModels" :key="model.id" class="model-item" :title="model.path" :class="{ selected: selectedId === model.id }" type="button" @click="selectedId = model.id">
              <span class="model-icon"><Box :size="17" /></span>
              <span class="model-copy"><strong>{{ tName(model.name) }}</strong><small v-if="model.isBaseline">{{ t('未训练 · 训练起点') }}</small><small v-else>{{ t('e{epoch} · {thesis}', { epoch: model.epoch ?? t('未知'), thesis: tName(model.thesis) ?? '' }) }}</small><small class="model-method">{{ model.isBaseline ? t('无指标（空基线）') : t('mAP50–95：{value}', { value: model.map5095 == null ? t('未知') : metric(model.map5095) }) }}</small></span>
              <span v-if="selectedId === model.id" class="selected-indicator"></span>
            </button>
            <p v-if="!filteredModels.length" class="empty-search">{{ t('没有匹配的模型') }}</p>
          </div>
        </div>
      </div>
      </template>
    </aside>

    <main class="main-content" :class="{ 'dataset-main-content': activeTab === 'data' }">
      <!-- 提示横幅：`notification` 以前只赋值不渲染，错误全被静默吞掉。
           现在在这里显示，并在上面的 watch 里 8 秒自动收起。 -->
      <p v-if="notification" class="app-notice" role="status" aria-live="polite">{{ notification }}</p>
      <!-- 侧栏收起/展开：贴边小箭头（类似 QQ 贴边）。
           放在 main 内部用绝对定位，锚点是 main 的左边缘 —— 而 main 的左边缘正好就是侧栏右边线，
           所以展开时它贴在侧栏右侧，收起后 main 占满整行，它就自然改为贴页面左边缘。
           （没做成 workspace 的 grid item：那会占掉第 1 列，把侧栏和主内容挤错位。）
           标定页侧栏强制展开，首页无侧栏，所以这两种情况不渲染。 -->
      <button
        v-if="activeTab !== 'annotation'"
        class="sidebar-toggle"
        type="button"
        :aria-expanded="resourcePanelOpen"
        aria-controls="workspace-resources"
        :aria-label="resourcePanelOpen ? t('收起侧栏') : t('展开侧栏')"
        :title="resourcePanelOpen ? t('收起侧栏') : t('展开侧栏')"
        @click="resourcePanels[activeTab] = !resourcePanelOpen"
      >
        <component :is="resourcePanelOpen ? ChevronLeft : ChevronRight" :size="14" aria-hidden="true" />
      </button>
      <!-- 工具栏现在只管「当前模型选择」与页内标题；侧栏开关已移到侧栏边线上。
           只有真正有内容的页才渲染，避免留下一条空条。 -->
      <WorkspaceToolbar v-if="activeTab === 'training' || activeTab === 'measure'" :tab="activeTab" :mode="annotationMode" :models="selectableModels" :selected-id="selectedId" @select-model="selectedId = $event" />
      <template v-if="['data', 'annotation'].includes(activeTab)">        <div class="page-content dataset-page-content" :class="{ 'annotation-page-content': activeTab === 'annotation' }">
          <AnnotationGuide v-if="activeTab === 'annotation'" :mode="annotationMode" />
          <AnnotationWorkbench v-if="activeTab === 'annotation' && annotationMode !== 'shelf'" :mode="annotationMode" class="tab-panel" @delegate="delegateToHarness" />
          <SeedShelfWorkbench v-else-if="activeTab === 'annotation'" class="tab-panel" />
            <DatasetWorkbench
              v-else
              class="tab-panel"
              :viewing="datasetViewing"
              :remove-request="datasetRemove"
              :refresh-request="datasetRefresh"
              @datasets="datasetLibraries = $event"
              @loading="datasetLibraryLoading = $event"
              @removing="datasetLibraryRemoving = $event"
              @view-close="datasetViewing = null"
              @consume-remove="datasetRemove = null"
            />
        </div>
      </template>      <template v-else>
      <div class="page-content">
        <!-- 标题横幅（MODEL LIBRARY 面包屑 + 大字标题 + 植物底纹）已按需求删除：
             它和侧栏高亮项完全重复，又占掉 194px。当前权重的身份信息改由
             详细信息模块顶部的指标卡承载（h1 保留，尺寸降到 19px）。 -->

        <!-- 权重指标条已并入详细信息模块（ModelDetail.vue 的 .metric-board）：
             阶段 / 训练进度 / 权重保存轮次按需求删除，NC 与两个口径的 5095 在那边展示。 -->

        <!-- 表型测量页：预测面板（imgsz + nc 基础参数、输入/输出文件夹、全部预测与测量操作）
             + 其下的预测结果框。GL 实例测量已按需求从本页移除
             （GlMeasurement.vue 仍在仓库里，需要时把下面这行加回来）。 -->
        <PredictionWorkbench v-if="activeTab === 'measure'" :key="selectedModel.id" :selected-model="selectedModel" compact />

        <GlTestWorkbench v-else-if="FEATURES.glTestPanel && activeTab === 'test' && selectedModel.fixedGlTools" />

        <GwasWorkbench v-else-if="activeTab === 'gwas'" class="tab-panel" :preview="gwasPreview" @close-preview="gwasPreview = null" @finished="gwasHistory?.reload?.()" @delegate="delegateToHarness" />

        <TrainingWorkbench v-else-if="activeTab === 'training' && modelMode === 'train'" :key="selectedModel.id" :selected-model="selectedModel" @delegate="delegateToHarness" @library-refresh="reloadCheckpoints" />

        <ModelDetail v-else-if="activeTab === 'training'" :key="selectedModel.id" :model="selectedModel" class="tab-panel" />

        <section v-else class="tab-panel">
          <div class="section-heading"><div><span class="eyebrow">MODEL RECORD</span><h2>{{ t('方案详情') }}</h2></div><span class="dataset-label"><FileText :size="15" /> {{ t('实验记录') }}</span></div>
          <div class="details-grid"><div class="detail-block"><span>{{ selectedExperiment || selectedModel.source ? t('结果来源') : t('权重来源') }}</span><strong>{{ selectedModel.source ?? selectedModel.checkpoint }}</strong></div><div class="detail-block"><span>{{ t('数据与口径') }}</span><strong>{{ selectedModel.protocol }}</strong></div><div class="detail-block"><span>{{ t('模型角色') }}</span><strong>{{ tName(selectedModel.type) }}</strong></div><div class="detail-block"><span>{{ selectedExperiment ? t('可逆编码 · EXP1|系列|算法|NC|R|作物') : t('架构') }}</span><strong>{{ selectedModel.code }}</strong></div></div>
          <p v-if="selectedModel.id === 'f2c'" class="record-note">{{ t('零新增权重；复用 HG：{checkpoint}。结果仅来自 mixed-val 99 开发对照，未独立确认。', { checkpoint: selectedModel.checkpoint }) }}</p>
          <div v-if="selectedExperiment" class="evidence-panel">
            <div class="record-heading"><h3>{{ t('资料核实') }}</h3><span>{{ selectedEvidence ? t('{covered}/{expected} 个阶段有 checkpoint 文件', { covered: selectedEvidence.covered, expected: selectedEvidence.expected }) : t('正在读取审计结果') }}</span></div>
            <p class="record-note">{{ selectedEvidence?.note ?? t('本地只读审计尚未返回。') }}</p>
            <div v-if="selectedEvidence" class="evidence-runs"><div v-for="(run, index) in selectedEvidence.runs" :key="`${run.report ?? run.seed ?? 'missing'}-${index}`" class="evidence-run"><div class="evidence-run-head"><strong>{{ run.report ?? (run.seed ? t('seed {seed} · 无训练报告', { seed: run.seed }) : t('未找到对应训练报告')) }}</strong><span>{{ run.note }}</span></div><div v-if="run.stages.length" class="evidence-stages"><div v-for="stage in run.stages" :key="stage.stage" :class="{ missing: !stage.checkpoint }"><strong>{{ stage.stage }} · {{ stage.status === 'file only' ? t('仅文件存在') : stage.status ?? t('状态未记录') }} · {{ t('返回码 {code}', { code: stage.returnCode ?? t('未记录') }) }}</strong><span>{{ stage.checkpoint ?? t('未找到权重') }}</span></div></div></div></div>
            <p v-if="selectedEvidence?.missing?.length" class="record-note evidence-missing">{{ t('未覆盖：{list}', { list: selectedEvidence.missing.join(locale === 'en' ? ', ' : '、') }) }}</p>
          </div>
          <template v-if="selectedExperiment">
            <div class="record-heading"><h3>{{ t('逐阶段 mAP50–95') }}</h3><span>{{ selectedExperiment.seedCount === 3 ? t('3 seed 均值优先') : t('单 seed · 无三 seed') }} · {{ selectedExperiment.protocol }}</span></div>
            <div class="stage-table-wrap"><table class="stage-table"><thead><tr><th>{{ t('seed / 汇总') }}</th><th v-for="stage in ['GL', 'FQ', 'HL', 'HG']" :key="stage">{{ stage }}</th><th>{{ t('已见类平均 forgetting') }}</th><template v-if="selectedExperiment.classForgetting"><th v-for="stage in ['GL', 'FQ', 'HL']" :key="stage">f_{{ stage }}</th></template></tr></thead><tbody><tr v-if="selectedExperiment.seedCount === 3" class="aggregate-row"><th>{{ t('3 seed 均值') }}</th><td v-for="stage in ['GL', 'FQ', 'HL', 'HG']" :key="stage">{{ metric(stageSummary[stage]) }}</td><td>{{ metric(meanForgetting) }}</td><template v-if="selectedExperiment.classForgetting"><td v-for="stage in ['GL', 'FQ', 'HL']" :key="stage">{{ metric(classForgettingSummary[stage]) }}</td></template></tr><tr v-for="(stages, seed) in selectedExperiment.stages" :key="seed"><th>{{ seed }}</th><td v-for="stage in ['GL', 'FQ', 'HL', 'HG']" :key="stage">{{ metric(stages[stage]) }}</td><td>{{ metric(selectedExperiment.forgetting?.[seed]) }}</td><template v-if="selectedExperiment.classForgetting"><td v-for="stage in ['GL', 'FQ', 'HL']" :key="stage">{{ metric(selectedExperiment.classForgetting[seed]?.[stage]) }}</td></template></tr></tbody></table></div>
            <p class="record-note">{{ selectedExperiment.evaluationNote ?? t('GL 缺失通常表示沿用母模型；未评测不等于 0。遗忘正值表示下降，负值表示相对先前最高分上升。mixed-val 与 TEST 不可直接比较。') }}</p>
            <div class="details-grid record-meta"><div class="detail-block"><span>{{ t('编码解码') }}</span><strong>{{ decodedExperiment.family }} / {{ decodedExperiment.algorithm }} / NC{{ decodedExperiment.nc }} / {{ decodedExperiment.resolution }}px / {{ decodedExperiment.crops.join(' → ') }}</strong></div><div class="detail-block"><span>{{ t('训练参数') }}</span><strong>{{ selectedExperiment.training ? Object.entries(selectedExperiment.training).map(([key, value]) => `${key}=${value}`).join(' · ') : t('未核实，见训练页') }}</strong></div></div>
          </template>
          <div class="detail-summary"><Sparkles :size="19" /><div><h3>{{ selectedExperiment?.warning ? t('历史协议，不进入公平主表') : selectedModel.id === 'f2c' ? t('开发集候选，尚非最终部署方案') : t('已归档实验方案') }}</h3><p>{{ selectedExperiment?.warning ?? (selectedExperiment ? t('归档结果不代表实时推理。当前目录中无同一运行的逐阶段 TEST 时仅展示逐阶段 val；TEST 单 seed 记录独立标注，不跨协议拼接。') : selectedModel.id === 'f2c' ? t('F2c 与 HG 基线共用同一权重，提升来自冻结候选上的 mask 解码和融合实验。其超参数在 mixed-val 99 上选定，尚需独立确认集及完整部署链验证。') : t('此页面呈现已有实验记录。没有对应模型的结果图时，预览页会明确标注未预览。')) }}</p></div></div>
        </section>
      </div>
      </template>
    </main>
    <HarnessPanel v-if="harnessOpen" :context="harnessContext" :page="harnessPage" :pending-prompt="pendingHarnessPrompt" @prompt-consumed="clearHarnessPrompt" @close="harnessOpen = false; rememberHarnessOpen(false)" />
    <!-- User Guide：覆盖层弹窗。首次打开页面自动出现，右上角 X 或底部按钮关闭。 -->
    <UserGuide v-if="guideOpen" @close="guideOpen = false" />
  </div>
</template>
