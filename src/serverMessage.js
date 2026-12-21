// 后端错误文案的英文适配。
//
// 为什么需要这一层：
//   15 个服务端模块（datasetBuilder / trainingRunner / predictionRunner / gwas…）
//   一共抛 287 条中文错误。前端把 `payload.error` 直接塞进 `t('创建失败：{error}')`，
//   于是英文界面里会出现「Creation failed: 重复图片：xxx（与 yyy 内容相同）」
//   —— 前缀翻了，细节没翻（用户截图反馈的就是这一条）。
//
// 为什么不在后端改成英文：
//   · 中文是这个项目的母语，服务端日志、测试断言、命令行输出都靠它；
//   · 前端已有「中文原文即 key」的 i18n 机制，翻译放在展示侧最自然，
//     也不影响任何人去读 train.log 里的原因。
//
// 为什么不用「逐条精确字典」：
//   287 条里有一大半带插值（文件名、路径、数量）。运行时的字符串是
//   `重复图片：0011_a.jpg（与 HL/0034_b.jpg 内容相同）`，精确匹配永远命中不了。
//   所以这里用**模板 + 正则**：把中文模板里的插值位置写成 `{}`，
//   编译时变成 `(.+?)`，英文模板里用 `${1}` `$1` 引用。
//
// 匹配顺序很重要：更具体的模板要排在更宽泛的前面
// （例如「数据集已存在：{}」要早于任何以「数据集」开头的通用规则）。
// 全都匹配不上时**原样返回中文** —— 宁可露出未翻译的原文，也不要凭空捏造一句话。

// 依赖方向：i18n.js → serverMessage.js（单向）。
// 这里**不导入** i18n，语言由调用方传进来 —— 否则两边互相 import 会在
// 模块初始化阶段踩到 TDZ（locale 还没定义就被读）。

