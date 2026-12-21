// 轻量 i18n：以「中文原文」本身作为 key。
//
// 为什么不用 vue-i18n + 语义词条？
//   这个项目已经写了大量中文界面文本，改成 `t('nav.model')` 这类语义词条需要把每处
//   文本都翻一遍再对齐，改动面大、容易漏、对照代码时也看不出原文。
//   直接把中文原文当 key，好处是：
//     · 模板里仍是可读的原句：`{{ t('制作数据集') }}`
//     · 漏翻的词条自动显示中文原文，不会出现 `nav.model` 这种占位符
//     · 新增中文文案时不用同步改两处，只要在 en 字典里补一行即可
//
// 用法：
//   import { t, locale, setLocale, toggleLocale } from './i18n.js'
//   模板：{{ t('制作数据集') }}      属性：:title="t('重置筛选')"
//   插值：{{ t('共 {n} 张样本', { n: 12 }) }}
//
// 当前语言写在 localStorage（seeds.locale），刷新后保持。
import { ref } from 'vue'
import { translateServerMessage } from './serverMessage.js'

const STORAGE_KEY = 'seeds.locale'

export const locales = [
  { key: 'zh', label: '中文', short: '中', title: '中文' },
  { key: 'en', label: 'English', short: 'EN', title: 'English' },
]

function readLocale() {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'en' ? 'en' : 'zh'
  } catch {
    return 'zh' // 隐私模式 / 无 localStorage
  }
}

export const locale = ref(readLocale())

// 初始语言是从 localStorage 读回来的，不经过 setLocale，所以这里也要同步一次 <html lang>。
// 这行不只是无障碍：布局层用 :lang(en) 给英文单独调字号（英文更长，需要降一档），
// 如果首次加载时 lang 还是 html 模板里的默认值，那些规则就不会生效。
function applyDocumentLang() {
  if (typeof document !== 'undefined') document.documentElement.lang = locale.value === 'en' ? 'en' : 'zh-CN'
}
applyDocumentLang()

export function setLocale(next) {
  const value = next === 'en' ? 'en' : 'zh'
  locale.value = value
  try { localStorage.setItem(STORAGE_KEY, value) } catch { /* 忽略 */ }
  applyDocumentLang()
}

export function toggleLocale() {
  setLocale(locale.value === 'en' ? 'zh' : 'en')
}

