# 打包脚本：产出自包含应用 zip（方案 A）。目标电脑仍需配置 Python 环境。
#
# 和上一版的区别（上一版打出来的包只有 18 MB，收件人拿到会发现数据、权重、
# GWAS 二进制、技能说明全都不在）：
#
#   ① 白名单加上 `workspace/` 与 `bin/` —— 数据、论文权重、plink/gemma 都在这两个目录里。
#   ② 白名单加上 `harness/` —— 右侧助手的 5 个技能说明，缺了技能菜单是空的。
#   ③ 随包生成 `config.json`（dataRoot = workspace），收件人不用再手填数据目录。
#   ④ 用系统自带 `tar.exe` 而不是 `Compress-Archive`：后者处理约 4.7 万条目 / 13 GB
#      要先在内存里建索引，实测极慢且容易中途失败；bsdtar 是流式的。
#   ⑤ 不做「先复制到暂存目录再压缩」—— 直接从项目根 tar 指定路径，省掉一次完整的工作区复制。
#   ⑥ 结束后自检包内容（见第 5 段）；失败时只清理本次输出文件。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File tools/package.ps1
#   powershell -ExecutionPolicy Bypass -File tools/package.ps1 -WithModules   # 连 node_modules 一起（离线分发）
param(
    [switch]$WithModules,
    [string]$OutDir = "$PSScriptRoot\..\release"
)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot

# 用 node 读版本号：PowerShell 5.1 读无 BOM 的 UTF-8 会把中文 description 解码坏。
Push-Location $project
$version = (node -p "JSON.parse(require('fs').readFileSync('package.json','utf8')).version").Trim()
Pop-Location
if (-not $version) { throw '无法从 package.json 读取版本号' }

$stageName = "seed-vision-lab-$version"
$stamp = (Get-Date).ToString('yyyyMMdd')
if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }
$zip = Join-Path $OutDir "$stageName-$stamp.zip"
if (Test-Path $zip) { throw "输出文件已存在，不会覆盖旧包：$zip。请指定新的 -OutDir。" }

Write-Host ''
Write-Host "种子视觉实验室 · 打包 v$version（自包含）" -ForegroundColor Cyan
Write-Host "项目目录: $project"
Write-Host "输出文件: $zip"
Write-Host ''

# ── 1. 前置检查：这些缺了，打出来的包就是残的 ──────────────────────
$must = [ordered]@{
    'dist\index.html'                = '前端构建产物（先跑 npm run build）'
    'workspace\data\datasets'        = '数据集（制作数据集页 + 训练作物池）'
    'workspace\data\labeled_dataset' = '标定样本（标定页 + 建集默认源）'
    'workspace\data\model\library'   = '模型库（模型工作台侧栏）'
    'workspace\data\GWAS'            = 'GWAS 输入与历史批次'
    'bin\plink.exe'                  = 'GWAS 的 PLINK'
    'bin\gemma.exe'                  = 'GWAS 的 GEMMA'
    # GEMMA 是 MinGW 构建，缺这些 DLL 时进程根本不会启动（退出码 0xC0000135），
    # 表现是「VCF 转 PLINK 成功、算亲缘矩阵秒失败」，很容易被误读成算法错。
    'bin\libgsl-19.dll'              = 'GEMMA 运行库（GSL）'
    'bin\libopenblas.dll'            = 'GEMMA 运行库（OpenBLAS）'
    'bin\libgcc_s_seh-1.dll'         = 'GEMMA 运行库（MinGW gcc）'
    'bin\libstdc++-6.dll'            = 'GEMMA 运行库（libstdc++）'
    'bin\zlib1.dll'                  = 'GEMMA 运行库（zlib）'
    'harness\skills'                 = '助手的 5 个技能说明'
}
$missing = @()
foreach ($key in $must.Keys) {
    if (-not (Test-Path (Join-Path $project $key))) { $missing += "  $key  —— 缺 $($must[$key])" }
}
if ($missing.Count -gt 0) {
    Write-Host '打包中止，缺少以下必需项：' -ForegroundColor Red
    $missing | ForEach-Object { Write-Host $_ -ForegroundColor Red }
    Write-Host ''
    Write-Host '数据与二进制请先运行：node tools/make-standalone.mjs --apply' -ForegroundColor Yellow
    exit 1
}

if (-not (Test-Path (Join-Path $project 'dist\index.html'))) {
    Write-Host '正在构建前端...' -ForegroundColor Yellow
    Push-Location $project; & npm run build; Pop-Location
    if ($LASTEXITCODE -ne 0) { throw '构建失败' }
}

