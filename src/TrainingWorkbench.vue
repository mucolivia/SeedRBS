<script setup>
// 模型工作台的训练页：一条直线流程，不再有 SCL / SSIA 模式选择。
//
//   ① 起始权重 —— 就是左侧模型库当前选中的模型（App.vue 传进来），只读展示
//   ② 选择数据集 —— 只有一个来源：data/datasets/<id>（自建的可写，归档的只读）。
//      两种来源目录结构相同，统一下拉到同一个下拉里。
//      开了算法模块就切到执行目录链 / B08 链，那条链的数据源由协议锁定，下拉变禁用。
//   ③ 训练顺序 —— 从数据集里挑作物并排序（第一个是基准阶段）
//   ④ 训练参数 —— epochs / batch / imgsz / freeze
//   ⑤ 超参数   —— 按阶段设 lr0、回放比例、整图比例、λ 蒸馏、α 整图比例
//   ⑥ 生成训练配置 → ⑦ 开始训练
//
// 「生成训练配置」会自动识别数据集结构、作物类别与类别 ID，落盘成每阶段 YAML + config.json，
// 并把 YAML 原文显示在页面上供核对；点「开始训练」才真正拉起进程。
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, CirclePlay, FileCode2, FlaskConical, Loader2, Plus, RefreshCw, Sparkles, X } from 'lucide-vue-next'
import { t, tName } from './i18n.js'
import { armOf, mclAllowedFor } from './trainingModules.js'
import { FEATURES } from './featureFlags.js'
import TestSetProvenance from './TestSetProvenance.vue'

const props = defineProps({ selectedModel: { type: Object, required: true } })
const emit = defineEmits(['delegate'])

const models = ref([])
const trees = ref([])
const treeId = ref('')
const order = ref([])
const job = ref(null)
const notice = ref('')
const error = ref('')

const loading = ref(false)
const planning = ref(false)
const plan = ref(null)          // { folder, configPath, order, classes, nc, yamls: [{ crop, path, text }], warnings }
let timer

// 训练超参数（全局默认）：四个可调参数 + freeze
//   seed   —— 划分抖动、初始化、dataloader 顺序全用它
//   epochs —— 每个阶段训多少轮
//   batch  —— 每步图像数（Python 侧 nbs 强制等于它）
//   imgsz  —— 训练/验证分辨率（32 的倍数）
// 指导 20261129 §3：原流程模式下的五个固定值。页面不再给 40/2/0/0.001，
// 也不能靠旧的持久化值或 datasetTree 推出来的 GL-first 顺序覆盖它们。
//   epochs 30（每阶段 30 实际轮，禁用早停）、batch 16、freeze 10、lr0 0.003、imgsz 640
const form = reactive({ seed: 202608281, epochs: 30, imageSize: 640, batch: 16, freeze: 10 })

// 当前开关规则：SeedSAM 独立；Balance 需要选图；MCL 需要三者全开。
// 历史 A1—A4 只用于精确匹配实验分组，不能反过来限制 SeedSAM 开关。
const MODULE_ITEMS = [
  { key: 'selector', label: '选图回放', hint: 'P4 前景相关性 + 结构距离 + 多样性排序挑旧图', arm: 'A1_SELECT' },
  { key: 'seedSam', label: 'SeedSAM', hint: '受限掩膜精修（F3d）；开启后评价与反馈口径切到 f3d_final', arm: '独立开关' },
]
// 选图回放 / SeedSAM 是独立开关；Balance 是 0–1 滑条。
// 指导 20261129 §3：A3 的实际开关是 selector/balance/seedSam 全开、MCL 关。
// IRPD 随 Balance 开启并由逐类 λ 控制；SeedSAM 参与 e10/e20/e30 的原完整输出评价。
const modules = reactive({ balance: true, selector: true, seedSam: true })
// Balance 强度滑条：0 = 关闭；0.3 = 文档默认 λ=30；1 = 文档上限 λ=100。
// 映射由后端 controlsOf() 负责，前端只显示它提供的区间，避免两边算法漂移。
// 指导 20261129 §3：A3 的 --balance on --lambda0 30。
// 滑条 0.3 映射到 λ=30（lambdaOfBalance(0.3)=round(0.3*100)=30），
// 所以原流程的默认强度是 0.3 而不是 0 —— 0 会关掉 Balance（λ=0、--controller off）。
const balanceStrength = ref(0.3)
const balanceMeta = ref({ lambdaMin: 0, lambdaDefault: 30, lambdaMax: 100 })
const balanceLambda = computed(() => {
  const { lambdaMin, lambdaMax } = balanceMeta.value
  if (!(balanceStrength.value > 0)) return lambdaMin
  return Math.round(lambdaMin + balanceStrength.value * (lambdaMax - lambdaMin))
})
// 滑条 > 0 才算 Balance 开启
const balanceOn = computed(() => balanceStrength.value > 0)
// Balance 调整旧图回放配额，仍需先开选图；这不是 SeedSAM 的门禁。
const chainOn = computed(() => modules.selector)
// 勾选框与滑条的双向绑定：勾上 → 回到文档默认强度（λ=30 对应 0.3）；取消 → 归零。
const balanceOnGate = computed({
  get: () => balanceOn.value,
  set: (on) => {
    const { lambdaMin, lambdaDefault, lambdaMax } = balanceMeta.value
    if (!on) { balanceStrength.value = 0; return }
    const span = lambdaMax - lambdaMin
    balanceStrength.value = span > 0 ? Math.min(1, Math.max(0.05, Math.round(((lambdaDefault - lambdaMin) / span) * 20) / 20)) : 0.3
  },
})
const mcl = ref(false)
// 三个基础模块「已开启」的个数（Balance 以滑条 > 0 计）
const modulesOn = computed(() => MODULE_ITEMS.filter((item) => modules[item.key]).length + (balanceOn.value ? 1 : 0))
// MCL 门禁与后端共用：三个基础模块全开后才可用。
const mclAllowed = computed(() => mclAllowedFor({ ...modules, balance: balanceOn.value }))
// 任一开关打开 → 进执行链；全关 → 保持原 D10 链。
const linkedOn = computed(() => mcl.value || modulesOn.value > 0)
// 训练臂名称与后端 armOf() 逐位一致（A0_SINGLE 不在可选集合：它 incremental=false，
// 是 19 个独立 nc=1 模型，不能当「关掉全部模块的增量对照」，见更正文档 §3 补充条）。
const armLabel = computed(() => armOf({ ...modules, balance: balanceOn.value }, mcl.value))

// 补改意见 §5：「页面、Node、Python 和实跑报告全部按同一模块组合区分 arm，
// 同时单独记录是否满足固定 A3 协议。」
//
// arm 只是模块组合的名字；「是否严格 A3」还要看顺序与 λ0。
// 两者分开显示，避免看到 arm=A3_F3D 就以为一定合规。
//
// 注意：这里不能 import trainingRunner.js —— 它依赖 node:child_process，
// 进浏览器会炸。所以规则在本组件里重写一份，与 runner.classify_arm() 逐条对应：
//   五项模块全开 + MCL 关 + 顺序逐项等于 §2 + λ0=30
const strictA3Problems = computed(() => {
  const problems = []
  if (!modules.selector) problems.push(t('选图回放未开'))
  if (!balanceOn.value) problems.push(t('Balance 未开（IRPD 依赖 Balance）'))
  if (!modules.seedSam) problems.push(t('SeedSAM 未开'))
  if (mcl.value) problems.push(t('MCL 开着（A3 不启用 MCL）'))
  if (order.value.length !== ORIGINAL_FLOW_ORDER.length) {
    problems.push(t('顺序 {n} 项，§2 要求 {m} 项', {
      n: order.value.length, m: ORIGINAL_FLOW_ORDER.length,
    }))
  } else if (!orderMatchesOriginal.value) {
    problems.push(t('顺序不等于 §2 的固定 26 类'))
  }
  if (Math.abs(Number(balanceLambda.value) - 30) > 1e-9) {
    problems.push(t('λ0={v}（严格 A3 要求 30）', { v: balanceLambda.value }))
  }
  return problems
})
const isStrictA3 = computed(() => strictA3Problems.value.length === 0)

// 新训练入口（tools/newtrain_hyperparam_v2.py）已经没有「每旧类回放张数」这个旋钮。
// 指导 20261129 §5.2：旧图总量由阶段公式决定
//   B_old = max(round(0.5 * N_new), 70, K_old)，s00 为 0。
// 把它当页面参数会让用户以为能改回放量 —— 那是错的，所以控件已移除。

// B08 链可调的算法参数（每一项都对应 h_final_campaign.py 的真实命令行参数）。
// 注意：controller 与 initialLambda 不再由页面直填 —— 它们由 Balance 滑条推导（后端 controlsOf）。
// 指导 20261129 §7.1：本轮协议是 640，边带 1px（历史 1280 协议是 2px）。
// 普通覆盖轮换固定 false（§5.1）；CNN 内部按原规则最多 20 轮、patience 8。
const algorithms = reactive({ feedbackPanel: 'mixed', band: 1, coverageRotation: false, cnnEpochs: 20 })

