---
name: seeds-annotation
title: 标定页面
page: annotation
order: 1
summary: 标定页含轻标注、LabelMe、后处理和种子标本架。完成标注与复核后，可经用户授权将配对的图片与标注提交至 SeedShelf，也可匿名检索和下载经审核公开的标本。
when_to_use: 需要绘制或转换实例标注、核查配对和归档、将选定的标注样本提交至 SeedShelf，或按物种检索和下载公开标本时。
apis:
  - GET /api/labeled-samples
  - GET /api/labeled-library
  - GET /api/labeled-library-image/<作物>/<文件名>
  - GET /api/labeled-library-image/<数据集>/<作物>/<split>/<文件名>
  - GET /api/annotation-folders?path=
  - POST /api/annotation-convert
  - POST /api/labeled-archive/audit
  - POST /api/labeled-archive/apply
  - GET /api/seedshelf/config
  - GET /api/seedshelf/health
  - POST /api/seedshelf/plan
  - POST /api/seedshelf/push
  - GET /api/seedshelf/push
  - GET /api/seedshelf/public/species
  - GET /api/seedshelf/public/assets
  - POST /api/seedshelf/public/selection
  - POST /api/seedshelf/public/exports
---

# 标定页面 · 总结

> 这份合并了原先分开的「轻标注」与「后处理」两份说明；当前共四个子页，
> 分开写反而容易把「标签从样本读」「归档写进样本」这两件互相衔接的事讲散。
> 早先那份只写「标签固定四类、归档还没做」的老版本**已作废**，一切以本文件为准。

## 页面上有什么

| 子页 | 干什么 | 有没有副作用 |
| --- | --- | --- |
| **轻标注** | Konva 画布逐张画多边形，标注写回你选的文件夹 | 写你选的那个目录 |
| **LabelMe** | 直接调本地 LabelMe 打开这批图 | 同上（LabelMe 自己写） |
| **后处理** | ① JSON↔TXT 互转　② 归档外来文件夹进「样本」 | ① 同目录写新标注　② 审计只读，归档才复制 |
| **种子标本架** | 规划并提交拟共享的图片与标注，按物种检索和下载经审核公开的标本 | 规划只读本地文件；提交须经授权；下载会创建外部导出任务 |

应用的本地标注写回所选目录。本地保存、归档和向 SeedShelf 提交副本是独立操作。

## 一、轻标注

### 标签从哪来（本页最容易答错的地方）

候选标签 = **样本里的作物** + **你自己加的标签**，两者共存：

| 来源 | 怎么来的 | 能否删 / 改 |
| --- | --- | --- |
| 样本作物（自动） | `GET /api/labeled-samples` 读 `data/labeled_dataset/` 的子文件夹名 | 不能在界面删；要除名就把那个作物文件夹从样本里移走 |
| 自定义标签（手动） | 「管理标签」里填缩写 + 中文名，存 localStorage | 可以改名、可以删除 |

- 「标签只有 GL/FQ/HL/HG」这个说法**已经过时**：样本里有什么作物，标签栏就有什么。
- 打开页面自动读一次；读不到时退回内置四类，标签栏不会空着。
- **刷新按钮**（标签栏「刷新」）＝重读样本文件夹。归档完一批新数据后点一下，
  新作物立刻出现在标签栏，**不用刷新整个页面**。
- 缩写是写进 JSON `label` 字段的真实键，不翻译；中文名只用于显示。

### 写出的标注长什么样

- 与 LabelMe 5.x 同构：`{ version, shapes[{label, points, shape_type:'polygon'}], imagePath, imageHeight, imageWidth }`。
  桌面 LabelMe 能打开，制作数据集页也能直接转 YOLO。
- **空图写 `shapes: []`**，等价于 YOLO 的空 `.txt`（0 行），表示「这张图确认没有目标」。
  与「还没标过」用**文件是否存在**区分，两者不要混。

### 左侧「历史标注库」读什么

`GET /api/labeled-library` 同时读两处**磁盘实时**来源，不复制文件：

- 平铺库 `data/labeled_dataset/<作物>/`
- 归档池 `data/datasets/<id>/<作物>/images/<train|val>/`（要求目录自带清单：`dataset.json` 或 `protocol.json`）

同一作物两处都有时以平铺库为准。所有分组**默认折叠**（一个作物就 200 张），行内不显示来源小标。

### 「一个作物文件夹 = 一个类」

平铺样本的约定：`GL=0 FQ=1 HL=2 HG=3`，其它作物一律 `0`。
可用 `node tools/check-labeled-label-ids.mjs` 复查，当前 20/20 通过。

## 二、后处理

这个子页原来叫「转换器」，只有格式互转。归档加进来之后改名「后处理」——
它现在做的是「把一份标注弄干净再交给下游」：转换 + 归档。

