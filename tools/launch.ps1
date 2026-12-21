# 种子视觉实验室 · 启动器主体
#
# 由 启动.cmd 调用。Chinese text lives HERE, not in the .cmd —
# cmd.exe mangles Chinese batch files (see the comment in 启动.cmd).
#
# 职责：
#   1. 检查 Node.js
#   2. 首次运行生成 config.json 并让用户填两个路径
#   3. 缺依赖时装依赖
#   4. 缺构建产物时构建
#   5. 起服务 + 打开浏览器
param(
    [string]$Port = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Write-Step([string]$text) { Write-Host $text -ForegroundColor Cyan }
function Fail([string]$text) {
    Write-Host ''
    Write-Host "[错误] $text" -ForegroundColor Red
    Write-Host ''
    exit 1
}

Write-Host ''
Write-Host '============================================' -ForegroundColor Green
Write-Host '  种子视觉实验室 · 启动器' -ForegroundColor Green
Write-Host '============================================' -ForegroundColor Green
Write-Host ''

# ── 1. Node.js ──
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Fail @'
未找到 Node.js。

请先安装 Node.js 20 或更高版本：https://nodejs.org/
安装完成后重新双击「启动.cmd」。
'@
}
$nodeVersion = (& node -v).Trim()
Write-Step "[1/5] Node.js $nodeVersion"

# ── 2. 配置文件 ──
# 自包含包随包带一份 config.json（dataRoot = workspace），所以正常情况下这一步
# 什么都不用做。只有两种情况才打扰用户：
#   ① 数据目录指不到（dataRoot 解出来的目录不存在）；
#   ② Python 解释器不存在（训练/预测/测量/GWAS 全靠它）。
# 以前是「没有 config.json 就一定弹记事本让人改 dataRoot」—— 对自包含包是多此一举。
$configPath = Join-Path $root 'config.json'
if (-not (Test-Path $configPath)) {
    $example = Join-Path $root 'config.example.json'
    if (Test-Path $example) {
        Copy-Item $example $configPath -Force
        Write-Step '[2/5] 首次运行，已从 config.example.json 生成 config.json'
    } else {
        # 两个模板都没有：按「包内有 workspace/」还是「数据在外部」写默认值
        $bundled = Test-Path (Join-Path $root 'workspace\data')
        $template = [ordered]@{
            dataRoot = $(if ($bundled) { 'workspace' } else { '../new09080952' })
            # python 留空 = 自动探测（serverConfig.js 会依次找 conda 的 yolo 环境、
            # conda 基础环境、PATH 上的 python）。**不要**在这里写开发机路径：
            # 换台机器必然指不到，而 GWAS 出图 / 表型测量 / 训练都会因此直接失败，
            # 报错还是「缺少 Python 解释器：D:/anaconda/...」这种让人以为程序坏了的文案。
            python   = ''
            port     = 5178
            host     = '127.0.0.1'
        } | ConvertTo-Json -Depth 4
        [System.IO.File]::WriteAllText($configPath, $template, (New-Object System.Text.UTF8Encoding($false)))
        Write-Step '[2/5] 首次运行，已生成 config.json'
    }
} else {
    Write-Step '[2/5] 使用已有的 config.json'
}

# 校验两个关键路径；都能用就不打扰用户
$cfg = $null
try { $cfg = Get-Content $configPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $cfg = $null }
$dataOk = $false
$pythonOk = $false
$pythonAuto = $false
if ($cfg) {
    if ($cfg.dataRoot) {
        $dataDir = [string]$cfg.dataRoot
        if (-not [System.IO.Path]::IsPathRooted($dataDir)) { $dataDir = Join-Path $root $dataDir }
        $dataOk = Test-Path $dataDir
    }
    if ($cfg.python) { $pythonOk = Test-Path ([string]$cfg.python) }
    else { $pythonAuto = $true }
}

