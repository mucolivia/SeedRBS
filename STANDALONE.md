# Seeds_app 自包含包

> 本文件描述历史 Windows 安装包。公开 GitHub 源码不附该安装包的 `bin/`、数据副本或全部历史模型，见 [README.md](README.md)。

`release/seed-vision-lab-1.0.0-20261210-frontend-update.zip` 由打包脚本从 `workspace/` 与应用代码生成。解压后应用数据不依赖开发机数据根；运行仍需 Python 环境、相应依赖和已配置的 Harness 桌面端或 API Key。

## 目录结构

```
Seeds_app/
├── src/  *.js  public/             前端与后端代码
├── harness/skills/                 Harness 的五个技能说明
├── seed_tools/                     MCP 工具服务
├── bin/                            plink.exe、gemma.exe（GWAS 用）
├── workspace/                      ★ 自包含数据根
│   └── data/                       ★★ 五个侧边栏都只读这里（见 dataLayout.js）
│       ├── model/library/          模型库（模型工作台左侧列表）
│       ├── model/process/          过程目录（训练产物，归档的来源）
│       ├── datasets/               数据集（制作数据集页 + 训练作物池）
│       ├── labeled_dataset/        标定样本（标定页 + 建集默认抽样源）
│       └── GWAS/                   GWAS（VCF/ CSV/ 历史批次）
├── workspace/.opencode/            论文模型权重 + 执行链清单（不是侧边栏数据）
├── workspace/final交付文件/        B08 交付代码
├── workspace/过程结果/CIL_20260910/ D10 链入口脚本与 MEMORY 清单
├── workspace/F系列_边界精修/权重/   AUX-SAM 的 mobile_sam.pt
├── config.json                     指向 workspace/，全相对路径
└── environment-standalone.yml      Python 环境（需重建，不随包拷贝）
```

## 怎么跑

```bash
npm install                 # 装前端依赖
conda env create -f environment-standalone.yml   # 重建 Python 环境
npm run dev                 # 或 npm run build && npm run preview
```

Python 解释器**自动探测**（依次试 conda 的 `envs/yolo`、conda 基础环境、PATH 上的 python），
不依赖任何固定盘符。要固定某个解释器，改 `config.json` 的 `python` 字段，
或设环境变量 `YOLO_TRAIN_PYTHON` 等（见 `serverConfig.js`）。

## 打包内容

| 项 | 内容 |
| --- | --- |
| ZIP | `seed-vision-lab-1.0.0-20261210-frontend-update.zip` |
| ZIP 清单 | 约 47,000 个条目；具体文件数、字节数和 SHA-256 见 ZIP 与 `.sha256` 文件 |
| `workspace/data/datasets` | 21,430 个文件，未压缩约 6.32 GiB |
| `workspace/data/labeled_dataset` | 7,466 个文件，未压缩约 2.83 GiB |
| `workspace/data/model` | 310 个文件，未压缩约 0.44 GiB |
| `workspace/data/GWAS` | 4 张表型输入表；不含 VCF 或已生成的关联结果 |

## 刻意没有打包的

| 项 | 体积 | 原因 |
| --- | --- | --- |
| 过程结果/CIL_20260910（除上面 3 项外） | 163 GB | 全是历史训练产物；standalone 只需要入口脚本与 MEMORY 清单 |
| 过程结果/CIL_20260910/h_series/runs | 97.4 GB | h_series 的历史训练产物（24 万个文件）；只拷顶层脚本 |
| .opencode/hb19-last4-floor70-exec-20261110/seeds | 22.9 GB | 三个 seed × 五个臂 × 十八阶段的训练产物 |
| .opencode/hb19-last4-floor70-exec-20261110/smoke* | 447 MB | smoke 自检产物 |
| .opencode/hb19-relabel-3seed-20261109/seeds | 40.6 GB | 快照自带的全量训练产物（data/ 之外的都在这） |
| data/run（除 run14/HG 的那一个权重文件） | 104 GB | 历史 runNN 的训练产物（14 万个文件）；过程目录只带论文 PHENO 引用的那一个权重 |
| data/run/run14/HG/replay | 666 MB | 回放画布，958 个文件；界面不显示，只带 checkpoints/window_e034.pt |
| data/model 里读不到 nc 的 25 个归档包 | 345 MB | args.yaml 指向的 data yaml 在原始数据根里也不在了；按模型库规则不进库 |
| A1—A4 系列的 s01—s17 | 2.4 GB | 同一次训练里的中间检查点，模型库每臂只留终点阶段 |
| gwas/assoc_files.zip | 4 GB | 历史 GWAS 关联大表归档，只读复查用，运行不需要 |
| envs/yolo（Python 环境） | 6.59 GB | conda 环境有绝对路径依赖，改由 environment-standalone.yml 重建 |

## 已知限制（如实记录，别当成 bug）

- `过程结果/CIL_20260910/runs_d/PIR/PIR_B/REPLAY_DATA` 在源目录里本来就不存在，
  所以 **D10 链的多阶段训练跑不了**（单阶段可以）。B08 链与执行目录链不受影响。