### ① 格式互转

- 方向：`JSON → TXT`（LabelMe 转 YOLO）或 `TXT → JSON`。
- 只转换标注，**不动图片、不删除源文件**；目标已存在时默认跳过，勾「覆盖已存在」才覆盖。
- 类 ID 由 JSON 里每个 shape 的 `label` 决定，不需要另外选作物。

### ② 归档到样本（重点）

三步，刻意分开：

```
选目录 → 审计（只读）→ 看 blockers/warnings → （可选）交给 Harness 复核 → 归档（写入）
```

- **审计只读**：返回 `ok / crops[] / blockers[] / warnings[]`，一个字节都不写。
- **只有 `ok=true` 才让点「归档」**；服务端 apply 时会**再审计一遍**，防止界面传了改过的路径。
- 一次误点不能把格式不对的数据写进样本 —— 否则制作数据集页会在很久之后才报「未登记的类别」。

#### 目标格式（判断依据就在这几条）

```
data/labeled_dataset/<作物>/
├── <名>.jpg / .jpeg / .png / .webp
└── <名>.txt                                        ← 同名配对，**落盘一律是单类 YOLO TXT**
```

- **一层平铺**：图片与同名标注在同一个作物文件夹里，没有 `images/`、`labels/` 中间层。
- **源可以是 LabelMe JSON，但落盘一定是 TXT**。归档负责把 JSON 按 `imageWidth/imageHeight`
  归一化成 YOLO 多边形，首列写 0（「一个作物文件夹 = 一个类」）。
  > 这里踩过坑：以前对 JSON 走「原样保留」，把 JSON 正文直接写进 `<名>.txt`。
  > 归档页显示成功，下一段建集页按 `.txt` 当 YOLO 解析，第一行是 `{`，
  > `Number('{')` 是 NaN，报「TXT 首列不是合法的类别编号」——
  > 错误出现在另一个页面，很难追回归档这一步。
- 转换失败的标注（如多边形坐标超出图片范围）会**整张跳过**并记进 `skipped`，
  连图片也不复制 —— 不留「有图无标签」的半成品。
- 源目录可以是两种形状：
  - `<folder>/<作物>/<名>.jpg` —— 整批归档（多个作物）；
  - `<folder>/<名>.jpg` —— 单作物平铺，作物名取文件夹名（或页面上「只归某一类」里填的名字）。
- 审计会拒（blockers）：
  - 有图没有同名标注（逐条列出前几个文件名）；
  - 标注格式不对：YOLO 首列不是整数、坐标非数字或超出 0—1、坐标数不是偶数或 <6；
    LabelMe 缺 `imageWidth/imageHeight/shapes`、`shape_type` 不是 `polygon`、点少于 3 个；
  - 作物名为空、超过 40 字、含不允许字符，或用了保留名（`test` / `images` / `labels`）；
  - 一个「图片 + 标注」配对都没有。
- 审计只警告不拒（warnings）：
  - 标注没有同名图片（不会复制）；
  - 同批里有内容完全相同的图片（`sha256` 相同）；
  - 同一作物混用 `.json` 与 `.txt`；
  - YOLO 里出现多个类 ID；
  - 空标签（0 行）；
  - 样本里已有同名文件（归档时跳过）。

#### 写入规则

1. **只增不改**：样本里已有同名文件一律**跳过并记账**，绝不覆盖 —— 那是用户正在标注的成果。
2. **类 ID 统一写 0**：平铺样本是「一个作物文件夹 = 一个类」。外来标签首列可能是它自己做
   数据集时的编号（比如 Corn 是第 3 类），照搬会让建集时读错类。
   所以 YOLO 首列一律改成 `0`，几何内容逐行保持原样；LabelMe JSON 原样保留（类名在 `label` 字段）。
3. **图片逐字节校验**：复制后比 `sha256`，不一致直接报错，不静默放过。
4. **记账**：追加写 `data/labeled_dataset/.archive-manifest.json`（只追加不覆盖，保留最近 50 次），
   记时间、来源目录、布局、每个作物复制多少对、跳过多少。

#### 归档完必须回轻标注点「刷新」

归档不会自动推送。新作物要出现在标签栏，得回「轻标注」点标签栏的**刷新**
（`GET /api/labeled-samples` 重新读样本）。这一步很容易漏。

### 「交给 Harness 复核」有什么用

本地审计只查**格式**（缺标注、坐标越界、JSON 结构）。语义问题查不了：
这批图是不是真的该作物、标注有没有明显错位、类别有没有边界混乱。
那个按钮会把审计结论 + 上面的格式约定一起交给 Harness，让它按同一套规则判断
「能不能归档 / 有没有必须先修的地方 / 本地审计抓不到什么问题」。