# ── 1b. GEMMA 可加载性：文件在 != 能跑 ─────────────────────────
# 实测过：bin\gemma.exe 在、但缺 libgsl-19/libopenblas 时，进程退出码是
# 3221225781 = 0xC0000135 = STATUS_DLL_NOT_FOUND。打包前必须真启动一次，
# 否则会在收件人机器上表现为「GWAS 跑到 30% 就失败」。
$gemmaProbe = Start-Process -FilePath (Join-Path $project 'bin\gemma.exe') -ArgumentList '-h' `
    -NoNewWindow -Wait -PassThru -RedirectStandardOutput ([System.IO.Path]::GetTempFileName())
if ($gemmaProbe.ExitCode -eq -1073741515 -or $gemmaProbe.ExitCode -eq 3221225781) {
    Write-Host ''
    Write-Host 'gemma.exe 无法加载（缺运行期 DLL，0xC0000135）。' -ForegroundColor Red
    Write-Host '请把 libgsl-19 / libopenblas / libgcc_s_seh-1 / libstdc++-6 / zlib1.dll 放到 bin\ 下。' -ForegroundColor Red
    Write-Host '否则 GWAS 会「VCF 转 PLINK 成功、算亲缘矩阵秒失败」。' -ForegroundColor Red
    exit 1
}
Write-Host "gemma.exe 可加载（退出码 $($gemmaProbe.ExitCode)）" -ForegroundColor Green

# ── 2. 组装 tar 的参数：**逐项列名**，不在列表里的一律不进包 ────────
# 这样 config.json（本机密钥）、output/（1.3 GB QA 截图）、backup/、release/、
# .oil-ui/、node_modules/、__pycache__/、seed-tools.registry.local.json
# 都不需要单独写排除规则 —— 它们本来就不在名单上。
$entries = New-Object System.Collections.Generic.List[string]

# 目录（workspace 与 bin 包含随包数据、模型和 GWAS 工具）
foreach ($dir in @('dist', 'public', 'src', 'seed_tools', 'harness', 'tools', 'workspace', 'bin')) {
    if (Test-Path (Join-Path $project $dir)) { $entries.Add($dir) }
}
# 根目录文件
foreach ($file in @(
        'index.html', 'vite.config.js', 'package.json', 'package-lock.json',
        'requirements.txt', 'environment-standalone.yml', 'STANDALONE.md', '启动.cmd'
    )) {
    if (Test-Path (Join-Path $project $file)) { $entries.Add($file) }
}
# 服务端 JS（根目录一层，排除测试）
$serverModules = Get-ChildItem $project -Filter '*.js' -File | Where-Object { $_.Name -notmatch '\.test\.js$' }
foreach ($file in $serverModules) { $entries.Add($file.Name) }
# 根目录 Python：训练 / 预测 / 评估 / 测量 / GWAS 曼哈顿图全靠它们，
# 漏了它们界面能开但所有任务都跑不起来（报「找不到脚本」）。
$pythonScripts = Get-ChildItem $project -Filter '*.py' -File
foreach ($file in $pythonScripts) { $entries.Add($file.Name) }
# 文档：README 讲架构，安装说明讲环境，交付说明是收件人第一份要看的
foreach ($doc in @('README.md', '安装说明.md', '交付说明.md', 'HARNESS_SETUP.md', 'SEEDSHELF_SETUP.md')) {
    if (Test-Path (Join-Path $project $doc)) { $entries.Add($doc) }
}
# config.example.json：**必须进包**。安装说明第 74 行明确要求
# 「从 config.example.json 生成 config.json」，包里有 config.json 但没有模板，
# 用户按文档操作会找不到文件。它本身不含任何密钥（apiKey 是空串占位）。
if (Test-Path (Join-Path $project 'config.example.json')) { $entries.Add('config.example.json') }
if ($WithModules -and (Test-Path (Join-Path $project 'node_modules'))) { $entries.Add('node_modules') }

# ── 3. 随包 config.json：dataRoot 指向包内的 workspace ─────────────
# 内容是**新生成**的，不是复制本机那份 —— 本机那份含 API Key，绝不能被带出去。
#
# 为什么要把本机的挪走：tar 不能改名，包里的文件必须就叫 `config.json`。
# 所以先把开发者自己的 config.json 改名备份（`.config.json.dev-backup`，
# 点开头且不在白名单里，不会进包），写完新的再还原。
$configPath = Join-Path $project 'config.json'
$configBackup = Join-Path $project '.config.json.dev-backup'
$hadOwnConfig = Test-Path $configPath
# 每份包一个独有的安装标识。
#
# 解决的是「同源继承」：分发包与开发机都是 `127.0.0.1:5178`，浏览器存储按源隔离，
# 于是同一个人在同一台机器、同一个浏览器打开新包时，会把上一份包（或开发时的自己）
# 留下的东西原样接管 —— 助手面板的全部对话、勾过「记住」的 API Key、
# 甚至权限模式 `danger-full-access`。
#
# 前端 src/installGate.js 拿这个值跟 localStorage 里记的比：不一致就清空并记下新的。
# 于是「收到新包」= 干净起步，「同一个包再打开」= 自己产生的记录照常保留。
# 必须是**每次打包新生成**的 GUID；写成固定字符串就失去意义。
$installId = [guid]::NewGuid().ToString()
$configJson = @'
{
  "_note": "由 tools/package.ps1 生成。dataRoot 指向包内的 workspace/，整个文件夹可以整体搬走。",
  "dataRoot": "workspace",
  "python": "",
  "_pythonNote": "留空 = 自动探测（依次找本机 conda 的 envs/yolo、各 conda 基础环境、PATH 上的 python）。探测不到时 /api/environment 会标红并说明。要固定某个解释器就填这台机器上真实存在的路径 —— 不要写打包这台机器的路径，换机器必然指不到。",
  "port": 5178,
  "host": "127.0.0.1",
  "_installIdNote": "本包的安装标识（每次打包重新生成）。前端首启时与浏览器里记下的比对，不一致就清空上一位使用者留下的对话、API Key 与权限模式，避免同源继承。不要手工改成固定值。",
  "installId": "__INSTALL_ID__",
  "harness": {
    "provider": "deepseek-official",
    "model": "deepseek-flash",
    "reasoningEffort": "high",
    "_apiKeyNote": "必填：请填收件人自己的 DeepSeek API Key（或在面板齿轮里临时填）。随包不代收任何人的 Key，也没有默认账号可用——没填时助手面板会如实提示需要 Key。",
    "apiKey": ""
  },
  "seedshelf": {
    "origin": "https://seedrbs.smarttwig.cn"
  }
}
'@
# 占位符替换成真正的 GUID（这里字符串里只有 ASCII，不涉及中文编码）
$configJson = $configJson.Replace('__INSTALL_ID__', $installId)

Write-Host ''
Write-Host "打包内容：$(($entries | Where-Object { $_ -ne 'node_modules' }).Count) 项" -ForegroundColor Cyan
Write-Host "  + 根目录服务端模块 $($serverModules.Count) 个、Python 脚本 $($pythonScripts.Count) 个"
Write-Host '  + workspace/（数据 + 论文权重）与 bin/（plink、gemma）'
Write-Host '  + config.json（dataRoot = workspace，新生成）'
Write-Host ''
Write-Host '正在压缩（当前完整包约 13 GB；时间取决于磁盘和 CPU）...' -ForegroundColor Yellow

# ── 4. 压缩：直接 tar 项目根下的指定路径，不做暂存复制 ──────────────
# `-a` 按扩展名选格式（.zip）。bsdtar 流式写入，不需要先把 2.2 万文件建成索引。
try {
    if ($hadOwnConfig) { Move-Item $configPath $configBackup -Force }
    # UTF8 无 BOM：本项目用 JSON.parse 读，带 BOM 会直接抛错
    [System.IO.File]::WriteAllText($configPath, $configJson, (New-Object System.Text.UTF8Encoding($false)))
    $all = $entries.ToArray() + @('config.json')

    # tar 会递归整个目录，所以目录里面混着的东西还要靠 --exclude 挡掉：
    #   *__pycache__*  seed_tools 里的 Python 字节码缓存
    #   *.test.js      测试文件（src/ 下有一批前端测试，收件人不需要）
    # 这两个模式实测有效（`*.test.js` 不会误伤 GlTestWorkbench.vue 这类正常文件）。
    $excludes = @('--exclude=*__pycache__*', '--exclude=*.pyc', '--exclude=*.test.js')
    # GWAS 运行的中间产物：geno.bed / geno.bim 是 PLINK 从 VCF 转出来的二进制，
    # 一次运行就 700+ MB（实测 383.7 + 360.7 MB），而且**每次 run 都会重新生成**。
    # 把它们打进包只会让包大一圈，收件人拿到也用不上。
    # 保留同目录下的 *.assoc.txt / *.png / manifest.json —— 那些是结果，有查看价值。
    $excludes += '--exclude=*/GWAS/runs/*/geno.bed'
    $excludes += '--exclude=*/GWAS/runs/*/geno.bim'
    $excludes += '--exclude=*/GWAS/runs/*/geno.fam'
    $excludes += '--exclude=*/GWAS/runs/*/geno.nosex'

    # ── 本地训练产物：不是产品内容，不进发布包 ─────────────────
    #
    # 2026-11-18 那次打的包是 6.1 GB，因为当时这两个目录几乎还是空的。
    # 之后它们涨到 76 GB（training_runs 41.2 + run11/run101-107 34.5），
    # 原样打包会让包体从 6 GB 变成 96 GB —— 既压不出来，收件人也用不上：
    # 这些是**本机跑出来的过程证据**，不是「解压即用」需要的东西。
    $excludes += '--exclude=*/data/training_runs'
    $excludes += '--exclude=*/model/process/run11'
    $excludes += '--exclude=*/model/process/run101'
    $excludes += '--exclude=*/model/process/run102'
    $excludes += '--exclude=*/model/process/run103'
    $excludes += '--exclude=*/model/process/run104'
    $excludes += '--exclude=*/model/process/run105'
    $excludes += '--exclude=*/model/process/run106'
    $excludes += '--exclude=*/model/process/run107'

    # ── .opencode：只保留代码真正引用的那几个目录 ──────────────
    #
    # 依据 `paperModels.js` 的常量（改这里要同步核一遍它）：
    #   abl19-e30-order15-20261107  A1—A4 + BASE 的十九类权重（论文权威 run）
    #   abl19-e30-20261107          A0_SINGLE 的 19 个 nc=1 参考
    #   artifacts                    GL 五档与表型源权重
    #   seedstudio-original-cls-20261108  EverSeedNet 对照
    #   hb19-last4-floor70-exec-20261110  历史回放对照
    # 其余是历史实验的完整过程目录，加起来约 6.8 GB。
    $excludes += '--exclude=*/.opencode/inc29-a4v31-721-20261115'
    $excludes += '--exclude=*/.opencode/hb19-relabel-3seed-20261109'
    $excludes += '--exclude=*/.opencode/seed8-three-crops-20261122'
    $excludes += '--exclude=*/.opencode/seedruler-yolosam8-s281-20261124'
    $excludes += '--exclude=*/.opencode/hb19-mclv3-gl-s281-20261111'
    $excludes += '--exclude=*/.opencode/ss-a0-3seed-20261108'
    $excludes += '--exclude=*/.opencode/backups'
    $excludes += '--exclude=*/.opencode/icarlseg-herd-s281-20261113'
    $excludes += '--exclude=*/.opencode/replay3-ph3-s281-20261124'
    $excludes += '--exclude=*/.opencode/mib19-s281-independent-20261117'
    $excludes += '--exclude=*/.opencode/plop19-s281-independent-20261117'
    $excludes += '--exclude=*/.opencode/ft-s281-20261112'
    $excludes += '--exclude=*/.opencode/icarl-s281-20261111'

    # ── 对话记录一律不进包（只留技能说明）───────────────────────
    #
    # 真正的技能是 `harness/skills/<id>/SKILL.md`（5 份，在包里）。
    # Harness 助手的**对话痕迹**是另一回事：`output/harness-traces/session-*.jsonl`
    # 记录了一次次提问/回答的完整帧，属于开发过程。
    # `output/` 本就不在打包白名单，这里是显式再挡一道 —— 将来若有人把
    # `output` 加进白名单（例如为了带 QA 截图），对话记录不会跟着漏出去。
    $excludes += '--exclude=*/output/harness-traces'
    $excludes += '--exclude=session-*.jsonl'
    $excludes += '--exclude=*/.dsh'
    $excludes += '--exclude=*/.credentials.yaml'

    # ── 基因型与关联结果：一律不进包（2026-12-08）────────────────────
    #
    # 要求：不对外披露材料与位点的对应关系。接口与代码全部保留，数据一个不留。
    #
    # 这里按**扩展名**兜底，而不是只挡 data/GWAS/VCF ——
    # 基因型文件散落到别处（临时目录、实验快照、同事拷来的一批）照样不该进包。
    # `*.gz` 不能一刀切（别的归档也用 .gz），所以只排 vcf.gz 这种明确组合。
    $excludes += '--exclude=*.vcf'
    $excludes += '--exclude=*.vcf.gz'
    $excludes += '--exclude=*.bed'
    $excludes += '--exclude=*.bim'
    $excludes += '--exclude=*.fam'
    $excludes += '--exclude=*.nosex'
    # 关联结果：曼哈顿图（含染色体位点分布）、显著位点列表、lead_snp 汇总、样本↔基因型映射
    $excludes += '--exclude=*/data/GWAS/manhattan_plot'
    $excludes += '--exclude=*/data/GWAS/manhattan_plots'
    $excludes += '--exclude=*/data/GWAS/publication_figures'
    $excludes += '--exclude=*/data/GWAS/paper-GL159-*'
    $excludes += '--exclude=*/data/GWAS/gwas_summary.json'
    $excludes += '--exclude=*/data/GWAS/texture_gwas_summary.json'
    $excludes += '--exclude=*/data/GWAS/assoc_files.zip'
    $excludes += '--exclude=*/data/GWAS/CSV/sample_mapping.csv'
    $excludes += '--exclude=*sample_mapping.csv'
    $excludes += '--exclude=*LBP_significant*'
    $excludes += '--exclude=*/GWAS/runs/*/assoc.txt'

    if (-not $WithModules) { $excludes += '--exclude=node_modules' }

    if (Test-Path $zip) { throw "输出文件已存在，不会覆盖旧包：$zip。" }
    # ── 文件名编码：必须加 `--options hdrcharset=UTF-8` ────────────────────
    #
    # 不加这个选项时，Windows 自带的 tar.exe（bsdtar/libarchive）会把文件名按
    # 本地代码页（GBK）写进 zip，并且**不设 UTF-8 通用标志位（bit 11）**。
    # 后果：`workspace/过程结果/`、`交付说明.md` 这类名字在别人的机器上解出来
    # 是 `workspace/╣²│╠╜ß╣√/`、`╜╗╕╢╦╡├≈.md`。
    # 而代码里是硬编码中文目录名的（`testEvalRunner.js` 要扫 `过程结果/CIL_20260910`），
    # 一乱码那条扫描根就静默失效 —— 用户会看到「阶段测试」一个测试集都没有。
    # 实测：加参数前 2814 个非 ASCII 条目全部无标志；加之后全部带标志且名字正确。
    & tar.exe -a -c -f $zip --options hdrcharset=UTF-8 -C $project @excludes @all
    if ($LASTEXITCODE -ne 0) { throw "压缩失败（tar 退出码 $LASTEXITCODE）" }
}
finally {
    # 无论成功失败都还原开发者自己的 config.json
    Remove-Item $configPath -Force -ErrorAction SilentlyContinue
    if ($hadOwnConfig -and (Test-Path $configBackup)) { Move-Item $configBackup $configPath -Force }
}

# ── 5. 自检：失败时只清理本次指定输出 ──────────────────────────────
Write-Host ''
Write-Host '正在自检包内容...' -ForegroundColor Cyan
$list = & tar.exe -tf $zip
if ($LASTEXITCODE -ne 0) { throw '无法读取压缩包目录' }

# tar 里的名字统一成反斜杠无关的形式后再判断
$flat = $list -replace '/', '\'
$problems = @()
$required = [ordered]@{
    'index.html'                                             = '首页'
    'dist\index.html'                                        = '构建产物'
    'workspace\data\datasets'                                = '数据集目录'
    'workspace\data\labeled_dataset'                         = '标定样本目录'
    'workspace\data\model\library'                           = '模型库目录'
    'workspace\data\model\process'                           = '过程目录'
    'workspace\data\GWAS\VCF'                                = 'GWAS 的 VCF 目录'
    'bin\plink.exe'                                          = 'PLINK'
    'bin\gemma.exe'                                          = 'GEMMA'
    'bin\libgsl-19.dll'                                      = 'GEMMA 运行库 GSL'
    'bin\libopenblas.dll'                                    = 'GEMMA 运行库 OpenBLAS'
    'bin\libgcc_s_seh-1.dll'                                 = 'GEMMA 运行库 gcc'
    'bin\libstdc++-6.dll'                                    = 'GEMMA 运行库 libstdc++'
    'bin\zlib1.dll'                                          = 'GEMMA 运行库 zlib'
    'harness\skills\seeds-model-workbench\SKILL.md'          = '技能 1/5'
    'harness\skills\seeds-annotation\SKILL.md'               = '技能 2/5'
    'harness\skills\seeds-dataset\SKILL.md'                  = '技能 3/5'
    'harness\skills\seeds-measurement\SKILL.md'              = '技能 4/5'
    'harness\skills\seeds-gwas\SKILL.md'                     = '技能 5/5'
    'requirements.txt'                                       = 'Python 依赖清单'
    'environment-standalone.yml'                             = 'Python 环境重建文件'
    'STANDALONE.md'                                          = '技术说明'
    '交付说明.md'                                              = '交付说明'
}
foreach ($key in $required.Keys) {
    # 目录项在 tar 目录里可能是 `x\y` 也可能是 `x\y\`，用前缀匹配
    $hit = $flat | Where-Object { $_ -eq $key -or $_ -like "$key\*" } | Select-Object -First 1
    if (-not $hit) { $problems += "缺少 $key（$($required[$key]))" }
}

# config.json 必须存在、必须指向包内 workspace、且不能带 API Key
$configEntry = $flat | Where-Object { $_ -eq 'config.json' } | Select-Object -First 1
if (-not $configEntry) { $problems += '缺少 config.json（收件人启动会要求手填数据目录）' }

# 绝不能进包的东西：QA 产物、旧包、备份、依赖、本机密钥清单
$forbidden = '^seed-tools\.registry\.local\.json$', '^_req2?\.json$', '^\.config\.json\.dev-backup$',
'^output\\', '^backup\\', '^release\\', '^\.oil-ui\\', '__pycache__', '\.test\.js$'
foreach ($pattern in $forbidden) {
    $hit = $flat | Where-Object { $_ -match $pattern } | Select-Object -First 1
    if ($hit) { $problems += "不该包含：$hit" }
}

# 基因型数据与关联结果**必须为零**：不对外披露材料与位点的对应关系。
# 排除规则在压缩那一段，这里是最后一道闸 —— 排除规则写错、或以后有人换打包方式，
# 都会在这里被挡住，而不是悄悄发出去。
$geneticPatterns = '\.vcf(\.gz)?$', '\.bed$', '\.bim$', '\.fam$', '\.nosex$',
'\\GWAS\\manhattan_plot', '\\GWAS\\manhattan_plots', '\\GWAS\\publication_figures',
'\\GWAS\\paper-GL159-', '\\GWAS\\gwas_summary\.json', '\\GWAS\\texture_gwas_summary\.json',
'\\GWAS\\assoc_files\.zip', 'sample_mapping\.csv', 'LBP_significant'
foreach ($pattern in $geneticPatterns) {
    $hit = $flat | Where-Object { $_ -match $pattern } | Select-Object -First 3
    if ($hit) { $problems += "包内含基因型/关联结果（不应披露）：$($hit -join '、')" }
}
if (-not $WithModules) {
    if ($flat | Where-Object { $_ -eq 'node_modules' -or $_ -like 'node_modules\*' } | Select-Object -First 1) {
        $problems += '不该包含：node_modules（未加 -WithModules）'
    }
}

# config.json 必须真的指向包内 workspace，且不能带上任何 Key。
# 只列名字看不出内容，所以单独解出来读一遍（一个 400 字节的文件，可忽略开销）。
$probe = Join-Path ([System.IO.Path]::GetTempPath()) ("pkgcfg-" + [guid]::NewGuid().ToString('N'))
if ($configEntry) {
    try {
        New-Item -ItemType Directory -Path $probe -Force | Out-Null
        & tar.exe -xf $zip -C $probe config.json
        if ($LASTEXITCODE -eq 0) {
            $text = Get-Content (Join-Path $probe 'config.json') -Raw -Encoding UTF8
            if ($text -notmatch '"dataRoot"\s*:\s*"workspace"') { $problems += 'config.json 的 dataRoot 不是 workspace' }
            if ($text -match '"apiKey"\s*:\s*"[^"]+"') { $problems += 'config.json 里带了 API Key，不能分发' }
            # 2026-12-03：随包**不能**默认走 deepseek-account（那会用打包这台机器的
            # 桌面账号免 Key 跑，等于把开发者的额度分给收件人）。必须是 deepseek-official。
            if ($text -match '"provider"\s*:\s*"deepseek-account"') { $problems += 'config.json 默认了 deepseek-account（免 Key 桌面账号），应改为 deepseek-official 让用户自填 Key' }
            # installId 必须是本次打包现生成的 GUID：前端靠它清掉上一位使用者留在
            # 浏览器里的对话与 API Key。写成固定值 / 空值 = 新包会继承旧状态。
            if ($text -notmatch '"installId"\s*:\s*"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"') {
                $problems += 'config.json 的 installId 不是 GUID（前端首启将无法隔离浏览器里的旧对话/Key）'
            }
            elseif ($text -notmatch ('"installId"\s*:\s*"' + [regex]::Escape($installId) + '"')) {
                $problems += 'config.json 的 installId 不是本次打包生成的值'
            }
            if ($text -match '"apiKey"\s*:\s*"sk-') { $problems += 'config.json 里出现了 sk- 开头的明文 Key' }
        } else { $problems += '无法从包里解出 config.json' }
    } catch { $problems += "读取 config.json 失败：$($_.Exception.Message)" }
    finally { Remove-Item $probe -Recurse -Force -ErrorAction SilentlyContinue }
}

# ── 6. 硬编码开发机路径扫描：换台机器一定指不到 ───────────────────
# 分三档报，因为这三档的后果完全不同：
#   ① 运行时代码（src/、根目录 .js/.py）—— 收件人一用就炸，**必须为 0**
#   ② 训练交付代码（workspace/final交付文件/**/*.py）—— 训练会跑，**必须为 0**
#   ③ 开发工具（tools/ 下的一次性脚本）—— 它们本来就按开发机数据根工作，
#      收件人不会执行，报出来只是提示，不算缺陷
# 每档都跳过**纯注释行**：注释里写「以前这里写死 D:/xxx」是解释历史，不是缺陷。
Write-Host ''
Write-Host '扫描包内代码里的硬编码开发机路径...' -ForegroundColor Cyan

$pathPattern = '[A-Za-z]:[\\/](deeplearning|anaconda)[\\/]'
# 判断一行是不是注释：跳过 // /* * # REM <!-- 这几种开头
function Test-CommentLine([string]$text) {
    $t = $text.Trim()
    if (-not $t) { return $true }
    return ($t -match '^(#|//|/\*|\*|REM\b|<!--)')
}
function Get-RealHits([string]$file, [string]$pattern) {
    $hits = Select-String -LiteralPath $file -Pattern $pattern -ErrorAction SilentlyContinue
    if (-not $hits) { return @() }
    return @($hits | Where-Object {
        $line = $_.Line
        # 注释行是解释历史，不是缺陷
        if (Test-CommentLine $line) { return $false }
        # 显式标了 probe-candidate 的行是「候选清单/探测兜底」：
        # 路径不存在时会被跳过并继续试下一个，不会导致换机失败，所以不算缺陷。
        # 要加这个标记，必须在代码里同时保证「不存在就跳过」的逻辑。
        if ($line -match 'probe-candidate') { return $false }
        return $true
    })
}

$codeExt = @('.py', '.js', '.mjs', '.vue', '.ps1', '.cmd', '.sh')
$runtimeHard = @()   # ① 运行时代码
$b08Hard = @()       # ② 训练交付代码
$toolHard = @()      # ③ 开发工具（仅提示）

# ① 运行时代码：src/ + 根目录的 .js/.py（打包白名单里会带出去的）
foreach ($scope in @('src')) {
    $full = Join-Path $project $scope
    if (-not (Test-Path $full)) { continue }
    Get-ChildItem $full -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { $codeExt -contains $_.Extension } |
        ForEach-Object {
            $hits = Get-RealHits $_.FullName $pathPattern
            if ($hits.Count) { $runtimeHard += "$($_.FullName.Substring($project.Length + 1)) : $($hits.Count) 处" }
        }
}
Get-ChildItem $project -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Extension -in @('.js', '.py') -and $_.Name -notmatch '\.test\.js$' } |
    ForEach-Object {
        $hits = Get-RealHits $_.FullName $pathPattern
        if ($hits.Count) { $runtimeHard += "$($_.Name) : $($hits.Count) 处" }
    }

# ② 训练交付代码（训练真正会 import 的部分）
$b08 = Join-Path $project 'workspace\final交付文件'
if (Test-Path $b08) {
    Get-ChildItem $b08 -Recurse -File -Filter '*.py' -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -notmatch '__pycache__' -and $_.FullName -notmatch '\\runs\\' } |
        ForEach-Object {
            $hits = Get-RealHits $_.FullName '[A-Za-z]:[\\/]deeplearning[\\/]'
            if ($hits.Count) { $b08Hard += "$($_.FullName.Substring($project.Length + 1)) : $($hits.Count) 处" }
        }
}

# ③ 开发工具：只做提示，不计入缺陷
foreach ($scope in @('tools', 'seed_tools', 'harness')) {
    $full = Join-Path $project $scope
    if (-not (Test-Path $full)) { continue }
    Get-ChildItem $full -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { $codeExt -contains $_.Extension -and $_.FullName -notmatch '__pycache__' } |
        ForEach-Object {
            $hits = Get-RealHits $_.FullName $pathPattern
            if ($hits.Count) { $toolHard += "$($_.FullName.Substring($project.Length + 1)) : $($hits.Count) 处" }
        }
}

if ($runtimeHard.Count -eq 0 -and $b08Hard.Count -eq 0) {
    Write-Host '  ✅ 运行时代码与训练交付代码：未发现硬编码开发机路径' -ForegroundColor Green
} else {
    if ($runtimeHard.Count) {
        Write-Host "  ❌ 运行时代码有 $($runtimeHard.Count) 个文件写死开发机路径（收件人一用就炸）：" -ForegroundColor Red
        $runtimeHard | ForEach-Object { Write-Host "     $_" -ForegroundColor Red }
    }
    if ($b08Hard.Count) {
        Write-Host "  ❌ 训练交付代码有 $($b08Hard.Count) 个文件写死开发机路径（训练会失败）：" -ForegroundColor Red
        $b08Hard | Select-Object -First 10 | ForEach-Object { Write-Host "     $_" -ForegroundColor Red }
    }
    Write-Host '  修复：node tools/rewrite-python-paths.mjs --apply' -ForegroundColor Yellow
    $problems += "运行时代码/训练代码里仍有硬编码开发机路径（$($runtimeHard.Count + $b08Hard.Count) 个文件）"
}
if ($toolHard.Count) {
    # 开发工具按开发机数据根工作，收件人不会执行；列出来只是让人知道，不阻断打包。
    Write-Host "  ℹ 开发工具里有 $($toolHard.Count) 个文件引用开发机路径（仅本机调试用，不影响收件人）：" -ForegroundColor DarkGray
    $toolHard | Select-Object -First 6 | ForEach-Object { Write-Host "     $_" -ForegroundColor DarkGray }
}

if ($problems.Count -gt 0) {
    Write-Host ''
    Write-Host '自检未通过，已删除该压缩包：' -ForegroundColor Red
    $problems | ForEach-Object { Write-Host "  $_" -ForegroundColor Red }
    Remove-Item $zip -Force -ErrorAction SilentlyContinue
    exit 1
}

$sizeMb = [math]::Round((Get-Item $zip).Length / 1MB, 1)
$fileCount = $flat.Count
Write-Host "  自检通过：$fileCount 个条目、必需项齐全、config.json 指向包内、无本机密钥与 QA 产物" -ForegroundColor Green

# 验收清单里的模型、数据集和 GWAS 输入数量要从当前工作区现算，不能照抄旧包数字。
Push-Location $project
$checkpointCount = node --input-type=module -e "import { paperModelCatalog, finalStagesOnly } from './paperModels.js'; import { libraryEntries, usableModelEntry } from './modelLibrary.js'; const root = process.cwd() + '\\workspace'; console.log([...finalStagesOnly(paperModelCatalog(root)), ...libraryEntries(root)].filter(usableModelEntry).length)" 2>$null
Pop-Location
$checkpointLabel = if ($checkpointCount) { "模型库 $($checkpointCount.Trim()) 条" } else { '模型库条数未算出（手动核对 /api/checkpoints）' }
$datasetRoot = Join-Path $project 'workspace\data\datasets'
$datasetCount = @(Get-ChildItem -LiteralPath $datasetRoot -Directory -ErrorAction SilentlyContinue).Count
$phenotypeRoot = Join-Path $project 'workspace\data\GWAS\CSV'
$phenotypeCount = @(Get-ChildItem -LiteralPath $phenotypeRoot -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -in @('.csv', '.tsv') }).Count

Write-Host ''
Write-Host "完成: $zip" -ForegroundColor Green
Write-Host "体积: $sizeMb MB"
Write-Host ''
Write-Host '下一步（验收）：' -ForegroundColor Cyan
Write-Host '  1. 把 zip 解压到一个空目录（不要解压在原项目里，否则 node_modules 会混淆）'
Write-Host '  2. 双击「启动.cmd」（首次会 npm install，约 41 个包）'
Write-Host "  3. 核对：首页可开、$checkpointLabel、5 个技能、$datasetCount 个数据集；标定数量以页面实时显示为准"
Write-Host "     GWAS：0 个 VCF、$phenotypeCount 张 CSV/TSV 表型表、0 个预置关联批次；导入数据并运行后才会有结果"
Write-Host '  4. 在目标电脑完成环境检查与所需工作台验收；这一步不等同于原论文十九类实验复跑'
if (-not $WithModules) {
    Write-Host ''
    Write-Host '提醒: 未包含 node_modules，收件人首次启动需联网执行 npm install。' -ForegroundColor Yellow
}
