# 种子视觉实验室

> **本文件是中文原始 README，内容保留原样。** 仓库入口请看 [README.md](README.md)（英文）。
> 下列内部文档未随本仓库发布，文中相应的链接会失效：
> `PROJECT_STATUS.md`、`FRONTEND.md`、`OPEN_ISSUES.md`、`模型库_样本库_数据集库_20261119.md`。

> 想先了解「现在做到什么程度、还有什么限制」，看 `PROJECT_STATUS.md`（现状快照）。
> 本文讲数据目录约定与各功能用法；实现细节看 `FRONTEND.md`。
> **要把这个软件装到别的机器上？直接看 `安装说明.md`。**
> **只想把这一个文件夹拷走就能跑？看 `STANDALONE.md`。**
> **要发一个 zip 给别人？看 `交付说明.md`（收件人视角）与 `tools/package.ps1`（打包脚本）。**

## 自包含包：只拷一个文件夹

开发机的数据根在项目外。`tools/make-standalone.mjs` 会把发布白名单中的数据与模型复制到 `Seeds_app/workspace/`，并把 GWAS 二进制复制到 `Seeds_app/bin/`。2026-12-10 安装包随带应用运行所需的数据副本，但不含 Python 环境、基因型 VCF、已生成的 GWAS 结果，或足以复跑原十九类链的完整冻结面板和父链材料。

```bat
node tools/make-standalone.mjs                     :: 预演，只打清单，不写盘
node tools/make-standalone.mjs --apply              :: 写入当前打包白名单的数据
node tools/make-standalone.mjs --apply --prune      :: 同时清掉 workspace/ 里已不在白名单的残留
node tools/make-standalone.mjs --apply --source=D:\别的\数据根
```

带进包里的包括 `data/datasets/` 已登记数据集、标定样本 `data/labeled_dataset/`、
`data/model/{library,process}` 已登记权重、四张表型输入表和
`bin/` 下的 PLINK 与 GEMMA。`data/GWAS/VCF/` 缓存为空，历史关联结果不随包带入。原论文十九类实验的历史 YAML 含开发机路径；冻结评价面板、完整回放输入和后缀父模型不在包内，因此不能从安装包独立复跑原十九类成绩。安装包带有的十九类 train/val 数据副本不能替代冻结开发验证面板。

代码侧的配合改动：`serverConfig.js` 默认优先用同目录的 `workspace/`（存在时），
`gwasPipeline.js` 默认优先用同目录 `bin/` 里的 plink/gemma，
`paperModels.js` / `modelLibrary.js` 只接受落在工作区内的权重路径，
所有 `data/` 子目录一律走 `dataLayout.js`。
全部保留旧路径作回退，所以开发机上的原有数据继续能读。
## 数据布局：五个侧边栏各读 `data/` 下一个目录

所有运行时数据都在 `<数据根>/data/`，路径定义只有一份（`dataLayout.js`），不许各模块自己拼：

| 侧边栏 / 页面 | 读哪里 |
|---|---|
| 模型工作台的「模型库」 | `data/model/library/` |
| 模型工作台的「过程目录」 | `data/model/process/` |
| 制作数据集 | `data/datasets/` |
| 标定（历史标注库） | `data/labeled_dataset/`（归档那份仍从 `data/datasets/` 读） |
| GWAS 分析 | `data/GWAS/`（`VCF/`、`CSV/`、`runs/`、历史批次） |

几条随之确定的规则：

- **数据集只有一个根**：`data/datasets/<id>`。每个数据集必须自带清单
  （`dataset.json` 由本应用写，或 `protocol.json` 由实验快照自带），因为类别表是解标签 ID
  的唯一依据 —— 19 类快照的编号是「增量引入顺序」（`18=GL`），套固定的
  `GL=0/FQ=1/HL=2/HG=3` 会把 GL 读成 Bitter Gourd。
- **可写 / 只读看清单不看位置**：`dataset.json` 里有 `createdAt` 就是本应用建的（可删可下载），
  没有就是外部归档（只读）。所以同一个目录换个位置不会改变权限。