// 带算法模块时走新训练入口 tools/newtrain_hyperparam_v2.py。
//
// 为什么不再走 h_final_campaign.py：那条历史交付链在这份自包含包里**跑不起来**
// （逐层缺件：checkpoint_adapter_audit → f01_f0_f1_audit → F系列算法目录 →
// build_similarity_memory），而且要求父权重类头等于训练顺序 —— 空基线进不去，
// lr0 / freeze 也被 optimizer=auto 吃掉。新入口只复用那套超参机制，能真跑。
const chainName = computed(() => (linkedOn.value ? 'newtrain_hyperparam_v2.py' : 'd_gen_train.py'))
// 后端只读审计：脚本是否在位、data/<作物> 全图池状态。
const linked = ref({ scripts: [], pools: [], mclEdgeShare: 0.3, seed: 202608281 })
// 指导 20261129 §2 + 补改意见 §5：
// 「在默认界面直接列固定顺序」—— 默认顺序只有一个来源：ORIGINAL_FLOW_ORDER。
// 原来这里还有一份 LINKED_ORDER = ['GL','FQ','HL','HG'] 的 GL-first 协议前缀，
// 会在 watch(linkedOn) 里覆盖掉 §2 的顺序（实测这是个真 bug）。已删除，
// 避免出现「两套顺序定义」的第二真相来源。
// 全图池里真正能拿来训的作物（train + val 都齐）：**数据集里有什么就能排什么**。
const poolReadyCrops = computed(() => (linked.value.pools ?? []).filter((pool) => pool.train && pool.val).map((pool) => pool.crop))
const poolDataset = computed(() => linked.value.poolDataset ?? { id: 'clean_source', path: 'datasets/clean_source', nc: 0, names: [] })
// 交给 Harness 的校验诉求：把「页面现在排的顺序」与「新训练入口的真实约束」一起给它。
// 以前这段话围绕 h_final_campaign.py 写的（强制不跳段、--parent 必须是某一阶段训出来的），
// 但现在模块模式走的是 tools/newtrain_hyperparam_v2.py —— 它没有那些约束，
// 真正会拦人的是「标签 ID 必须等于顺序下标」与「每阶段 train/val 都要有」。
const campaignValidateBrief = computed(() => {
  const pools = linked.value.pools ?? []
  const usable = poolReadyCrops.value
  const skipped = pools.filter((pool) => !pool.train || !pool.val).map((pool) => `${pool.crop}（train ${pool.trainCount ?? 0} / val ${pool.valCount ?? 0}）`)
  return [
    '我想用 tools/newtrain_hyperparam_v2.py 按自定义顺序训一个数据集，请判断能不能跑，并给出结论与依据。',
    '',
    `数据集：${poolDataset.value.id}（${poolDataset.value.path}）nc=${poolDataset.value.nc}，共 ${pools.length} 个作物`,
    `类别表：${(poolDataset.value.names ?? []).join(' | ') || '（未读到 dataset.json）'}`,
    `当前训练顺序：${order.value.join(' → ') || '（空）'}`,
    `起点基类（只当 init 用，不参与新增类）：${order.value[0] ?? '（空）'}`,
    `起点权重：${props.selectedModel?.checkpoint ?? '（未选）'}`,
    `能用的作物（train+val 齐）：${usable.join('、') || '无'}`,
    `缺 split 的作物：${skipped.join('、') || '无'}`,
    '',
    '我这边查到的事实（请自己再核实一遍，不要只信我）：',
    '1) 该脚本按 --order 生成派生数据集与阶段 yaml，标签首列由适配层改写成训练 ID（指导 §3.2）。',
    '2) 顺序必须逐项等于指导 §2 的固定 26 类；改一个位置就会被 verify_order_identity 拦下。',
    '3) s00 从固定 COCO 建 19 槽真训 30 轮（raw_frozen 反馈）；s01 起走 f3d_final，',
    '   s19 起扩头（教师仍用未扩头的父权重）。A3 不启用 MCL。',
    '4) 划分按历史清单恢复（2868训/793验/90测），不采用 D26 的 run11 重划。',
    '5) lr0 / freeze / seed / batch / imgsz 都是真参数（SGD 显式指定，不走 optimizer=auto）；',
    '   偏离 §3 固定值时必须显式 --allow-nonstandard-params，页面不会替你加。',
    '',
    '请按这个顺序回答：',
    '① 结论：按我上面这个顺序能不能直接跑？卡在哪一行。',
    '② 标签 ID 与顺序不一致时，会被谁检出、还是静默训错？',
    '③ 有没有我漏掉的隐式约束（例如类别头维度、缓存身份、回放配额）。列出步骤与风险。',
    '④ 不要为了让我满意而声称「能跑」；拿不准就直说拿不准。',
  ].join('\n')
})
function delegateCampaignValidation() {
  emit('delegate', campaignValidateBrief.value)
}
// 起点权重就是左侧模型库当前选中的那个条目 —— 不需要在页面里再选一次，
// 也不需要判断它「是哪个阶段训出来的」。它会作为 --parent 直接传给脚本。
// 超参数：每个作物一份。第一个阶段没有历史域，λ/α 对它无意义。
const stageSettings = reactive({})

const selectedEntry = computed(() => models.value.find((model) => model.id === props.selectedModel.id))

// 指导 P0-1：「在严格 A3 入口提供并锁定经过校验的 COCO yolo11n-seg.pt。
// 页面、Node 计划、启动和 Python 入口应使用同一个权重身份。
// 所需 SHA-256 是 55ed65c56c91713d23e8402371c6c49a6fd84f257f7dce452e8d70e41dcbe152。」
//
// 所以严格 A3 下**不再需要**从模型库选权重的——起点是固定的，
// 页面只把它显示出来（路径 + SHA 前缀），让审计能看到用的是哪一份。
//
// ⚠ 路径**不写死**：由服务端 `GET /api/training` 的 `strictA3Start` 给出实际解析结果
// （候选顺序：环境变量 → 模型库 COCO 空基线包 → 数据根下的 yolo11n-seg.pt）。
// 换台机器/开源之后写死的开发机绝对路径必然不存在，界面就会显示一个假的"正是这一份"。
const STRICT_A3_START_ID = 'strict-a3-coco'
const STRICT_A3_START_SHA = '55ed65c56c91713d23e8402371c6c49a6fd84f257f7dce452e8d70e41dcbe152'
const STRICT_A3_START_LABEL = 'yolo11n-seg.pt（固定 COCO 起点 · 只读）'
// 服务端解析结果：{ found, path, relative, checked, sha256, label }
const strictA3Start = ref(null)
const strictA3StartPathText = computed(() => {
  const info = strictA3Start.value
  if (!info) return ''
  if (info.found) return info.relative || info.path || ''
  return t('未找到：请把 yolo11n-seg.pt 放进 data/model/library/yolo11n-seg__empty-baseline/weights/ 或数据根目录，或设环境变量 SEEDS_STRICT_A3_START')
})
// 数据集下拉里的一行文字。
// 两类来源要能一眼分开（判据是 dataset.json 里有没有 createdAt，见 datasetTree.js）：
//   · dataset —— 在「制作数据集」里建出来的，可写；
//   · archive —— 外部归档（clean_source、19 类快照），只读，但训练可以用它。
// 括号里的 nc 尤其重要：19 类快照的类别表和本应用的固定四类完全不同，
// 选错类别表会让标签 ID 全错，所以这里把 nc 摆出来让人一眼确认。
function treeLabel(tree) {
  const kind = tree.source === 'archive' ? t('归档') : t('自建')
  // train / val / test 是 split 的固定名称，界面上一直原样显示，不进词典。
  // test 也摆出来：选数据集时看不到 test，就会以为「选了数据集等于选好测试集」—— 并非如此。
  const test = tree.splits.test ? ` / test ${tree.splits.test}` : ''
  return `${tree.id} · ${kind} · nc=${tree.nc} · train ${tree.splits.train} / val ${tree.splits.val}${test}`
}

const selectedTree = computed(() => trees.value.find((tree) => tree.id === treeId.value) ?? null)
// 数据集里实际存在的作物（后端自动探测，含 YM 之类的新作物）
const treeCrops = computed(() => selectedTree.value?.crops.map((crop) => crop.name) ?? [])
const remainingCrops = computed(() => {
  // campaign 链的候选作物来自全图池（= 数据集里 train+val 齐的作物）；D10 来自数据集目录
  const source = linkedOn.value ? poolReadyCrops.value : treeCrops.value
  return source.filter((crop) => !order.value.includes(crop))
})
const history = (crop) => order.value.slice(0, order.value.indexOf(crop))
const canPlan = computed(() => (linkedOn.value ? order.value.length > 0 : Boolean(treeId.value) && order.value.length > 0) && !planning.value && !loading.value)
const canLaunch = computed(() => Boolean(plan.value) && !(plan.value?.blockers?.length) && job.value?.state !== 'running' && Boolean(selectedEntry.value) && !loading.value)
// 原来按钮旁边有一句常驻说明（「先生成训练配置…」），已按用户要求删掉。
// 但两个按钮不可点时就没任何线索了，所以把原因挪到 title 上 —— 默认不可见，悬停才出。
const planHint = computed(() => {
  if (canPlan.value) return ''
  if (planning.value || loading.value) return t('正在读取，稍候…')
  return linkedOn.value ? t('先在下面排出至少一个训练阶段') : t('先在上方选数据集，并排出至少一个训练阶段')
})
const launchHint = computed(() => {
  if (canLaunch.value) return ''
  if (job.value?.state === 'running') return t('训练正在运行')
  if (!plan.value) return t('先生成训练配置')
  if (plan.value?.blockers?.length) return t('先解决上面的阻塞项')
  if (!selectedEntry.value) return t('先在左侧模型库里选一个权重')
  return ''
})
// 两条链都需要模型库里登记的条目：campaign 用它作起点兜底，D10 用它作起始权重。
// 指导 P0-1：严格 A3 的起点锁定，所以「必须先在模型库选一个权重」这条
// 预条件不再成立。D10/campaign 链仍然需要它（它们没有锁定起点）。
const needsLibraryEntry = computed(() => !linkedOn.value)

// 指导 20261129 §2：固定的 26 类学习顺序。
// 必须逐项等于这个表，不能用 datasetTree 从源 names 推出来的 GL-first 顺序：
// 原 A3 是「前 15 类逐类 → FQ → HL → HG → GL → 七个真实类别」，先训 GL 是错的。
// （<script setup> 里不能 export，这个常量只在本组件内用。）
const ORIGINAL_FLOW_ORDER = Object.freeze([
  'Bitter Gourd', 'Bottle Gourd', 'Corn', 'Cucumber', 'Hyacinth Bean',
  'Malabar Spinach', 'Okra', 'Papaya', 'Pea', 'Pumpkin',
  'Ribbed Gourd', 'Snake Gourd', 'Sponge Gourd', 'String Bean', 'Wax Gourd',
  'FQ', 'HL', 'HG', 'GL',
  'Faba Bean', 'Sunflower', 'Soybean', 'Watermelon', 'Peanut',
  'Rice_MetriFuse', 'Grape_Portuguese',
])
// §3 的 lr0 固定值。不再从 ensureStage() 取（那个默认是 0.001）。
const ORIGINAL_FLOW_LR0 = 0.003

// 固定参数（与 Python 侧 runner.py::TRAIN_ARGS 对齐）
const ORIGINAL_FLOW_SEED = 202608281
const ORIGINAL_FLOW_FIXED = Object.freeze({
  epochs: 30, batch: 16, freeze: 10, lr0: ORIGINAL_FLOW_LR0, imageSize: 640,
})