**它不会替你点归档。** 复核是给人看的第二意见。

## 三、LabelMe 的调用与保存

先核对 Python 解释器和标注源目录，再由用户决定是否启动本机 LabelMe。页面中的「启动」会调用 `POST /api/labelme`，不是网页预览。轮廓仍由标注者检查和修改，文件写回实际打开的目录。仅打开本页或填写路径，不算已经运行 LabelMe，也不算已经完成标注。

## 四、种子标本架 SeedShelf

种子标本架是标定菜单的第四项。研究者完成实例标注和轮廓复核后，可通过 SeedShelf 提交拟共享的图片和对应标注。本地保存或归档不会自动上传。下面的流程依据 `src/SeedShelfWorkbench.vue`、`seedshelfBridge.js` 和 `SEEDSHELF_SETUP.md`。

### 提交共享

1. 核对 `GET /api/seedshelf/config` 返回的服务地址，以及 `GET /api/seedshelf/health` 返回的 `live` 和 `ready`。服务在线并不表示已就绪，打开页面也不表示已提交。
2. 确认作物、species 和待分享的数据。`POST /api/seedshelf/plan` 只扫描本地配对文件并返回可上传与跳过项，不向外部服务发文件。上传计划不等于已经上传。
3. 上游收 JPG/JPEG、PNG 与非空 YOLO 多边形；WebP、空标注和退化多边形不能直接提交。轻标注中的合法空图与标本架要求非空多边形是两个不同场景，不要偷偷造轮廓或改图凑格式。
4. **图片和标注将离开本机。先取得用户对这批文件的明确上传授权，再调用 `POST /api/seedshelf/push`。** 不因为匿名上传无需账号就推断已获得分享许可。
5. 用 `GET /api/seedshelf/push` 查询终态，分别报告 `ready`、失败和跳过项。上传达到 `ready` 表示样本已接收，仍需由 SeedShelf 管理端审核；不能据此宣称已公开。不为截图、读说明或排查格式而执行上传。

### 检索和下载公开标本

1. 使用「下载」子页匿名检索。公开列表只包含 `state=ready` 且 `review=accepted` 的标本。使用 `GET /api/seedshelf/public/species` 查看物种，使用 `GET /api/seedshelf/public/assets` 按物种筛选标本。公开检索、预览和下载均不需要管理会话。
2. 选定标本后，通过 `POST /api/seedshelf/public/selection` 建立选择快照，再通过 `POST /api/seedshelf/public/exports` 创建导出任务。快照不是审核，也不改变标本的公开状态。
3. 等分包就绪后下载 ZIP，保存前核对分包大小和 SHA-256。文件包包含原图、YOLO 多边形标注和标本信息。建了任务、分包就绪、下载并保存成功，分别按实际状态报告。

Seed Vision Lab 不提供管理员登录或审核功能。管理员在 SeedShelf 上游审核标注；审核公开不代表这些样本已经过本文的实验验收。将公开样本用于建集前，仍需复查轮廓、映射类别编号，并按本次研究划分数据。

## 根据操作经验核对交付

回答要区分「未标注」「已确认无目标」「格式校验通过」「已归档」「已上传」「审核后公开」。归档或转换只改变明确授权的目标文件，不把类别编号换算误写为轮廓重新标注；源图与多边形几何内容应保留。列出实际输出目录、复制/跳过/失败数及下一步需要人工复查的内容，缺少现场记录时不填造成功数量。

## 常见问题

**问：标签栏里没有我要的作物。**
先点标签栏「刷新」重读样本；还是没有，说明 `data/labeled_dataset/` 里没有这个作物的文件夹 ——
去「标定 → 后处理 → 归档到样本」把它归档进来，或在「管理标签」里手工加一个。

**问：归档后轻标注里没看到新作物。**
点标签栏的「刷新」。标签是打开页面时读一次的，归档不会自动推送。

**问：审计通过了，归档按钮还是灰的。**
先确认审计报告确实是 `ok=true`（标题写「审计通过，可以归档」）。按钮的可用条件只有这一个。
刚改过目录内容的话，重新点一次「审计」。

**问：能不能覆盖已有的同名文件？**
不能，这是刻意的。要替换就先手动把样本里的旧文件移走，再归档。

**问：`data/datasets/clean_source` 那种带 `images/`、`labels/` 的目录能直接归档吗？**
不能。那是「全图池」布局，与样本的平铺布局不是一套东西，归档只认平铺。
把全图池铺进平铺样本用的是另一个工具：`node tools/fill-labeled-dataset.mjs`（预演为先，`--apply` 才写）。

**问：标注写回了哪里？**
你选的那个文件夹，同名 `.json`。应用不另存副本。