// ── 英文词典 ────────────────────────────────────────────────────────────
// 键 = 界面上的中文原文（含全角标点、空格必须完全一致）。
// 分组顺序：通用 → 页头导航 → 侧栏 → 各页面。新增页面时按同样的方式追加。
const en = {
  // ── 通用 ──
  '全部': 'All',
  '未知': 'Unknown',
  '未记录': 'not recorded',
  '读取中…': 'Loading…',
  '加载中…': 'Loading…',
  '刷新': 'Refresh',
  '重置': 'Reset',
  '关闭': 'Close',
  '取消': 'Cancel',
  '确定': 'Confirm',
  '删除': 'Delete',
  '下载': 'Download',
  '查看': 'View',
  '编辑': 'Edit',
  '保存': 'Save',
  '复制': 'Copy',
  '是': 'Yes',
  '否': 'No',
  '模型研究 · 表型测量 · 数据探索': 'Model research · Phenotyping · Data exploration',
  'B / D / F 实验归档': 'B / D / F experiment archive',
  '编码解码': 'Code decoding',

  // ── 页头 / 导航 ──
  '种子视觉实验室': 'Seed Vision Lab',
  '种子视觉实验室首页': 'Seed Vision Lab home',
  'User Guide': 'User Guide',
  '打开 User Guide': 'Open the User Guide',
  '工作台主导航': 'Workbench navigation',
  '模型工作台': 'Model Workbench',
  '标定': 'Annotate',
  '制作数据集': 'Build Dataset',
  '表型测量': 'Phenotyping',
  'GWAS 分析': 'GWAS Analysis',
  // ── 训练页侧栏：模型库 / 过程目录 切换 ──
  '侧栏视图': 'Sidebar view',
  '过程目录': 'Process directory',
  '重新读取过程目录': 'Re-read the process directory',
  '训练产物先落这里，归档（复制）进模型库后才能当下一轮起点。':
    'Training artifacts land here first; only after archiving (copying) into the model library can they be used as the next starting checkpoint.',
  '按批次号筛选': 'Filter by run id',
  '只列最近 {n} 个批次，用上面的搜索找更早的。': 'Showing the {n} most recent runs — use the search above for older ones.',
  '归档只复制，过程目录保持原样。': 'Archiving only copies; the process directory stays as is.',
  '归档': 'Archive',
  // ── User Guide 正文（内容来自已删除的原首页）──
  '种子识别成果展示平台': 'Seed recognition results platform',
  '读懂每一粒种子，看见研究的可能。': 'Understand every seed, and see what the research could become.',
  '把图像标定、模型训练、表型测量与 GWAS 分析连接在一个清晰的工作空间，让每一步研究都有迹可循。':
    'Annotation, model training, phenotype measurement and GWAS analysis connected in one clear workspace, so every step of the research leaves a trail.',
  '你的研究，从哪个问题开始？': 'Which question does your research start from?',
  '第一次使用？从你的图像开始。': 'First time here? Start with your images.',
  '准备一组种子图像，选择需要完成的任务，按自己的节奏开始探索。':
    'Prepare a set of seed images, pick the task you need, and work through it at your own pace.',
  '读数时请注意': 'Reading the numbers',
  '模型研究 · 表型测量 · 数据探索': 'Model research · Phenotyping · Data exploration',
  '选择模型，开始一次实验': 'Choose a model, start an experiment',
  '浏览模型库，选择适合当前研究的权重与数据集，在同一个工作区中配置训练参数、查看任务状态。':
    'Browse the model library, pick the checkpoint and dataset that fit the study, then configure training and watch task status in one workspace.',
  '模型库浏览与筛选': 'Browsing and filtering the model library',
  '数据集选择与训练配置': 'Dataset selection and training configuration',
  '训练状态与实验记录': 'Training status and experiment records',
  '图像标定': 'Image annotation',
  '少量轻标注，更多样本用桌面工具': 'Quick annotation for a few images; a desktop tool for many',
  '少量图像直接在浏览器里标注；样本较多时，下载并使用 LabelMe；标注完成后，再转换成需要的文件格式。':
    'Annotate a few images right in the browser; for larger batches use LabelMe; then convert the finished labels into the format you need.',
  '轻标注：少量图像直接标注': 'Quick label: annotate a few images in the browser',
  'LabelMe：下载桌面工具': 'LabelMe: the desktop tool',
  '后处理：转换格式与归档进样本': 'Post-processing: convert formats and archive into Samples',
  '让整理好的数据，成为研究的起点': 'Well-organised data is where the research starts',
  '从标注数据出发配置抽样方案，制作训练、验证与测试数据集，并查看、下载和管理已有数据集。':
    'Configure sampling from annotated sources to build train / val / test datasets, then inspect, download and manage the existing ones.',
  '抽样方案配置': 'Sampling configuration',
  '训练 / 验证 / 测试划分': 'Train / val / test splits',
  '已有数据集管理与下载': 'Managing and downloading datasets',
  '从种子图像中，提取可观察的性状': 'Turn seed images into observable traits',
  '选择任意模型进行图像预测，浏览识别与轮廓结果，使用已有的测量工具整理表型信息并导出结果。':
    'Run any model over your images, browse the outline results, then use the measurement tools to assemble phenotypes and export them.',
  '模型图像预测': 'Model-based image prediction',
  '识别结果与轮廓预览': 'Outline and result previews',
  '测量结果导出': 'Measurement export',
  '进一步探索，性状背后的遗传线索': 'Look further: the genetic signals behind a trait',
  '准备分析所需的表型与基因型等文件，配置 GWAS 任务，查看分析图表与历史结果，让研究向更深处延伸。':
    'Prepare the phenotype and genotype files, configure a GWAS task, and explore the plots and past results.',
  '分析文件准备': 'Preparing the analysis files',
  'GWAS 任务配置': 'GWAS task configuration',
  '结果图表与历史记录': 'Plots and result history',
  '选择任务': 'Pick a task',
  '从图像标定、模型训练或表型测量开始。': 'Start from annotation, model training or phenotyping.',
  '准备数据': 'Prepare the data',
  '按任务需要，选择图像、数据集或分析文件。': 'Choose the images, datasets or analysis files the task needs.',
  '运行与查看': 'Run and review',
  '查看任务状态，浏览对应的结果与记录。': 'Check task status and browse the matching results and records.',
  '论文权重按组归档：A1—A4、BASE、A0、GL 五档、分类对照、表型源、辅助权重。':
    'Paper weights are grouped: A1—A4, BASE, A0, the five GL tiers, the classifier comparison, the phenotype source model and the auxiliary weights.',
  '两条训练链的 GL 位置相反：四作物链从 GL 起，十九类链里 GL 是最后一个阶段。':
    'The two training chains place GL at opposite ends: the four-crop chain starts at GL, while in the 19-class chain GL is the last stage.',
  '归档只复制，过程目录保持原样；归档后才能在模型库里选到它。':
    'Archiving only copies — the process directory stays as is, and only after archiving does the checkpoint appear in the model library.',
  '指标没读到时写「未核实」，不填 0。': 'When a metric cannot be read, write "unverified" — never fill in 0.',
  '标定功能': 'Annotation tools',
  '标定方式': 'Annotation method',
  '模型工作台模块': 'Model workspace module',
  '详细信息': 'Details',
  '训练臂 {arm}': 'Arm {arm}',
  '算法模块': 'Algorithm modules',
  '选图回放': 'Selection replay',
  '启用': 'On',
  '未启用': 'Off',
  '不适用': 'N/A',
  '权重基础指标': 'Checkpoint metrics',
  '类别覆盖': 'Class coverage',
  'NC 类别': 'NC classes',
  '该阶段已见 {seen}/{nc} 类': '{seen}/{nc} classes seen at this stage',
  '最终 5095': 'Final 5095',
  'Balance λ': 'Balance λ',
  '样本数': 'Samples',
  '该权重没有逐类指标': 'This checkpoint has no per-class metrics',
  'Balance 未启用': 'Balance is disabled',
  '回放比 {value}': 'Replay ratio {value}',
  // 模块卡里的 Balance 取值（λ 是按旧类给的，多类时给出取值集合与旧类个数）
  'λ {values}': 'λ {values}',
  'λ {values}（按 {n} 个旧类给出）': 'λ {values} (given per {n} old classes)',
  'λ 未记录': 'λ not recorded',
  'λ 按类给出，逐类数值见上表': 'λ is per class — see the table above for each value',
  'SeedSAM 精修后的输出': 'Output after SeedSAM refinement',
  '模型原样输出': 'Raw model output',
  '单类模型（nc=1），5095 就是该类的值': 'Single-class model (nc=1) — the 5095 is that class only',
  '{total} 类的等权宏平均（该类数已全部见过）': 'Equal-weight macro average over all {total} classes',
  '已见 {seen}/{total} 类的等权宏平均，未评测的类不计入': 'Equal-weight macro average over the {seen}/{total} classes seen so far; unevaluated classes are excluded',
  '该权重没有 5095 指标': 'This checkpoint has no 5095',
  '源文件未保存 mask AP 指标': 'The source file stores no mask AP metrics',
  'AP@IoU.95 {value}': 'AP@IoU.95 {value}',
  '0.00000 是真实结果（该类完全未检出），不是缺数据': '0.00000 is a real result (the class was never detected), not missing data',
  '— 是该阶段尚未评测的类': '— marks classes not evaluated at this stage',
  '该臂不含 SeedSAM，部署与原生必然相同': 'This arm has no SeedSAM, so deployed and native must be identical',
  '这批权重没有保存评测指标（固定 e40，与当前十九类 A4-e30 不是同一模型）': 'No evaluation metrics were saved for these checkpoints (fixed e40; not the same model as the current 19-class A4-e30)',
  '分类器只有 Top-1 口径，没有 mask AP；不能与分割指标横比': 'Classifiers only report Top-1; there is no mask AP, and it is not comparable with segmentation metrics',
  '历史表型源模型，只核对过文件存在，未复算指标': 'Legacy phenotyping source model — only file existence was verified, metrics were not recomputed',
  '选图辅助网络，不是分割主模型': 'Class-selection helper network, not the main segmentation model',
  'SAM 框提示分割后端，不是分割主模型': 'Box-prompt segmentation backend for SAM, not the main segmentation model',
  '论文位置': 'Thesis section',
  '权重文件': 'Checkpoint file',
  'nc={nc} · 已见 {seen} 类': 'nc={nc} · {seen} classes seen',
  '该权重的分组（{group}）不属于消融臂阶梯，四个模块对它不适用；模块信息只在 A1_SELECT / A2_BALANCE / A3_F3D / A4_FULL 上有定义。':
    'This checkpoint\u2019s group ({group}) is not part of the ablation ladder, so the four modules do not apply; module bits are defined only for A1_SELECT / A2_BALANCE / A3_F3D / A4_FULL.',
  '轻标注': 'Quick label',
  '浏览器内画多边形': 'Draw polygons in browser',
  '调起桌面程序': 'Launch desktop app',
  '转换器': 'Converter',
  // 导航项改名：转换器 → 后处理（格式互转 + 归档到样本）
  '后处理': 'Post-processing',
  'JSON ↔ TXT 互转': 'JSON ↔ TXT conversion',
  // ── 轻标注：标签来源改成「样本」，并加刷新 ──
  '重新读取样本': 'Reload samples',
  '重新读取样本文件夹': 'Reload the sample folder',
  '重新读取 {root}': 'Reload {root}',
  '已重读样本：{n} 个作物': 'Samples reloaded: {n} crops',
  '重读样本失败：{error}': 'Could not reload samples: {error}',
  '样本里的作物标签不能删除，要除去请从样本文件夹里移走':
    'Crops that exist in the sample folder cannot be removed here — move the folder instead',
  // ── 后处理：归档到样本 ──
  '归档到样本': 'Archive into samples',
  '审计通过才写入 {root}': 'Only written to {root} after the audit passes',
  '要归档的文件夹': 'Folder to archive',
  '如 raw_batches/20261116_okra': 'e.g. raw_batches/20261116_okra',
  '只归某一类（可空）': 'Only this crop (optional)',
  '单作物平铺时用，如 Okra': 'For a single-crop folder, e.g. Okra',
  '审计': 'Audit',
  '审计中…': 'Auditing…',
  '归档': 'Archive',
  '归档中…': 'Archiving…',
  '写入样本（同名文件跳过）': 'Write into samples (same-named files skipped)',
  '先审计通过才能归档': 'Audit must pass before archiving',
  '交给 Harness 复核': 'Ask Harness to review',
  '请先选择要归档的文件夹': 'Pick the folder to archive first',
  '审计失败': 'Audit failed',
  '审计失败：{error}': 'Audit failed: {error}',
  '归档失败': 'Archive failed',
  '归档失败：{error}': 'Archive failed: {error}',
  '审计通过，可以归档': 'Audit passed — ready to archive',
  '审计未通过，先修好下面列出的问题': 'Audit failed — fix the issues listed below first',
  '{n} 个作物 · {pairs} 对': '{n} crops · {pairs} pairs',
  '{n} 张同名会被跳过': '{n} same-named files will be skipped',
  '对数': 'pairs',
  '类 ID': 'class id',
  '目标': 'target',
  '已存在（{n} 张同名跳过）': 'exists ({n} same-named skipped)',
  '将新建': 'will be created',
  '已归档 {n} 对到样本': 'Archived {n} pairs into samples',
  '跳过 {n} 个同名文件': 'skipped {n} same-named files',
  '{n} 对': '{n} pairs',
  '记账写在 {path}': 'Ledger written to {path}',
  '固定 GL 权重不在当前文件清单中': 'The fixed GL checkpoint is not in the current file list',
  '打开或收起 DeepSeek Harness 助手': 'Open or collapse the DeepSeek Harness assistant',
  '切换界面语言': 'Switch interface language',
  '当前页签：{tab}；当前选中权重：{model}（{path}）；代码目录：Seeds_app。{root}':
    'Current tab: {tab}; selected checkpoint: {model} ({path}); code dir: Seeds_app. {root}',
  '数据根目录：{root}。': 'Data root: {root}.',
  '训练': 'Training',
  '无': 'none',
  '未选择': 'not selected',

  // ── 侧栏：通用 ──
  '模型资源库': 'Model library',
  '收起侧栏': 'Collapse sidebar',
  '展开侧栏': 'Expand sidebar',
  'Harness 助手': 'Harness assistant',
  '已有数据集': 'Dataset Collection',
  '历史标注库': 'Labeled library',
  'GWAS 结果': 'GWAS results',
  '按名称筛选': 'Filter by name',
  '按数据集名称筛选': 'Filter datasets by name',
  '按模型名称筛选': 'Filter models by name',
  '重新读取': 'Reload',
  '模型库': 'Model Library',
  '模型库分类': 'Model library sections',
  '完整模型': 'Full models',
  '单类上限': 'Single-class upper bound',
  '多类联合权重': 'Multi-class joint checkpoints',
  '每类一个 nc=1 模型': 'One nc=1 model per class',
  // 空基线（未训练的初始权重，如 yolo11n-seg）—— 归在「单类上限」一档，作对照 / 训练起点
  '每类一个 nc=1 模型，外加空基线对照': 'One nc=1 model per class, plus the empty baseline for reference',
  '空基线': 'Empty baseline',
  // 模型库条目的 role：归档（本地刚训出来的）/ 交付（论文与实验已定稿的外部权重包）
  '本地训练归档': 'Local training archive',
  '本地训练': 'Local training',
  '交付模型': 'Delivered model',
  '已定稿': 'Finalized',
  '未训练 · 训练起点': 'Not trained · starting checkpoint',
  '无指标（空基线）': 'No metrics (empty baseline)',
  // 首启闸门（src/installGate.js）：新包第一次打开时清掉上一位使用者留下的
  // 助手对话、记住的 API Key 与权限模式，然后提示一次。
  '检测到新的安装包，已清空上一位使用者留下的助手对话与 API Key，请填你自己的 Key。':
    'A new build was detected. Assistant conversations and saved API keys from the previous user have been cleared — please enter your own key.',
  // 模型库里那条 COCO 空基线的**显示名**（library.json 的 name），
  // tName 按 ' · ' 拆段逐段翻译，所以这里要按段登记，不能登记整串。
  'COCO 空基线': 'COCO empty baseline',
  '数据集': 'Datasets',
  '筛选': 'Filters',
  '系列': 'Series',
  '算法编号': 'Algorithm ID',
  '阶段': 'Stage',
  '分辨率': 'Resolution',
  '计划 epoch': 'Planned epoch',
  '文件 epoch': 'File epoch',
  '文件 mAP50–95': 'File mAP50–95',
  '有指标': 'Has metric',
  'mAP 降序': 'mAP desc',
  '重置筛选': 'Reset filters',
  '没有匹配的模型': 'No matching models',
  '阶段未知': 'stage unknown',
  '分辨率未知': 'resolution unknown',
  '完成状态未知': 'completion unknown',
  'mAP50–95：{value}': 'mAP50–95: {value}',
  'mAP50–95：未知': 'mAP50–95: unknown',
  '{stage} · {res}px · 训练 {done}/{planned} · {completion}': '{stage} · {res}px · epochs {done}/{planned} · {completion}',
  '展开': 'Expand',
  '收起': 'Collapse',
  '查看详情': 'View details',
  '删除整个数据集目录': 'Delete the whole dataset folder',
  '还没有数据集': 'No datasets yet',
  '没有匹配的数据集': 'No matching datasets',
  '{total} 张 · train {train} / val {val} / test {test}': '{total} images · train {train} / val {val} / test {test}',
  '共 {n} 张样本': '{n} samples in total',
  '共 {n} 张曼哈顿图': '{n} Manhattan plots',
  '样本': 'Samples',
  '按文件名筛选': 'Filter by file name',
  '正在读取…': 'Loading…',
  'data/labeled_dataset/ 里还没有作物样本': 'No crop samples in data/labeled_dataset/ yet',
  '读取标注库失败：{error}': 'Failed to load labeled library: {error}',
  '没有匹配的文件': 'No matching files',
  '批次': 'Runs',
  '本页运行': 'this page',
  '历史批次': 'legacy batch',
  '图片目录': 'image folder',
  '{n} 样本': '{n} samples',
  '{n} 图': '{n} plots',
  '扫描中…': 'Scanning…',
  '还没有跑过 GWAS': 'No GWAS run yet',
  '重新扫描': 'Rescan',
  '这个性状没有对应的曼哈顿图': 'This trait has no Manhattan plot',

  // ── 制作数据集页 ──
  '重置表单': 'Reset form',
  '重置表单并重新读取源文件夹': 'Reset the form and reload the source folder',
  '源文件夹': 'Source folder',
  '标注文件夹': 'Annotation folder',
  '源文件夹说明': 'About the source folder',
  '每个作物一个子文件夹，图片与同名 .json / .txt 平铺在同一层。路径相对工作区根目录。':
    'One subfolder per crop; images and their .json / .txt files sit side by side. The path is relative to the workspace root.',
  '读取': 'Load',
  '数据集名称': 'Dataset name',
  '随机种子': 'Random seed',
  '随机种子说明': 'About the random seed',
  '固定随机种子保证抽样可复现，科研实验可重复。': 'A fixed seed makes the sampling reproducible so experiments can be repeated.',
  '备注（可选）': 'Note (optional)',
  '如 三类对比': 'e.g. three-class comparison',
  '作物与配置': 'Crops & configuration',
  '已选 {kinds} 类，计划抽取共 {total} 张': '{kinds} crops selected, {total} images to sample',
  '常用比例': 'Common ratios',
  'train : val : test，点击套用到所有已启用作物': 'train : val : test — click to apply to every enabled crop',
  '纳入': 'Include',
  '作物': 'Crop',
  // 内置作物标签的中文全名（datasetTools.js 的 cropFullNames）。
  // 缩写（GL / FQ / HL / HG）会写进 JSON 的 label，**不翻译**；
  // 这里只翻译界面上跟在缩写后面的那个中文名。
  '甘蓝': 'Cabbage',
  '番茄': 'Tomato',
  '胡萝卜': 'Carrot',
  '黄瓜': 'Cucumber',
  // 归档全图池里的其余作物（datasets/clean_source 的 16 个类别）
  '苦瓜': 'Bitter Gourd',
  '葫芦': 'Bottle Gourd',
  '玉米': 'Corn',
  '蚕豆': 'Faba Bean',
  '扁豆': 'Hyacinth Bean',
  '木耳菜': 'Malabar Spinach',
  '秋葵': 'Okra',
  '木瓜': 'Papaya',
  '豌豆': 'Pea',
  '南瓜': 'Pumpkin',
  '棱角丝瓜': 'Ribbed Gourd',
  '蛇瓜': 'Snake Gourd',
  '丝瓜': 'Sponge Gourd',
  '豇豆': 'String Bean',
  '冬瓜': 'Wax Gourd',
  '玉米': 'Maize',
  '可用': 'Available',
  '原始总数': 'raw total',
  '总量': 'Total',
  '抽取上限': 'sample cap',
  '划分': 'split',
  '将得到': 'Result',
  '（{n} 缺标注）': ' ({n} missing labels)',
  '超出可用 {n}': 'Exceeds available {n}',
  '至少 2 张': 'At least 2 images',
  '正在创建…': 'Creating…',
  '创建数据集 {name}': 'Create dataset {name}',
  '输出 data/dataset/{name}/<作物>/images|labels/{train,val,test}': 'Outputs data/dataset/{name}/<crop>/images|labels/{train,val,test}',
  '数据集详情': 'Dataset details',
  '合计': 'Total',
  '缺标注': 'Missing labels',
  '训练顺序': 'Training order',
  '创建时间': 'Created at',
  '备注': 'Note',
  '读取标注文件夹失败：{error}': 'Failed to read the annotation folder: {error}',
  '已创建 {id}：{crops}。总计 train {train} / val {val} / test {test}。': 'Created {id}: {crops}. Totals: train {train} / val {val} / test {test}.',
  '创建失败：{error}': 'Creation failed: {error}',
  '删除数据集「{id}」？\n这会移除 data/dataset/{id}/ 下的全部文件，不可撤销。':
    'Delete dataset "{id}"?\nThis removes every file under data/dataset/{id}/ and cannot be undone.',
  '已删除数据集 {id}。': 'Deleted dataset {id}.',
  '删除失败：{error}': 'Delete failed: {error}',
  // 表头 tooltip / 列说明
  '原始样本总数': 'Total raw samples',
  '本次抽取上限，不得超过可用数': 'Cap for this build — it cannot exceed the available count',
  '划分权重，三者按比例瓜分总量': 'Split weights — train / val / test share the total proportionally',
  // 建集时的去重反馈（重复图只跳过、不整批中止）
  '跳过 {n} 张内容重复的图片': '{n} duplicate images were skipped',
  '已跳过 {n} 张内容重复的图': 'Skipped {n} duplicate images',
  '（同一内容只保留一份，不重复计入）': ' (identical content is kept once and not double-counted)',
  '凑不齐：{list}': 'Could not fill the requested count: {list}',
  // 协议快照（只读）：.opencode/<协议>/data/ 下的冻结数据，不属于 data/dataset
  '协议快照（只读）': 'Protocol snapshots (read-only)',
  // 数据集来源标签（训练页下拉里区分自建 / 实验快照 / 归档全图池）
  '自建': 'built here',
  '快照': 'snapshot',
  '归档池': 'archive pool',
  'data/labeled_dataset/ 与 data/datasets/ 下都还没有作物样本': 'No crop samples under data/labeled_dataset/ or data/datasets/ yet',
  '只读': 'read-only',
  '已归档 · 本链不支持': 'archived · not supported by this chain',
  // 数据集卡：nc / 作物数 / 每行类 ID 与真实张数（全部实时读数据集自己的 dataset.json）
  '{path} · nc={nc} · {n} 个作物': '{path} · nc={nc} · {n} crops',
  '类别表 nc': 'class table nc',
  '类别表': 'class table',
  '两种布局都行：① 图片与同名 .json / .txt 平铺在 <作物>/ 下；② <作物>/images/<train|val> 配 <作物>/labels/<train|val>。路径相对工作区根目录。':
    'Both layouts work: (1) images with same-named .json / .txt flat under <crop>/; (2) <crop>/images/<train|val> paired with <crop>/labels/<train|val>. The path is relative to the workspace root.',
  '类 {id}': 'class {id}',
  'train {train} · val {val}': 'train {train} · val {val}',
  '缺 train 或 val：train {train} / val {val}': 'missing train or val: train {train} / val {val}',
  '可排的作物就是数据集里的全部作物（{n} 个），顺序完全由你决定。第一个作物会作为起点基类，它必须有可用权重；后面的作物依次作为新增阶段。':
    'Every crop in the dataset ({n}) can be scheduled, and the order is entirely yours. The first crop becomes the base class and must already have usable weights; the rest follow as new stages.',
  // ── 训练页「数据集」区块：两条链共用同一形态的下拉，只是能否改不同 ──
  '协议锁定，不可改': 'locked by the protocol',
  '协议默认': 'protocol default',
  '协议默认：{label}': 'Protocol default: {label}',
  '已改为非协议数据': 'overridden — not the protocol data',
  '交给 Harness 校验': 'Ask Harness to verify',
  '生成配置也会按协议数据算，和你选的不是同一份；先交给 Harness 校验':
    'The generated config would be computed from the protocol data, not the dataset you picked — ask Harness to verify first.',
  '这条链的数据路径写死在上游源码里，本地启动不会用你刚选的数据集；请点「交给 Harness 校验」':
    'This chain hard-codes the data path in upstream source, so a local launch would not use the dataset you just picked — use “Ask Harness to verify”.',
  '这条链的数据路径写死在上游源码（common.py 的 SOURCE），且被 SHA 保护、run.py 也没有 --data 参数。所以本地「开始训练」不会用你刚选的数据集。可以让 Harness 去核实并判断该怎么跑。':
    'This chain hard-codes the data path in upstream source (SOURCE in common.py), that file is SHA-protected, and run.py has no --data flag. So a local “Start training” would not use the dataset you just picked. You can have Harness verify it and work out how it should be run.',
  '.opencode 快照 · 协议锁定': '.opencode snapshot · locked by the protocol',
  'data/<作物> 全图池': 'data/<crop> full pool',
  'data/datasets 下的数据集（可写自建 + 只读归档）· 只列 train 与 val 都非空的集':
    'datasets under data/datasets (writable own + read-only archive) — only sets with both train and val',
  '未在 .opencode 下找到该快照': 'that snapshot was not found under .opencode',
  'p00…p18（每阶段一份已批准的 val 全量面板）': 'p00…p18 (one approved full-val panel per stage)',
  '这条链读的是 19 类冻结数据与冻结面板，路径由协议钉在 .opencode/hb19-relabel-3seed-20261109，所以数据集与评价面板都不可替换（文档 §5 禁止改原始图像与标签）。要换数据集请关掉模块走 D10 链。':
    'This chain reads the frozen 19-class data and panels; the protocol pins the path to .opencode/hb19-relabel-3seed-20261109, so neither the dataset nor the evaluation panels can be swapped (doc §5 forbids changing the original images and labels). To use another dataset, turn the modules off and take the D10 chain.',
  '{n} 个 · 位于 .opencode/，不属于 data/dataset': '{n} found under .opencode/ — not part of data/dataset',
  '这些是类增量实验实际使用的冻结数据（19 类 / 20 类）。它们不在 data/dataset 下，因此不会出现在「已有数据集」和训练页的数据集下拉里；按协议也不能改用它们另起训练。':
    'These are the frozen datasets the class-incremental experiments actually use (19 / 20 classes). They live under .opencode/, not data/dataset, so they never show up in “existing datasets” or the training dataset dropdown — and per the protocol they must not be reused to start another training run.',

  '训练 {train} 张 / {inst} 实例': 'train {train} images / {inst} instances',
  '验证 {val} 张 / {inst} 实例': 'val {val} images / {inst} instances',
  '无验证集': 'no validation split',
  '{n} 个 seed': '{n} seeds',
  '{n} epoch': '{n} epochs',

  // ── 训练面板 ──
  '刷新状态': 'Refresh status',
  '当前权重文件尚未登记到训练服务，请刷新状态。': 'The current checkpoint is not registered with the training service yet. Please refresh.',
  '仅确认 .pt 文件存在，尚未验证其内容或 YOLO 分割兼容性；文件可能是状态字典或缓存，启动时仍可能加载失败。SCL 的 GL 标记仅依据路径，需自行确认模型类别。':
    'Only the presence of the .pt file is confirmed; its content and YOLO segmentation compatibility are unverified. The file may be a state dict or a cache and can still fail to load. SCL\u2019s GL flag is inferred from the path only, so please confirm the model classes yourself.',
  'SCL 顺序持续学习': 'SCL sequential continual learning',
  'SSIA 单阶段适配': 'SSIA single-stage adaptation',
  'YOLO 固定集续训': 'YOLO fixed-set continuation',
  '当前模型权重（.pt）': 'Current checkpoint (.pt)',
  '本次训练的模型起点': 'Starting point of this run',
  'SSIA 数据': 'SSIA data',
  '工作区内 NC4 配对数据': 'NC4 paired data in the workspace',
  'train 图像目录': 'train image folder',
  'val 图像目录': 'val image folder',
  'SCL 数据与顺序': 'SCL data & order',
  'GL 固定起点，四类 ID 保持不变': 'GL is fixed first; the four class IDs stay unchanged',
  '数据来源': 'Data source',
  '旧结构 · 分作物目录（下面的数据根目录）': 'Legacy layout · per-crop folders (data root below)',
  '数据根目录（每个作物下 images/train、images/val 和 labels）': 'Data root (images/train, images/val and labels under each crop)',
  '顺序取自 {id}/dataset.json 的 order 字段，可在下方调整；调整只影响本次请求，不修改 JSON。':
    'The order comes from the order field of {id}/dataset.json and can be adjusted below; changes affect this request only and do not rewrite the JSON.',
  '阶段 {n}': 'Stage {n}',
  '与前一个阶段交换': 'Swap with the previous stage',
  '↑ 前移': '↑ Move up',
  '生效顺序：{order}': 'Effective order: {order}',
  '训练数据': 'Training data',
  '仅 train / val，test 不参与': 'train / val only; test is not used',
  '来源': 'Source',
  '固定四类数据 · NC4': 'Fixed four-class data · NC4',
  '本地归档 · {note} · train {train} / val {val}': 'Local archive · {note} · train {train} / val {val}',
  '新结构数据集（优先于上面的来源）': 'New-layout dataset (overrides the source above)',
  '不使用': 'Not used',
  '新集只包含该类样本；本模式没有旧类回放或 λ/α 蒸馏，不能保证旧类性能保持。':
    'The new set contains only the new class; this mode has no old-class replay or λ/α distillation, so retention of old classes is not guaranteed.',
  'YOLO 训练参数': 'YOLO training parameters',
  '{crop} 阶段': '{crop} stage',
  '仅 {order} 为历史域': 'History domains: {order}',
  '回放比例': 'Replay ratio',
  '整图比例': 'Whole-image ratio',
  'λ 蒸馏': 'λ distillation',
  '手动': 'Manual',
  '关闭（λ=0）': 'Off (λ=0)',
  'α 整图比例': 'α whole-image ratio',
  '全整图（α=1）': 'All whole-image (α=1)',
  '训练运行中': 'Training in progress',
  '启动 SCL': 'Start SCL',
  '启动 SSIA': 'Start SSIA',
  '启动 YOLO 续训': 'Start YOLO continuation',
  '训练输出：{path}': 'Training output: {path}',
  '运行日志：{path}': 'Run log: {path}',
  // ── 过程目录 → 模型库 归档 ──
  '过程目录与模型库': 'Process directory & model library',
  '{process} 里 {runs} 个批次，{pending} 个阶段未归档；模型库 {library} 已有 {archived} 个包':
    '{runs} runs in {process}, {pending} stages not archived yet; {library} already holds {archived} packages',
  '训练产物先落过程目录，归档只是复制一份进模型库 —— 过程目录保持原样，便于复查。归档后该权重会出现在左侧模型库，可直接选作下一轮的起始权重。':
    'Training artifacts land in the process directory first; archiving only copies one package into the model library, leaving the process directory untouched for review. Once archived, the checkpoint shows up in the left model library and can be picked as the starting checkpoint for the next round.',
  '读取过程目录失败：{error}': 'Could not read the process directory: {error}',
  '过程目录里还没有训练批次。': 'No training runs in the process directory yet.',
  '已归档 {done} · 待归档 {pending}': '{done} archived · {pending} pending',
  '已归档 {n} 个包到模型库：{paths}': 'Archived {n} packages into the model library: {paths}',
  '已归档': 'Archived',
  '归档到模型库': 'Archive to library',
  '已在模型库': 'In the library',
  '没有权重文件': 'No weights',
  '读取训练服务失败：{error}': 'Failed to reach the training service: {error}',
  'SCL 分阶段训练已启动（顺序 {order}）。': 'SCL staged training started (order {order}).',
  'SSIA 单阶段训练已启动。': 'SSIA single-stage training started.',
  'YOLO 续训已启动。': 'YOLO continuation training started.',
  '启动失败：{error}': 'Failed to start: {error}',

  // ── 预测面板 ──
  '调用当前模型预测': 'Run prediction with the current model',
  '当前模型 checkpoint': 'Current checkpoint',
  '暂无可用的已登记权重': 'No registered checkpoint available',
  '输入文件夹': 'Input folder',
  '输出文件夹': 'Output folder',
  '输入文件夹路径': 'Input folder path',
  '输出文件夹路径': 'Output folder path',
  '输入本机绝对路径': 'Enter an absolute local path',
  '浏览输入文件夹': 'Browse for the input folder',
  '浏览输出文件夹': 'Browse for the output folder',
  '选择输入文件夹': 'Choose the input folder',
  '选择输出文件夹': 'Choose the output folder',
  '上一级': 'Up one level',
  '选择当前目录': 'Use this folder',
  '图像尺寸 imgsz': 'Image size imgsz',
  '置信度 conf': 'Confidence conf',
  '开始预测': 'Start prediction',
  '正在预测': 'Predicting',
  '查看描边图库': 'Open outline gallery',
  '查看原始结果': 'View raw results',
  '删除原始 TXT': 'Delete raw TXT',
  '用 Labelme 打开': 'Open in Labelme',
  '正在测量': 'Measuring',
  '选择本机文件夹': 'Pick a folder on this computer',
  '选择本机文件夹（任意盘）': 'Pick a folder on this computer (any drive)',
  '选择目录失败：{error}': 'Could not pick a folder: {error}',
  '选择本机 python.exe（任意盘）': 'Pick a python.exe on this computer (any drive)',
  '选择 Python 解释器': 'Pick the Python interpreter',
  '选择文件失败：{error}': 'Could not pick a file: {error}',
  'Python 解释器 (python.exe)|python.exe|所有文件 (*.*)|*.*':
    'Python interpreter (python.exe)|python.exe|All files (*.*)|*.*',
  '已切到 B08 campaign 链：epochs 与 imgsz 现在可以改。注意 batch 仍然不可改（上游没有 --batch 参数）。':
    'Switched to the B08 campaign chain: epochs and imgsz are now editable. Note that batch still is not (the upstream script has no --batch flag).',
  '已关掉所有算法模块，回到无模块链：epochs / batch / imgsz 全都可以改。':
    'All algorithm modules are off, back to the module-free chain: epochs / batch / imgsz are all editable.',
  '执行目录链的 epochs / batch / imgsz 由上游 run.py 写死（它的命令行只有 action、--seed、--arm），页面改不了。要自己定参数：':
    'In the execution-directory chain, epochs / batch / imgsz are fixed by the upstream run.py (its CLI only accepts action, --seed and --arm), so the page cannot change them. To set your own:',
  '切到 B08 campaign（可改 epochs / imgsz）': 'Switch to B08 campaign (epochs / imgsz editable)',
  '关掉所有模块（epochs / batch / imgsz 全可改）': 'Turn all modules off (epochs / batch / imgsz all editable)',
  'batch 只有无模块链能改：B08 campaign 的 h_final_campaign.py 也没有 --batch 参数。':
    'batch is editable only on the module-free chain: the B08 campaign script h_final_campaign.py has no --batch flag either.',
  '该臂自己的 s14 前缀回执已就位，本次会在它之后继续训 s15—s18。':
    "This arm's own s14 prefix receipts are present, so this run continues with s15—s18 after them.",
  '该臂自己的 s14 前缀回执不在盘上，所以这条链起不来。':
    "This arm's own s14 prefix receipts are not on disk, so this chain cannot start.",
  'B08 campaign · h_final_campaign.py（四个超参数全可改）':
    'B08 campaign · h_final_campaign.py (all four hyperparameters editable)',
  '执行目录链 · run.py train（历史复现，只认 seed）':
    'Execution-directory chain · run.py train (historical rerun, seed only)',
  '执行目录链是历史复现链（run.py train）：只有 seed 会传进去（且必须是 {seeds}），epochs / batch / imgsz 由冻结协议决定，改这三项不会生效。要真正调参请把「执行链」切成 B08 campaign，或把算法模块全关走 D10 链。':
    'The execution-directory chain is a historical rerun (run.py train): only seed is forwarded (and it must be one of {seeds}); epochs / batch / imgsz come from the frozen protocol, so editing those three has no effect. To really tune them, switch the chain to B08 campaign or turn every module off and use the D10 chain.',
  '该 seed×臂 自己的 s14 前缀回执已就位，本次会在它之后继续训 s15—s18。':
    "That seed×arm's own s14 prefix receipts are in place, so this run continues with s15—s18 after them.",
  '该 seed×臂 自己的 s14 前缀回执不在盘上，这条历史链起不来（与上面的四个参数无关）。':
    "That seed×arm's own s14 prefix receipts are not on disk, so this historical chain cannot start (unrelated to the four hyperparameters above).",
  's14 前缀': 's14 prefix',
  '起点权重：{path}（左侧模型库当前选中，将作为 --parent 传给脚本）':
    'Starting weights: {path} (currently selected in the model library; passed to the script as --parent)',
  '起点权重：{path}（左侧模型库当前选中，将作为 --init 传给脚本；可以是 yolo11n-seg 空基线）':
    'Starting weights: {path} (currently selected in the model library; passed to the script as --init — the yolo11n-seg empty baseline is fine)',
  // ── 新训练入口（tools/newtrain_hyperparam_v2.py）──
  //
  // 2026-11-29 起这个入口跑的是**原 A3_F3D 流程（仅改 NC）**：
  //   · s00 从固定 COCO 建 19 槽真训 30 轮，用 raw_frozen 反馈
  //   · s01 起用 f3d_final 反馈；s19 起扩头（教师仍用未扩头的父权重）
  //   · 旧图预算 B_old = max(round(0.5*N_new), 70, K_old)，s00 为 0
  //   · A3 完全关闭 MCL
  '原流程 A3_F3D：s00 从固定 COCO 建 19 槽真训 30 轮并用 raw_frozen 反馈；s01 起用 f3d_final 反馈；旧图预算由阶段公式 max(round(0.5×N_new), 70, K_old) 确定；A3 不启用 MCL。':
    'Original-flow A3_F3D: s00 builds a 19-slot head from the fixed COCO weights and really trains 30 epochs, scored by raw_frozen; from s01 the feedback arm is f3d_final; the old-image budget comes from the stage formula max(round(0.5*N_new), 70, K_old); MCL stays off for A3.',
  '原流程模式（顺序与固定参数只读）': 'Original-flow mode (order and fixed parameters read-only)',
  '开启时顺序必须逐项等于指导 §2 的 26 类，epochs/batch/freeze/lr0/imgsz 锁定为 30/16/10/0.003/640。':
    'While enabled the order must match the guidance section 2 list item by item, and epochs/batch/freeze/lr0/imgsz stay locked at 30/16/10/0.003/640.',
  '恢复原流程顺序与参数': 'Restore the original-flow order and parameters',
  '当前顺序与指导 §2 不一致；退出原流程模式可以作为自定义实验运行，但不能标为“原 A3 仅改 NC”。':
    'The current order does not match guidance section 2. Leaving original-flow mode lets you run it as a custom experiment, but it must not be labelled "original A3, NC-only change".',
  '原流程固定值：epochs 30 · batch 16 · imgsz 640 · freeze 10 · lr0 0.003（lr0 不单独暴露，按 §3 固定）。取消「原流程模式」才能改。':
    'Original-flow fixed values: epochs 30 · batch 16 · imgsz 640 · freeze 10 · lr0 0.003 (lr0 is not exposed separately; it is fixed by section 3). Turn off "Original-flow mode" to edit them.',
  'seed 已偏离 §9 的默认 202608281（当前 {seed}）：结果不能与历史逐位对齐。':
    'seed differs from the section 9 default 202608281 (currently {seed}): results will not line up bitwise with the historical runs.',
  '原流程模式下顺序只读': 'The order is read-only in original-flow mode',
  '测试集已登记（历史冻结划分）：{n} 张':
    'Test set registered (historical frozen split): {n} images',
  '顺序必须逐项等于指导 §2 的 26 类，epochs/batch/freeze/lr0/imgsz 锁定为 30/16/10/0.003/640，λ0 锁定 30。要自定义请用独立实验入口（本轮不提供）。':
    'The order must match the section 2 list item by item; epochs/batch/freeze/lr0/imgsz stay locked at 30/16/10/0.003/640 and lambda0 at 30. Use a separate experiment entry for custom runs (not provided in this round).',
  '当前顺序与指导 §2 不一致，无法开始训练；点右侧恢复按钮。':
    'The current order does not match guidance section 2, so training cannot start; use the restore button on the right.',
  // ── 严格 A3 协议检查（补改意见 §5：arm 与「是否满足固定协议」分开显示）──
  '满足严格 A3 协议': 'Meets the strict A3 protocol',
  '不满足严格 A3 协议': 'Does not meet the strict A3 protocol',
  '选图回放未开': 'Replay selection is off',
  'Balance 未开（IRPD 依赖 Balance）': 'Balance is off (IRPD depends on Balance)',
  'SeedSAM 未开': 'SeedSAM is off',
  'MCL 开着（A3 不启用 MCL）': 'MCL is on (A3 does not enable MCL)',
  '顺序 {n} 项，§2 要求 {m} 项': 'The order has {n} entries; section 2 requires {m}',
  '顺序不等于 §2 的固定 26 类': 'The order does not equal the fixed 26 classes in section 2',
  'λ0={v}（严格 A3 要求 30）': 'lambda0={v} (strict A3 requires 30)',
  '起点权重（锁定，只读）：{label}':
    'Starting weights (locked, read-only): {label}',
  // 严格 A3 锁定起点找不到时：界面如实说没找到，而不是显示一个不存在的旧开发机路径
  '未找到：请把 yolo11n-seg.pt 放进 data/model/library/yolo11n-seg__empty-baseline/weights/ 或数据根目录，或设环境变量 SEEDS_STRICT_A3_START':
    'Not found: put yolo11n-seg.pt into data/model/library/yolo11n-seg__empty-baseline/weights/ or the data root, or set the SEEDS_STRICT_A3_START environment variable',
  '起点权重：{path}（左侧模型库当前选中，将作为 --init 传给脚本）。§4.1 只接受固定 SHA 的 yolo11n-seg.pt；选历史训练权重会被阻塞。':
    'Starting weights: {path} (currently selected in the model library; passed to the script as --init). Section 4.1 only accepts yolo11n-seg.pt with the pinned SHA256; picking historically trained weights is blocked.',
  '带算法模块时走 newtrain_hyperparam_v2.py：不继承往期权重、不写往期目录，也不做 F3d 评价（评价用训练器自带的 native val）。选图回放 / 逐类 λ 蒸馏 / MCL 困难图优先都是真生效的。':
    'With any algorithm module on, the chain is newtrain_hyperparam_v2.py: it inherits no earlier weights, writes into no earlier directory, and runs no F3d evaluation (it uses the trainer\'s own native val). Replay selection, per-class lambda distillation and MCL hard-image priority all really take effect.',
  '每类回放张数': 'Replay images per class',
  '每类回放张数 = 每个旧类在新阶段窗口里放几张图（选图关闭时不回放，这一项不生效）。':
    'Replay images per class = how many images of each earlier class go into the new stage window (with selection off nothing is replayed, so this has no effect).',
  '优化步 {n}': '{n} optimizer steps',
  '回放 {n} 张': '{n} replayed images',
  'λ {values}': 'λ {values}',
  '最终权重：{path}': 'Final weights: {path}',
  '起点权重（{crop} 阶段）': 'Starting weights ({crop} stage)',
  '工作区里没有找到 {crop} 阶段的权重': 'No weights for the {crop} stage were found in this workspace',
  '这条链把「训练顺序」直接当作类别空间：第一个作物是起点基类（它必须已经有可用权重），后面的作物依次作为新增阶段。顺序可以随便排，但每个阶段都要有 train 与 val，而且起点要么在下面的下拉里选，要么由模型库当前条目提供。':
    'This chain treats your training order as the class space: the first crop is the base class (it must already have usable weights), and every later crop becomes a new stage. The order is entirely yours, but each stage needs both train and val, and the starting weights must come from the dropdown below or from the current model-library entry.',
  '可排的作物就是数据集里的全部作物（{n} 个），顺序完全由你决定。第一个作物会作为起点基类，它必须有可用权重；后面的作物依次作为新增阶段。':
    'Every crop in the dataset ({n}) can be scheduled, and the order is entirely yours. The first crop becomes the base class and must already have usable weights; the rest follow as new stages.',
  '带算法模块时走 h_final_campaign.py：四个超参数都能改。它把 SeedSAM 的评价口径写在链里（没有开关），并自己完成选图与 Balance 反馈。':
    'With any algorithm module on, the chain is h_final_campaign.py: all four hyperparameters are editable. It bakes the SeedSAM evaluation metric into the chain (no switch) and performs replay selection plus Balance feedback itself.',
  '带算法模块时走 h_final_campaign.py：四个超参数都能改。注意它在上游把 SeedSAM 的评价口径固定为 f3d_final，且只接受协议登记的臂组合。':
    'With any algorithm module on, the chain is h_final_campaign.py: all four hyperparameters are editable. Note that it pins the SeedSAM evaluation metric to f3d_final upstream and only accepts protocol-registered arm combinations.',
  '已就位': 'in place',
  '不在盘上': 'not on disk',
  // ── SeedShelf 下载（/public/* 导出中心，2026-11-18 新版上游）──────────────
  '下载': 'Download',
  '请先勾选要下载的标本': 'Pick the specimens to download first',
  '正在冻结选择快照…': 'Freezing the selection snapshot…',
  '已冻结 {n} 组，正在建立导出任务…': 'Froze {n} groups; creating the export task…',
  '导出任务已排队（{groups} 组 / {parts} 个分包），等待分包生成…':
    'Export queued ({groups} groups / {parts} parts); waiting for parts to build…',
  '分包 {ready}/{total} 已就绪': '{ready}/{total} parts ready',
  '全部分包已就绪，点「下载」保存 ZIP。': 'All parts are ready — hit "Download" to save the ZIP.',
  '该分包还没就绪': 'That part is not ready yet',
  '分包大小不符：状态 {expect} 字节，实际 {actual} 字节':
    'Part size mismatch: state declares {expect} bytes but {actual} arrived',
  '已保存 {name}（{kb} KB）': 'Saved {name} ({kb} KB)',
  '已释放导出任务': 'Export task released',
  '排队中': 'queued',
  '生成中': 'building',
  '已过期': 'expired',
  '已释放': 'released',
  '空闲': 'idle',
  '取消全选': 'Clear selection',
  '全选本页': 'Select this page',
  '准备中…': 'Preparing…',
  '打包下载所选（{n}）': 'Download selected as ZIP ({n})',
  '这里只列上游已通过审核（accepted）的公开标本。下载走「选择快照 → 导出任务 → 分包 ZIP」，服务端自动分包，可边生成边下载；ZIP 内含原图、YOLO TXT 与标本信息 HTML。':
    'Only specimens already accepted upstream are listed here. Download runs "selection snapshot → export task → part ZIPs": the server splits automatically and you can download parts as they become ready. Each ZIP contains originals, YOLO TXT and a specimen-info HTML.',
  '导出任务': 'Export task',
  '状态': 'State',
  '{groups} 组': '{groups} groups',
  '释放任务': 'Release task',
  '分包 {n}': 'Part {n}',
  '{n} 组': '{n} groups',
  '当前没有公开标本。': 'No public specimens right now.',
  '本页只列 {dir}/ 下的技能；Harness 桌面端自己的会话技能不在这里显示。':
    'This panel lists only the skills under {dir}/; skills registered in the DeepSeek Harness desktop app itself are not shown here.',
  '正在测量 {done}/{total}': 'Measuring {done}/{total}',
  '下载逐实例明细 CSV': 'Download the per-instance details CSV',
  '开始测量': 'Start measuring',
  '下载测量 CSV': 'Download measurement CSV',
  '预测只生成 TXT 和描边；测量需点击按钮，单位为像素。': 'Prediction only writes TXT files and outlines; measuring needs an explicit click and is reported in pixels.',
  '预测进行中': 'Prediction running',
  '预测已完成': 'Prediction finished',
  '预测失败': 'Prediction failed',
  '预测未启动': 'Prediction did not start',
  '测量失败': 'Measurement failed',
  '{done}/{total} 张': '{done}/{total} images',
  '描边结果': 'Outline results',
  '上一张': 'Previous',
  '运行中': 'Running',
  '新结果': 'New result',
  '下一张': 'Next',
  '保存': 'Save',
  '保存当前图（Ctrl+S）：把多边形写入同名 JSON': 'Save current image (Ctrl+S): write the polygons into the same-named JSON',
  '当前图没有未保存的改动': 'No unsaved changes on this image',
  // 保存失败时不许清空未保存的轮廓（换文件夹 / 断开 / 关页面三条路径）
  '上一张图的标注没写成功，已停在原文件夹；请先「保存」或修好权限再切换':
    'The previous image could not be saved, so the folder was not switched. Save it first, or fix the folder permission.',
  '当前图的标注没写成功，暂不断开；请先「保存」或修好权限':
    'This image could not be saved, so the folder stays connected. Save it first, or fix the permission.',
  '当前图有未保存的标注，离开会丢失。': 'This image has unsaved annotations that will be lost if you leave.',
  // GWAS 委托：助手忙时排队而不是静默丢弃；上一条未消费时不许覆盖
  '助手正在处理上一轮，这条委托已排队，本轮结束后自动发出。':
    'The assistant is still on the previous turn. This request is queued and will be sent right after it finishes.',
  '助手长时间忙碌，这条委托还没发出去。已填在输入框里，请稍后手动发送。':
    'The assistant has been busy for a long time, so this request was not sent. It has been filled into the input box — please send it manually later.',
  '上一条交给助手的委托还没发出去（等它空下来会发）。这条没有提交，请稍后再试。':
    'The previous request to the assistant has not been sent yet (it will go out once it is free). This one was not submitted — please try again later.',
  '文件已更换，之前的校验结果作废；请重新点「校验输入」':
    'The files changed, so the earlier validation no longer applies. Please click "Validate inputs" again.',
  '暂停轮播': 'Pause slideshow',
  '自动轮播': 'Auto slideshow',
  '请求失败 {status}': 'Request failed {status}',
  '确定删除 {n} 份原始 YOLO TXT？此操作无法撤销。': 'Delete {n} raw YOLO TXT files? This cannot be undone.',
  '已生成 {n} 份 Labelme JSON；原始 TXT 已移至 txt/ 备份。': 'Generated {n} Labelme JSON files; the raw TXT files were moved to txt/ as a backup.',
  '已删除 {n} 份原始 TXT。': 'Deleted {n} raw TXT files.',
  'Labelme 已启动，加载 {n} 张原图。': 'Labelme launched with {n} source images.',
  '输出目录尚不存在：可手动输入新目录路径，预测开始时会创建；也可选择已有文件夹。':
    'The output folder does not exist yet: type a new path and it will be created when prediction starts, or pick an existing folder.',
  '预测结果': 'Prediction results',
  '预测结果会显示在这里': 'Prediction results will appear here',
  '正在预测，结果稍后显示在这里': 'Predicting — results will appear here',
  '选好输入与输出文件夹，点「开始预测」': 'Pick the input and output folders, then click "Start prediction"',
  '每个阶段一块，与训练顺序一一对应': 'One block per stage, matching the training order',
  '基准阶段：没有历史域，只需要学习率': 'Base stage: no history domains, only the learning rate applies',
  'lr0（基准阶段学习率）': 'lr0 (base-stage learning rate)',

  // ── 训练页：基础模块开关 ──
  '基础模块': 'Base modules',
  '已开启 {n}/3 个 · 训练臂 {arm}': '{n}/3 enabled · arm {arm}',
  '训练臂': 'Arm',
  '三个模块全开 → VF3：阶段内回放动作冻结（配额与 λ 不随反馈更新），保留 SeedSAM 评价与 final-best 选模；逐窗口动态更新的版本是 VB3。':
    'All three on → VF3: in-stage replay actions are frozen (quotas and λ do not follow the feedback), while SeedSAM evaluation and final-best selection are kept; the per-window dynamic version is VB3.',
  '四模块的开关相互独立，但论文臂是累计阶梯：A1_SELECT → A2_BALANCE → A3_F3D → A4_FULL；高一层要以低一层在位为前提。':
    'The four module switches are independent, but the paper arms form a cumulative ladder: A1_SELECT → A2_BALANCE → A3_F3D → A4_FULL; a higher layer requires the lower one to be in place.',
  '当前训练臂 {arm} → 执行链 h_final_campaign.py。四模块开关相互独立，但论文臂是累计阶梯：A1_SELECT（选图回放）→ A2_BALANCE（+Balance）→ A3_F3D（+SeedSAM）→ A4_FULL（+MCL），高一层要以低一层在位为前提。':
    'Current arm {arm} → executor h_final_campaign.py. The four module switches are independent, but the paper arms form a cumulative ladder: A1_SELECT (replay selection) → A2_BALANCE (+Balance) → A3_F3D (+SeedSAM) → A4_FULL (+MCL); a higher layer requires the lower one to be in place.',

  // ── 训练页：文档执行目录链（run.py train）──
  '执行目录链：父模型 = 该臂自己训完的 s14 回执': 'Exec-directory chain: parent = that arm\u2019s own completed s14 receipt',
  's14 前缀回执': 's14 prefix receipt',
  '已就绪': 'ready',
  '缺失（MISSING_PREFIX）': 'missing (MISSING_PREFIX)',
  '父模型不由页面指定：require_prefix() 会校验该 seed×臂 的 s01—s14 逐阶段父哈希串联完整，缺一即 MISSING_PREFIX（文档 §5）。':
    'The parent model is not chosen here: require_prefix() verifies the seed×arm s01—s14 chain by chaining each stage\u2019s parent hash; any gap is a MISSING_PREFIX (doc §5).',
  '19 类增量数据': '19-class incremental data',
  'seeds/{seed}/data → hb19-relabel-3seed-20261109/data（软链接，文档 §1.3）': 'seeds/{seed}/data → hb19-relabel-3seed-20261109/data (symlink, doc §1.3)',
  '含 s01—s18 的各阶段图像与标签': 'Per-stage images and labels for s01—s18',
  '评价面板': 'Evaluation panels',
  '每阶段一份已批准的 val 全量面板': 'One approved full-val panel per stage',
  '执行目录链读的是 19 类冻结数据与冻结面板，不读 data/dataset，也不在你选的数据集上训练（文档 §5 禁止改原始图像与标签）。':
    'The exec-directory chain reads the frozen 19-class data and frozen panels, not data/dataset, and does not train on your selected dataset (doc §5 forbids changing the original images or labels).',
  '执行目录链的后四阶段顺序由 NAMES[15..18] 锁定：FQ → HL → HG → GL（GL 是第 19 类，最后训），只训 s15—s18，不能改也不能扩到前缀阶段。':
    'The exec-directory suffix order is locked by NAMES[15..18]: FQ → HL → HG → GL (GL is class 19, trained last). Only s15—s18 run; it cannot be reordered or extended into the prefix.',
  '执行链': 'Executor chain',
  '执行目录链 · run.py train（文档 §2，推荐）': 'Exec-directory chain · run.py train (doc §2, recommended)',
  'B08 campaign · h_final_campaign.py（历史对照，f3d 写死）': 'B08 campaign · h_final_campaign.py (legacy reference, f3d hard-coded)',
  '执行目录链：冻结清单项 {entry}，状态 {status}。父模型来自该臂自己的 s14，链只训 s15—s18。':
    'Exec-directory chain: frozen item {entry}, status {status}. The parent comes from that arm\u2019s own s14, and only s15—s18 are trained.',
  'B08 campaign 链把 f3d_final 写死、固定 nc=4，实际只能跑 A3_F3D / A4_FULL；要跑 A1_SELECT / A2_BALANCE 请选执行目录链。':
    'The B08 campaign chain hard-codes f3d_final and fixes nc=4, so it can only run A3_F3D / A4_FULL; pick the exec-directory chain to run A1_SELECT / A2_BALANCE.',
  'MCL 在执行目录链里由 trainer.linked_builder 注入（AST 只取 v_link_runner.py 的 5 个定义），边表写入 edge_masses.json，并有「数量与身份」硬校验，不会静默欠填。':
    'On the exec-directory chain, MCL is injected by trainer.linked_builder (AST extracts only the 5 definitions from v_link_runner.py), the edge table is written to edge_masses.json, and a hard quantity/identity check prevents silent underfill.',
  '由冻结协议锁定，不可改': 'Locked by the frozen protocol',
  '末四阶段每阶段固定 {epochs} epoch（实际，不是上限），反馈点 e{fb}，回放比例 {ratio} 锁死，旧图下限 {floor} 张；imgsz/band 取协议默认 {imgsz}/2，改任一项就属协议探测。':
    'Each suffix stage runs exactly {epochs} epochs (actual, not a cap), feedback points at e{fb}, replay ratio locked at {ratio}, and a floor of {floor} old images; imgsz/band use the protocol defaults {imgsz}/2 — changing either makes it a protocol probe.',
  '执行状态（只读）': 'Execution status (read-only)',
  '可用内存 {ram} GiB · 空闲显存 {vram} GiB · 磁盘 {disk} GiB · 正在运行 {running} 路 · 本次按{path}门槛':
    'RAM {ram} GiB · free VRAM {vram} GiB · disk {disk} GiB · {running} running · judging by the {path} thresholds',
  '第一路': 'first path',
  '第二路': 'second path',
  '来自 LIVE_STATUS.json 快照（{age} 秒前）': 'From the LIVE_STATUS.json snapshot ({age}s ago)',
  '实时量测（LIVE_STATUS.json 快照已过期或不存在）': 'Measured live (the LIVE_STATUS.json snapshot is stale or missing)',
  'LIVE_STATUS.json 已 {age} 秒未更新（supervise.py 可能已退出），上面的读数是现测的真实值，不是快照。':
    'LIVE_STATUS.json has not been updated for {age}s (supervise.py may have exited); the readings above are freshly measured, not a snapshot.',
  '资源满足文档 §2.3 的门槛，这一格可以启动。': 'Resources meet the doc §2.3 thresholds; this cell can be started.',
  '点任一格就是切到那个 seed × 臂（当前格高亮）。文档 §2.3：同时最多 2 路 GPU 任务，第二路要 RAM≥14 GiB 且空闲显存≥8 GiB。':
    'Click a cell to switch to that seed × arm (current one highlighted). Doc §2.3: at most 2 GPU jobs at a time; the second needs RAM ≥ 14 GiB and free VRAM ≥ 8 GiB.',
  '执行目录缺文件：': 'Missing exec-directory files: ',
  '执行目录脚本齐备；冻结清单与 frozen 一致（{match}）。': 'Exec-directory scripts are complete; the list matches the frozen copy ({match}).',
  '是': 'yes',
  '否': 'no',
  'SeedSAM 开启 → 评价与反馈口径切到 f3d_final（不是 raw_frozen）：它会反向影响 Balance 动作与 final-best 选模，不只是输出后处理的差别。':
    'SeedSAM on → evaluation and feedback metrics switch to f3d_final (not raw_frozen); this feeds back into the Balance actions and final-best selection, so it is more than an output post-process.',
  '当前执行链（B08 交付包 h_final_campaign.py）把 SeedSAM（F3d）评价口径写死在链里，没有关闭参数；A1_SELECT / A2_BALANCE 需要走文档执行目录链 .opencode/hb19-last4-floor70-exec-20261110，本页尚未接线。':
    'The current executor (B08 package h_final_campaign.py) hard-codes the SeedSAM (F3d) evaluation metric and has no switch to turn it off; A1_SELECT / A2_BALANCE need the documented execution-directory chain (.opencode/hb19-last4-floor70-exec-20261110), which is not wired up here yet.',
  '三个模块全关 → 沿用当前 D10 执行链（质量记忆 + D-CARM-Lite），行为与之前一致。':
    'All three off → the current D10 chain is used (quality memory + D-CARM-Lite), unchanged from before.',
  '部分开启属于自定义对照组合，不在文档定义的标准训练臂内。':
    'A partial combination is a custom control arm and is not one of the documented standard arms.',
  '当前配置无法启动训练': 'This configuration cannot start training',
  '配置已生成但存在阻塞项，先解决上面的问题才能开始训练。': 'The plan is written but has blockers; resolve them before starting training.',
  'Balance 强度': 'Balance strength',
  'λ={lambda} · --controller effect（逐窗口反馈）': 'λ={lambda} · --controller effect (per-window feedback)',
  '关闭：λ=0 且 --controller off': 'Off: λ=0 and --controller off',
  '需先开启三个基础模块': 'Enable all three base modules first',
  '独立开关': 'Independent switch',
  'MCL 需要选图回放、Balance、SeedSAM 全部开启': 'MCL requires replay selection, Balance and SeedSAM to all be enabled',
  '当前臂 {arm}。开关位（selector / balance / irpd / f3d / mcl）是独立的布尔字段，可以自由取值；但臂必须预先注册：ARMS 只有 A0_SINGLE / A1_SELECT / A2_BALANCE / A3_F3D / A4_FULL，其中 A1→A2→A3→A4 是累加阶梯。':
    'Current arm {arm}. The switch bits (selector / balance / irpd / f3d / mcl) are independent booleans that may take any value, but arms must be pre-registered: ARMS contains only A0_SINGLE / A1_SELECT / A2_BALANCE / A3_F3D / A4_FULL, and A1→A2→A3→A4 form a cumulative ladder.',
  'protocol.json 的臂表与页面不一致：{diff}。先对齐再跑，否则会跑成别的臂。':
    'The protocol.json arm table differs from the page: {diff}. Align them before running, or you will end up training a different arm.',
  '臂表与 protocol.json 逐位一致（{n} 条）。': 'The arm table matches protocol.json bit for bit ({n} entries).',
  'MCL 只出现在 A4_FULL（A3_F3D 再累加 mcl）：它复用 Balance 的 B_w 与 q_{w,c}，边样本计入原配额（非附加）。没开齐三个基础模块时不是「不能共存」，而是没有对应的臂名与清单项。':
    'MCL appears only in A4_FULL (A3_F3D plus mcl): it reuses Balance\u2019s B_w and q_{w,c}, and edge samples count against the existing quota (not additive). With fewer than all three base modules it is not a coexistence problem — there simply is no arm name and no experiment entry for it.',
  '四个模块全关 → 走原 D10 执行链（d_gen_train.py）。注意这不等同于 A0_SINGLE：A0 是 incremental=false 的 19 个独立 nc=1 模型，不是「零模块的增量对照」。':
    'All four modules off → the original D10 chain (d_gen_train.py) runs. Note this is not A0_SINGLE: A0 is incremental=false, i.e. 19 independent nc=1 models, not a zero-module incremental control.',
  'P4 前景相关性 + 结构距离 + 多样性排序挑旧图': 'P4 foreground relevance + structural distance + diversity ranking pick the old images',
  '受限掩膜精修（F3d）；开启后评价与反馈口径切到 f3d_final': 'Constrained mask refinement (F3d); enabling it switches the evaluation and feedback metric to f3d_final',
  '误判联动层：父模型有向混淆边优先回放，在既有配额内兑现': 'Confusion-link layer: replay along the parent model\u2019s directed confusion edges, inside the existing quota',
  'MCL 的边通道需 V 系列脚本（v_link_runner.py + v_stage_ablation.py），本页尚未接线；启动时会被如实阻塞。':
    'MCL\u2019s edge channel needs the V-series scripts (v_link_runner.py + v_stage_ablation.py) and is not wired up here yet; launching is honestly blocked.',
  '基础参数': 'Basic parameters',
  '未选择': 'Not selected',
  '推理时的输入图像尺寸，须为 32 的倍数': 'Input image size at inference; must be a multiple of 32',
  '该模型输出的类别数（nc）': 'Number of classes this model outputs (nc)',
  '该权重的数据集 YAML 不可达，未能确定类别数': 'The dataset YAML for this checkpoint was not reachable, so the class count is unknown',
  // ── 训练页：数据集 / 阶段顺序 / 模块参数 ──
  '还没有可训练的数据集，先到「制作数据集」创建。': 'No trainable dataset yet — create one on the Build Dataset page first.',
  'B08 链读 data/<作物>/images|labels 全图池': 'The B08 chain reads the data/<crop>/images|labels full pool',
  'train + val 就绪': 'train + val ready',
  '缺少 train 或 val': 'train or val missing',
  '作物：{crops} · 类别表 nc={nc}': 'Crops: {crops} · class table nc={nc}',
  '（含额外作物）': ' (includes extra crops)',
  'B08 链固定读 data/<作物> 的全图池（GL/FQ/HL/HG），与上面选不选数据集无关，也不写回 data/dataset。':
    'The B08 chain always reads the data/<crop> full pool (GL/FQ/HL/HG); it ignores the dataset selection above and never writes back to data/dataset.',
  'B08 链要求阶段从 GL 起、按 GL→FQ→HL→HG 递增且不跳段，所以顺序由全图池自动决定，不能手动改。':
    'The B08 chain requires the stages to start at GL and increase strictly GL→FQ→HL→HG without gaps, so the order is decided by the full pool and cannot be edited.',
  '全图池里没有可用的 train+val 作物，先在 data/<作物> 放好数据。':
    'The full pool has no crop with both train and val; put the data under data/<crop> first.',
  '已生成训练配置：{n} 个阶段 → {folder}': 'Training plan generated: {n} stages → {folder}',
  '生成配置失败：{error}': 'Failed to generate the plan: {error}',
  '正在生成…': 'Generating…',
  '训练已启动（顺序 {order}）。': 'Training started (order {order}).',
  '生成的训练配置': 'Generated training plan',
  '基准': 'Base',
  '历史域 {order}': 'History domains {order}',
  '前移': 'Move earlier',
  '后移': 'Move later',
  '移除': 'Remove',
  '还没有阶段，从下面点作物加进来。': 'No stages yet — add crops from the list below.',
  '加入阶段': 'Add as a stage',
  '执行目录链按协议锁定每阶段 epoch（{epochs}），run.py 没有 --epochs 参数。要自己调参请切到 B08 campaign 或把算法模块全关。':
    'The execution-directory chain locks epochs per stage ({epochs}) by protocol, and run.py has no --epochs flag. To tune it yourself, switch to the B08 campaign chain or turn all algorithm modules off.',
  'batch 由上游冻结清单固定为 2，页面不提供覆盖。':
    'batch is fixed at 2 by the upstream frozen manifest; the page does not offer an override.',
  'imgsz 由协议锁定为 {imgsz}（边界带 {band}）。改其它值会与冻结清单不一致，所以这里不可调；探测其它分辨率请用 B08 campaign 的 --protocol-override。':
    'imgsz is locked to {imgsz} (boundary band {band}) by protocol; other values would diverge from the frozen manifest. To probe other resolutions use the B08 campaign chain with --protocol-override.',
  '这批 s14 前缀回执（约 41 GB）没有随包分发，所以执行目录链在这里跑不起来。想用当前数据集真的训一轮，把上面的「执行链」切成 B08 campaign（读全图池、从 GL 起点）；或者把算法模块全关，走可自由调 epochs / imgsz / batch 的无模块链。':
    'The s14 prefix receipts (about 41 GB) are not shipped with this package, so the execution-directory chain cannot run here. To actually train on the dataset you picked, switch the chain above to B08 campaign (reads the full image pool, starts from GL); or turn every algorithm module off to use the module-free chain, where epochs / imgsz / batch are all editable.',
  'GL 阶段起点': 'GL stage starting point',
  '工作区里没有找到 GL 阶段权重': 'No GL-stage checkpoint found in the workspace',
  // 模块参数（纯专有名词 / 单位，保留原样）
  'Balance': 'Balance',
  '反馈面板': 'Feedback panel',
  'SeedSAM 边界带 px': 'SeedSAM boundary band (px)',
  'CNN 预训练轮数': 'CNN pretraining epochs',
  '选图覆盖轮换': 'Selection coverage rotation',
  '每个窗口在完整排序池上轮换，而不是每窗都取前 k 张':
    'Each window rotates over the full ranked pool instead of taking the top k every time',
  '需 V 系列脚本·未接线': 'Needs the V-series scripts · not wired up',
  '下载表型 CSV（GWAS 格式）': 'Download phenotype CSV (GWAS format)',
  '测量结果': 'Measurement results',

  // ── GL 实例测量 ──
  'GL 实例测量': 'GL instance measurement',
  '图片目录（工作区相对路径，JPG / PNG）': 'Image folder (workspace-relative path, JPG / PNG)',
  '例如：待测量/GL/images': 'e.g. to_measure/GL/images',
  '固定 GL-1280 权重与 0.25 置信度；每次输出到 gl_measurements 下独立目录，不修改输入图片或标注。仅统计检出的实例。':
    'Fixed GL-1280 weights at confidence 0.25; every run writes to its own folder under gl_measurements and never modifies the input images or labels. Only detected instances are counted.',
  '测量中': 'Measuring',

  // ── GL 测试集核验 ──
  'GL 测试集核验': 'GL test-set check',
  '训练使用固定 NC4 train/val，以下 test 样本与训练隔离。{protocol} · GL 可用 {n} 张{missing}。':
    'Training uses the fixed NC4 train/val split; the test samples below are isolated from training. {protocol} · {n} GL images available{missing}.',
  '；整个清单缺失 {n} 张图片': '; {n} images of the manifest are missing',
  '读取测试集失败：{error}': 'Failed to load the test set: {error}',
  '正在读取测试集...': 'Loading the test set…',
  '目前没有可核实的 GL 测试样本。': 'No GL test samples to verify yet.',
  '协议读取中': 'reading protocol',
  '目录接口返回 {status}': 'Catalog API returned {status}',
  '正在推理与提取特征': 'Running inference and extracting features',
  '测量完成': 'Measurement finished',
  '测量中断': 'Measurement interrupted',
  '{source} · {n} 张输入图片': '{source} · {n} input images',
  '检出实例': 'Detected instances',
  '有检出的图片': 'Images with detections',
  '输出位置': 'Output location',
  '测量参数': 'Measurement parameters',
  '下载逐实例 CSV': 'Download per-instance CSV',
  '图片 / 实例': 'Image / instance',
  '类别': 'Class',
  '置信度': 'Confidence',
  '面积 px²': 'Area px²',
  '圆度': 'Circularity',
  '边界复杂度': 'Boundary complexity',
  'GLCM 对比度': 'GLCM contrast',
  '梯度能量': 'Gradient energy',
  '成熟度代理': 'Maturity proxy',
  '此处显示前 20 个实例；完整结果请下载 CSV。': 'Showing the first 20 instances; download the CSV for the complete result.',
  // ── 实尺定标（右下角 1000μm 比例尺）──
  // 比例尺是一切像素值变成毫米的唯一依据，所以界面上要能一眼看到「定了没有 / 定的多少」。
  '面积 mm²': 'Area mm²',
  '直径 mm': 'Diameter mm',
  '长径 mm': 'Length mm',
  '短径 mm': 'Width mm',
  '比例尺定标': 'Scale calibration',
  '未找到比例尺（仅像素值）': 'No scale bar found (pixels only)',
  '{n} 张已定标 · {px} px/mm{spread}': '{n} images calibrated · {px} px/mm{spread}',
  '（{min}–{max} px/mm，逐图不同）': ' ({min}–{max} px/mm, varies per image)',
  '{n} 张图未找到右下角比例尺，这些实例只有像素值（_mm 列为空），不能与其他图直接比较。':
    '{n} images have no scale bar in the bottom-right corner; their instances only carry pixel values (the _mm columns are empty) and must not be compared with other images.',
  '成熟度仅为未校准外观代理（maturity_proxy），不可作为真实成熟度预测；wrinkle_index 为边界复杂度代理，并非表面皱缩评分。_mm / mm² 由每张图右下角的 1000μm 比例尺单独换算。':
    'Maturity is an uncalibrated appearance proxy (maturity_proxy) and must not be read as a real maturity prediction; wrinkle_index proxies boundary complexity, not a surface-shriveling score. _mm / mm² are converted separately from the 1000μm scale bar in each image.',
  '长径 / 短径为 Feret 卡尺直径（旋转不变），不受种子摆放角度影响；bbox 宽高是正外接框，倾斜时会偏大。':
    'Length / width are Feret caliper diameters (rotation invariant) and do not depend on how a seed is oriented; the bbox width/height is an axis-aligned box and overstates tilted seeds.',

  // ── 表型分级（PredictionWorkbench 的 grade-block）──
  // 分级只做「按手选区间统计 + 出图」，不改数据；区间的意义由使用者定义。
  '分级': 'Grading',
  '选一个指标并手填区间，立刻看到占多少比例；可再出一张可引用的图':
    'Pick a metric, type a range, and see the share immediately; optionally render a citable figure.',
  '指标': 'Metric',
  '下限': 'Lower bound',
  '上限': 'Upper bound',
  '留空 = 不限': 'Blank = unbounded',
  '绘图…': 'Drawing…',
  '重新绘图': 'Redraw',
  '绘制比例图': 'Draw proportion figure',
  '{in} / {total} 个实例落在区间内': '{in} / {total} instances fall inside the band',
  '区间': 'Band',
  '位置': 'Position',
  '区间覆盖第 {low}–{high} 百分位': 'Band spans the {low}–{high} percentile',
  '分布': 'Distribution',
  '中位 {median} · IQR {q1}–{q3} · 全距 {min}–{max}':
    'median {median} · IQR {q1}–{q3} · range {min}–{max}',
  '均值': 'Mean',
  '{mean} ± {sd}（1 SD）': '{mean} ± {sd} (1 SD)',
  '另有 {n} 行该指标为空（NA），已排除，未计入分母。':
    '{n} more rows have no value for this metric (NA); they are excluded and not counted in the denominator.',
  '分级比例图': 'Grading proportion figure',
  '每种类别一种颜色（同一区间内可直接比较）；图内同时给出 N、均值 ± SD、中位数 [IQR] 与频数 f，可直接引用。':
    'One colour per phenotype, so series in the same interval are directly comparable; the figure also reports N, mean ± SD, median [IQR] and frequency f, so it can be cited directly.',
  '收起命中实例': 'Hide matching instances',
  '查看命中实例与坐标（{n}）': 'Show matching instances and coordinates ({n})',
  '图片': 'Image',
  '实例': 'Instance',
  '指标值': 'Value',
  '质心 (x, y)': 'Centroid (x, y)',
  '外接框原点': 'BBox origin',
  '外接框尺寸': 'BBox size',
  '长径 × 短径': 'Length × width',
  '长/短': 'L/W',

  // ── 多性状叠图（一张图里每个性状一条曲线）──
  '收起多性状': 'Hide traits',
  '叠加更多性状（{n}）': 'Overlay more traits ({n})',
  '勾选要一起看的性状。主指标决定区间与统计，其余只作为对照曲线。':
    'Tick the traits to overlay. The primary metric still defines the band and the statistics; the others are comparison curves only.',
  '主指标': 'primary',
  '按各自 min–max 归一化（单位不同时必选）':
    'Scale each trait to its own min–max (required when units differ)',
  '这些性状单位不同，横轴会混在一起：只能比形状，或勾上归一化。':
    'These traits use different units, so the x axis mixes them: compare shapes only, or turn on normalisation.',

  // ── 分级图交互预览（GradePreview.vue）──
  // 出图后的预览菜单：多少个性状就有多少个按钮，点一个其余曲线淡出、下面换成数字。
  '交互预览': 'Interactive preview',
  '分级图预览': 'Grading figure preview',
  '性状分布曲线': 'Trait distribution curves',
  '全部性状（{n} 个）': 'All traits ({n})',
  '全部（{n}）': 'All ({n})',
  '区间（{unit}）': 'Band ({unit})',
  '区间内': 'Inside band',
  '字段': 'Column',
  '实例数': 'Instances',
  '均值 ± 标准差': 'Mean ± SD',
  '中位数 [IQR]': 'Median [IQR]',
  '全距': 'Range',
  '该区间只适用于 {m}': 'The band applies to {m} only',
  '这一列就是判定合格与否的主指标。': 'This column is the metric that decides pass/fail.',
  '这一列只作为对照曲线，不参与合格判定。':
    'This column is a comparison curve only and does not affect pass/fail.',
  '当前为归一化视图：每条曲线按自身 min–max 缩放到 0–1，只能比形状，不能比绝对幅度。':
    'Normalised view: each curve is scaled to its own min–max over 0–1, so you can compare shapes but not absolute magnitude.',
  '当前为归一化视图：每条曲线按自身 min–max 缩放到 0–1，只能比形状，不能比绝对幅度。拖动两条虚线可改区间。':
    'Normalised view: each curve is scaled to its own min–max over 0–1, so you can compare shapes but not absolute magnitude. Drag either dashed line to change the band.',
  '当前为原始单位视图：区间与统计只针对主指标 {m}。':
    'Raw-unit view: the band and the statistics apply to the primary metric {m} only.',
  '打开交互预览': 'Open interactive preview',
  '先绘制一张图，交互预览才有数据': 'Draw a figure first — the preview reads its data',
  '默认视图：{n} 个性状叠在同一张图，已按各自 min–max 归一化，只能比形状，不能比绝对幅度。点「交互预览」可逐个看数字。':
    'Default view: {n} traits overlaid on one figure, each scaled to its own min–max, so compare shapes rather than absolute magnitude. Use “Interactive preview” to read each trait’s numbers.',
  '{n} 个性状叠在同一张图，每个性状一种颜色；单位相同时可直接比幅度。':
    '{n} traits overlaid on one figure, one colour each; with matching units the magnitudes are directly comparable.',

  // ── 预览的双视图与可拖区间 ──
  '视图': 'View',
  '归一化图': 'Normalised',
  '实数图': 'Raw values',
  '归一化 0–1': 'normalised 0–1',
  '无量纲': 'dimensionless',
  '实数图（{unit}）': 'Raw values ({unit})',
  '归一化图（0–1）': 'Normalised (0–1)',
  '当前视图': 'Current view',
  '拖动虚线或方向键微调，比例实时变化': 'Drag the dashed lines or nudge with arrow keys; the share updates live',
  '应用为分级区间': 'Use as grading band',
  '还原': 'Reset',
  '区间只属于主指标 {m}；切换回它可以继续拖动。':
    'The band belongs to the primary metric {m}; switch back to it to keep dragging.',
  '这一列就是判定合格与否的主指标。拖动两条虚线，上面的比例会实时跟着变。':
    'This column is the metric that decides pass/fail. Drag the two dashed lines and the share follows.',

  // ── 结果来源（默认读归档测量结果）──
  // 分级只读 features.csv，不该因为「本次会话没跑过测量」就用不了。
  '本次测量结果': 'This measurement',
  '归档结果 {id}（{images} 张 / {n} 个实例）': 'Archived result {id} ({images} images / {n} instances)',
  '切换归档测量结果': 'Switch archived measurement',
  '硬盘上的历史结果，重跑一次测量会自动切到本次结果':
    'A past result from disk; running a new measurement switches back automatically.',
  '可切到任意一份归档结果对照': 'You can switch to any archived result for comparison.',

  // ── 训练页的测试集登记 ──
  // 「选了数据集」不等于「选好了测试集」：训练只读 train/val。
  // 这几条文案的作用就是把这件事写在界面上，而不是留在某人的记忆里。
  '测试集不参与训练；这里只登记它有多少张':
    'The test split is not used for training; this only records how many images it holds.',
  'test {n}': 'test {n}',
  '无 test': 'no test',
  '测试集已登记：{n} 张': 'Test set recorded: {n} images',
  '本次没有测试集': 'No test set this run',
  '{n} 张': '{n} images',

  // ── 比例尺定标（测量结果）──
  // 右下角红条 1000μm 是像素→毫米的唯一依据；找不到就只是像素。
  '未找到比例尺，本次只有像素值': 'No scale bar found; this run is pixel-only',
  '{n} 张已定标 · {px} px/mm': '{n} images calibrated · {px} px/mm',
  '（范围 {min}–{max}，逐图不同）': ' (range {min}–{max}, varies per image)',
  '另有 {n} 张没有比例尺，只有像素值，不能与已定标的行直接比较':
    '{n} more images have no scale bar, so those rows are pixel-only and must not be compared with calibrated ones',
  // ⚠ 这条只服务 **旧的 GlMeasurement.vue**（固定 GL-1280 那套，已不在页面上挂载）。
  // 不要把它当成现行口径：现行 PredictionWorkbench 会逐图检测红色 1000μm 比例尺，
  // 检出时 `*_mm` 列就是物理尺寸（见 scale_bar.py）。现行页面的措辞是下面那几条
  // 「{n} 张已定标 · {px} px/mm」/「未找到比例尺，本次只有像素值」。
  '成熟度仅为未校准外观代理（maturity_proxy），不可作为真实成熟度预测；wrinkle_index 为边界复杂度代理，并非表面皱缩评分。尺寸以像素计，未做物理标定。':
    'Maturity is an uncalibrated appearance proxy (maturity_proxy) and must not be read as a real maturity prediction; wrinkle_index proxies boundary complexity, not a surface-shriveling score. All sizes are in pixels without physical calibration.',
  '未检出实例。CSV 仅包含表头，可检查图片与置信度后重试。': 'No instances detected. The CSV only contains the header; check the images and the confidence threshold and try again.',
  // 换模型后磁盘上留着上一个模型的描边产物（目录名固定，不含模型名）
  '磁盘上的描边结果来自另一个模型（{model}）。换模型后请重新点「开始预测」，否则看到的是旧结果。':
    'The outlines on disk were produced by another model ({model}). Re-run "Start prediction" after switching models, or you will be looking at stale results.',
  // 内置示例图（仅部分模型登记，见 PredictionWorkbench 的 PHENOTYPE_SAMPLES）
  '示例': 'Sample',
  '分级叠加图：三个尺寸指标共用一条毫米轴':
    'Grading overlay: three size traits sharing one millimetre axis',
  '描边与自动比例尺定标': 'Outlines with automatic scale-bar calibration',
  '示例图：A4 分级叠加图，x 轴为毫米': 'Sample: A4 grading overlay with a millimetre x-axis',
  '示例图：A4 描边与比例尺定标': 'Sample: A4 outlines and scale-bar calibration',
  '区间 {min}–{max} mm 命中 {percent}%（{inside}/{total} 个实例）· 比例尺 {px} px/mm':
    'Band {min}–{max} mm captures {percent}% ({inside}/{total} instances) · scale bar {px} px/mm',
  '该批 px/mm 在 {lo}–{hi} 之间浮动（逐图定标），不是单一系数。':
    'px/mm varies across this batch ({lo}–{hi}) because each image is calibrated separately; it is not a single factor.',
  '比例尺 {px} px/mm（{um} μm/px）· 检出 {n} 个实例':
    'Scale bar {px} px/mm ({um} μm/px) · {n} instances detected',
  '该图仅作界面示例，正式指标以运行产物为准。':
    'This image is a UI sample only; official metrics come from the run artefacts.',
  '这份归档由 {model} 产生，不是当前选中的模型。看数值可以，比较能力不行。':
    'This archive was produced by {model}, not by the currently selected model. Reading the numbers is fine; comparing capabilities is not.',

  // ── GWAS 页 ──
  'GWAS 关联分析': 'GWAS association analysis',
  'Harness 驱动': 'Harness driven',
  // 本地直接运行已删除：现在只有「交给 Harness」这一条路，由它调接口跑
  '关联分析由 Harness 调接口完成（技能：': 'Harness runs the association analysis through the APIs (skill: ',
  '）。跑完的结果会出现在左侧历史里，点性状看曼哈顿图。':
    '). Finished runs show up in the left history — click a trait to see its Manhattan plot.',
  // 两类输入各一个固定目录：基因型进 VCF，表型表进 CSV
  '基因型放': 'Genotypes go in',
  '，表型表放': ', phenotype tables go in',
  '；页面默认就读这两处，也可以选别处。': '; the page reads from these two by default, but you can pick anywhere else.',
  'VCF 缓存': 'VCF cache',
  'CSV 缓存': 'CSV cache',
  'gwas/inputs': 'gwas/inputs',
  '缓存 {n} 个': '{n} cached',
  '已回填上次跑过的输入（{run}）；要换就点上面重新选。':
    'Restored the inputs from the last run ({run}); click above to pick different files.',
  '读输入缓存失败：{error}': 'Could not read the input cache: {error}',
  '基因型 VCF': 'Genotype VCF',
  '表型表（CSV / TSV）': 'Phenotype table (CSV / TSV)',
  '选择 .vcf / .vcf.gz': 'Choose .vcf / .vcf.gz',
  '选择 .csv / .tsv': 'Choose .csv / .tsv',
  '校验中…': 'Validating…',
  '校验输入': 'Validate input',
  '输入可用，可以交给 Harness': 'Input is usable — you can hand it to Harness',
  '输入有问题，先修好再交给 Harness': 'Input has problems — fix them before handing over to Harness',
  '匹配 {n} 个样本': '{n} samples matched',
  'VCF 样本': 'VCF samples',
  '表型表样本': 'Phenotype samples',
  '可对齐样本': 'Alignable samples',
  '分隔符': 'Delimiter',
  '可用性状': 'Usable traits',
  '运行': 'Run',
  '输入已就绪': 'Input ready',
  '等待输入就绪': 'Waiting for input',
  '检查样本能否对齐、哪些列能当性状': 'Checks whether samples align and which columns can act as traits',
  'PLINK 转 bed → GEMMA LMM 逐性状关联': 'PLINK to bed → GEMMA LMM association per trait',
  '对 assoc 结果出曼哈顿图 PNG': 'Renders Manhattan PNGs from the assoc results',
  '交给 Harness 运行': 'Hand over to Harness',
  '启动中…': 'Starting…',
  '本地直接运行': 'Run locally',
  '分析完成': 'Analysis finished',
  '分析中断': 'Analysis interrupted',
  '性状': 'Trait',
  'SNP 数': 'SNPs',
  '最小 p': 'Min p',
  '结果在': 'Results are in',
  '。要出曼哈顿图，可以把这个路径交给 Harness，或调': '. For Manhattan plots, hand this path to Harness or call',
  '选择文件': 'Choose a file',
  '选择基因型 VCF': 'Choose the genotype VCF',
  '选择表型表': 'Choose the phenotype table',
  '上级目录': 'Parent folder',
  '这个目录下没有可用的文件': 'No usable files in this folder',
  '曼哈顿图预览': 'Manhattan plot preview',
  'Bonferroni 命中': 'Bonferroni hits',
  '请先选择基因型 VCF 文件': 'Choose a genotype VCF file first',
  '请再选择表型表（CSV / TSV）': 'Now choose the phenotype table (CSV / TSV)',
  '校验失败：{error}': 'Validation failed: {error}',
  '还没选基因型 VCF': 'Genotype VCF not chosen yet',
  '还没选表型表': 'Phenotype table not chosen yet',
  '还没校验，先点上面的「校验输入」': 'Not validated yet — click "Validate input" above first',
  '校验没通过，先按上面列出的问题修好输入': 'Validation did not pass; fix the issues listed above first',

  // ── 标注：LabelMe / 转换器 / 文件夹定位器 ──
  'Python 解释器': 'Python interpreter',
  '如 <你的conda目录>\\envs\\yolo\\python.exe（留空则自动探测）': 'e.g. <your conda dir>\\envs\\yolo\\python.exe (leave blank to auto-detect)',
  '标注源目录': 'Annotation source folder',
  '如 raw_samples': 'e.g. raw_samples',
  '浏览本机文件夹': 'Browse local folders',
  '浏览工作区文件夹': 'Browse workspace folders',
  '正在打开…': 'Opening…',
  '启动 LabelMe': 'Launch LabelMe',
  '已打开 LabelMe：{n} 张图片。标注保存为该目录下的 JSON。': 'Launched LabelMe with {n} images. Annotations are saved as JSON in that folder.',
  '选择文件夹': 'Choose a folder',
  '定位 Python 解释器': 'Locate the Python interpreter',
  '定位标注源目录': 'Locate the annotation source folder',
  '这个目录下没有子文件夹': 'No subfolders in this folder',
  '工作区内：{path}': 'In workspace: {path}',
  '工作区外，只能用绝对路径': 'Outside the workspace — absolute paths only',
  '用此目录的 python.exe': 'Use python.exe from here',
  '用此目录': 'Use this folder',
  '选择此文件夹': 'Choose this folder',
  '图片与同名标注必须平铺在同一目录。类别 ID 由每个多边形的 label 决定，所以不需要另外选作物。':
    'Images and their same-name annotations must sit in one folder. Class IDs come from each polygon label, so no crop needs to be picked.',
  '转换文件夹': 'Folder to convert',
  '如 data/labeled_dataset/GL': 'e.g. data/labeled_dataset/GL',
  '覆盖已存在': 'Overwrite existing',
  '转换中…': 'Converting…',
  '转换为 {direction}': 'Convert to {direction}',
  '转换方向': 'Conversion direction',
  '转换 {converted}，跳过 {skipped}，失败 {failed}': 'converted {converted}, skipped {skipped}, failed {failed}',
  '失败': 'Failed',
  '跳过': 'Skipped',
  '请先选择要转换的文件夹': 'Choose the folder to convert first',
  '转换失败：{error}': 'Conversion failed: {error}',

  // ── 后处理 · 抽检（AnnotationConvert 的 spot-block）──
  // 抽检的唯一目的：让「格式合法但坐标和图对不上」这类问题在训练前暴露出来。
  '抽检': 'Spot check',
  '随机抽几张，把标注叠在图上；坐标对不上、比例不对都能一眼看出来':
    'Randomly sample a few pairs and draw the labels on top; misaligned coordinates or wrong scale show up instantly.',
  '抽检张数': 'Samples',
  '抽检中…': 'Sampling…',
  '换一批': 'Reshuffle',
  '请先选择要抽检的文件夹': 'Choose the folder to spot-check first',
  '抽检失败：{error}': 'Spot check failed: {error}',
  '共 {total} 对，其中 {annotated} 张有标注': '{total} pairs, {annotated} annotated',
  '本次抽 {n} 张': 'sampled {n}',
  '{n} 张可疑': '{n} suspicious',
  '未发现异常': 'no issues',
  '本次抽到 {n} 张带 EXIF 旋转（Orientation≠1）：这里和 labelme 看到的是转正后的图，OpenCV / 训练读到的是另一套坐标。训练前请先把旋转烘焙进像素。':
    '{n} sampled images carry an EXIF rotation (Orientation≠1): here and in labelme you see the upright image, while OpenCV / training read a different coordinate space. Bake the rotation into the pixels before training.',
  '让 Harness 检查': 'Ask Harness to inspect',
  '点击放大': 'Click to enlarge',
  '无类别': 'no class',
  '存储 {w}×{h}': 'stored {w}×{h}',
  '抽检大图': 'Spot check viewer',
  '没有同名标注': 'no same-name annotation',
  '显示 {w}×{h}': 'displayed {w}×{h}',
  '存储 {w}×{h}（Orientation={o}）': 'stored {w}×{h} (Orientation={o})',
  '{n} 个多边形': '{n} polygons',
  '上一张': 'Previous',
  '下一张': 'Next',
  '{n} 图': '{n} images',
  '{n} 张图': '{n} plots',
  '{n} 个 JSON': '{n} JSON',
  '{n} 个 TXT': '{n} TXT',
  '空': 'empty',

  // ── 轻标注（BrowserAnnotation）──
  '标注工具栏': 'Annotation toolbar',
  '读取文件夹内的图片，标注写回同名 JSON': 'Load images from a folder; annotations are written back to a same-name JSON',
  '更换文件夹': 'Change folder',
  '选择图片文件夹': 'Choose image folder',
  '上一张（A）· 切换前自动保存': 'Previous (A) · auto-saves before switching',
  '下一张（D）· 切换前自动保存': 'Next (D) · auto-saves before switching',
  '画框': 'Draw',
  '画框（W）：逐点点击，点回起点闭合': 'Draw (W): click point by point, click the first point to close',
  '确认': 'Confirm',
  '确认：闭合当前多边形': 'Confirm: close the current polygon',
  '撤销': 'Undo',
  '撤销上一步（顶点或整个框）': 'Undo the last step (vertex or whole shape)',
  '取消当前正在画的多边形': 'Cancel the polygon being drawn',
  '删除选中的多边形': 'Delete the selected polygon',
  '有未落盘的改动': 'Unsaved changes',
  '快捷键': 'Shortcuts',
  '上/下一张': 'prev/next image',
  '滚轮 缩放': 'wheel to zoom',
  '滚轮缩放': 'wheel to zoom',
  '拖拽平移': 'drag to pan',
  '点击首点闭合': 'click the first point to close',
  '标签': 'Labels',
  '管理标签': 'Manage labels',
  '管理': 'Manage',
  '当前': 'Current',
  '本次待标': 'In this batch',
  '标签选择': 'Label selection',
  '还没有图片，': 'No images yet, ',
  '多边形标注画布': 'Polygon annotation canvas',
  '读取文件夹内图片，标注自动生成同名 JSON，兼容 LabelMe 与数据集流程': 'Loads the images in a folder and writes a same-name JSON for each, compatible with LabelMe and the dataset pipeline',
  '推荐单文件夹存放同批次作物样本': 'Keeping one batch of crop samples per folder is recommended',
  '也可以把文件夹直接拖到这里': 'You can also drag a folder straight here',
  '正在读取图片…': 'Loading images…',
  '松开即可加载这个文件夹': 'Release to load this folder',
  '标注会写回其中的同名 JSON': 'Annotations are written back to the same-name JSON inside it',
  '画布状态': 'Canvas status',
  '当前：': 'Current: ',
  '已标注框：': 'Shapes: ',
  '缩放：': 'Zoom: ',
  '缩小': 'Zoom out',
  '放大': 'Zoom in',
  '重置视图（100%）': 'Reset view (100%)',
  '重置视图': 'Reset view',
  '缩写用于写进 JSON 的 label；中文名只在这里显示，可以自己填。内置作物不可删除。':
    'The short code is written into the JSON label; the Chinese name is display-only and can be filled in freely. Built-in crops cannot be deleted.',
  '填中文名': 'Enter a display name',
  '的显示名': 'display name',
  '删除标签 {name}': 'Delete label {name}',
  '内置': 'built-in',
  '缩写': 'Code',
  '如 ym': 'e.g. ym',
  '中文名（可选）': 'Display name (optional)',
  '如 玉米': 'e.g. maize',
  '添加': 'Add',
  '删除这个多边形？': 'Delete this polygon?',
  '将删除第 {n} 个多边形（标签 {label}）。切换图片时会写入 JSON，可用「撤销」恢复。': 'This deletes polygon #{n} (label {label}). It is written to the JSON when you switch images and can be restored with Undo.',
  '标签缩写须为 1 至 40 个字符': 'A label code must be 1 to 40 characters',
  '该标签已存在': 'That label already exists',
  '已添加标签 {code} · {name}': 'Added label {code} · {name}',
  '已添加标签 {code}（可再补一个中文名）': 'Added label {code} (a display name can be added later)',
  '内置作物标签不能删除': 'Built-in crop labels cannot be deleted',
  '已删除标签 {name}': 'Deleted label {name}',
  '写入 {file} 失败：{error}': 'Failed to write {file}: {error}',
  '已写入 {file}': 'Wrote {file}',
  '当前浏览器不支持写入文件夹，请用 Chrome / Edge': 'This browser cannot write to folders; please use Chrome or Edge',
  '未获得该文件夹的写入权限': 'Write permission for that folder was not granted',
  '选择文件夹失败：{error}': 'Failed to choose the folder: {error}',
  '该文件夹里没有 JPG / PNG 图片': 'That folder contains no JPG / PNG images',
  '已连接「{dir}」：{n} 张图片，标注写入各自的 <图片名>.json': 'Connected to "{dir}": {n} images; annotations go to each <image>.json',
  '读取图片失败：{error}': 'Failed to read the image: {error}',
  '这个浏览器不支持拖入文件夹，请用工具栏的「选择图片文件夹」': 'This browser cannot accept dropped folders; use "Choose image folder" in the toolbar',
  '请拖入整个文件夹，而不是单个图片文件': 'Drop a whole folder, not a single image file',
  '拖入文件夹失败：{error}': 'Failed to load the dropped folder: {error}',

  // ── Harness 助手面板 ──
  'DeepSeek Harness 助手': 'DeepSeek Harness assistant',
  'Harness 助手': 'Harness assistant',
  '拖拽调整面板宽度': 'Drag to resize the panel',
  '对话列表': 'Conversation list',
  '新建对话': 'New conversation',
  '模型与凭证设置': 'Model and credentials',
  '收起面板': 'Collapse panel',
  '对话': 'Conversations',
  '{n} 个 · 每个对话独立上下文': '{n} total · each with its own context',
  '新建': 'New',
  '未命名对话': 'Untitled conversation',
  '{n} 条': '{n} messages',
  // 英文单数：1 message（中文不需要区分，仍走上面的 {n} 条）
  '1 条': '1 message',
  // ── 对话列表的时间戳（HarnessPanel 的 timeLabel）──
  // 英文用 11/13 10:37 而不是 "November 13"：这行后面还跟着「· 21 messages · 4c5e4a」，
  // 面板只有 340px，长月份名会把整行挤成省略号。
  '刚刚': 'just now',
  '{n} 分钟前': '{n} min ago',
  '今天 {time}': 'Today {time}',
  '昨天 {time}': 'Yesterday {time}',
  '{month}-{day} {time}': '{month}/{day} {time}',
  '{year}-{month}-{day} {time}': '{year}/{month}/{day} {time}',
  '删除对话（同时释放服务端会话）': 'Delete the conversation (also releases the server session)',
  '删除对话 {title}': 'Delete conversation {title}',
  '当前对话的上下文': 'Context of this conversation',
  '会拼在每条消息后面发送': 'Appended to every message',
  '附带界面上下文（当前页签 / 选中权重 / 数据根目录）': 'Attach UI context (current tab / selected checkpoint / data root)',
  '附加说明': 'Extra notes',
  '例如：这个对话只讨论数据集与标注，不要改代码': 'e.g. this conversation is only about datasets and annotation, do not change code',
  '这两项只影响发给模型的内容，不改变界面当前状态。': 'These two only affect what is sent to the model; they do not change the UI state.',
  '模型与凭证': 'Model and credentials',
  '认证方式': 'Authentication',
  '当前路由不需要': 'not needed on this route',
  // 本来就是英文，登记成同值：让「所有 t() 字面量都要有词条」的检查能通过，
  // 同时明确表达「这个词不需要翻译」，而不是被误当成漏翻。
  'API Key': 'API Key',
  '隐藏 Key': 'Hide key',
  '显示 Key': 'Show key',
  '清除 Key': 'Clear key',
  '清除': 'Clear',
  '记住 Key': 'Remember key',
  '模型': 'Model',
  '推理强度': 'Reasoning effort',
  // ── Harness 输出语言（管回答说什么语言，不影响界面语言）──
  '输出语言': 'Output language',
  '跟随界面': 'Follow UI',
  // 输出语言下拉里每一项的说明（语言本名不翻译，说明跟随界面语言）
  '界面是中文就答中文，切到 English 就答英文': 'Answers in Chinese while the UI is Chinese, and in English once you switch the UI to English',
  '始终用简体中文回答': 'Always answer in Simplified Chinese',
  '始终用英文回答': 'Always answer in English',
  // 「中文」在中文界面原样显示（走 translate 的未命中回退），在英文界面显示 Chinese。
  // 用带后缀的 key 是为了不把 '中文' 当成界面普通文案 —— 别处若出现「中文」二字
  // （比如「简体中文回答」）不该被这条影响。
  '中文': 'Chinese',
  'English': 'English',
  '当前：{lang}': 'now: {lang}',
  '重连': 'Reconnect',
  '立即重新连接 Harness 事件流': 'Reconnect the Harness event stream now',
  // ── Harness 面板里的状态 / 错误提示（push 成 note 消息的那些）──
  '未知错误': 'unknown error',
  '运行失败：{message}': 'Run failed: {message}',
  '发送失败': 'Send failed',
  '发送失败：{message}': 'Send failed: {message}',
  '停止失败：{message}': 'Stop failed: {message}',
  '保存设置失败': 'Failed to save settings',
  '请选择或填写模型 id': 'Choose or type a model id',
  '设置已应用：运行时已重启，会话上下文会在下一条消息恢复。':
    'Settings applied: the runtime restarted, and the conversation context resumes on your next message.',
  '设置已保存，下一条消息生效。': 'Settings saved — they take effect on your next message.',
  '切换失败：{message}': 'Switch failed: {message}',
  '模型/强度已切换，运行时已重启；下一条消息会恢复上下文。':
    'Model/effort switched; the runtime restarted and the context resumes on your next message.',
  '已恢复该对话的模型上下文。': 'Conversation context restored.',
  '已恢复该对话；它仍在用旧权限模式（{previous}），新建对话才会使用 {current}。':
    'Conversation restored; it still runs under the old permission mode ({previous}). Only new conversations use {current}.',
  '服务端未找到该会话，只显示本地保存的对话记录。':
    'The server has no record of this session — showing the locally saved transcript only.',
  '事件渲染失败：{message}': 'Failed to render an event: {message}',
  '已停止本轮。上下文仍保留，下一条消息会自动恢复。':
    'Stopped this turn. The context is kept and resumes automatically on your next message.',
  'DSH 进程退出（code={code}）': 'The DSH process exited (code={code})',
  '（面板关闭前未取到结果）': '(no result before the panel closed)',
  '当前是 API Key 路由但还没填 Key。三种填法：① 面板齿轮里临时填（只存本浏览器）；② config.json 的 harness.apiKey；③ 环境变量 DEEPSEEK_API_KEY（优先级最高）。':
    'This is the API-key route but no key is set. Three ways to set it: (1) type it in the gear dialog (this browser only); (2) harness.apiKey in config.json; (3) the DEEPSEEK_API_KEY environment variable (highest priority).',
  '恢复默认模型与强度': 'Reset model and effort to defaults',
  '模型与推理强度': 'Model and reasoning effort',
  '保存中…': 'Saving…',
  '应用设置': 'Apply settings',
  '查实验、核指标、排数据问题': 'Check experiments, verify metrics, debug data issues',
  'Harness 在': 'Harness works inside',
  '与数据根目录里工作，能读': 'and the data root: it can read the training records in',
  '的训练记录、跑命令核对指标、检查数据集与标注。':
    ', run commands to verify metrics, and inspect datasets and annotations.',
  // 技能：五个页面各一份 SKILL.md，头部下方是一条可折叠的二级菜单（默认展开）
  '技能': 'Skills',
  '收起技能': 'Collapse skills',
  '展开技能': 'Expand skills',
  '{n} 个 · 每个页面一份': '{n} · one per page',
  '未读到技能文件': 'No skill files found',
  '读技能失败：{error}': 'Could not read skills: {error}',
  '{n} 个接口': '{n} APIs',
  '只读说明': 'Reference only',
  // 技能小框（胶囊）
  '不使用技能': 'No skill',
  // 技能标题与摘要（frontmatter 里是中文原文，英文界面靠这里翻）
  '训练算法与模型工作台': 'Training & model workbench',
  '核对 Seed-RBS 模型来源、十九类与四类两条训练链、四个算法模块与生效配置；只读查询为主，训练必须事先授权并核验产物。':
    'Verify Seed-RBS model provenance, the 19-class and 4-class training chains, the four algorithm modules and the effective config; read-only queries dominate, and training must be authorised beforehand and its artifacts verified.',
  '标定页面': 'Annotation page',
  '标定页含三个子页（轻标注 / LabelMe / 后处理）：画多边形并把标注写回你选的文件夹；候选标签默认从「样本」读（可增可改，有刷新按钮）；后处理做 JSON↔TXT 互转，并把外来文件夹审计通过后归档进「样本」。':
    'The annotation page has three sub-pages (Quick label / LabelMe / Post-processing): draw polygons and write the annotations back to the folder you picked; the candidate labels are read from Samples by default (extensible and editable, with a refresh button); Post-processing converts JSON↔TXT and archives an external folder into Samples once it passes an audit.',
  '从一个标注源目录按作物抽样，生成 data/dataset/<id>（flat 布局 + 类别表）；去重、可复现、类 ID 有固定规则。':
    'Sample crops from one annotation source into data/dataset/<id> (flat layout plus a class table); deduplicated, reproducible, with fixed class-id rules.',
  '用「当前选中的任意分割模型 + 任意已登记权重」对任意图片文件夹跑预测，看真实描边结果，再由检出掩膜算表型；输出 GWAS 可直接用的 phenotypes.csv 与逐实例 features.csv。':
    'Run any selected segmentation model (with any registered checkpoint) over any image folder, inspect the real outline results, then compute phenotypes from the detected masks; outputs a GWAS-ready phenotypes.csv plus a per-instance features.csv.',
  '用页面选好的 VCF + 表型表跑关联分析（PLINK 转 bed → GEMMA 亲缘矩阵 → 逐性状 LMM → 曼哈顿图）。页面不再本地跑，全部由 Harness 调接口执行。':
    'Run association analysis on the selected VCF plus phenotype table (PLINK to bed → GEMMA kinship → per-trait LMM → Manhattan plots). The page no longer runs locally — Harness drives the APIs.',
  '当前上下文：{label}（按对话设置自动附带）': 'Current context: {label} (attached automatically per conversation settings)',
  '执行中': 'Running',
  '完成': 'Done',
  '我': 'Me',
  '提示': 'Note',
  '正在执行': 'Working',
  '输入指令，Enter 发送 · Shift+Enter 换行': 'Type an instruction — Enter to send, Shift+Enter for a newline',
  '当前是 API Key 路由但还没填 Key，点齿轮配置。': 'This route needs an API key but none is set; open the gear to configure it.',
  '实际路由 {label}': 'Actual route {label}',
  '切换模型与推理强度': 'Switch model and reasoning effort',
  '停止': 'Stop',
  '发送': 'Send',
  // 曾经是头部状态胶囊的词条（连接中断 / 连接中 / 运行中 / 空闲）。
  // 胶囊已按用户要求删除，这几条随之移除，避免留下死词条。
  '默认强度': 'default effort',
  '实际路由：{provider} · {model}（与当前设置的 {current} 不同）': 'Actual route: {provider} · {model} (differs from the configured {current})',
  '桌面账号（免 Key）': 'Desktop account (no key)',
  'API Key（官方）': 'API key (official)',
  '关闭思考': 'Thinking off',
  '低': 'Low',
  '高': 'High',
  '最高': 'Max',

  // ── 模型页：标题区 / 参数条 ──
  '当前权重参数和指标': 'Current checkpoint parameters and metrics',
  '训练进度 / 计划 epoch': 'Progress / planned epochs',
  '权重保存轮次': 'Saved epoch',
  '文件 Mask mAP50–95': 'File mask mAP50–95',
  '运行最高 val mAP50–95': 'Best val mAP50–95',
  '组别': 'Group',
  'epoch': 'epoch',
  '{stage} · e{epoch} · {thesis}': '{stage} · e{epoch} · {thesis}',
  'e{epoch} · {thesis}': 'e{epoch} · {thesis}',
  '部署 mAP50–95（含 SeedSAM）': 'Deployed mAP50–95 (with SeedSAM)',
  '原生 mAP50–95（不含 SeedSAM）': 'Native mAP50–95 (without SeedSAM)',
  '归档 mAP50–95': 'Archived mAP50–95',
  '未登记': 'Not recorded',
  '以归档记录为准': 'As recorded in the archive',
  '单个权重的历史评测': 'Saved evaluation for one checkpoint',
  '该权重的已记录评分': 'Saved scores for this checkpoint',
  '原生 mAP50–95': 'Native mAP50–95',
  '训练 seed：{seed}': 'Training seed: {seed}',
  '记录轮次：e{epoch}': 'Recorded epoch: e{epoch}',
  '评测来源：{source}': 'Evaluation source: {source}',
  'C19 新标注': 'C19 revised annotations',
  '完整输出': 'Full refined output',
  '本页生成本机训练配置。历史十九类 YAML 仅供查阅，安装包没有原评价面板及完整回放材料。':
    'This page generates a local training configuration. The archived 19-class YAML files are for reference; the installer does not include the original evaluation panel or all replay inputs.',
  '评测用途': 'Evaluation use',
  '这是训练和验证源图的副本。历史成绩使用去重后的 730 张开发验证图，不是独立测试。原冻结评价面板不随安装包提供。':
    'This copy contains training and validation source images. The saved scores use 730 deduplicated development validation images, not an independent test. The installer does not include the original frozen evaluation panel.',
  '单个权重，本机测试。评价器：{evaluator}，原生掩膜，不含 SeedSAM 精修。':
    'Local test of one checkpoint. Evaluator: {evaluator}, using native masks without SeedSAM refinement.',
  '本次测试：{model}，数据集：{dataset}': 'Tested model: {model}. Dataset: {dataset}',
  '登记为冻结留出面板，未用于训练或选模。': 'Registered as a frozen holdout, excluded from training and model selection.',
  '对照标签来源': 'Reference label sources',
  '未登记对照标签来源。': 'Reference label sources are not recorded.',
  '未纳入此测试集：{classes}': 'Not included in this test set: {classes}',
  '使用自动标签时，分数表示与算法参考的一致性，不代表对人工真值的精度。':
    'Scores against automatic labels describe agreement with an algorithmic reference, not accuracy against human annotations.',
  '数据集备注：{note}': 'Dataset note: {note}',
  '既有 YOLO 实例多边形（原始 label 字段即为此格式）': 'Existing YOLO instance polygons (the source label field uses this format)',
  'MobileSAM 自动掩膜 → npz 位解包 → cv2 轮廓 → YOLO 多边形':
    'Automatic MobileSAM masks, unpacked from NPZ and converted to YOLO polygons using OpenCV contours',
  '葡萄籽是自动掩膜转出的多边形，不是人工标注；把它当作一致性对照而非人工真值。':
    'The grape polygons were converted from automatic masks, not manually annotated; treat them as a consistency reference, not human ground truth.',
  '葡萄籽属 28 类口径，且标签由 MobileSAM 自动掩膜转多边形，不是人工真值':
    'The grape labels follow the 28-class dataset and were converted from automatic MobileSAM masks, not human annotations.',
  '下载逐图表型 CSV': 'Download per-image phenotype CSV',
  '本页导出轮廓测量值，不自动评估人工真值。用于材料级 GWAS 前，请按材料汇总逐图结果并核对 VCF 样本编号。':
    'The export contains measurements from masks; it does not evaluate them against human annotations. Before accession-level GWAS, aggregate per-image values by accession and check the VCF sample IDs.',
  '本页导出轮廓测量值，不包含对人工真值的自动评价。phenotypes.csv 按图像输出，每张图片一行。用于材料级 GWAS 前，请按材料汇总逐图结果并核对 VCF 样本编号。':
    'The export contains measurements from masks and does not automatically evaluate them against human annotations. phenotypes.csv has one row per image. Before accession-level GWAS, aggregate image rows by accession and check the VCF sample IDs.',
  'VCF 缓存为空。安装包未提供基因型，请选择自己的 VCF 和对应的材料级表型表。':
    'The VCF cache is empty. The installer does not supply genotypes. Select your VCF and the matching accession-level phenotype table.',
  '当前工作区暂无关联结果。选择 VCF 与表型表并运行后，批次会显示在这里。':
    'No association results are available in this workspace. Select a VCF and a phenotype table and run an analysis to see it here.',
  '正在读取核实': 'Verifying',
  '资料待核': 'Pending verification',
  'GL 数据样本，与模型预测结果无关': 'GL data samples, unrelated to model predictions',
  'GL 数据样本 {index}': 'GL data sample {index}',
  'GL / 数据样本': 'GL / data sample',

  // ── 表型测量页：预览 ──
  '分割结果预览': 'Segmentation preview',
  '暂无对应预览': 'No matching preview',
  '未登记预览文件': 'No registered preview file',
  '已保存的对应结果': 'Matching saved result',
  '该模型没预览': 'This model has no preview',
  '目录中没有与此模型明确对应的结果图': 'No result image in the directory is clearly matched to this model',
  '对应资产': 'Matching asset',
  '无对应资产': 'No matching asset',
  '来源：{source}': 'Source: {source}',
  '当前方案': 'Current plan',
  '未按此口径评估': 'Not evaluated on this protocol',
  'HG 均值': 'HG mean',
  '候选参数在同一开发集选定，尚未在独立确认集验证。': 'Candidate parameters were tuned on the same dev set and are not yet verified on an independent hold-out set.',
  '不同数据集或评估口径的指标不可直接比较。': 'Metrics from different datasets or evaluation protocols are not directly comparable.',

  // ── 模型页：方案详情 ──
  // WorkspaceToolbar 的标题 / 说明（原先手写三元，不在词典里）
  '先选模型，再配置训练任务。': 'Choose a model, then configure your training.',
  '模型评估': 'Model evaluation',
  '查看当前模型与评估结果。': 'Inspect the selected model and its results.',
  '从标注图像中抽样，配置训练、验证与测试集。': 'Sample from annotated images to build the train, val and test splits.',
  '准备基因型与表型文件，开始新的分析。': 'Prepare genotype and phenotype files to start an analysis.',
  '工作区工具': 'Workspace tools',
  '当前模型': 'Current model',
  '暂无可用模型': 'No models available',
  '下载 LabelMe': 'Download LabelMe',
  // ── SeedShelf（种子标本架）接入面板 ──
  // 上游 = https://seedrbs.smarttwig.cn ，见 seedshelfBridge.js。
  '种子标本架': 'SeedShelf',
  '种子标本架 SeedShelf': 'SeedShelf',
  '服务': 'Service',
  '在线': 'online',
  '离线': 'offline',
  '检测中': 'checking',
  '就绪': 'Ready',
  '可用': 'usable',
  '不可用': 'unusable',
  '重新检测': 'Check again',
  '检测': 'Check',
  '上传标注': 'Upload annotations',
  '读取标注库失败': 'Failed to read the annotation library',
  '把 data/labeled_dataset/&lt;作物&gt;/ 里「图片 + 同名 YOLO polygon 标注」推到 SeedShelf。只收 JPG / PNG，WebP 会被上游拒绝。':
    'Push the “image + same-named YOLO polygon annotation” pairs from data/labeled_dataset/<crop>/ to SeedShelf. Only JPG / PNG are accepted; WebP is rejected upstream.',
  '作物（取自本地标注库）': 'Crop (from the local library)',
  '标注库里还没有作物': 'The annotation library has no crops yet',
  '物种（写入 SeedShelf）': 'Species (written to SeedShelf)',
  '扫描可上传': 'Scan uploadable',
  '开始上传': 'Start upload',
  '上传中…': 'Uploading…',
  '阶段：{phase} · {done}/{total}': 'Phase: {phase} · {done}/{total}',
  '共 {total} 张': '{total} images in total',
  '可上传 {ready}': '{ready} uploadable',
  '跳过 {skipped}': '{skipped} skipped',
  '{n} 个多边形': '{n} polygons',
  '只显示前 200 组，实际会全部上传。': 'Only the first 200 groups are listed; all of them will be uploaded.',
  '上传完成：{ready} 组入库，{failed} 组失败': 'Upload finished: {ready} groups stored, {failed} failed',
  '入库 {ready}': '{ready} stored',
  '失败 {failed}': '{failed} failed',
  '物种': 'Species',
  '共 {total} 组 · 第 {page} 页': '{total} groups · page {page}',
  '{n} 个轮廓': '{n} contours',
  '详情': 'Details',
  '上一页': 'Previous',
  '下一页': 'Next',
  '轮廓数': 'Contours',
  '版本': 'Version',
  '入库时间': 'Stored at',
  // App.vue 模板里原先硬编码的中文（英文界面下会露出一整段中文）
  'GL 缺失通常表示沿用母模型；未评测不等于 0。遗忘正值表示下降，负值表示相对先前最高分上升。mixed-val 与 TEST 不可直接比较。':
    'A missing GL usually means the parent model is carried over; “not evaluated” does not mean 0. Positive forgetting means a drop, negative means it rose above the previous best. mixed-val and TEST are not directly comparable.',
  '未核实，见训练页': 'not verified — see the training page',
  '历史协议，不进入公平主表': 'Legacy protocol, excluded from the fair comparison table',
  '开发集候选，尚非最终部署方案': 'Dev-set candidate, not the final deployment plan yet',
  '已归档实验方案': 'Archived experiment plan',
  '归档结果不代表实时推理。当前目录中无同一运行的逐阶段 TEST 时仅展示逐阶段 val；TEST 单 seed 记录独立标注，不跨协议拼接。':
    'Archived results are not live inference. When the current folder has no per-stage TEST for the same run, only per-stage val is shown; single-seed TEST records are labelled separately and never stitched across protocols.',
  'F2c 与 HG 基线共用同一权重，提升来自冻结候选上的 mask 解码和融合实验。其超参数在 mixed-val 99 上选定，尚需独立确认集及完整部署链验证。':
    'F2c shares its weights with the HG baseline — the gain comes from mask decoding and fusion experiments on frozen candidates. Its hyperparameters were chosen on mixed-val 99 and still need an independent confirmation set plus full deployment-chain validation.',
  '此页面呈现已有实验记录。没有对应模型的结果图时，预览页会明确标注未预览。':
    'This page presents existing experiment records. When there is no result figure for a model, the preview page explicitly marks it as not previewed.',
  '方案详情': 'Plan details',
  '实验记录': 'Experiment record',
  '结果来源': 'Result source',
  '权重来源': 'Weight source',
  '数据与口径': 'Data & protocol',
  '模型角色': 'Model role',
  '架构': 'Architecture',
  '可逆编码 · EXP1|系列|算法|NC|R|作物': 'Reversible code · EXP1|series|algo|NC|R|crop',
  '零新增权重；复用 HG：{checkpoint}。结果仅来自 mixed-val 99 开发对照，未独立确认。':
    'No new weights; reuses HG: {checkpoint}. Results come only from the mixed-val 99 dev comparison and are not independently confirmed.',
  '资料核实': 'Record audit',
  '{covered}/{expected} 个阶段有 checkpoint 文件': '{covered}/{expected} stages have checkpoint files',
  '正在读取审计结果': 'Reading audit results',
  '本地只读审计尚未返回。': 'The local read-only audit has not returned yet.',
  'seed {seed} · 无训练报告': 'seed {seed} · no training report',
  '未找到对应训练报告': 'No matching training report',
  '仅文件存在': 'file only',
  '状态未记录': 'status not recorded',
  '返回码 {code}': 'return code {code}',
  '未找到权重': 'weights not found',
  '未覆盖：{list}': 'Not covered: {list}',
  '未评测': 'Not evaluated',
  '逐阶段 mAP50–95': 'Per-stage mAP50–95',
  '3 seed 均值优先': '3-seed mean preferred',
  '单 seed · 无三 seed': 'single seed · no 3-seed run',
  'seed / 汇总': 'seed / summary',
  '已见类平均 forgetting': 'Mean forgetting (seen classes)',
  '3 seed 均值': '3-seed mean',

  // ── 运行提示 / 系统消息 ──
  '读取模型资料失败：{error}': 'Failed to load model records: {error}',
  '读取数据集失败：{error}': 'Failed to load datasets: {error}',
  'checkpoint 清单接口不可用': 'checkpoint list API unavailable',
  '数据集目录不可用': 'dataset directory unavailable',
  '已恢复此方案的默认配置草稿。': 'Restored the default config draft for this plan.',
  '配置草稿已导出；未启动训练。': 'Config draft exported; training was not started.',
  '读取 checkpoint 中…': 'Loading checkpoints…',
  '实际 checkpoint': 'actual checkpoint',
  '读取中': 'Loading',

  // ── 模型库名称 / 论文位置（由 tName 逐段查表，见文件末尾） ──
  // 复合串是 paperModels.js 在服务端拼出来的（组别 · 阶段 · 档位），组合数量远多于界面文案，
  // 逐条登记不现实，所以这里只登记「段」，由 tName 按分隔符拆开逐段替换。
  // 整串必须命中本表的放这一组，避免被分隔符拆坏。
  '辅助权重（SAM / CNN）': 'Auxiliary weights (SAM / CNN)',
  'EverSeedNet 分类对照': 'EverSeedNet Classification Baseline',
  'A4 选图结构 CNN': 'A4 class-selection CNN',
  '表型源模型 · HG-e34': 'Phenotyping source model · HG-e34',
  'MobileSAM · 固定后端': 'MobileSAM · Fixed backend',
  // 组别
  'MCL 完整系统': 'MCL Full System',
  '选图+Balance+SeedSAM': 'Selection + Balance + SeedSAM',
  '选图+Balance/IRPD': 'Selection + Balance/IRPD',
  '仅选图回放': 'Selection replay only',
  '共同起点': 'Common starting point',
  '独立单类': 'Independent single-class',
  'GL 五档续接': 'GL five-tier',
  '五档续接': 'Five-tier continuation',
  '表型': 'Phenotyping',
  'GWAS 源模型': 'GWAS source model',
  '论文权重': 'Thesis checkpoints',
  // 档位 / 状态
  '历史增量续接': 'Incremental continuation',
  'COCO 离线': 'COCO offline',
  '固定后端': 'Fixed backend',
  '固定 e30': 'fixed e30',
  '文件存在': 'File present',
  '缺失': 'Missing',
  '阶段未记录': 'stage not recorded',
  // 论文位置
  '4.4 主结果': '4.4 main result',
  '4.4 阶段起点': '4.4 stage start',
  '图4-8': 'Fig. 4-8',
  '图4-8h/i': 'Fig. 4-8h/i',
  '图4-11': 'Fig. 4-11',
  '附录F': 'App. F',
  '附录I': 'App. I',
  // 权重口径说明
  '指标取自该阶段 completed.json 的部署口径（含 SeedSAM 的输出）；仅核对文件存在，未加载权重复算':
    'Metrics come from that stage\u2019s completed.json deployment protocol (SeedSAM output included); only file existence is verified, weights are not reloaded to recompute',
  '仅核对文件存在，未加载权重复算': 'Only file existence is verified; weights are not reloaded to recompute',
  '选图 + Balance/IRPD + SeedSAM + MCL': 'Selection + Balance/IRPD + SeedSAM + MCL',
  '不含 MCL': 'without MCL',
  '不含 SeedSAM 与 MCL': 'without SeedSAM and MCL',
  '只有选图回放，λ=0': 'Selection replay only, λ=0',
  '四臂共用的 Bitter Gourd 起点': 'Shared Bitter Gourd starting point for all four arms',
  '十九个各自独立的 nc=1 模型，不是联合十九类模型': 'nineteen independent nc=1 models, not one joint nineteen-class model',
  'SeedSAM 的框提示分割后端；固定公共权重，没有单独训练的 SeedSAM.pt':
    'Box-prompt segmentation backend for SeedSAM; a fixed public checkpoint, there is no separately trained SeedSAM.pt',
  '选图辅助网络（实例数/面积/小目标），不是分割主模型':
    'Helper network for class selection (instance count / area / small objects), not the main segmentation model',
  '分类 Top-1 口径，不是 mask AP；不能与分割指标横比':
    'Top-1 classification protocol, not mask AP; not comparable with segmentation metrics',
  'COCO 初始化后离线监督训练的原生参照': 'Native reference trained offline-supervised after COCO initialisation',
  '从 HG-e40 父模型续接的增量扩类': 'Incremental class expansion continued from the HG-e40 parent model',
  '固定 e40；与当前十九类 A4-e30 不是同一个模型，不能互相替代':
    'Fixed e40; it is not the same model as the current nineteen-class A4-e30 and the two are not interchangeable',
  '早期四类口径；仅核对文件存在': 'Early four-class protocol; only file existence is verified',

  // ── 模型工作台 · 训练模块（与模型库同页，切英文时要一起通顺） ──
  '选择数据集': 'Dataset',
  '请选择数据集': 'Select a dataset',
  // 开了算法模块时，数据集下拉仍可选：空值表示用默认图池（clean_source）
  '不选：用默认图池（clean_source）': 'Leave empty to use the default image pool (clean_source)',
  // 数据集没有 dataset.json 的 names 时，不编类数，界面直说未声明
  '未声明': 'not declared',
  'data/dataset/ · 只列 train 与 val 都非空的集': 'data/dataset/ · only sets with both train and val non-empty',
  '第一个是基准阶段，后面的阶段按顺序继续训练': 'The first one is the base stage; later stages continue training in order',
  '先选数据集，再从它的作物里排顺序。': 'Pick a dataset first, then order its crops.',
  '算法组合': 'Algorithm combination',
  '训练参数': 'Training parameters',
  'P4 前景相关性 + 结构距离 + 多样性排序挑旧图': 'P4 ranks old images by foreground relevance + structural distance + diversity',
  '受限掩膜精修（F3d）；开启后评价与反馈口径切到 f3d_final': 'Restricted mask refinement (F3d); enabling it switches evaluation and feedback to f3d_final',
  '生成训练配置': 'Generate training config',
  '开始训练': 'Start training',
  // ── 训练页 · 测试区块（只读 test 划分）──
  '测试': 'Test',
  '只读 test 划分': 'Read-only test split',
  '缺少评估脚本': 'evaluation script missing',
  '缺少 Python': 'Python missing',
  '评估脚本不存在，无法运行': 'The evaluation script does not exist, so it cannot run',
  '被测模型': 'Model under test',
  '未选择': 'not selected',
  '第 {n} 轮': 'epoch {n}',
  '测试集': 'Test set',
  '没有可用的测试集': 'No usable test set',
  '输入尺寸': 'Input size',
  '批大小': 'Batch size',
  '设备': 'Device',
  '留空自动': 'blank = auto',
  '该测试集实际包含': 'This test set actually contains',
  '张图': 'images',
  '个类': 'classes',
  '{n} 张缺标签': '{n} without labels',
  '生成测试配置': 'Generate test config',
  '交给 Harness 执行测试': 'Hand off to Harness',
  '开始测试': 'Start test',
  '测试中': 'Testing',
  '配置核对通过': 'Configuration checks out',
  '存在阻断项，暂不能测试': 'There are blockers, so the test cannot run yet',
  '核对失败：{error}': 'Check failed: {error}',
  '读取测试服务失败：{error}': 'Cannot read the test service: {error}',
  '启动测试失败：{error}': 'Failed to start the test: {error}',
  '测试已启动（只读 test 划分）': 'Test started (read-only test split)',
  '当前配置无法开始测试': 'This configuration cannot start a test',
  '权重': 'Weights',
  'Mask mAP50': 'Mask mAP50',
  'Mask mAP50-95': 'Mask mAP50-95',
  '测试图数': 'Test images',
  '参与平均的类': 'Classes averaged',
  '{n} 个实例': '{n} instances',
  'mAP50-95 {value}': 'mAP50-95 {value}',
  '测试输出：{path}': 'Test output: {path}',
  // 训练页两个按钮「不可点」的原因：只作为 title（悬停提示），界面上不再常驻
  '正在读取，稍候…': 'Loading — one moment…',
  '先在下面排出至少一个训练阶段': 'Add at least one training stage below first',
  '先在上方选数据集，并排出至少一个训练阶段': 'Pick a dataset above and add at least one training stage first',
  '先生成训练配置': 'Generate the training config first',
  '先解决上面的阻塞项': 'Resolve the blockers above first',
  '先在左侧模型库里选一个权重': 'Pick a checkpoint in the model library on the left first',
  '训练正在运行': 'Training is running',
}