// 指导 20261129 补改意见 §5 + §6 Q3：
// 「若严格入口固定 26 类，在默认界面直接列固定顺序，禁用会改顺序的按钮，
//   而不是允许改了再用文案挡。」/「保留严格 A3 专用入口。」
//
// 所以本页**不再提供「退出原流程模式」开关** —— 它就是原 A3 专用入口：
// 顺序永远锁定在 §2，四个参数永远锁定 30/16/640/10/0.003，λ 锁定 30。
// 要自定义顺序/参数请用独立的实验入口（本轮不提供）。
const originalFlowLocked = computed(() => linkedOn.value)

// 顺序是否逐项等于 §2 的原顺序
const orderMatchesOriginal = computed(() =>
  order.value.length === ORIGINAL_FLOW_ORDER.length
  && order.value.every((crop, index) => crop === ORIGINAL_FLOW_ORDER[index]))

// 把顺序与固定参数一次性恢复成原流程值（也用于纠正旧的页面持久化值）
function resetToOriginalFlow() {
  order.value = [...ORIGINAL_FLOW_ORDER]
  form.epochs = ORIGINAL_FLOW_FIXED.epochs
  form.batch = ORIGINAL_FLOW_FIXED.batch
  form.freeze = ORIGINAL_FLOW_FIXED.freeze
  form.imageSize = ORIGINAL_FLOW_FIXED.imageSize
  invalidate()
}

function ensureStage(crop) {
  if (!stageSettings[crop]) {
    stageSettings[crop] = {
      lr0: 0.001, replayRatio: 1, wholeRatio: 0,
      lambdaMode: 'auto', alphaMode: 'auto',
      lambdas: {}, alphas: {},
    }
  }
  // λ/α 的历史域随顺序变化，补齐缺失项
  for (const previous of history(crop)) {
    if (stageSettings[crop].lambdas[previous] === undefined) stageSettings[crop].lambdas[previous] = 0
    if (stageSettings[crop].alphas[previous] === undefined) stageSettings[crop].alphas[previous] = 1
  }
  return stageSettings[crop]
}

function invalidate() {
  plan.value = null
}

// 顺序变化：补齐/清理阶段设置，并让已生成的配置失效（避免拿旧配置去跑）
watch(order, (list) => {
  for (const crop of list) ensureStage(crop)
  for (const crop of Object.keys(stageSettings)) if (!list.includes(crop)) delete stageSettings[crop]
  invalidate()
}, { deep: true })
watch([treeId, () => form.seed, () => form.epochs, () => form.imageSize, () => form.batch, () => form.freeze], invalidate)
watch(modules, invalidate, { deep: true })
watch(mcl, invalidate)
watch(balanceStrength, invalidate)
watch(algorithms, invalidate, { deep: true })
// MCL 门禁：三个基础模块必须全部开启（A4_FULL 是 A3_F3D 的累加层）。任一被关掉，MCL 自动解除。
watch(mclAllowed, (allowed) => { if (!allowed && mcl.value) mcl.value = false })
// 关闭选图只归零 Balance；关闭选图或 Balance 都保留用户的 SeedSAM 选择。
// MCL 在上面的门禁中自动解除；重新满足条件时不替用户自动勾回。
watch(chainOn, (on) => { if (!on) balanceStrength.value = 0 })
// 开模块时只做两件事：换执行链，以及在顺序还**空着**时给一个默认初值。
//
// 注意：这里**不再把 treeId 清空**。以前开了模块就把选中的数据集抹掉，于是
// 「带模块 = 只能跑 clean_source」—— 页面上的超参实际只作用在那一份历史数据上。
// 用户明确要求别再和历史数据集绑定：数据集由上面的下拉决定，不选才回落到默认图池。
// 一旦用户自己排了顺序，就不再覆盖 ——「自主设置训练顺序」就是这个意思。
watch(linkedOn, (on) => {
  invalidate()
  if (on) applyDefaultOrder()
  // 换链后数据池的候选集也会变，重新拉一次（保持当前数据集不变）
  refresh().catch(() => {})
})
// 换 seed 只让旧配置失效：顺序是用户自己排的，不因为换种子而被重排。
watch([() => form.seed], invalidate)

async function refresh() {
  // 数据集作为查询参数：开了算法模块时，后端要按当前数据集列图池与类别表。
  const query = treeId.value ? `?dataset=${encodeURIComponent(treeId.value)}` : ''
  const response = await fetch(`/api/training${query}`)
  if (!response.ok) throw new Error(await response.text())
  const data = await response.json()
  models.value = data.yoloModels ?? []
  job.value = data.job
  strictA3Start.value = data.strictA3Start ?? null
  if (data.linked) {
    linked.value = data.linked
    // Balance 滑条区间由后端给（λ 0/30/100 的映射），前端不自己写死。
    if (data.linked.balance) balanceMeta.value = { ...balanceMeta.value, ...data.linked.balance }
  }
  // 文档执行目录链的只读总览已在 2026-11-17 随该链一起删除（`GET /api/training` 不再返回 `exec`）。
  const treeResponse = await fetch('/api/dataset-trees')
  if (!treeResponse.ok) throw new Error(await treeResponse.text())
  // 只列可训练的集（train 与 val 都非空）
  trees.value = ((await treeResponse.json()).datasets ?? []).filter((tree) => tree.splits.train > 0 && tree.splits.val > 0)
  if (treeId.value && !trees.value.some((tree) => tree.id === treeId.value)) selectTree('')
}

async function load() {
  try { await refresh() } catch (value) { error.value = t('读取训练服务失败：{error}', { error: value.message }) }
}

// 点执行状态矩阵的某一格：切到那个 seed × 臂（各层开关按 ARMS 表回填，不手改）。
// 矩阵区块已按用户要求从训练页移除（只保留数据集 / 顺序 / 算法组合+参数），所以这里不再需要它。

// 选数据集。
//
// 指导 20261129 §3：「`selectTree()` 使用第2节的固定顺序。不要用 `datasetTree.js`
// 从源 `names` 推出的 GL-first 顺序。」
//
// 所以这里**不再**采用 `tree.order`（那是数据集自己的 GL-first 编号顺序），
// 而是用 §2 的固定 26 类顺序，并按该数据集实际有哪些作物裁剪。
function selectTree(id) {
  treeId.value = id
  order.value = []
  invalidate()
  const tree = trees.value.find((item) => item.id === id)
  if (!tree) { refresh().catch(() => {}); return }
  const available = tree.crops.map((crop) => crop.name)
  // 固定顺序优先；数据集里没有的跳过（缺的会在 Node 侧变成 blockers）
  const suggested = ORIGINAL_FLOW_ORDER.filter((crop) => available.includes(crop))
  // 数据集里出现但不在 §2 表里的（占位类等）追加在后面，让 Node 侧如实报错
  const extra = available.filter((crop) => !ORIGINAL_FLOW_ORDER.includes(crop))
  order.value = [...suggested, ...extra]
  refresh().catch(() => {})
}

function addCrop(crop) {
  if (!crop || order.value.includes(crop)) return
  order.value = [...order.value, crop]
}

function removeCrop(crop) {
  order.value = order.value.filter((item) => item !== crop)
}

function move(index, offset) {
  const list = [...order.value]
  const target = index + offset
  if (target < 0 || target >= list.length) return
  ;[list[index], list[target]] = [list[target], list[index]]
  order.value = list
}

// 组装请求：生成配置与开始训练共用同一份 body，保证「预览的配置」等于「真正跑的配置」
//
// 阶段与参数的对应关系（重要，别弄错）：
//   · 每个阶段都有自己的超参数块（包括第一个「基准」阶段）；
//   · 第一个阶段的 lr0 作为顶层 lr0 传（后端传给 Python 的 D_LR0）；
//   · 第一个阶段没有历史域，所以它的 λ/α 不参与计算，后端也不收它的 stageSettings；
//   · 其余阶段的 lr0 与 λ/α 都随 stageSettings 逐阶段下发。
function requestBody() {
  const stagePayload = {}
  for (const crop of order.value.slice(1)) {
    const settings = ensureStage(crop)
    const domains = history(crop)
    stagePayload[crop] = {
      lr0: Number(settings.lr0),
      replayRatio: Number(settings.replayRatio),
      wholeRatio: Number(settings.wholeRatio),
      lambdaMode: settings.lambdaMode,
      alphaMode: settings.alphaMode,
      lambdas: Object.fromEntries(domains.map((domain) => [domain, Number(settings.lambdas[domain] ?? 0)])),
      alphas: Object.fromEntries(domains.map((domain) => [domain, Number(settings.alphas[domain] ?? 1)])),
    }
  }
  // lr0 不再从 baseCrop 的 stageSettings 取：指导 20261129 §3 把它固定为 0.003。
  // （旧默认是 0.001，那会让 lr(e30) 与 §3 记录的 0.000245 对不上。）
  const body = {
    mode: 'sequential',
    model: linkedOn.value && !treeId.value ? STRICT_A3_START_ID : props.selectedModel.id,
    order: [...order.value],
    // 四个模块开关：前三个由后端推导训练臂，mcl 单独一项
    modules: { balance: balanceOn.value, selector: modules.selector, seedSam: modules.seedSam },
    // Balance 强度滑条（0–1）：后端据此同时推导 λ 与 --controller
    balanceStrength: Number(balanceStrength.value),
    mcl: mcl.value,
    // 执行链不再可选：开了模块就是 B08 campaign，全关就是 D10。
    // seed 只有一个来源：页面上的 form.seed。
    seed: Number(form.seed),
    algorithms: {
      feedbackPanel: algorithms.feedbackPanel,
      band: Number(algorithms.band),
      coverageRotation: algorithms.coverageRotation,
      cnnEpochs: Number(algorithms.cnnEpochs),
    },
    epochs: Number(form.epochs),
    imageSize: Number(form.imageSize),
    batch: Number(form.batch),
    // 指导 20261129 §3：原流程的 lr0 固定 0.003（不是 0.001）。
    // 旧代码从 ensureStage(baseCrop).lr0 取，那个默认值是 0.001 —— 已修正。
    lr0: ORIGINAL_FLOW_LR0,
    freeze: Number(form.freeze),
    // 补改意见 §6 Q3：不再传 originalFlow —— 页面就是严格 A3 专用入口，
    // 没有「退出原流程」这条路。Node 侧无条件要求顺序逐项等于 §2。
  }
  // 数据集也是请求的一部分：D10 链读数据集树，campaign 链把它当数据根。
  // 两条链都带 treeId，空字符串表示「用默认图池」（campaign 的 clean_source）。
  if (treeId.value) body.treeId = treeId.value
  // D10 链还要逐阶段超参：campaign 脚本没有 --lr0，也不读 stageSettings，
  // 传了不会生效，所以只在 D10 上传。
  if (!linkedOn.value) body.stageSettings = stagePayload
  return body
}