if (-not $cfg -or -not $dataOk -or (-not $pythonOk -and -not $pythonAuto)) {
    Write-Host ''
    if (-not $cfg) { Write-Host '  config.json 不是合法 JSON，需要修正。' -ForegroundColor Yellow }
    if ($cfg -and -not $dataOk) {
        Write-Host "  数据目录指不到：$(if ($cfg.dataRoot) { $cfg.dataRoot } else { '（config.json 里没有 dataRoot）' })" -ForegroundColor Yellow
    }
    if ($cfg -and -not $pythonOk -and -not $pythonAuto) {
        Write-Host "  Python 解释器指不到：$($cfg.python)" -ForegroundColor Yellow
        Write-Host '  （留空 python 字段则由程序自动探测；要固定就填这台机器上的 python.exe）' -ForegroundColor Gray
    }
    Write-Host ''
    Write-Host '      接下来会打开记事本，请修改下面两行再保存关闭：' -ForegroundColor Yellow
    Write-Host ''
    if (Test-Path (Join-Path $root 'workspace\data')) {
        Write-Host '        "dataRoot"   包内已带数据，保持 "workspace" 即可' -ForegroundColor White
    } else {
        Write-Host '        "dataRoot"   改成你自己的数据目录' -ForegroundColor White
    }
    Write-Host '        "python"     改成装好 ultralytics 的 python.exe' -ForegroundColor White
    Write-Host ''
    Write-Host '      不确定怎么填？先保存关闭，再看目录里的「交付说明.md」。' -ForegroundColor Gray
    Write-Host ''
    Read-Host '按回车打开记事本'
    Start-Process notepad.exe -ArgumentList "`"$configPath`"" -Wait
} else {
    if ($pythonAuto) {
        Write-Step '[2/5] 数据目录已就绪；Python 解释器留空，由程序自动探测'
    } else {
        Write-Step '[2/5] 数据目录与 Python 解释器都已就绪'
    }
}

# ── 3. 依赖 ──
if (-not (Test-Path (Join-Path $root 'node_modules\vite'))) {
    Write-Host ''
    Write-Step '[3/5] 首次运行需要安装依赖，约 3-5 分钟，请耐心等待...'
    Write-Host ''
    & npm install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { Fail '依赖安装失败。请检查网络后重试，或手动运行 npm install 查看详情。' }
} else {
    Write-Step '[3/5] 依赖已就绪'
}

# ── 4. 构建产物 ──
if (-not (Test-Path (Join-Path $root 'dist\index.html'))) {
    Write-Host ''
    Write-Step '[4/5] 正在构建前端...'
    & npm run build
    if ($LASTEXITCODE -ne 0) { Fail '构建失败。请把上面的报错发给维护者。' }
} else {
    Write-Step '[4/5] 构建产物已就绪'
}

# ── 5. 端口与服务 ──
if (-not $Port) {
    $Port = '5178'
    try {
        $cfg = Get-Content $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.port) { $Port = [string]$cfg.port }
    } catch {
        Write-Host '      配置读取失败，使用默认端口 5178' -ForegroundColor Yellow
    }
}

$host_ = '127.0.0.1'
$url = "http://${host_}:${Port}/"

Write-Step "[5/5] 启动服务：$url"
Write-Host ''
Write-Host '  关闭这个窗口即停止服务。' -ForegroundColor Gray
Write-Host ''

# 等服务真正起来再开浏览器：直接开会让用户看到「无法访问」而以为启动失败
$opener = Start-Job -ScriptBlock {
    param($target, $probe)
    for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 500
        try {
            $response = Invoke-WebRequest -Uri $probe -UseBasicParsing -TimeoutSec 2
            if ($response.StatusCode -eq 200) { break }
        } catch { }
    }
    Start-Process $target
} -ArgumentList $url, "$url`api/environment"

try {
    & npm run start -- --port $Port --host $host_
} finally {
    Stop-Job $opener -ErrorAction SilentlyContinue
    Remove-Job $opener -Force -ErrorAction SilentlyContinue
    Write-Host ''
    Write-Host '服务已停止。' -ForegroundColor Yellow
}