export function translate(key, params) {
  const text = locale.value === 'en' ? en[key] ?? key : key
  if (!params) return text
  // 插值里的 error / message 通常是**后端抛回来的中文细节**
  // （「创建失败：{error}」→「Creation failed: 重复图片：…」）。
  // 在这里统一过一遍服务端文案翻译，19 处调用点就不用各自处理了。
  // 客户端自己拼的字符串大多命中不了翻译表，会原样返回，不会被改坏。
  return text.replace(/\{(\w+)\}/g, (match, name) => {
    const value = params[name] ?? match
    if (name !== 'error' && name !== 'message') return value
    return translateServerMessage(typeof value === 'string' ? value : String(value), locale.value)
  })
}

// 模板里统一用 t(...)；它读取 locale.value，所以在 render 中调用会自动建立依赖，
// 切换语言时整个组件树会重新渲染。
export function t(key, params) {
  return translate(key, params)
}

// 给极少数需要「中文原文不在字典里也能查」的地方用（例如后端返回的中文枚举）。
export function hasTranslation(key) {
  return Object.prototype.hasOwnProperty.call(en, key)
}

// ── 模型库名称 / 论文位置：分段翻译 ──────────────────────────────────────
// paperModels.js 在服务端把名称拼成「A4 · MCL 完整系统 · Bottle Gourd」
// 「GL · 8 张 · 历史增量续接」这类复合串，组合数量远多于界面文案，逐条登记不现实。
// 这里的做法是：
//   1. 整串先查一次字典（「辅助权重（SAM / CNN）」这种带括号的先整串命中，避免被拆坏）；
//   2. 再按 ' · ' / ' / ' 拆段，逐段查字典；查不到就原样保留
//      —— Bottle Gourd、A4_FULL、GL 这些本来就该原样显示；
//   3. 剩下两种「带数字」的段落用模式兜底（GL 档位的「8 张」、completion 的「固定 e30」）。
// 分隔符原样保留，所以不会把「4.2.1 / 4.4.1 / 附录I」里的斜杠改成间隔号。
const NAME_SEPARATOR = /(\s*·\s*|\s+\/\s+)/
const NAME_PATTERNS = [
  [/^(\d+)\s*张$/, (match) => `${match[1]} images`],
  [/^固定 e(\S+)$/, (match) => `fixed e${match[1]}`],
  [/^(\d+) 图开发验证$/, (match) => `${match[1]} development validation images`],
  [/^第 (\d+) 阶段$/, (match) => `stage ${match[1]}`],
  [/^阶段 (\S+)$/, (match) => `stage ${match[1]}`],
  [/^(\d+)\s*张 GL 训练图$/, (match) => `${match[1]} GL training images`],
  // 模型库的终点条目：「19 类全量」
  [/^(\d+)\s*类全量$/, (match) => `all ${match[1]} classes`],
]

function translateSegment(segment) {
  if (hasTranslation(segment)) return en[segment]
  for (const [pattern, format] of NAME_PATTERNS) {
    const match = pattern.exec(segment)
    if (match) return format(match)
  }
  return segment
}

// 传 undefined / null / 空串时原样返回，模板里可以直接写 tName(model.thesis)。
export function tName(value) {
  if (typeof value !== 'string' || !value) return value
  if (locale.value !== 'en') return value
  if (hasTranslation(value)) return en[value]
  return value
    .split(NAME_SEPARATOR)
    .map((part) => (NAME_SEPARATOR.test(part) ? part : translateSegment(part)))
    .join('')
}