async function post(url, body) {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const text = await response.text()
  if (!response.ok) throw new Error(text)
  return JSON.parse(text)
}

// ⑥ 生成训练配置：自动识别数据集结构 / 类别 ID，落盘每阶段 YAML + config.json
async function generate() {
  if (!canPlan.value) return
  planning.value = true
  error.value = ''
  notice.value = ''
  try {
    plan.value = await post('/api/training/plan', requestBody())
    notice.value = t('已生成训练配置：{n} 个阶段 → {folder}', { n: plan.value.order.length, folder: plan.value.folder })
  } catch (value) { error.value = t('生成配置失败：{error}', { error: value.message }) } finally { planning.value = false }
}

// ⑦ 开始训练
async function launch() {
  if (!canLaunch.value) return
  loading.value = true
  error.value = ''
  notice.value = ''
  try {
    job.value = await post('/api/training', requestBody())
    notice.value = t('训练已启动（顺序 {order}）。', { order: order.value.join(' → ') })
  } catch (value) { error.value = t('启动失败：{error}', { error: value.message }) } finally { loading.value = false }
}

// ── ⑧ 测试（只读 test 划分）────────────────────────────────────────────────
//
// 训练页里「测试」这件事有两层，必须分开看：
//   · 训练配置里的 test —— 只是**登记**（告诉后续测试该用哪批图）。训练本身不读 test。
//   · 本节 —— 真的在 test 划分上跑一次评估。
// 用户问过「选数据集是不是就等于选好测试集」，答案是否：训练只读 train/val。
// 所以这里把测试集做成一个独立的显式选择，选完还要能核对「这批图里到底有哪些类」。
//
// 模型不用在这里再选一次：左边模型库选中谁就测谁（props.selectedModel）。
// 这也符合直觉 —— 想测哪个权重，就在左边的模型库里点它。
const testCatalog = ref({ testSets: [], python: null, script: null, ultralyticsPath: '', job: null })
const testForm = reactive({ testSet: '', imgsz: 640, conf: 0.25, batch: 8, device: '' })
const testPlan = ref(null)
const testJob = ref(null)
const testBusy = ref(false)
const testError = ref('')
const testNotice = ref('')
let testTimer = null

// 当前选中的测试集在清单里的那一行（含实测类别、图片数）
const testSelected = computed(() => testCatalog.value.testSets.find((item) => item.path === testForm.testSet) ?? null)
// 模型信息以计划返回的为准（它直接从权重与 library.json 读，不信界面上的副本）
const testModel = computed(() => testPlan.value?.model ?? null)
const testReady = computed(() => Boolean(props.selectedModel?.id && testForm.testSet && !testBusy.value))
const testRunning = computed(() => testJob.value?.state === 'running')

function stopTestPolling() {
  if (testTimer) { window.clearInterval(testTimer); testTimer = null }
}

// /api/model-test 出错时回的是 JSON（要带上 blockers），和别的路由回纯文本不一样，
// 所以这里单独解析，不然页面上只会看到一坨 JSON 原文。
async function testRequest(url, body) {
  const options = body === undefined
    ? { method: 'GET' }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
  const response = await fetch(url, options)
  const text = await response.text()
  let parsed = null
  try { parsed = text ? JSON.parse(text) : null } catch { parsed = null }
  if (!response.ok) {
    const detail = parsed?.blockers?.length ? parsed.blockers.join('；') : (parsed?.error ?? text)
    throw new Error(detail || `HTTP ${response.status}`)
  }
  return parsed
}

async function loadTestCatalog() {
  try {
    testCatalog.value = await testRequest('/api/model-test')
    testJob.value = testCatalog.value.job ?? testJob.value
    // 上次选的测试集如果还在清单里就保留，否则落到第一个有图的
    const stillThere = testCatalog.value.testSets.some((item) => item.path === testForm.testSet)
    if (!stillThere) testForm.testSet = testCatalog.value.testSets[0]?.path ?? ''
    // 服务端还在跑的话接着轮询，不然页面会一直停在「测试中」
    if (testJob.value?.state === 'running' && !testTimer) {
      testTimer = window.setInterval(() => { pollTest() }, 2000)
    }
  } catch (value) { testError.value = t('读取测试服务失败：{error}', { error: value.message }) }
}

function testRequestBody() {
  return {
    model: props.selectedModel?.id ?? '',
    testSet: testForm.testSet,
    imgsz: Number(testForm.imgsz),
    conf: Number(testForm.conf),
    batch: Number(testForm.batch),
    device: String(testForm.device ?? '').trim(),
  }
}

// 只核对、不启动：把「注定得 0 分」这类问题提前摆出来。
// 典型是模型只有 19 类而测试集含 19/20 号类 —— 那时 YOLO 对这两类不可能有任何输出，
// 分数必然是 0，属于「指标没定义」而不是「模型差」。
async function planTest() {
  if (testBusy.value) return
  testBusy.value = true
  testError.value = ''
  testNotice.value = ''
  try {
    testPlan.value = await testRequest('/api/model-test/plan', testRequestBody())
    testNotice.value = testPlan.value.ok ? t('配置核对通过') : t('存在阻断项，暂不能测试')
  } catch (value) { testPlan.value = null; testError.value = t('核对失败：{error}', { error: value.message }) } finally { testBusy.value = false }
}

async function runTest() {
  if (testBusy.value || testRunning.value) return
  testBusy.value = true
  testError.value = ''
  testNotice.value = ''
  try {
    testJob.value = await testRequest('/api/model-test/run', testRequestBody())
    testNotice.value = t('测试已启动（只读 test 划分）')
    stopTestPolling()
    testTimer = window.setInterval(() => { pollTest() }, 2000)
  } catch (value) { testError.value = t('启动测试失败：{error}', { error: value.message }) } finally { testBusy.value = false }
}

async function pollTest() {
  try {
    const data = await testRequest('/api/model-test')
    testJob.value = data.job ?? testJob.value
    if (testJob.value?.state !== 'running') stopTestPolling()
  } catch { /* 轮询失败不打断页面，下一轮再试 */ }
}

// 交给 Harness：把已经核对过的模型、测试集、类别覆盖情况和命令行原文一起递过去。
// 不给推测内容 —— Harness 拿着去执行或转述都不会跑偏。
function delegateTest() {
  if (!testPlan.value?.harnessBrief) return
  emit('delegate', testPlan.value.harnessBrief)
}

watch(() => [testForm.testSet, testForm.imgsz, testForm.conf, testForm.batch, testForm.device, props.selectedModel?.id], () => { testPlan.value = null })

// 指导 20261129 补改意见 §1 点名：「页面初次进入仍可能为空顺序」。
//
// 根因：`watch(linkedOn, ...)` 没有 `immediate`，而 linkedOn 的初值就是 true，
// 所以首次进入时 watch 不触发 → order 保持 ref([]) → 页面是空顺序。
// 这里在挂载后补一次：只要开了模块且顺序还空着，就填 §2 的固定 26 类。
function applyDefaultOrder() {
  if (linkedOn.value && !order.value.length) {
    order.value = [...ORIGINAL_FLOW_ORDER]
    algorithms.band = 1
  }
}

onMounted(() => {
  load()
  // test 接口已下线（src/featureFlags.js）：不再拉 catalog，
  // 否则每次进训练页都会向一个不存在的路由发请求（控制台满屏 404）。
  if (FEATURES.modelTest) loadTestCatalog()
  applyDefaultOrder()
  timer = window.setInterval(() => { if (job.value?.state === 'running') load() }, 4000)
})
onBeforeUnmount(() => { window.clearInterval(timer); stopTestPolling() })

</script>