- **模型库会过滤掉说不清能力的两类条目**：`nc` 读不到的（页面上只能写「不适用」），
  以及 `nc > 4` 却没有任何已见类记录的（页面上只能写「已见 0/19 类」）。
  判据在 `modelLibrary.usableModelEntry()`，逐条注释说明了为什么。
  交付权重包（`library.json` 的 `kind: 'delivered-model'`）自带 `classes` 类别表，
  所以 31 类、19 类这类多类定稿权重能正常进库。
- **样本库是「每作物单类平铺」**：`data/labeled_dataset/<作物>/<名>.jpg` + 同名 `.txt`/`.json`。
  标注首列绝大多数是 `0`（只有 GL/FQ/HL/HG 四个老作物用 `1/2/3`）。
  从带全局类别 ID 的快照引样本进来时，**必须把首列重编码成 0** —— 直接搬
  `clean_source` 的 `GL=18` 或 C31 的 `Grape=30` 会被当成别的作物。

三个库当前装了什么（31 类口径）见 **[模型库_样本库_数据集库_20261119.md](模型库_样本库_数据集库_20261119.md)**。

## 运行方式与配置

三个命令，区别只在「谁提供后端接口」：

| 命令 | 用途 | 后端接口 |
|---|---|---|
| `npm run dev` | 开发（热更新） | ✅ vite 中间件 |
| `npm run build` | 生产构建，输出 `dist/` | — |
| `npm run start` | 生产运行（启动器用的就是它） | ✅ 同一套中间件 |

`start` 走 `vite preview`，`vite.config.js` 里的两个插件同时实现了 `configureServer` 与
`configurePreviewServer`，所以**生产模式不需要第二个后端进程**。

### 机器相关配置全部在 `config.json`

```
config.example.json   ← 模板，进版本库
config.json           ← 你自己的，已 gitignore
```

只有两行必填：

```json
{
  "dataRoot": "../new09080952",
  "python": ""
}
```

`python` 留空 = 自动探测（依次试本机 conda 的 `envs/yolo`、conda 基础环境、PATH 上的 python）。

取值优先级：**环境变量 > config.json > 同目录 `workspace/`（自包含包） > 内置默认 `../new09080952`**。
相对路径相对 `config.json` 所在目录解析（不相对 cwd），所以整个目录挪位置不会失效。
环境变量 `SEEDS_WORKSPACE_ROOT` / `YOLO_TRAIN_PYTHON` / `YOLO_PREDICT_PYTHON` /
`YOLO_TEST_PYTHON` / `GL_MEASURE_PYTHON` / `GWAS_PYTHON` 依然可用且优先级最高 ——
原来用环境变量启动的方式不受影响。

### 环境自检：`GET /api/environment`

新机器上先看这个，再点界面按钮：

```json
{
  "ok": true,
  "checks": [
    { "label": "数据根目录",   "ok": true },
    { "label": "数据集清单",   "ok": true },
    { "label": "Python 解释器", "ok": true }
  ],
  "gpu": { "ok": true, "name": "NVIDIA GeForce RTX 4080 SUPER, 16376 MiB" },
  "version": { "name": "seed-vision-lab", "version": "1.0.0" }
}
```

任一项 `ok: false` 时旁边有 `hint` 说明怎么改。没有显卡也能开界面（`gpu.ok: false`），
但训练/预测/测量/GWAS 都用不了。`POST /api/environment` 可以让首启向导写回
`dataRoot` / `python` / `port`（白名单，只接受这三个字段）。

### 打包分发

```bat
npm run package              :: 产出 release\seed-vision-lab-<版本>-<日期>.zip（约 18 MB）
npm run package -- -WithModules   :: 连 node_modules 一起（约 110 MB，可完全离线）
```

不含 `node_modules` 时，收件人首次双击 `启动.cmd` 会联网执行 `npm install`。
`config.json` 永不打包（含本机路径）；数据目录（可达数百 GB）也永不打包，由对方在
`config.json` 里自行指定。