- `data/model/process/` 只有 `run14/HG` 一个阶段包：本地训练的 104 GB 历史批次没进包，
  所以「过程目录」一开始是空的，训练一次才会出现 runNN。
- 模型页依当前清单显示可用权重。目标机器解压并启动后，以 `GET /api/checkpoints` 的实时结果为准。
- **Python 环境不随包**。训练、预测、表型测量、GWAS 的曼哈顿图都调外部解释器。
  随包 `config.json` 的 `python` **留空 = 自动探测**（依次找本机 conda 的 `envs/yolo`、
  各 conda 基础环境、PATH 上的 python）；探测不到时 `/api/environment` 会标红并点名用的是哪条。
  要固定就填这一台机器上真实存在的路径。
- **安装包不能复跑原论文的完整十九类链**。随包的 48 份历史 `data.yaml` 仍指向原开发机绝对路径；原 `p00–p18` 评价面板、完整回放输入及后缀训练需要的 `s14` 父模型没有随包提供。`hb19_paper19_20261109` 是训练/验证源图副本，732 张 val 经过去重后用于 730 张开发验证，不是独立测试集。网页可按当前实现生成新的本机训练配置，但不能据此宣称复现了原十九类实验或其分数。没有可用的环境变量能补齐缺失输入。
- **MCP `seed_cil` 那 13 个工具调不到**：需要 `seed-tools.registry.local.json`，
  它钉的是生成那台机器上文件的 sha256，别人的搬过来必然对不上，所以没随包。
  训练操作走网页接口（`/api/training`）即可，功能不受影响。
- `node_modules/` 不随包。ZIP 含预构建的 `dist/`；首次启动会安装 Node 依赖，开发调试再运行 `npm run dev`。

## 文件夹之外还依赖什么（就这三样）

应用使用的数据副本、模型权重和 PLINK/GEMMA 二进制位于 `workspace/` 与 `bin/`。Python 环境、Harness 桌面端和相关网络服务不在 ZIP 内；原论文十九类完整训练复跑材料也没有随包提供。

| 依赖 | 位置 | 少了会怎样 |
| --- | --- | --- |
| Python 解释器 | 自动探测（`config.json` 的 `python` 留空即可） | 训练 / 预测 / 表型测量 / GWAS 曼哈顿图都跑不了；界面能开，但按钮点了会报错。`/api/environment` 会标红 |
| DeepSeek Harness 桌面端 | `%LOCALAPPDATA%\\Programs\\DeepSeek Harness` | 右侧助手面板打不开对话。整个应用其余部分不受影响 |
| 网络 | `api.deepseek.com`、`https://seedrbs.smarttwig.cn` | 助手不可用；种子标本架上传/审核不可用。其余全部离线可用 |

**Python 为什么不拷进包**：conda 环境里到处是绝对路径（`<conda env>/...`），
torch 的 DLL 也绑死目录，整包拷到别的机器基本必然失败。正确做法是用
`environment-standalone.yml` 在那台机器上重建，再把 `config.json` 的 `python` 指过去。

## 关于包内测试

安装包不包含 `*.test.js`、`node_modules/` 或开发环境的全部测试 fixture。因此不能在解压目录直接运行完整项目测试。测试应在开发源代码目录中运行；依赖原始训练记录或项目数据的测试还需要相应的开发 fixture。项目测试通过不能代替另一台电脑上的安装验收。

## 安装包检查状态

2026-12-10 前端更新包完成文件清单、CRC 与 UTF-8 文件名核验；仍未在另一台电脑完成干净环境端到端验收。以下 API 数字来自开发机检查，目标电脑应按自己的解压目录重新核验：

- `plink` / `gemma` 解析到**包内**的 `bin/`，`exists: true`、`loadable: true`
- `/api/checkpoints` **55 条**（34 个完整模型 + 21 个单类上限），开发机检查时均显示 `文件存在`：
  A0 19 / GL 10 / CLS 19 / A1—A4 与 BASE 各 1 / PHENO 1 / LIB 1（空基线）
  - 「单类上限」那档里有 20 个 A0 单类模型 + **1 个 COCO 空基线**（`yolo11n-seg`，未训练，作训练起点）
- 数据集 **5 棵**：`clean_source`（20 类）、`hb19_paper19_20261109`（19 类）、
  `hb19_test4_155_20261202`（19 类，155 张冻结测试面板）、
  `metrifuse26_20261127`（26 类）、`seed8_test22_20261122`（22 类）
- 标注库 3,418 张图 / 20 个作物，全部 `已标注`
- 训练页读出 20 个作物池
- GWAS：**0 个 VCF**（随包不带基因数据）+ 4 张表型表可选；`plink` / `gemma` 可加载
- `/api/environment` 五项自检全绿（dataRoot / datasets / python / harness / seedshelf）
- `npm run build` 可在源码目录构建；构建结果和 API 检查不能替代干净目录启动及功能验收。

> 以上数字随包内容变化而变，**不要照抄**。要看当前真实值就起服务后自己查：
> `/api/checkpoints`、`/api/dataset-trees`、`/api/gwas/inputs`。