<template>
  <section class="training-workbench">
    <!-- 训练模块只留四件事（数据集 / 顺序 / 算法组合+参数）。
         标题行只保留一个「刷新状态」按钮，模型名与 eyebrow 都不再显示。 -->
    <div class="training-head-actions">
      <button class="outline-button" type="button" :disabled="loading" @click="load"><RefreshCw :size="15" /> {{ t('刷新状态') }}</button>
    </div>

    <p v-if="error" class="training-alert error"><AlertTriangle :size="16" /><span>{{ error }}</span></p>
    <p v-if="notice" class="training-alert success"><CheckCircle2 :size="16" /><span>{{ notice }}</span></p>
    <p v-if="needsLibraryEntry && !selectedEntry" class="training-alert warning"><AlertTriangle :size="16" /><span>{{ t('当前权重文件尚未登记到训练服务，请刷新状态。') }}</span></p>

    <!-- ② 数据集 -->
    <div class="build-card">
      <div class="card-head">
        <h3>{{ t('数据集') }}</h3>
        <span class="card-meta ui-description">
          {{ linkedOn
            ? t('{path} · nc={nc} · {n} 个作物', { path: poolDataset.path, nc: poolDataset.nc || t('未声明'), n: linked.pools.length })
            : selectedTree
              ? t('{path} · nc={nc} · {n} 个作物', { path: selectedTree.path, nc: selectedTree.nc, n: treeCrops.length })
              : t('data/datasets 下的数据集（可写自建 + 只读归档）· 只列 train 与 val 都非空的集') }}
        </span>
      </div>
      <!-- 数据集控件在两条链上保持同一个形态（都是「选择数据集」下拉），且**都能改**：
             · 未开模块（D10 链）—— 读数据集树，必须选一份；
             · B08 campaign 链 —— 选中的数据集就是 `--data-root`；不选才回落到默认图池 clean_source。
           以前 campaign 下这个下拉是隐藏的（数据根写死），于是「选数据集没用、超参只作用在历史数据上」。 -->
      <div class="build-fields">
        <label class="compact-input">
          <span>{{ t('选择数据集') }}</span>
          <select :value="treeId" @change="selectTree($event.target.value)">
            <option value="">{{ linkedOn ? t('不选：用默认图池（clean_source）') : t('请选择数据集') }}</option>
            <option v-for="tree in trees" :key="tree.id" :value="tree.id">{{ treeLabel(tree) }}</option>
          </select>
        </label>
      </div>
      <!-- campaign 全图池：只在 B08 链上显示，行内容跟着上面选的数据集变。 -->
      <div v-if="linkedOn" class="pool-list">
        <!-- 这张表就是数据集本身：nc 与作物全部实时读 datasets/clean_source/dataset.json 与目录，
             不拿写死的四类去猜。每行给类 ID 和真实张数，看得出数据集里到底有什么。 -->
        <span v-for="pool in linked.pools" :key="pool.crop" class="pool-row" :class="{ bad: !pool.train || !pool.val }">
          <strong>{{ pool.crop }}</strong>
          <span class="pool-id">{{ t('类 {id}', { id: pool.classId }) }}</span>
          <code>{{ pool.path }}</code>
          <em v-if="!pool.train || !pool.val">{{ t('缺 train 或 val：train {train} / val {val}', { train: pool.trainCount ?? 0, val: pool.valCount ?? 0 }) }}</em>
          <em v-else>{{ t('train {train} · val {val}', { train: pool.trainCount, val: pool.valCount }) }}</em>
          <!-- test 不参与训练，但必须看得见：它是「该用哪批图测」的唯一线索 -->
          <span class="pool-test" :class="{ none: !pool.testCount }" :title="t('测试集不参与训练；这里只登记它有多少张')">
            {{ pool.testCount ? t('test {n}', { n: pool.testCount }) : t('无 test') }}
          </span>
        </span>
      </div>
      <p v-if="!trees.length" class="training-help">{{ t('还没有可训练的数据集，先到「制作数据集」创建。') }}</p>
      <p v-else-if="!linkedOn && selectedTree" class="training-help">
        {{ t('作物：{crops} · 类别表 nc={nc}', { crops: treeCrops.join(' / '), nc: selectedTree.nc }) }}
      </p>
    </div>

    <!-- ③ 训练顺序 -->
    <div class="build-card">
      <div class="card-head">
        <h3>{{ t('训练顺序') }}</h3>
        <span class="card-meta ui-description">{{ t('第一个是基准阶段，后面的阶段按顺序继续训练') }}</span>
      </div>

      <p v-if="!linkedOn && !treeId" class="training-help">{{ t('先选数据集，再从它的作物里排顺序。') }}</p>
      <p v-else-if="linkedOn" class="training-help">{{ t('可排的作物就是数据集里的全部作物（{n} 个），顺序完全由你决定。第一个作物会作为起点基类，它必须有可用权重；后面的作物依次作为新增阶段。', { n: poolReadyCrops.length }) }}</p>
      <p v-if="linkedOn && !order.length" class="training-help">{{ t('全图池里没有可用的 train+val 作物，先在 data/<作物> 放好数据。') }}</p>
      <template v-if="order.length">
        <ol class="stage-order">
          <li v-for="(crop, index) in order" :key="crop" class="stage-chip">
            <span class="stage-index">{{ index + 1 }}</span>
            <strong>{{ crop }}</strong>
            <span v-if="!index" class="stage-tag">{{ t('基准') }}</span>
            <span v-else class="stage-tag history">{{ t('历史域 {order}', { order: history(crop).join(' / ') }) }}</span>
            <button class="chip-icon" type="button" :disabled="index === 0 || originalFlowLocked" :title="originalFlowLocked ? t('原流程模式下顺序只读') : t('前移')" @click="move(index, -1)"><ChevronUp :size="13" /></button>
            <button class="chip-icon" type="button" :disabled="index === order.length - 1 || originalFlowLocked" :title="originalFlowLocked ? t('原流程模式下顺序只读') : t('后移')" @click="move(index, 1)"><ChevronDown :size="13" /></button>
            <button class="chip-icon danger" type="button" :disabled="originalFlowLocked" :title="originalFlowLocked ? t('原流程模式下顺序只读') : t('移除')" @click="removeCrop(crop)"><X :size="13" /></button>
          </li>
          <li v-if="!order.length" class="stage-empty">{{ t('还没有阶段，从下面点作物加进来。') }}</li>
        </ol>

        <div v-if="remainingCrops.length && !originalFlowLocked" class="stage-pool">
          <span class="pool-label">{{ t('加入阶段') }}</span>
          <button v-for="crop in remainingCrops" :key="crop" class="pool-chip" type="button" @click="addCrop(crop)">
            <Plus :size="12" />{{ crop }}
          </button>
        </div>
        <p v-if="order.length" class="training-help">{{ t('生效顺序：{order}', { order: order.join(' → ') }) }}</p>
        <!-- 训练顺序 = 类别空间：第一个作物作为起点基类，其余依次新增。
             起点权重直接用左侧模型库选中的那个，不需要在这里再选一次。 -->
        <div v-if="linkedOn && !order.length" class="exec-override">
          <button class="outline-button" type="button" @click="delegateCampaignValidation">
            <Sparkles :size="15" />
            {{ t('交给 Harness 校验') }}
          </button>
        </div>
      </template>
    </div>

    <!-- ④ 算法组合：四个模块 + 自动选定的执行链 -->
    <div class="build-card">
      <div class="card-head">
        <h3>{{ t('算法组合') }}</h3>
        <span class="card-meta">{{ t('训练臂') }} <strong>{{ armLabel }}</strong> · {{ chainName }}</span>
      </div>

      <!-- 指导 20261129 §3：去掉「不做 F3d 评价」和「每类回放张数」的旧提示/控件，
           改成显示实际链路。 -->
      <p v-if="linkedOn" class="training-help warn">{{ t('原流程 A3_F3D：s00 从固定 COCO 建 19 槽真训 30 轮并用 raw_frozen 反馈；s01 起用 f3d_final 反馈；旧图预算由阶段公式 max(round(0.5×N_new), 70, K_old) 确定；A3 不启用 MCL。') }}</p>

      <!-- 补改意见 §5：arm 与「是否满足固定 A3 协议」分开显示。
           arm 只是模块组合的名字；即使显示 A3_F3D，顺序或 λ0 不对也不算严格 A3。 -->
      <div v-if="linkedOn" class="module-row strict-row">
        <strong>{{ t('训练臂') }} {{ armLabel }}</strong>
        <em v-if="isStrictA3" class="module-tag">{{ t('满足严格 A3 协议') }}</em>
        <em v-else class="module-tag warn">{{ t('不满足严格 A3 协议') }}</em>
        <span v-if="!isStrictA3" class="module-hint">{{ strictA3Problems.join('；') }}</span>
      </div>

      <!-- 补改意见 §5 + §6 Q3：删掉「退出原流程模式」开关。
           本页是严格 A3 专用入口，顺序与固定参数永远只读。 -->
      <div v-if="linkedOn" class="module-row original-flow-row">
        <strong>{{ t('原流程模式（顺序与固定参数只读）') }}</strong>
        <span class="module-hint">{{ t('顺序必须逐项等于指导 §2 的 26 类，epochs/batch/freeze/lr0/imgsz 锁定为 30/16/10/0.003/640，λ0 锁定 30。要自定义请用独立实验入口（本轮不提供）。') }}</span>
        <button class="chip-icon" type="button" :title="t('恢复原流程顺序与参数')" @click="resetToOriginalFlow">
          <RefreshCw :size="13" />
        </button>
      </div>
      <p v-if="linkedOn && !orderMatchesOriginal" class="training-help warn">
        {{ t('当前顺序与指导 §2 不一致，无法开始训练；点右侧恢复按钮。') }}
      </p>

      <div class="module-list">
        <!-- 选图回放与 SeedSAM 独立，不能用历史 A3 累加分组禁用 SeedSAM。 -->
        <div v-for="item in MODULE_ITEMS" :key="item.key" class="module-row">
          <label class="module-toggle">
            <input v-model="modules[item.key]" type="checkbox" :aria-label="t(item.label)" />
            <strong>{{ t(item.label) }}</strong>
          </label>
          <span class="module-hint">{{ t(item.hint) }}</span>
          <em class="module-tag">{{ t(item.arm) }}</em>
        </div>

        <!-- Balance：0–1 强度滑条（>0 即开启；同时决定 IRPD λ 与 --controller） -->
        <div class="module-row balance-row" :class="{ on: balanceOn, disabled: !chainOn }">
          <label class="module-toggle">
            <input v-model="balanceOnGate" type="checkbox" :disabled="!chainOn" :aria-label="t('Balance')" />
            <strong>Balance</strong>
          </label>
          <!-- 指导 20261129 §5.3：λ 初值每个已学旧类 30。滑条 0.3 ↔ λ=30。
               原流程模式下锁死在 0.3 —— 否则产物 λ0 与 §5.3 的 30 对不上。 -->
          <input
            v-model.number="balanceStrength"
            class="balance-slider"
            type="range" min="0" max="1" step="0.05"
            :disabled="!chainOn || originalFlowLocked"
            :aria-label="t('Balance 强度')"
          />
          <span class="balance-value">{{ balanceStrength.toFixed(2) }}</span>
          <span class="module-hint">
            {{ balanceOn ? t('λ={lambda} · --controller effect（逐窗口反馈）', { lambda: balanceLambda }) : t('关闭：λ=0 且 --controller off') }}
          </span>
          <em class="module-tag">A2_BALANCE</em>
        </div>

        <div class="module-row" :class="{ disabled: !mclAllowed }">
          <label class="module-toggle">
            <input v-model="mcl" type="checkbox" :disabled="!mclAllowed" aria-label="MCL" />
            <strong>MCL</strong>
          </label>
          <span class="module-hint">{{ t('误判联动层：父模型有向混淆边优先回放，在既有配额内兑现') }}</span>
          <em v-if="!mclAllowed" class="module-tag warn">{{ t('MCL 需要选图回放、Balance、SeedSAM 全部开启') }}</em>
          <em v-else class="module-tag">A4_FULL</em>
        </div>
      </div>

      <!-- 指导 20261129 §3：原「每类回放张数」控件已删除。
           回放量由 §5.2 的阶段公式决定，页面不能提供这个旋钮 ——
           留着它会让人以为能改回放量，那是错的。 -->

      <!-- 训练参数：与算法组合合在同一张卡（用户要求：两者放一起） -->
      <div class="params-block">
        <div class="params-title">{{ t('训练参数') }}</div>
        <!-- 训练参数。
             指导 20261129 §3：「原流程模式把顺序和固定参数显示为只读值」。
             所以原流程模式下只有 seed 可改（seed 本来就是协议的一部分，页面允许改），
             其余五项锁定为 30/16/640/10/0.003；要自己调必须先关掉原流程模式。 -->
        <div class="build-fields params">
          <label class="compact-input">
            <span>seed</span>
            <input v-model.number="form.seed" type="number" min="1" step="1" />
          </label>
          <label class="compact-input">epochs<input v-model.number="form.epochs" type="number" min="1" max="200" step="1" :readonly="originalFlowLocked" :class="{ locked: originalFlowLocked }" /></label>
          <label class="compact-input">batch<input v-model.number="form.batch" type="number" min="1" max="64" step="1" :readonly="originalFlowLocked" :class="{ locked: originalFlowLocked }" /></label>
          <label class="compact-input">imgsz<input v-model.number="form.imageSize" type="number" min="320" max="2048" step="32" :readonly="originalFlowLocked" :class="{ locked: originalFlowLocked }" /></label>
          <label class="compact-input">freeze<input v-model.number="form.freeze" type="number" min="0" max="20" step="1" :readonly="originalFlowLocked" :class="{ locked: originalFlowLocked }" /></label>
        </div>
        <p v-if="originalFlowLocked" class="training-help">
          {{ t('原流程固定值：epochs 30 · batch 16 · imgsz 640 · freeze 10 · lr0 0.003（lr0 不单独暴露，按 §3 固定）。取消「原流程模式」才能改。') }}
        </p>
        <!-- 指导 20261129 §9：默认 seed=202608281。改它不阻断，但会与历史逐位对齐失效，
             所以要在页面上看见这件事，别等看产物才发现。 -->
        <p v-if="originalFlowLocked && Number(form.seed) !== ORIGINAL_FLOW_SEED" class="training-help warn">
          {{ t('seed 已偏离 §9 的默认 202608281（当前 {seed}）：结果不能与历史逐位对齐。', { seed: form.seed }) }}
        </p>
        <!-- 指导 P0-1：严格 A3 的起点锁定为固定 COCO，不再从模型库选。
             这里显示路径与 SHA 前缀，让审计能看到用的是哪一份。 -->
        <p v-if="linkedOn" class="training-help">
          {{ t('起点权重（锁定，只读）：{label}', { label: STRICT_A3_START_LABEL }) }}<br />
          <code>{{ strictA3StartPathText }}</code><br />
          <span>SHA-256 {{ STRICT_A3_START_SHA.slice(0, 24) }}…</span>
        </p>
      </div>
    </div>

    <!-- 生成配置 / 开始训练。按钮不可点的原因放在 title 上（悬停可见），
         不再在行尾放一句常驻提示 —— 用户要求删掉那行小字。 -->
    <div class="training-actions">
      <button class="outline-button" type="button" :disabled="!canPlan" :title="planHint || undefined" @click="generate">
        <Loader2 v-if="planning" :size="15" class="spin" />
        <FileCode2 v-else :size="15" />
        {{ planning ? t('正在生成…') : t('生成训练配置') }}
      </button>
      <button class="primary-button" type="button" :disabled="!canLaunch" :title="launchHint || undefined" @click="launch">
        <Loader2 v-if="loading" :size="15" class="spin" />
        <CirclePlay v-else :size="15" fill="currentColor" />
        {{ job?.state === 'running' ? t('训练运行中') : t('开始训练') }}
      </button>
    </div>

    <!-- 生成的训练配置：只保留「能不能跑」与必要的警告。
         命令行 / YAML 原文已按用户要求从训练页移除（配置仍完整落盘在 configPath）。 -->
    <div v-if="plan" class="build-card">
      <div class="card-head">
        <h3>{{ t('生成的训练配置') }}</h3>
        <span class="card-meta">{{ plan.folder }} · nc={{ plan.nc }} · {{ t('训练臂') }} {{ plan.arm }}</span>
      </div>
      <p class="training-help">{{ t('本页生成本机训练配置。历史十九类 YAML 仅供查阅，安装包没有原评价面板及完整回放材料。') }}</p>
      <!-- 阻塞项：跑不了就如实列出，不静默降级 -->
      <div v-if="plan.blockers?.length" class="plan-blockers">
        <strong>{{ t('当前配置无法启动训练') }}</strong>
        <ul><li v-for="item in plan.blockers" :key="item">{{ item }}</li></ul>
      </div>
      <p v-for="warning in plan.warnings" :key="warning" class="plan-warning"><AlertTriangle :size="13" /><span>{{ warning }}</span></p>
      <!-- 测试集登记：训练不碰 test，但把「该用哪批图测」写进产物。
           不在这里说清楚，用户会以为「选了数据集 = 选好了测试集」—— 那是错的。 -->
      <div v-if="plan.test" class="plan-test" :class="{ none: !plan.test.historicalTest && !plan.test.total }">
        <!-- 补改意见 §5：A3 的权威测试集是历史冻结划分（90 张），
             D26 文件夹里的那一份（73 张）只作重划参考。主显示必须是 90。 -->
        <strong v-if="plan.test.historicalTest">
          {{ t('测试集已登记（历史冻结划分）：{n} 张', { n: plan.test.historicalTest }) }}
        </strong>
        <strong v-else-if="plan.test.total">{{ t('测试集已登记：{n} 张', { n: plan.test.total }) }}</strong>
        <strong v-else>{{ t('本次没有测试集') }}</strong>
        <p v-if="plan.test.a3Note" class="training-help">{{ plan.test.a3Note }}</p>
        <!-- 配套的独立测试集（「制作测试集」生成的那份）优先列，它才是页面建数据集时的 test -->
        <ul v-if="plan.test.datasets?.length">
          <li v-for="item in plan.test.datasets" :key="item.id">
            {{ item.id }} · {{ t('{n} 张', { n: item.images }) }} · <code>{{ item.yaml }}</code>
          </li>
        </ul>
        <ul v-else-if="plan.test.total">
          <li v-for="item in plan.test.perCrop.filter((entry) => entry.images)" :key="item.crop">
            {{ item.crop }} · {{ t('{n} 张', { n: item.images }) }}
          </li>
        </ul>
        <em>{{ plan.test.reason }}</em>
      </div>
    </div>

    <div v-if="job" class="training-job" :class="job.state">
      <div>
        <span class="job-label">{{ job.state === 'running' ? 'RUNNING' : job.state === 'done' ? 'DONE' : 'ERROR' }}</span>
        <strong>{{ job.id }}</strong>
      </div>
      <p v-if="job.error">{{ job.error }}</p>
      <!-- 新训练入口每完成一个阶段打一行 JSON，后端解析成 job.newtrainStages。
           逐阶段列出来，跑 20 个作物时能看出「卡在第几个」。 -->
      <ul v-if="job.newtrainStages && Object.keys(job.newtrainStages).length" class="job-stages">
        <li v-for="(info, stage) in job.newtrainStages" :key="stage">
          <strong>{{ stage }}</strong>
          <span>{{ info.status ?? '—' }}</span>
          <span v-if="info.steps != null">{{ t('优化步 {n}', { n: info.steps }) }}</span>
          <span v-if="info.replay_total != null">{{ t('回放 {n} 张', { n: info.replay_total }) }}</span>
          <span v-if="info.lambda">{{ t('λ {values}', { values: Object.values(info.lambda).join(' / ') }) }}</span>
        </li>
      </ul>
      <p>{{ t('训练输出：{path}', { path: job.output }) }}</p>
      <p>{{ t('运行日志：{path}', { path: job.log }) }}</p>
      <p v-if="job.newtrainFinal">{{ t('最终权重：{path}', { path: job.newtrainFinal }) }}</p>
    </div>

    <!-- ⑧ 测试：只读 test 划分。
         与上面「训练配置里的 test」不是一回事 —— 那个只是登记，训练本身不读 test。
         这里才是真跑一次评估。模型固定为左侧模型库当前选中的那个，不再二次选择。 -->
    <section v-if="FEATURES.modelTest" class="test-card">
      <div class="card-head">
        <h3><FlaskConical :size="15" /> {{ t('测试') }}</h3>
        <span
          class="card-meta"
          :title="testCatalog.script?.exists === false ? t('评估脚本不存在，无法运行') : undefined"
        >
          {{ t('只读 test 划分') }}
          <template v-if="testCatalog.script && !testCatalog.script.exists"> · {{ t('缺少评估脚本') }}</template>
          <template v-if="testCatalog.python && !testCatalog.python.exists"> · {{ t('缺少 Python') }}</template>
        </span>
      </div>

      <!-- 测哪个模型：左侧模型库的当前选择，只读展示，避免出现「界面选的和实际传的不一致」 -->
      <p class="test-source">
        {{ t('被测模型') }}：<strong>{{ props.selectedModel?.name ?? props.selectedModel?.id ?? t('未选择') }}</strong>
        <span v-if="props.selectedModel?.nc"> · nc={{ props.selectedModel.nc }}</span>
        <span v-if="props.selectedModel?.epoch != null"> · {{ t('第 {n} 轮', { n: props.selectedModel.epoch }) }}</span>
        <span v-if="props.selectedModel?.seed != null"> · {{ t('训练 seed：{seed}', { seed: String(props.selectedModel.seed).replace(/^seed_/, '') }) }}</span>
      </p>
      <p v-if="testCatalog.evaluation?.outputMode === 'raw'" class="test-context">
        {{ t('单个权重，本机测试。评价器：{evaluator}，原生掩膜，不含 SeedSAM 精修。', { evaluator: testCatalog.evaluation.evaluator }) }}
      </p>

      <div class="test-grid">
        <label class="field">
          <span>{{ t('测试集') }}</span>
          <select v-model="testForm.testSet" :disabled="testBusy || testRunning">
            <option v-if="!testCatalog.testSets.length" value="">{{ t('没有可用的测试集') }}</option>
            <option v-for="item in testCatalog.testSets" :key="item.path" :value="item.path">
              {{ item.id }} · {{ t('{n} 张', { n: item.images }) }}
            </option>
          </select>
        </label>
        <label class="field"><span>{{ t('输入尺寸') }}</span>
          <input v-model.number="testForm.imgsz" type="number" step="32" min="32" max="4096" :disabled="testBusy || testRunning" />
        </label>
        <label class="field"><span>{{ t('置信度') }}</span>
          <input v-model.number="testForm.conf" type="number" step="0.05" min="0" max="1" :disabled="testBusy || testRunning" />
        </label>
        <label class="field"><span>{{ t('批大小') }}</span>
          <input v-model.number="testForm.batch" type="number" step="1" min="1" max="128" :disabled="testBusy || testRunning" />
        </label>
        <label class="field"><span>{{ t('设备') }}</span>
          <input v-model="testForm.device" type="text" :placeholder="t('留空自动')" :disabled="testBusy || testRunning" />
        </label>
      </div>

      <!-- 该测试集实际包含哪些类：判据是**标签首列**，不是 yaml 里声明的 names。
           声明的可能是 30 类全表，但测试集里只放了 2 类，两者混看会以为少了一批类。 -->
      <p v-if="testSelected" class="test-facts">
        {{ t('该测试集实际包含') }}
        <strong>{{ testSelected.images }}</strong> {{ t('张图') }} ·
        <strong>{{ testSelected.classIds.length }}</strong> {{ t('个类') }}
        <template v-if="testSelected.classIds.length">
          （{{ testSelected.classIds.map((id, index) => `${id}=${testSelected.classNames[index] ?? `class_${id}`}`).join('、') }}）
        </template>
        <template v-if="testSelected.missingLabels"> · {{ t('{n} 张缺标签', { n: testSelected.missingLabels }) }}</template>
      </p>
      <TestSetProvenance v-if="testSelected" :provenance="testSelected.provenance" />

      <div class="training-actions">
        <button class="outline-button" type="button" :disabled="!testReady" @click="planTest">
          <Loader2 v-if="testBusy" :size="15" class="spin" />
          <FileCode2 v-else :size="15" />
          {{ t('生成测试配置') }}
        </button>
        <button class="outline-button" type="button" :disabled="!testPlan?.harnessBrief" @click="delegateTest">
          <Sparkles :size="15" /> {{ t('交给 Harness 执行测试') }}
        </button>
        <button class="primary-button" type="button" :disabled="!testReady || testRunning" @click="runTest">
          <Loader2 v-if="testRunning" :size="15" class="spin" />
          <CirclePlay v-else :size="15" fill="currentColor" />
          {{ testRunning ? t('测试中') : t('开始测试') }}
        </button>
      </div>

      <p v-if="testError" class="plan-warning"><AlertTriangle :size="13" /><span>{{ testError }}</span></p>
      <p v-else-if="testNotice" class="plan-ok"><CheckCircle2 :size="13" /><span>{{ testNotice }}</span></p>

      <div v-if="testPlan" class="test-plan">
        <div v-if="testPlan.blockers.length" class="plan-blockers">
          <strong>{{ t('当前配置无法开始测试') }}</strong>
          <ul><li v-for="item in testPlan.blockers" :key="item">{{ item }}</li></ul>
        </div>
        <p v-for="warning in testPlan.warnings" :key="warning" class="plan-warning">
          <AlertTriangle :size="13" /><span>{{ warning }}</span>
        </p>
        <p v-if="testModel" class="test-facts">
          {{ t('权重') }}：<code>{{ testModel.checkpoint }}</code>
        </p>
      </div>

      <div v-if="testJob" class="training-job" :class="testJob.state">
        <div>
          <span class="job-label">{{ testJob.state === 'running' ? 'RUNNING' : testJob.state === 'done' ? 'DONE' : 'ERROR' }}</span>
          <strong>{{ testJob.id }}</strong>
        </div>
        <p v-if="testJob.error">{{ testJob.error }}</p>
        <p v-if="testJob.model && testJob.testSet" class="test-context">
          {{ t('本次测试：{model}，数据集：{dataset}', { model: tName(testJob.model.name), dataset: testJob.testSet.id }) }}
          <span v-if="testJob.model.seed != null"> · {{ t('训练 seed：{seed}', { seed: String(testJob.model.seed).replace(/^seed_/, '') }) }}</span>
          <span v-if="testJob.model.epoch != null"> · {{ t('记录轮次：e{epoch}', { epoch: testJob.model.epoch }) }}</span>
        </p>
        <p v-if="testJob.evaluation?.outputMode === 'raw'" class="test-context">
          {{ t('单个权重，本机测试。评价器：{evaluator}，原生掩膜，不含 SeedSAM 精修。', { evaluator: testJob.evaluation.evaluator }) }}
        </p>
        <TestSetProvenance v-if="testJob.testSet" :provenance="testJob.testSet.provenance" />
        <ul v-if="testJob.result" class="test-result">
          <li><span>{{ t('Mask mAP50') }}</span><strong>{{ (testJob.result.map50 * 100).toFixed(2) }}%</strong></li>
          <li><span>{{ t('Mask mAP50-95') }}</span><strong>{{ (testJob.result.map50_95 * 100).toFixed(2) }}%</strong></li>
          <li v-if="testJob.result.images != null"><span>{{ t('测试图数') }}</span><strong>{{ testJob.result.images }}</strong></li>
          <li v-if="testJob.result.instances != null"><span>{{ t('实例数') }}</span><strong>{{ testJob.result.instances }}</strong></li>
          <li v-if="testJob.result.classCount != null"><span>{{ t('参与平均的类') }}</span><strong>{{ testJob.result.classCount }}</strong></li>
        </ul>
        <!-- 逐类分数：ap_class_index 对齐 names，不是下标猜的。
             实例数用「个」不用「张」—— 那是实例数，不是图数。 -->
        <ul v-if="testJob.result?.perClass?.length" class="job-stages">
          <li v-for="item in testJob.result.perClass" :key="item.id">
            <strong>{{ item.name }}</strong>
            <span>{{ t('{n} 个实例', { n: item.instances ?? '—' }) }}</span>
            <span>{{ t('mAP50-95 {value}', { value: (item.ap50_95 * 100).toFixed(2) + '%' }) }}</span>
          </li>
        </ul>
        <p v-if="testJob.output">{{ t('测试输出：{path}', { path: testJob.output }) }}</p>
      </div>
    </section>

      </section>