**字体是打包体积的主要来源**，仓库里只保留子集版本：

| 文件 | 体积 | 说明 |
|---|---|---|
| `SourceHanSansSC-subset.woff2` | 3.0 MB | 6875 字（源码 1154 + GB2312 兜底） |
| `InterVariable.woff2` | 344 KB | 拉丁 |
| `seed-vision-script.woff` | 78 KB | 首页展示字 |

重新生成：`npm run fonts:charset && npm run fonts`（需 `pip install fonttools brotli`）。
改界面文案后如果出现没见过的字，先重跑这两条，否则新字会回退到系统字体。

## 数据根目录约定

工作区 `data/` 是唯一数据根目录，包含四个子目录，职责互不重叠（详细说明见 `data/README.md`）：

- `data/model/` — **模型工作台可见的模型**。核心约束：只保留各次训练的**最终 HG 阶段**，以及本身无阶段标记的独立实验（JOINT / ADAPT / g_series 等）。因为 B/D 系列是持续学习（以 GL 为基准逐阶段 FQ → HL → HG，全程 `nc: 4`），HG 是唯一"见过全部四类"的模型，推理、表型测量、GWAS、继续类增量都只需 HG。
- `data/run/` — **训练过程的全部阶段，禁止删除中间阶段**。逐阶段指标、遗忘分析（forgetting）、从中间阶段重跑、论文复现都依赖它；`data/model/` 只是最终阶段（HG）的副本。每次训练独占 `runNN/`，内含 `GL`、`FQ`、`HL`、`HG` 四个阶段包与 `config.json`、`train.log`。
- `data/dataset/` — 可训练数据集，如 `train01/`、`train02/`。**当前建集写的是 flat 布局**：`<作物>/images|labels/{train,val,test}`，并在 `<作物>/` 下放一份 `<作物>.yaml` 声明该作物的 train/val/test 目录（`path` 写作 `.`，训练时以数据集根为 cwd），另有一个可为空的顶层 `test/` 占位目录。历史数据集（如 `train01`）仍是旧 `trainval/<作物>/` + `test/<作物>/` 布局；`datasetTree.js` 用 `layoutOf()` **逐作物**判定布局，两种布局可以共存，训练都能读。
- `data/labeled_dataset/` — 标注集，按 `GL`、`FQ`、`HL`、`HG` 平铺存放已标注原图与同名标注（`.json` 或 `.txt`），尚未划分 split。建集流程默认从这里抽样，也可以在「制作数据集」页把源文件夹改成任意工作区相对路径。标注页的「标注格式转换」可以把这个目录里的 `JSON ↔ TXT` 双向互转。

类别 ID 全局固定为 `0=GL`、`1=FQ`、`2=HL`、`3=HG`，类增量新类从 `4` 开始。原 `data/` 下的 `GL/FQ/HL/HG` 与 `dataset_manifest.json` 为旧协议遗留，保留但不被新流程读写。

尚未解决、暂缓处理的问题记录在 `OPEN_ISSUES.md`。

## DeepSeek Harness 对话面板（右侧）

类增量算法 MCP 工具及四模块调用说明见 [seed_tools/docs/README.md](seed_tools/docs/README.md)。新会话会注册 `mcp__seed_cil__` 工具，支持缓存选图、Balance、F3d、MCL 和有记录的 CPU 示例任务。完整训练提交未开放，历史清单不重跑。完整 SDK 轨迹保存在 `output/harness-traces/`，不以截断聊天记录作实验评分。

界面右侧是可收起的 Harness 助手，工作目录固定为 `Seeds_app`，可直接读写本前端代码、运行本机命令。标题栏的“Harness”按钮控制显示。