// ── 精确匹配（没有插值的整句） ──────────────────────────────────────────
const EXACT = {
  // annotationConverter
  '转换方向须为 json2txt 或 txt2json': 'The conversion direction must be json2txt or txt2json',
  '请填写要转换的文件夹': 'Enter the folder to convert',
  'JSON 缺少 imageWidth/imageHeight': 'The JSON is missing imageWidth/imageHeight',
  'JSON 没有多边形（空标注无法确定类别）': 'The JSON has no polygons (an empty annotation cannot determine the class)',
  '同目录找不到同名图片，无法确定宽高': 'No image with the same name in that folder, so the size cannot be determined',
  'TXT 为空（0 行），空标注无法还原为多边形': 'The TXT is empty (0 lines); an empty annotation cannot be restored into polygons',

  // datasetBuilder
  '源目录必须位于工作区内': 'The source folder must be inside the workspace',
  '标注 JSON 缺少 imageWidth/imageHeight/shapes': 'The annotation JSON is missing imageWidth/imageHeight/shapes',
  '标注中没有有效多边形': 'The annotation contains no valid polygon',
  'TXT 类别与作物不符': 'The TXT class does not match the crop',
  '数据集名称只能包含字母、数字、下划线或短横线，且以字母开头': 'A dataset name may contain only letters, digits, underscores or hyphens, and must start with a letter',
  '随机种子须为 0 至 4294967295 的整数': 'The random seed must be an integer from 0 to 4294967295',
  '请至少选择一个作物': 'Select at least one crop',

  // datasetSets
  '请输入工作区内相对路径': 'Enter a workspace-relative path',
  '未找到工作区内源目录': 'Source folder not found in the workspace',
  '源目录不能通过链接指向工作区以外': 'The source folder must not link outside the workspace',
  '不能从已有划分、生成集或冻结测试集再次划分': 'Cannot split an existing split, a generated set or the frozen test set again',
  '源目录已有 train/val/test 子目录，请选择未划分原始数据': 'The source folder already has train/val/test subfolders — pick unsplit raw data',
  '图片或标注目录不能指向工作区以外': 'The image or label folder must not point outside the workspace',
  '源目录没有图片': 'The source folder has no images',
  'train/val/test 比例必须为正数': 'The train/val/test ratios must be positive',
  '随机种子须为 0 到 4294967295 的整数': 'The random seed must be an integer from 0 to 4294967295',
  '样本不足以形成三个非空集合，请增加源图片': 'Not enough samples to form three non-empty splits — add more source images',
  '已有数据集的类别映射不一致': 'The existing dataset has an inconsistent class mapping',
  '新类名称无效或与已有新类/旧类冲突': 'The new class name is invalid or conflicts with an existing new/old class',

  // datasetWorkspace
  '无效数据集编号': 'Invalid dataset id',
  '数据集编号不匹配': 'Dataset id mismatch',
  '数据集类型无效': 'Invalid dataset type',
  '数据集编号已存在或无效': 'The dataset id already exists or is invalid',
  '样本数应为 1 至 2000': 'The sample count must be between 1 and 2000',
  '无效标注样本': 'Invalid annotation sample',
  '图片编码无效': 'Invalid image encoding',
  '数据集中存在重复图片': 'The dataset contains duplicate images',
  '标注必须是有效 JSON': 'The annotation must be valid JSON',
  '标注 JSON 缺少有效尺寸或 shapes': 'The annotation JSON is missing valid dimensions or shapes',
  '多边形标注无效': 'Invalid polygon annotation',
  '训练/验证模式必须同时包含 train 与 val，且不能包含 test': 'Train/val mode must include both train and val, and must not include test',
  '测试模式仅允许 test 样本': 'Test mode only allows test samples',
  '标注中没有可训练的多边形类别': 'The annotation has no trainable polygon classes',
  '训练/验证数量或随机种子无效': 'Invalid train/val counts or random seed',
  '标注库为空或类别权重无效': 'The annotation library is empty or the class weights are invalid',
  '请至少选择一个子文件夹': 'Select at least one subfolder',
  '随机种子无效': 'Invalid random seed',
  '所有选中子文件夹合计最多抽取 2000 张': 'All selected subfolders together can sample at most 2000 images',
  '请选择已完成的训练/验证数据集': 'Pick a completed train/val dataset',
  '备注最多 120 字': 'The note can be at most 120 characters',
  '无效目录': 'Invalid folder',
  '请选择工作区内目录': 'Pick a folder inside the workspace',
  '不能访问工作区外链接': 'Links outside the workspace cannot be accessed',
  '不是文件夹': 'Not a folder',
  '无效标注库样本': 'Invalid annotation-library sample',
  '上传样本数应为 1 至 2000': 'The upload sample count must be between 1 and 2000',
  '无效样本路径': 'Invalid sample path',
  '标注库中不存在该图片': 'That image is not in the annotation library',
  '不可从冻结测试集或生成集重新抽样；请选原始源目录或明确的 train/val 图片目录':
    'Cannot resample from the frozen test set or a generated set; pick the raw source folder or an explicit train/val image folder',
  '此目录没有直接可用的图片，请进入具体图片文件夹': 'This folder has no directly usable images — open a specific image folder',
  '数据集已完成，不能继续添加': 'The dataset is complete and cannot accept more samples',
  '作物名称请用英文、数字或下划线': 'Use letters, digits or underscores for the crop name',
  '当前数据集已添加此作物': 'This crop has already been added to the dataset',
  '总数至少 2 张，train/val 比例为正数，随机种子为非负整数': 'At least 2 images in total, positive train/val ratios, and a non-negative integer seed',
  '比例产生空集合，请增加总数或调整比例': 'The ratios produce an empty split — increase the total or adjust the ratios',
  '与已添加作物存在重复源图片': 'Duplicate source images with a crop that is already added',
  '至少添加一种作物后才能完成': 'Add at least one crop before finishing',
  '已经完成创建': 'Creation is already complete',
  '无效样本名称、标签或划分': 'Invalid sample name, label or split',
  '无效图片或标签': 'Invalid image or label',
  '图片格式与扩展名不符': 'The image format does not match the extension',
  '存在重复图片，不能跨集合或类别重复上传': 'Duplicate images exist — the same image cannot be uploaded across splits or crops',
  '多边形标签、类型或坐标无效': 'Invalid polygon label, type or coordinates',
  '训练集和验证集不能为空': 'The train and val splits must not be empty',

  // trainingRunner
  'MCL 开关格式无效': 'Invalid MCL switch format',
  '算法参数格式无效': 'Invalid algorithm parameter format',
  'Balance 控制器须为 effect 或 off': 'The Balance controller must be effect or off',
  '反馈面板须为 mixed 或 fixed': 'The feedback panel must be mixed or fixed',
  '初始 λ 須为 0–1000 的数值': 'The initial λ must be a number from 0 to 1000',
  '边界带宽须为 1–16 的整数像素': 'The boundary band must be an integer from 1 to 16 pixels',
  'CNN 预训练轮数须为 1–200 的整数': 'CNN pretraining epochs must be an integer from 1 to 200',
  '覆盖轮换开关格式无效': 'Invalid coverage-rotation switch format',
  '模块开关格式无效': 'Invalid module switch format',
  'Balance 强度须为 0–1 的数值': 'The Balance strength must be a number from 0 to 1',
  '训练目录不能为空': 'The training folder must not be empty',
  '训练目录必须位于工作区内': 'The training folder must be inside the workspace',
  '执行目录链只跑 A1_SELECT / A2_BALANCE / A3_F3D / A4_FULL 四臂；四个模块全关 请用 D10 链':
    'The exec-directory chain only runs the four arms A1_SELECT / A2_BALANCE / A3_F3D / A4_FULL; with all four modules off, use the D10 chain',
  '普通 YOLO 续训不支持 lambda/alpha；请在 GL 阶段训练中设置': 'Plain YOLO continuation does not support lambda/alpha — set them in a GL-stage run',
  '当前模型没有已核实的 checkpoint，不能启动续训': 'The current model has no verified checkpoint, so continuation cannot start',
  '数据集编号无效': 'Invalid dataset id',
  '请选择 GL/FQ/HL/HG 作物': 'Pick a GL/FQ/HL/HG crop',
  '测试集不能作为训练输入': 'The test split cannot be used as training input',
  '请选择已完成的训练/验证集': 'Pick a completed train/val set',
  '数据集 ID 无效': 'Invalid dataset ID',
  '请选择已完成的本地归档数据集': 'Pick a completed local-archive dataset',
  '归档数据中没有可训练的多边形类别': 'The archive has no trainable polygon classes',
  '未找到已登记的类增量数据集': 'No registered class-incremental dataset found',
  '请选择固定 NC4 训练作物': 'Pick a fixed-NC4 training crop',
  '当前模型的 checkpoint 不存在，不能启动续训': 'The current checkpoint does not exist, so continuation cannot start',
  'YOLO 训练输入缺失': 'YOLO training input is missing',
  'imgsz 必须是 32 的倍数': 'imgsz must be a multiple of 32',
  '请选择当前模型已核实的 checkpoint': 'Pick a verified checkpoint of the current model',
  'train/val 必须不同，且不能包含 test': 'train/val must differ and must not include test',
  'train/val 必须指向配对的 images/train 与 images/val 目录': 'train/val must point at a paired images/train and images/val folder',
  'train/val 目录顺序无效': 'Invalid train/val folder order',
  'train/val 必须位于同一数据集': 'train/val must live in the same dataset',
  '请选择存在的起始权重': 'Pick an existing starting checkpoint',
  '阶段设置无效': 'Invalid stage settings',
  '训练正在运行，请等待完成': 'Training is already running — wait for it to finish',
  '训练配置无效': 'Invalid training configuration',
  '训练模式无效': 'Invalid training mode',
  '请选择存在的 GL 起始权重': 'Pick an existing GL starting checkpoint',
  '权重模式无效': 'Invalid weight mode',

  // predictionRunner
  '请先完成预测': 'Run a prediction first',
  '预测结果结构无效': 'Invalid prediction result structure',
  '没有可转换的原始 TXT': 'No raw TXT available to convert',
  '清单包含无效图片名': 'The manifest contains an invalid image name',
  '原始结果已修改或归档，不能重复转换': 'The raw results were modified or archived and cannot be converted again',
  '请先查看原始结果，生成 Labelme 文件': 'Open the raw results first to generate the Labelme files',
  '测量尚未完成': 'The measurement has not finished',
  '表型 CSV 尚未生成': 'The phenotype CSV has not been generated yet',
  '测量正在运行': 'A measurement is already running',
  '请输入文件夹路径': 'Enter a folder path',
  '文件夹不存在': 'Folder not found',
  '图片不存在': 'Image not found',
  '图片路径无效': 'Invalid image path',
  '预测正在运行，请等待完成': 'A prediction is already running — wait for it to finish',
  '测量正在运行，请等待完成': 'A measurement is already running — wait for it to finish',
  '请选择当前模型的已登记权重': 'Pick a registered checkpoint of the current model',
  '请选择输出文件夹': 'Pick an output folder',
  '输入文件夹没有 JPG、PNG、WEBP 或 BMP 图片': 'The input folder has no JPG, PNG, WEBP or BMP images',
  '输入图片存在同名不同扩展名，YOLO TXT 将被覆盖': 'The input has images with the same stem but different extensions; the YOLO TXT would be overwritten',
  '输入与输出父文件夹不能相同': 'The input and output parent folders must differ',
  '图像尺寸须为 320–2048 的 32 倍数': 'The image size must be a multiple of 32 between 320 and 2048',
  '置信度和 IoU 须大于 0 且不超过 1': 'Confidence and IoU must be greater than 0 and at most 1',
  '预测 Python 解释器不存在': 'The prediction Python interpreter does not exist',

  // gwasPipeline
  'VCF 缺少 #CHROM 表头行，文件格式不正确': 'The VCF has no #CHROM header line — the file format is wrong',
  'VCF 文件里找不到 #CHROM 表头行': 'No #CHROM header line found in the VCF',
  '表型表至少需要一行表头 + 一行数据': 'The phenotype table needs at least one header row plus one data row',
  '关联结果里找不到 p 值列': 'No p-value column found in the association result',
  '请给出 assoc 结果文件路径': 'Provide the assoc result file path',
  '已有 GWAS 任务在运行，请等待完成': 'A GWAS job is already running — wait for it to finish',
  '没有选中任何有效性状': 'No valid trait selected',
  '亲缘矩阵没有生成': 'The kinship matrix was not generated',

  // labelmeLauncher
  '请输入工作区内的相对目录': 'Enter a workspace-relative folder',
  '源目录不存在或不在工作区内': 'The source folder does not exist or is outside the workspace',
  '源目录不能通过链接指向工作区外': 'The source folder must not link outside the workspace',
  '不能标注默认集、历史母集、生成集或冻结测试集。请选择未划分的原始图片目录；若需重新标注，请先准备独立副本，以免修改实验原始数据。':
    'Cannot annotate the default set, the historical parent set, a generated set or the frozen test set. Pick an unsplit raw image folder; to re-annotate, prepare a separate copy first so the original experiment data stays untouched.',
  '不能直接标注已划分目录': 'Cannot annotate an already-split folder directly',
  '图片目录不能指向工作区外或受保护数据': 'The image folder must not point outside the workspace or at protected data',
  '目录中没有可标注图片': 'The folder has no annotatable images',
  '标注目录无效': 'Invalid annotation folder',
  '未配置有效的 LabelMe Python 解释器（LABELME_PYTHON）': 'No valid LabelMe Python interpreter is configured (LABELME_PYTHON)',
  '注释': '',
  '预测 Labelme 目录不存在': 'The predicted Labelme folder does not exist',
  '请先查看原始结果，确保图片与 JSON 已生成': 'Open the raw results first to make sure the images and JSON exist',

  // lambdaPredictor
  'λ 响应数据不足 3 个点，无法拟合': 'The λ response data has fewer than 3 points, so it cannot be fitted',
  '作物特征 CSV 没有数据行': 'The crop feature CSV has no data rows',
  '作物特征 CSV 没有有效数值行': 'The crop feature CSV has no valid numeric rows',
  '无法拟合 λ 响应曲线（数据点不足或全为异常）': 'Cannot fit the λ response curve (too few points, or all of them are outliers)',

  // glMeasurement
  '请输入工作区内的相对图片目录': 'Enter a workspace-relative image folder',
  '图片目录不存在或不在工作区内': 'The image folder does not exist or is outside the workspace',
  '图片目录不能通过链接指向工作区外': 'The image folder must not link outside the workspace',
  '图片文件不能通过链接指向工作区外': 'The image file must not link outside the workspace',
  '目录中没有 JPG 或 PNG 图片': 'The folder has no JPG or PNG images',
  '无效测量编号': 'Invalid measurement id',
  '测量结果不存在': 'Measurement result not found',
  'GL 测量正在运行，请等待完成': 'GL measurement is already running — wait for it to finish',
  'GL 模型权重或测量脚本不存在': 'The GL checkpoint or the measurement script does not exist',
  '未配置有效的测量 Python 解释器（GL_MEASURE_PYTHON）': 'No valid measurement Python interpreter is configured (GL_MEASURE_PYTHON)',

  // reproRunner / testEvalRunner
  '复现配置无效': 'Invalid reproduction configuration',
  '请至少选择一个实验组': 'Select at least one experiment group',
  '重跑 epoch 必须是 1–500 的整数': 'The rerun epoch must be an integer from 1 to 500',
  '已有 test 评估在运行中，请等待完成': 'A test evaluation is already running — wait for it to finish',
  '评估配置无效': 'Invalid evaluation configuration',
  '请选择已登记的 test 数据集': 'Pick a registered test dataset',
  'imgsz 必须是 32 的倍数且在 256–1920 之间': 'imgsz must be a multiple of 32 between 256 and 1920',
  'batch 必须是 1–64 的整数': 'batch must be an integer from 1 to 64',
  '无效评估编号': 'Invalid evaluation id',
  '评估不存在': 'Evaluation not found',
  '评估尚未生成 metrics.json': 'The evaluation has not produced metrics.json yet',

  // harnessBridge
  '未找到 DeepSeek Harness 安装目录，请设置 SEEDS_HARNESS_HOME 指向安装根目录':
    'DeepSeek Harness is not installed in a known location — set SEEDS_HARNESS_HOME to its install root',
  'DSH 进程尚未启动': 'The DSH process has not started yet',
  '模型 id 不能为空且不超过 120 字符': 'The model id must not be empty and must be at most 120 characters',
  'API Key 无效': 'Invalid API key',
  '请求体过大': 'Request body is too large',
  '无效的 session 标识': 'Invalid session identifier',
  '消息不能为空': 'The message must not be empty',

  // vite.config
  '请求过大': 'Request is too large',
  '缺少实验组标识': 'Missing experiment group id',
  '目录必须在工作区内': 'The folder must be inside the workspace',
  '只能浏览 gwas/ 或工作区目录': 'Only gwas/ or the workspace folder can be browsed',
  '数据集名称不合法': 'Invalid dataset name',
  '不匹配': 'does not match',
  '无效路径': 'Invalid path',
  '无效类别': 'Invalid class',
  '无效图片': 'Invalid image',
  '请求过大（本地归档上限 64 MiB）': 'Request is too large (local archive limit is 64 MiB)',
  '不存在的图片': 'Image does not exist',
}