</template>

<style scoped>
.training-workbench { display: grid; gap: 16px; }

/* 逐阶段结果：一行一阶段，数字等宽对得齐 */
.job-stages { display: grid; gap: 3px; margin: 0; padding: 0; list-style: none; }
.job-stages li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; font-size: 11.5px; color: var(--sv-muted, #6b7a6a); font-variant-numeric: tabular-nums; }
.job-stages li strong { color: var(--sv-ink, #28352d); font-size: 12px; }

/* 扁平分组：与数据集页同一套观感（无白底卡片，只有细上边框） */
.build-card { display: grid; gap: 12px; padding: 18px 0 0; border: 0; border-top: 1px solid #e2ebdb; }
.build-card:first-of-type { padding-top: 0; border-top: 0; }

/* 测试区块：同样走扁平分组，但用一条更粗的上边框与「训练」分开 ——
   这两件事互相独立（训练不读 test），视觉上不该连成一片。 */
.test-card { display: grid; gap: 12px; padding: 20px 0 0; border: 0; border-top: 2px solid #d5e3cc; }
.test-card .card-head h3 { display: flex; align-items: center; gap: 6px; }
.test-source { margin: 0; font-size: 12px; color: var(--sv-muted, #6b7a6a); }
.test-source strong { color: var(--sv-ink, #28352d); }
.test-context { margin: 0; font-size: 11.5px; line-height: 1.55; color: var(--sv-ink, #28352d); overflow-wrap: anywhere; }

/* 参数行：字段宽度按内容给，不铺满整行（5 个短字段铺满会显得很空） */
.test-grid { display: grid; grid-template-columns: minmax(220px, 2.2fr) repeat(4, minmax(78px, 1fr)); gap: 10px; align-items: end; }
.test-grid .field { display: grid; gap: 4px; font-size: 11.5px; color: var(--sv-muted, #6b7a6a); }
.test-grid .field select,
.test-grid .field input { min-width: 0; padding: 6px 8px; font-size: 12.5px; border: 1px solid #d5e3cc; border-radius: 6px; background: #fff; color: var(--sv-ink, #28352d); }
.test-grid .field select:disabled,
.test-grid .field input:disabled { background: #f5f8f2; color: #93a091; }

.test-facts { margin: 0; font-size: 12px; color: var(--sv-muted, #6b7a6a); word-break: break-all; }
.test-facts strong { color: var(--sv-ink, #28352d); font-variant-numeric: tabular-nums; }
.test-facts code { font-size: 11px; }
.test-plan { display: grid; gap: 8px; }
.plan-ok { display: flex; align-items: flex-start; gap: 6px; margin: 0; font-size: 12px; color: #2f7a3f; }

/* 结果：一行一个数，数字等宽对齐 */
.test-result { display: flex; flex-wrap: wrap; gap: 18px; margin: 0; padding: 0; list-style: none; }
.test-result li { display: grid; gap: 1px; font-size: 11px; color: var(--sv-muted, #6b7a6a); }
.test-result li strong { font-size: 15px; color: var(--sv-ink, #28352d); font-variant-numeric: tabular-nums; }

@media (max-width: 720px) {
  .test-grid { grid-template-columns: 1fr 1fr; }
}
.card-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.card-head h3 { margin: 0; font-size: 14px; color: var(--forest); }
.card-meta { font-size: 11px; color: #7b8b74; }

.build-fields { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
.build-fields.params { grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); }
.readonly-value { margin: 0; padding: 9px 12px; border: 1px dashed #dbe6d3; border-radius: 8px; background: #fbfdf8; color: #4a6553; font-size: 11.5px; font-family: var(--mono, ui-monospace, monospace); overflow-wrap: anywhere; }

/* 训练顺序：一个有序的阶段列表 + 待加入的作物池 */
.stage-order { display: flex; flex-wrap: wrap; gap: 8px; margin: 0; padding: 0; list-style: none; }
.stage-chip { display: inline-flex; align-items: center; gap: 6px; padding: 6px 8px 6px 6px; border: 1px solid #d7e1d0; border-radius: 9px; background: #fff; }
.stage-chip strong { font-size: 12px; color: var(--forest); }
.stage-index { display: grid; place-items: center; width: 19px; height: 19px; border-radius: 50%; background: #eaf1e2; color: #4d6a57; font-size: 10.5px; font-weight: 700; }
.stage-tag { font-size: 10px; color: #7b8b74; }
.stage-tag.history { color: #9a8a5e; }
.chip-icon { display: grid; place-items: center; width: 20px; height: 20px; border: 0; border-radius: 5px; background: transparent; color: #9aa896; cursor: pointer; }
.chip-icon:hover:not(:disabled) { background: #eff6ea; color: var(--forest); }
.chip-icon:disabled { opacity: .3; cursor: not-allowed; }
.chip-icon.danger:hover { background: #fff1ef; color: #a3483f; }
.stage-empty { padding: 10px 12px; font-size: 11px; color: #98a396; }

.stage-pool { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.pool-label { font-size: 10.5px; color: #7b8b74; }
.pool-chip { display: inline-flex; align-items: center; gap: 4px; padding: 5px 10px; border: 1px dashed #c8d8bf; border-radius: 8px; background: #fbfdf8; color: #4d6a57; font-size: 11px; font-weight: 600; cursor: pointer; }
.pool-chip:hover { border-style: solid; border-color: #a9c79c; background: #eff6ea; color: var(--forest); }

/* 超参数：每个阶段一块，λ/α 两列并排 */
.stage-hyper { display: grid; gap: 10px; padding: 12px 0 0; border-top: 1px dashed #e6eee0; }
.stage-hyper:first-of-type { padding-top: 0; border-top: 0; }
.stage-hyper-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.stage-hyper-head strong { font-size: 12.5px; color: var(--forest); }
.stage-hyper-head span { font-size: 10.5px; color: #7b8b74; }
.stage-hyper-head .stage-index { flex: none; color: #4d6a57; font-size: 10.5px; font-weight: 700; }
.hyper-modes { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 14px; }
.hyper-block { display: grid; gap: 8px; }
.mode-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; font-size: 11.5px; color: #415b3e; }
.mode-row strong { font-size: 11.5px; color: #34503c; }

.training-actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding-top: 4px; }
.spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

.plan-warning { display: flex; align-items: flex-start; gap: 7px; margin: 0; padding: 8px 11px; border: 1px solid #eddfc2; border-radius: 8px; background: #fdf8ec; color: #8a6a2a; font-size: 11px; line-height: 1.6; }
/* 测试集登记：蓝色（信息，不是警告）；没有测试集时转灰，避免看起来像出错 */
.plan-test { display: grid; gap: 4px; padding: 9px 11px; border: 1px solid #cfdcef; border-radius: 8px; background: #f4f8fd; color: #3f5f8a; font-size: 11px; line-height: 1.6; }
.plan-test.none { border-color: #dde4d8; background: #f7f9f4; color: #7d8a7a; }
.plan-test ul { margin: 0; padding-left: 18px; }
.plan-test em { font-style: normal; color: #6b7f9c; }
.plan-test.none em { color: #93a091; }
/* 阻塞项：比 warning 更重，直接阻止开始训练 */
.plan-blockers { display: grid; gap: 6px; padding: 10px 12px; border: 1px solid #efd4d1; border-radius: 8px; background: #fff4f2; color: #a3483f; font-size: 11px; line-height: 1.7; }
.plan-blockers strong { font-size: 11.5px; }
.plan-blockers ul { margin: 0; padding-left: 16px; }
.plan-blockers li { margin: 0; }


/* 基础模块开关 */
.module-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
.module-item { display: flex; align-items: flex-start; gap: 9px; padding: 10px 12px; border: 1px solid #d7e1d0; border-radius: 9px; background: #fff; cursor: pointer; transition: border-color .16s ease, background .16s ease; }
.module-item:hover { border-color: #a9c79c; }
.module-item.on { border-color: #6f9a6a; background: #f2f8ec; }
.module-item input { margin-top: 2px; flex: none; accent-color: #487a49; }
.module-copy { display: grid; gap: 3px; min-width: 0; }
.module-copy strong { font-size: 12.5px; color: var(--forest); }
.module-copy small { font-size: 10.5px; line-height: 1.55; color: #7b8b74; }
.yaml-list { display: grid; gap: 6px; }
.yaml-item { border: 1px solid #e7eee2; border-radius: 8px; background: #fbfdf8; overflow: hidden; }
.yaml-head { display: flex; align-items: center; gap: 8px; width: 100%; padding: 9px 11px; border: 0; background: transparent; color: #34503c; font-size: 11.5px; text-align: left; cursor: pointer; }
.yaml-head strong { flex: none; color: var(--forest); }
.yaml-head code { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10.5px; color: #7b8b74; }
.yaml-body { margin: 0; padding: 10px 12px; border-top: 1px solid #eef2e8; background: #fff; color: #2d4f35; font-size: 11px; line-height: 1.65; overflow-x: auto; }

/* ── 算法组合 ── */
.module-list { display: grid; gap: 8px; }
.module-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 10px; border: 1px solid #e7eee2; border-radius: 8px; background: #fbfdf8; }
.module-toggle { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; color: var(--forest); cursor: pointer; }
.module-toggle.inline { padding: 8px 10px; border: 1px solid #e7eee2; border-radius: 8px; background: #fbfdf8; flex-wrap: wrap; }
.module-toggle input { accent-color: #487a49; }
.module-hint { font-size: 10.5px; color: #7b8b74; }
.module-tag { flex: none; margin-left: auto; padding: 2px 7px; border-radius: 999px; background: #edf3e6; color: #5c7a52; font-size: 9.5px; font-style: normal; white-space: nowrap; }
.module-tag.warn { background: #fdf3e2; color: #8a6a2a; }
/* 模块关闭（MCL 未满足前置条件）时整行变淡，但仍可读 */
.module-row.disabled { opacity: .58; }
.module-row.disabled .module-toggle { cursor: not-allowed; }

/* Balance 强度滑条：0–1，步长 0.05；>0 即开启 */
.module-row.balance-row { align-items: center; }
.module-row.balance-row.on { border-color: #cfe0c4; background: #f7fbf3; }
.balance-slider { flex: 0 1 190px; min-width: 120px; height: 22px; accent-color: #487a49; cursor: pointer; }
.balance-slider:disabled { cursor: not-allowed; }
.balance-value { flex: none; min-width: 34px; font-size: 11.5px; font-weight: 700; color: var(--forest); font-variant-numeric: tabular-nums; }
.compact-input.disabled input { background: #f2f5ee; color: #98a396; cursor: not-allowed; }
/* 协议锁定项：形状与可选下拉一致，只是底色变浅 + 禁用光标，让人知道是锁住而不是坏了。 */
.compact-input.locked select { background: #f2f5ee; color: #6d7d68; cursor: not-allowed; }
.compact-input.locked > span em { margin-left: 6px; font-style: normal; font-weight: 400; font-size: 10px; color: #8a6a24; }
/* 非协议数据集的提示块：警示 + 唯一的下一步（交给 Harness） */
.exec-override { display: grid; gap: 8px; justify-items: start; }
.exec-override .training-alert { width: 100%; }
.compact-input > span em.warn { color: #a3483f; }
.training-help.warn { color: #8a6a2a; }

/* 全图池状态 */
.pool-list { display: grid; gap: 6px; }
.pool-row { display: flex; align-items: center; gap: 10px; padding: 7px 10px; border: 1px solid #e7eee2; border-radius: 8px; background: #fbfdf8; font-size: 11px; }
.pool-row strong { flex: none; color: var(--forest); }
.pool-row code { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #7b8b74; font-size: 10.5px; }
.pool-row em { margin-left: auto; flex: none; font-style: normal; color: #4d6a57; }
.pool-row.bad { border-color: #efd4d1; background: #fff7f5; }
.pool-row.bad em { color: #a3483f; }
/* 类 ID：这个作物在数据集类别表里的位置，便于和标签文件对账 */
.pool-id { flex: none; padding: 0 6px; border-radius: 999px; background: #eef4e8; color: #5d7a58; font-size: 9.5px; font-weight: 600; font-variant-numeric: tabular-nums; }
/* test 徽章：有测试集用实色，没有就用灰虚线 —— 一眼看出这份数据能不能测 */
.pool-test { flex: none; padding: 0 6px; border-radius: 999px; border: 1px solid #cfdcef; background: #f0f5fc; color: #3f6291; font-size: 9.5px; font-weight: 600; font-variant-numeric: tabular-nums; }
.pool-test.none { border-style: dashed; border-color: #dde4d8; background: transparent; color: #9aa79a; font-weight: 500; }
.pool-row.ok em { color: #4d6a57; }

/* 执行状态（只读）：seed × 臂 矩阵 */
.plan-blockers-inline { margin: 0 0 10px; padding: 9px 10px 9px 26px; border: 1px solid #efd4d1; border-radius: 8px; background: #fff7f5; color: #a3483f; font-size: 11px; line-height: 1.6; }
.plan-blockers-inline li { margin: 0; }
.exec-matrix { display: grid; grid-template-columns: repeat(auto-fill, minmax(104px, 1fr)); gap: 6px; }
.exec-cell { display: grid; gap: 1px; padding: 7px 9px; border: 1px solid #e7eee2; border-radius: 8px; background: #fbfdf8; color: var(--forest); text-align: left; cursor: pointer; transition: border-color .16s ease, background .16s ease; }
.exec-cell:hover { border-color: #a9c79c; }
.exec-cell span { font-size: 9.5px; color: #8c9a86; font-variant-numeric: tabular-nums; }
.exec-cell strong { font-size: 11px; font-weight: 700; }
.exec-cell em { font-style: normal; font-size: 9.5px; color: #7b8b74; }
.exec-cell.passed { border-color: #cfe0c4; background: #f4faf0; }
.exec-cell.running { border-color: #cfe0c4; background: #f7fbf3; }
.exec-cell.running em { color: #3f7a44; font-weight: 700; }
.exec-cell.blocked, .exec-cell.failed { border-color: #efd4d1; background: #fff7f5; }
.exec-cell.blocked em, .exec-cell.failed em { color: #a3483f; }
.exec-cell.current { border-color: #6f9a6a; box-shadow: inset 0 0 0 1px #6f9a6a; }

/* 训练参数并进算法组合卡后的内部分组：一条细分隔线 + 小标题，不再单独占一张卡 */
.params-block { display: grid; gap: 10px; margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--sv-line, #e7eee2); }
.params-title { font-size: 12px; font-weight: 700; color: var(--sv-green, #2f4a38); letter-spacing: .02em; }

/* 训练页标题行精简为右上角单个「刷新状态」按钮。
   原来的 `margin-bottom: -4px` 是负值，而 .training-workbench 又是 `gap: 0`，
   等于按钮和下面的「数据集」卡片完全贴在一起（用户反馈「太局促」）。
   现在给按钮上方一点落点、下方一点气口，数值保持克制，不至于把整块撑散。 */
.training-head-actions { display: flex; justify-content: flex-end; padding-top: 6px; margin-bottom: 8px; }
</style>