- 桥接层 `harnessBridge.js` 通过官方 SDK 协议（`dsh --profile sdk` 的 stdio NDJSON JSON-RPC）驱动本机安装的 DeepSeek Harness，并转成本机同源接口：`GET /api/harness/events`（SSE）、`POST /api/harness/prompt`、`POST /api/harness/stop`、`POST /api/harness/reset`、`GET|POST /api/harness/config`、`GET /api/harness/health`。这些接口只在 `npm run dev` / `npm run preview` 的中间件里存在，静态构建不含后端。
- **对话管理**：标题栏列表图标打开对话列表，可新建、切换、删除；每个对话是一条独立 DSH 会话，消息记录、标题与上下文设置存在 `localStorage`（`seeds.harness.conversations`）。切换对话时界面恢复该对话的记录，服务端用 `session/resume` 接回模型上下文；删除对话会同时释放服务端会话。每个对话可单独设置是否附带界面上下文（页签/选中权重/数据根）以及一段“附加说明”，两者拼在消息后面发送。
- **模型与推理强度**：面板底部两个下拉直接切换（模型默认 `deepseek-flash`、`deepseek-v4-pro`，也可在齿轮里手填其它 id；强度 `off`/`low`/`high`/`max`），切换会重启运行时并 resume；齿轮里另配认证方式（`deepseek-account` 免 Key / `deepseek-official` 用 API Key）与 API Key。模型与强度是浏览器级默认值，对所有对话生效。
- 环境变量仍是默认值的来源：`SEEDS_HARNESS_PROVIDER`、`SEEDS_HARNESS_MODEL`、`SEEDS_HARNESS_EFFORT`，安装目录用 `SEEDS_HARNESS_HOME`、`SEEDS_HARNESS_EXE`、`SEEDS_HARNESS_CLI`。面板显式保存的设置会覆盖环境变量。
- Key 的落盘策略：勾选“记住 Key”写 `localStorage`，不勾选只写 `sessionStorage`（关浏览器即失效）；“清除”会同时删掉两处。Key 只在本机浏览器与本机子进程之间传递，桥接层对外只返回 `hasApiKey` 布尔值，不回显明文。
- **想把 Key 长期固定下来**，写在 `config.json` 的 `harness` 段（`provider` / `model` / `reasoningEffort` / `apiKey` / `home`），或用环境变量 `DEEPSEEK_API_KEY`（优先级最高）。三种填法、优先级、常见报错的处理见 **[HARNESS_SETUP.md](HARNESS_SETUP.md)**。
- **断线自愈**：SSE 掉线后按 1→2→4→8→10 秒退避自动重连，状态徽标旁的「重连」按钮可立即重试；输入框不会因为断线被禁用（事件流只负责收，发是另一个请求）。
- **输出语言**：齿轮里有「输出语言」设置，可选 跟随界面 / 中文 / English，默认跟随界面 —— 界面切到英文时回答自动变英文。这是纯前端设置（存 `localStorage`），语言约束每轮随消息下发，并要求模型保留模型名 / 指标名 / 路径 / 命令的原文。
- 默认权限模式为 `danger-full-access`：本机实测 `workspace-write` 沙箱下 pwsh 无法启动（STATUS_DLL_INIT_FAILED），面板连列目录都做不到。要收紧就设 `SEEDS_HARNESS_PERMISSION_MODE=workspace-write|read-only`；接口本身只接受本机回环来源的同源请求。
- 已知限制：SDK 协议没有 cancel，停止按钮是结束子进程、下一句再 `session/resume` 恢复上下文；没有审批通道，越权操作直接失败；权限模式在会话创建时写死，改动后需新建对话；服务端只恢复模型上下文，界面记录靠浏览器本地保存。

## SeedShelf 种子标本架（标定 → 种子标本架）

和 SeedShelf 双向打通：把标好的「图片 + YOLO polygon 标注」**推**上去，也把那边已审核的标本**拉**下来（打包 ZIP）。上游仓库 `D:\deeplearning\shelf\SeedShelf-main`，生产地址 `https://seedrbs.smarttwig.cn`。