// ── 模板匹配（含插值） ──────────────────────────────────────────────────
// 左边是中文模板，`{}` 表示插值位置；右边是英文模板，`$1` `$2` … 引用。
// 顺序 = 优先级：写得更具体的放前面。
const TEMPLATES = [
  // 数据集 / 标注（最常撞到的几条放最前）
  ['重复图片：{}（与 {} 内容相同）', 'Duplicate image: $1 (identical content to $2)'],
  ['数据集已存在：{}', 'Dataset already exists: $1'],
  ['数据集不存在：{}', 'Dataset not found: $1'],
  ['数据集名称无效：{}', 'Invalid dataset name: $1'],
  ['未知作物：{}（源目录 {} 下没有这个文件夹）', 'Unknown crop: $1 (no such folder under the source folder $2)'],
  ['未知作物：{}（源目录 {}）', 'Unknown crop: $1 (source folder $2)'],
  ['作物重复：{}', 'Duplicate crop: $1'],
  ['{}.{} 必须是非负数', '$1.$2 must be a non-negative number'],
  ['{} 抽取总数须为不小于 2 的整数', 'The total sampled for $1 must be an integer of at least 2'],
  ['{} train/val/test 比例之和必须大于 0', 'The train/val/test ratios for $1 must sum to more than 0'],
  ['{} 至少要有 train 或 val', '$1 needs at least train or val'],
  ['{} 只有 {} 张可用样本，不足以抽取 {} 张', '$1 has only $2 usable samples, not enough to sample $3'],
  ['未登记的类别：{}', 'Unregistered class: $1'],
  ['未登记类别：{}', 'Unregistered class: $1'],
  ['源目录不存在：{}', 'Source folder not found: $1'],
  ['无法解析图片尺寸：{}', 'Cannot read the image size: $1'],
  ['文件夹不存在：{}', 'Folder not found: $1'],
  ['同名标注不唯一：{}', 'Ambiguous annotation with the same name: $1'],
  ['重复图片名：{}', 'Duplicate image name: $1'],
  ['图片缺少同名标注：{}', 'Image has no annotation with the same name: $1'],
  ['无法从图片名识别 GL/FQ/HL/HG 类别：{}', 'Cannot infer a GL/FQ/HL/HG class from the image name: $1'],
  ['{} 需要 {} 张，标注库仅有 {} 张', '$1 needs $2 images but the library has only $3'],
  ['{} 的抽取总量或比例无效', 'Invalid total or ratios for $1'],
  ['{} 必须是所选根目录下的子文件夹', '$1 must be a subfolder of the selected root'],
  ['{} 需要 {} 张，当前仅有 {} 张配对图片', '$1 needs $2 images but only $3 paired images are available'],
  ['{} 的比例会产生空训练集或验证集', 'The ratios for $1 would produce an empty train or val split'],
  ['{}/{} 的 JSON 标注无效', 'Invalid JSON annotation for $1'],
  ['排除训练/验证图片后仅剩 {} 张，无法抽取 {} 张测试图片',
    'Only $1 images remain after excluding train/val, so $2 test images cannot be sampled'],
  ['标注库样本缺少配对文件：{}', 'Annotation-library sample is missing a paired file: $1'],
  ['标注库已有同名图片：{}/{}', 'The library already has an image with that name: $1/$2'],
  ['缺少标注：{}', 'Missing annotation: $1'],
  ['缺少原始标注：{}', 'Missing source annotation: $1'],
  ['所需 {} 张，源目录只有 {} 张', '$1 images needed but the source folder has only $2'],
  ['源 TXT 类别与作物不符：{}', 'The source TXT class does not match the crop: $1'],
  ['训练输入缺失：{}', 'Training input missing: $1'],

  // 训练
  ['未知的算法参数：{}', 'Unknown algorithm parameters: $1'],
  ['未知的模块开关：{}', 'Unknown module switches: $1'],
  ['{} 超出允许范围', '$1 is out of the allowed range'],
  ['seed 须为 {}', 'seed must be one of $1'],
  ['当前组合无法用执行目录链运行：{}', 'This combination cannot run on the exec-directory chain: $1'],
  ['数据集 {} 中没有 {} 的训练 YAML', 'Dataset $1 has no training YAML for $2'],
  ['D10 链的历史回放画布目录已不存在（{}）', 'The D10 chain history-replay canvas folder no longer exists ($1)'],
  ['D10 链的历史回放画布目录已不存在（{}）；请改用 B08 链（打开任一算法模块），或先恢复该目录',
    'The D10 chain history-replay canvas folder no longer exists ($1); switch to the B08 chain (enable any algorithm module) or restore that folder first'],
  ['B08 链需要 GL 阶段权重作起点；当前选中的条目不是可训练的 GL 权重。{}',
    'The B08 chain needs a GL-stage checkpoint as its starting point; the selected item is not a trainable GL checkpoint. $1'],
  ['B08 链的阶段只能取 {}', 'The B08 chain can only use stages $1'],
  ['当前模块组合无法用 D10 执行链运行：{}', 'This module combination cannot run on the D10 executor chain: $1'],
  ['当前算法组合无法用 B08 链运行：{}', 'This algorithm combination cannot run on the B08 chain: $1'],
  ['{}/{} 必须包含配对的 JPG images/labels train/val 数据', '$1/$2 must contain paired JPG images/labels train/val data'],
  ['{} 必须包含配对的 JPG images/labels train/val 数据', '$1 must contain paired JPG images/labels train/val data'],
  ['{} 阶段设置无效', 'Invalid stage settings for $1'],
  ['.imgsz 必须是 32 的倍数', 'imgsz must be a multiple of 32'],
  ['{}.imgsz 必须是 32 的倍数', 'imgsz for $1 must be a multiple of 32'],
  ['{} 权重模式无效', 'Invalid weight mode for $1'],
  ['{} {} 历史域无效', 'Invalid history domain $2 for $1'],
  ['{} 缺少历史域 {} 的 JPG PIR 配对画布；不能使用 MIXED 回退',
    '$1 is missing the JPG PIR paired canvas for history domain $2; the MIXED fallback is not allowed'],
  ['起始权重不存在或不在工作区内：{}', 'The starting checkpoint is missing or outside the workspace: $1'],
  ['起始权重不存在：{}', 'Starting checkpoint not found: $1'],
  ['{} 需提供 GL/FQ/HL 三类值', '$1 needs all three GL/FQ/HL values'],
  ['训练顺序必须是数据源里存在的作物且不重复（可选：{}）',
    'The training order must use crops that exist in the data source, without duplicates (available: $1)'],

  // 预测 / 转换
  ['缺少原始 TXT：{}', 'Missing raw TXT: $1'],
  ['原图不存在：{}', 'Original image not found: $1'],
  ['目标已存在：{}', 'Target already exists: $1'],

  // GWAS
  ['VCF 不存在：{}', 'VCF not found: $1'],
  ['表型表不存在：{}', 'Phenotype table not found: $1'],
  ['关联结果不存在：{}', 'Association result not found: $1'],
  ['assoc 文件不存在：{}', 'assoc file not found: $1'],
  ['缺少 Python 解释器：{}（可用 GWAS_PYTHON 覆盖）', 'Missing Python interpreter: $1 (can be overridden with GWAS_PYTHON)'],
  ['缺少绘图脚本：{}', 'Missing plotting script: $1'],
  ['缺少可执行文件：{}', 'Missing executable: $1'],

  // 工具进程：带 stderr 的两种写法要先于不带的那条
  ['{} 退出码 {}：{}', '$1 exited with code $2: $3'],
  ['{} 退出码 {}', '$1 exited with code $2'],
  ['LabelMe 启动后退出（{}）：{}', 'LabelMe exited right after starting (code $1): $2'],
  ['LabelMe 启动后退出（{}）', 'LabelMe exited right after starting (code $1)'],
  ['无法启动 LabelMe：{}', 'Cannot start LabelMe: $1'],
  ['打包失败（退出码 {}）{}', 'Packaging failed (exit code $1)$2'],
  ['打包失败（退出码 {}）', 'Packaging failed (exit code $1)'],

  // Harness
  ['DSH SDK {} 超时（{}ms）', 'DSH SDK $1 timed out ($2 ms)'],
  ['DSH 进程已退出（code={}）', 'The DSH process exited (code=$1)'],
  ['不支持的路由：{}', 'Unsupported route: $1'],
  ['不支持的推理强度：{}', 'Unsupported reasoning strength: $1'],

  // λ
  ['缺少 λ 响应数据：{}。请先运行 node scripts/build-lambda-response.mjs',
    'Missing λ response data: $1 — run node scripts/build-lambda-response.mjs first'],
  ['作物特征 CSV 不存在：{}', 'Crop feature CSV not found: $1'],
  ['作物特征 CSV 缺少列：{}', 'Crop feature CSV is missing columns: $1'],

  // 复现 / 评估
  ['未找到实验组：{}', 'Experiment group not found: $1'],
  ['已有复现任务在运行：{}，请等待完成', 'A reproduction job is already running: $1 — wait for it to finish'],
  ['Python 解释器不存在：{}', 'Python interpreter not found: $1'],
  ['复现脚本不存在：{}', 'Reproduction script not found: $1'],
  ['实验组不可复现：{} —— {}', 'Experiment group cannot be reproduced: $1 — $2'],
  ['实验组没有可用 checkpoint：{}', 'Experiment group has no usable checkpoint: $1'],
  ['评估脚本不存在：{}', 'Evaluation script not found: $1'],

  // 工作区浏览
  ['目录不存在：{}', 'Folder not found: $1'],
  ['不是目录：{}', 'Not a folder: $1'],
]

function escapeForRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// 把中文模板编译成「整句匹配」的正则：{} → (.+?)，其余字符全部转义。
function compile(template) {
  const pattern = escapeForRegex(template).replace(/\\\{\\\}/g, '(.+?)')
  return new RegExp(`^${pattern}$`)
}

const COMPILED = TEMPLATES.map(([zh, en]) => ({ pattern: compile(zh), en }))

/**
 * 把一条后端错误文案翻成指定语言。
 * 中文（或任何非 en）直接原样返回；英文先查精确表，再按模板匹配，
 * 都不中则原样返回中文 —— 宁可露出未翻译的原文，也不要编一句可能误导人的英文。
 */
export function translateServerMessage(text, lang = 'zh') {
  if (typeof text !== 'string' || !text) return ''
  if (lang !== 'en') return text
  if (Object.prototype.hasOwnProperty.call(EXACT, text)) return EXACT[text]
  for (const entry of COMPILED) {
    const match = entry.pattern.exec(text)
    if (!match) continue
    return entry.en.replace(/\$(\d)/g, (_, index) => match[Number(index)] ?? '')
  }
  return text
}

/** 是否有英文译文（测试与自检用）。 */
export function hasServerTranslation(text) {
  if (typeof text !== 'string' || !text) return false
  if (Object.prototype.hasOwnProperty.call(EXACT, text)) return true
  return COMPILED.some((entry) => entry.pattern.test(text))
}

export const SERVER_MESSAGE_COUNT = { exact: Object.keys(EXACT).length, templates: TEMPLATES.length }