- 入口在**标定下拉菜单第 4 项**，没有新增顶级导航 —— 页头英文宽度已经很紧，再加一项会把 1101–1289 区间的排版挤坏。
- 面板只有**两个页签**：「上传标注」与「下载」。上游的管理端（登录 / 统计 / 浏览 / 审核）本项目不用，所以页面上**没有登录**，`config.json` 也不需要账号。
- 桥接层 `seedshelfBridge.js` 把上游 `/api/v1` 转成本机同源接口 `/api/seedshelf/*`。**必须服务端转发**：上游不提供 CORS 放行；上传要先算 sha256；下载要在交给浏览器前校验 bytes/sha256。
- **两条链路都是匿名接口**：上传走 `/uploads/*`（建批只要 `Idempotency-Key`），下载走 `/public/*`（不需要 Cookie/Origin/CSRF）。
- 上传前先「扫描可上传」：纯本地扫描，出清单并逐条列出被跳过的原因（只收 JPG/PNG、必须有同名标注、标注要满足上游的 polygon 约束）。坏文件在上传前就拦下，不占上游扫描配额。
- 上传是长任务（建批 → 传文件 → 轮询扫描，几分钟），所以 `POST /api/seedshelf/push` 只启动、立刻返回，前端轮询进度；同一时刻只允许一个任务。
- 下载是「选择快照 → 导出任务 → 分包 ZIP」三步：worker 自动分包，逐包就绪就能下，不必等整个任务；下完可点「释放任务」不占上游临时预算。
- 配置写在 `config.json` 的 `seedshelf` 段（只有 `origin` / `timeoutMs`），可用环境变量 `SEEDSHELF_ORIGIN` / `SEEDSHELF_TIMEOUT_MS` 覆盖。完整说明与常见错误见 **[SEEDSHELF_SETUP.md](SEEDSHELF_SETUP.md)**。

## 数据集工作区（当前创建流程）

标注与创建数据集是两个独立功能。当前创建入口使用 `datasets/` 统一存储：启动服务时将原 `data/` 无损复制到 `datasets/default/`，保留原划分；已有 `generated_datasets/` 会另存归档到 `datasets/legacy/`。原目录不移动、不删除，兼容旧实验路径；导入只在目标不存在时执行，不自动同步后续变化。

点击“创建数据集”建立按本地创建时间命名的文件夹，备注保存在 `dataset.json`。草稿可分多次添加作物：浏览并选择工作区内的源目录、填写作物英文名称、总张数、train/val 比例与种子，点击“加入此作物”。输出为 `datasets/<时间编号>/<作物>/train|val/images|labels/`。抽样无放回，同一草稿禁止重复作物及重复源图片；本流程不生成 test。点击“完成创建”后锁定草稿并在当前数据集中查看，未完成的草稿刷新后可继续。标注启动只打开 LabelMe，不建立数据集。

来源可为图片与同名 JSON/TXT 配对的原始目录，或默认集内明确的 train/val 图片目录；不会递归合并已有划分，不允许冻结 test 进入抽样。保留来源和种子便于审计，但默认 val 重抽后形成的新 val 不代表旧协议上的独立评测。新流程暂只负责创建与浏览，不替换训练页原有的旧生成集入口。

以下旧的一次性建集说明仅描述保留的兼容接口，当前页面不再使用“标注与创建并查看”合并入口。

运行 `npm install`、`npm run dev` 后，在“数据”页直接读取项目内置的 `../data` 目录和 `data/dataset_manifest.json`。

数据页按两级目录选择样本：先选择 `train`、`val` 或 `test`，再选择 `GL`、`FQ`、`HL`、`HG`，随后在当前目录中勾选图片。页面会显示各 split 和作物的实际数量，并提供缩略图预览。浏览器不再要求重新选择本机文件夹，不生成 ZIP，也不提供标注格式的批量转换与下载。

当前清单协议为 `NC4_DATA_20260908_7to3_TEST175`：清单记录 train 224 张、val 97 张、test 175 张。其中 test/FQ 有 20 张图片在磁盘上缺失，页面排除这些记录，因此实际可选 train 224 张、val 97 张、test 155 张（合计 476 张）。图片由 Vite 本地开发服务通过 `/api/dataset-catalog` 和 `/api/dataset-image/*` 提供，生产训练服务尚未连接。

标定页只负责启动本机 LabelMe 与网页标注；标注格式转换已不在此页提供，转换在服务端建集时完成（JSON 仅支持 polygon）。

“创建数据集”可输入工作区内未划分标注源目录的相对路径及 train/val/test 比例、随机种子。源图片需与同名 LabelMe JSON 或单类 ID=0 的 YOLO segmentation TXT 配对，JSON 仅支持 polygon。新类别名留空时沿用 GL/FQ/HL/HG 文件名前缀（HL10/HL20 合并为 HL），按作物分层并生成 NC4 标签；填写唯一英文新类别名时，这批图片统一视为该类，不要求前缀。GL/FQ/HL/HG 的 ID 固定为 0/1/2/3，新类依照已登记顺序使用 ID=4、5……，对应 NC=5、6……。每个生成集独立保存到 `../generated_datasets/<id>/`，包含类别映射 `dataset.json`、各 split 图片/标签；新增类还包含只引用 train/val 的 `incremental.yaml`。默认 `../data` 不变。小数据源若无法生成三个非空 split，将拒绝创建。历史母集并不等于经确认的全量原始标注库，使用者须确认输入目录的完整性与测试数据隔离；已划分目录和已知冻结测试集禁止作为来源。

需要新标注时，在工作区单独准备原始图片目录，在同一处填写相对路径，点击“标注”打开本机 LabelMe，绘制 polygon 后在 LabelMe 内保存。目录可直接放图片和同名 JSON，或使用 `raw_samples/images/` 放图片、`raw_samples/labels/` 放 JSON；后一种布局由 LabelMe 的 `--output` 自动保存到 labels。关闭 LabelMe 后点击“创建并查看”，建集会检查每张图片是否有同名标注，并使用已有转换工具生成 YOLO 标签；不完整时会报错，不会创建半成品。不可直接标注默认集、历史母集、生成集、冻结测试集和已划分目录。标注启动只供本机同源页面调用，需在有图形桌面的电脑上运行服务。

当前 Windows yolo 环境使用 `D:/anaconda/envs/yolo/python.exe`，已安装兼容 Python 3.11 的 `labelme<7`。在其他机器上可先用目标解释器运行 `-m pip install "labelme<7"`，再设置 `LABELME_PYTHON` 为该解释器的绝对路径后启动 Vite；Python 3.12+ 可使用当前版 LabelMe。

模型库在服务启动时扫描工作区内的实际 `.pt` 文件，通过 `/api/checkpoints` 提供清单。只登记计划与实际轮数均大于 1 的合格运行：`results.csv` 末轮达到 `args.yaml` 计划轮数，或日志明确记录 EarlyStopping 且完成轮数、patience 与当前运行一致。未完成、无法确认及 1 epoch 运行不进入清单，命名为 `epoch0.pt`/`epoch1.pt` 的文件也排除。此规则按整次运行判断，不表示 `best.pt` 本身来自最后一轮；合格运行的 best、last 和中间权重仍分别保留，不按内容去重。筛选仅影响模型登记，不删除任何磁盘权重。排除 `.git`、`node_modules`、`dist`、`__pycache__`，不跟随符号链接。早停日志只读取小于 20 MB 的 log/err/out/txt，无法建立对应关系的运行保守排除。新增文件后需重启服务以重新扫描。“文件存在”不表示已通过 PyTorch/YOLO 加载验证。

模型列表隐藏原始文件名，以系列算法名称显示，支持按钮组合筛选系列、编号、阶段、分辨率、计划 epoch、文件 epoch 和指标状态，以及文件 mAP50–95 降序。参数来自同一运行的 `args.yaml`，阶段来自最近的 GL/FQ/HL/HG 完整目录名。分割指标仅取 `results.csv` 的 `metrics/mAP50-95(M)`；`last.pt` 按末轮 CSV 关联，未加载权重核验，运行中或手动替换文件可能不同步。其他文件的具体轮次与文件指标显示未知，运行最高 val 值单独展示，不冒充文件成绩或独立 TEST。元数据在服务启动时读取，缺失不从其他运行补值。

数据页可在默认集和新集间切换浏览。训练和预测共用上述文件清单，训练起点固定为当前所选文件，不回退到其他权重。默认提供 SSIA 单阶段适配；普通 YOLO 续训通过本机 `/api/training` 和 `frontend/yolo_train.py`，只接受服务端登记的模型 ID。训练数据可选固定 NC4 作物 YAML，或已登记新类别数据集的递增 NC YAML；两者都只读取 train/val，test 不参与训练。新增类数据集仅含该类样本，普通 YOLO 续训没有旧类回放或蒸馏，不能保证旧类性能；D7A/PIR 入口仍只支持原四类。每次创建独立 `training_runs/train-.../config.json`、`train.log` 和 YOLO 权重目录。

普通 YOLO 续训参数为 `epochs`、`imgsz`、`batch`、`lr0`、`freeze`，服务端拒绝向该模式提交 D7A/PIR 的 lambda、alpha 或回放参数，因为普通 `.train()` 不会消费它们。路径具有 GL 标记时，训练页另提供 D7A/PIR 分阶段入口，起点仍为当前文件；路径标记不证明模型类别，使用前须自行确认。手动 lambda 通过 `D7A_LAMBDAS` 进入旧类蒸馏损失，手动 alpha 通过 `PIR_ALPHA_BY_HISTORY` 进入历史域回放生成。显式 alpha 优先于 PIR 的默认整图比例；自动模式目前仅为固定回退值 lambda=0（关闭蒸馏）、alpha=1（全整图），不是已验收的 CARC 控制器。默认解释器为 `D:/anaconda/envs/yolo/python.exe`，可使用 `YOLO_TRAIN_PYTHON` 指向其他已有 Ultralytics 的解释器。

`测量`、`测试` 和 `GWAS` 原先绑定固定 GL 母模型，当前扫描清单未建立该绑定，因此暂不开放这些页面，避免选中文件与实际运行权重不一致。原本地接口仍保留，需通过 `npm run dev` 或 `npm run preview` 使用。

GL 母模型专有的“测量”页可输入工作区内图片目录的相对路径（图片直接位于该目录，支持 JPG/JPEG/PNG），点击“开始测量”后由工作区内 `new20261001/lambda/gl1280_appearance_audit.py` 使用相邻目录的固定 GL-1280 权重进行实例分割及表型提取。状态、检出数和逐实例 CSV 可在页面查看或下载；每次运行输出到 `../gl_measurements/gl-<时间戳>-<序号>/`，不修改输入和历史数据。无检出时 CSV 保留表头。需要 Conda yolo 环境中的 `ultralytics`、`opencv-python`、`numpy`；默认解释器为 `D:/anaconda/envs/yolo/python.exe`，也可用 `GL_MEASURE_PYTHON` 指定其他绝对路径。成熟度只是未校准的外观代理、皱褶指数只是边界复杂度代理，尺寸为像素而非物理尺度。接口限本机同源访问；测量期间请保持本地服务运行。

独立的“GWAS”页可对已有的 160 样本数据选择 7 个形态/外观性状或 5 个纹理性状，逐个运行 GEMMA `-lmm 4`。本机需具备 `D:/deeplearning/New project/seed_size_gwas_native/` 下的 `gemma_runtime_test/gemma.exe`、`seed160.bed/.bim/.fam`、`gemma_work/output/seed160_kinship.cXX.txt` 和 `new_algorithm/` 内的两张表型 TSV。启动前验证 FAM 与表型的样本 ID、顺序、性状列和有效数值；每次仅新建 `../gwas_runs/gwas-<时间戳>-<序号>/`，生成 `phenotype.txt` 及 `output/<性状>.assoc.txt`，不会重写旧 GWAS 输出。页面仅显示运行状态与文件路径，显著性、群体结构及 QQ 图需独立审核；当前 GL 实例测量的 CSV 不能直接作为 GWAS 表型，须先按样本聚合并与基因型对齐。接口仅允许本机同源页面访问；服务重启后任务状态不持久化，运行时请保持服务运行。
