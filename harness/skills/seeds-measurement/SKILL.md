---
name: seeds-measurement
title: 表型测量
page: measure
order: 3
summary: 用所选分割模型预测图片并导出逐实例与逐图表型。论文比较使用公开或算法生成的参考掩膜；使用这些结果时应报告与参考的一致性，不称为对人工真值的准确度。
when_to_use: 需要换模型对比同一批图片的分割/表型差异、要从任意图片文件夹批量提表型数值、要核对某次预测的检出实例数与产物、或问「为什么这个模型 nc 是 19」「输出目录在哪」时。
apis:
  - GET /api/prediction
  - POST /api/prediction
  - GET /api/prediction/browse?path=
  - GET /api/prediction/gallery?path=
  - POST /api/prediction/measure
  - GET /api/prediction/measurement/archives
  - GET /api/prediction/measurement/archive?id=
  - GET /api/prediction/measurement/phenotypes.csv
  - GET /api/prediction/measurement/features.csv
  - POST /api/prediction/raw/view
  - POST /api/prediction/raw/delete
  - POST /api/prediction/labelme
---

# 表型测量 · 总结

## 它做什么

一条链走完三件事：**选模型 → 选图片 → 出描边 → 算表型**。

- **模型不写死**：不再是「只能 GL-1280」。页头（`WorkspaceToolbar`）的「当前模型」下拉
  列出全部可执行分割的条目，选中哪个就用哪个。
- **图片不写死**：输入文件夹可以是工作区内任意目录（`/api/prediction/browse` 逐级浏览）。
- **结果是真的**：预测跑完直接给**描边图廊**（原图上叠预测掩膜），不是只给数字；
  再点「开始测量」才由这些掩膜算出表型。
- `features.csv` 只给检出的实例写行。`phenotypes.csv` 每图仍有一行，`detection_state` 区分 `ok`（有检出）、`no_detection`（零检出）和 `missing_label`（缺标签）。目前零检出和缺标签的 `instance_count` 都写 `NA`，不能据此把两种状态合并或自行补成 0。

## 页面上能改的东西

| 控件 | 作用 | 边界 |
| --- | --- | --- |
| 当前模型（页头下拉） | 决定用哪个模型 | 只列 `isSegmenter !== false` 的条目 |
| 权重 `checkpoint` | 同一模型可能有多份已登记权重 | 只列**磁盘上真实存在**的 |
| 输入文件夹 | 任意图片目录 | 必须有 JPG/PNG/WEBP/BMP |
| 输出文件夹 | 预测产物的父目录 | 不能与输入父目录相同 |
| `imgsz` | 推理尺寸 | 320–2048 且为 32 的倍数 |
| `conf` / `iou` | 置信度 / NMS IoU | 都须 0 < x ≤ 1 |

`nc` 只读显示：由该权重训练目录 `args.yaml → data yaml` 读出，读不到显示 `—`，
不会拿默认值假装。

## 产物长什么样

每次预测新建一个 `prediction-<时间戳>-<随机>` 目录，**绝不覆盖上一次**：

```
<输出父目录>/prediction-20261116.../
├── YOLO预测结果/          原始 YOLO TXT（每图一份）
├── 描边结果/              原图 + 预测掩膜叠加，图廊读这里
├── manifest.json          yolo_predict.py 写的 names / images / scores
├── params.json            ★ 本次用的 imgsz / conf / iou / 模型 / 来源（事后可查）
└── 测量结果/
    ├── <图名>.jpg         ★ 与原图**等尺寸**的标注图（轮廓 / 编号 / 比例尺）
    ├── <图名>.txt         该图的逐实例文字指标（与旧版拼在图下的内容一致）
    ├── phenotypes.csv     ★ 逐图宽表：FID/IID、detection_state 和性状列
    ├── features.csv       逐实例明细（核对用）
    ├── features.json      汇总（instances 等）
    └── manifest.json      来源、模型、参数、张数与生成时间
```

**`测量结果/<图名>.jpg` 保持原图尺寸，不改尺寸、不拼文字面板。**

这条以前反过：旧实现会在原图**下方拼一整块逐实例指标面板**（每实例 9~10 行 × 17px），
GL 一张十几粒的图面板就上千像素高、比图还高 —— 测量结果成了「图 + 一大片黑底小字」，
缩略图里几乎全是黑块，被当成「测量时把图改了」。

现在图上只留需要**看**的：实例轮廓 + 编号、最大 3 个实例的尺寸标签、
右下角比例尺、左上角一行 `N instances | X px/mm` 汇总。
逐实例完整指标（含 `MM d=…mm` 行）写在同名 `.txt` 里，想核对就打开文本。

> 改过 `draw_preview` 之后，**磁盘上旧的 `测量结果/*.jpg` 仍是旧样式**（带黑底面板）。
> 要看新样式必须重跑一次测量 —— 它不是显示层能修的，是产物本身的问题。

`phenotypes.csv` 的列式可作为 GWAS 输入表的起点。当前测量每张图汇总一行，FID 和 IID 默认均取图像文件主名（不含扩展名）。这些编号不是材料映射，平台不会自动归并同一材料的多张图。`features.csv` 是逐实例明细，可用来核对单粒测量值或按研究设计重新汇总。

下载地址也对应分开（名字与内容一致）：

| 要什么 | 端点 |
| --- | --- |
| 逐图表型宽表 | `GET /api/prediction/measurement/phenotypes.csv` |
| 逐实例明细 | `GET /api/prediction/measurement/features.csv` |

`params.json` 是给「换模型对比」用的：`imgsz` / `conf` / `iou` 只作为命令行参数时，
产物里没有任何一处能读回它们；现在落在输出目录根上。

## 内置示例图：`public/samples/phenotype/`

页面第一次进入时（还没有本次预测结果）会显示**两张示例图**，只在登记过的模型上出现，
其余模型是空占位：

| 图 | 作用 |
| --- | --- |
| `A4-s18-grade-mm.jpg` | **分级叠加图，x 轴是毫米**（三个尺寸指标共享一条 mm 轴，未归一化） |
| `A4-s18-0000_mother_train_GL_26.jpg` | **描边 + 比例尺标注**，看清 1000μm 标尺怎么变成 mm |

| 项 | 值 |
| --- | --- |
| 目录 | `public/samples/phenotype/`（静态资源，`npm run build` 会复制进 `dist/`，随包分发） |
| 已登记模型 | `paper:A4:s18`（A4 = 选图 + Balance/IRPD + SeedSAM + MCL v3.1） |
| 生成脚本 | `tools/make_phenotype_sample.py`（`--kind all / grade / outline`） |
| 元数据 | 同名 `.json`：来源权重、imgsz/conf/iou、`px_per_mm` 分布、区间命中率、逐实例 mm |
| 登记处 | `src/PredictionWorkbench.vue` 的 `PHENOTYPE_SAMPLES` 常量 |

**为什么不在 `output/` 里**：`output/描边结果`、`output/测量结果` 每次预测都会重写或清空，
示例图放进去留不过一天；而且 `output/` 不进发布包。`public/` 是静态资源目录，
既能在 `dist` 里保留，也能被助手按 `/samples/phenotype/...` 直接读到。

**为什么只给 A4 挂**：宁可空着，也不要把 A4 的图挂在 A2/A1 的页面上 ——
那正是「所有模型都是一张图」这个误解的来源（预测产物目录名固定、不含模型名，
换模型不重跑就会看到上一个模型的结果）。

### 为什么示例分级图是 mm，而页面里常见的是 px

这是被问过的问题，答案不是「系统不做物理标定」，而是**那份归档本身没有 mm 列**：

| 归档 | 有 `_mm` 列吗 | 指标下拉表现 |
| --- | --- | --- |
| `paper-GL118-Fig4-7`（页面默认挂的） | **没有** —— 来源是外部 `instance_features.csv` 导入 | 只有 `*_px`，看起来像「全是像素」 |
| `GL-20261120` | **有**（`px_per_mm` 93–94） | 有 `equivalent_diameter_mm` 等 |

所以示例图用 `GL-20261120` 重绘，x 轴落到 `Value (mm)`。
三个尺寸指标同单位，**不做 min-max 归一化** —— 归一化会把绝对尺寸藏起来
（1.7mm 压成 0.46），而示例的作用恰恰是让人看到「毫米是多少」。

**判断一份数据能不能出 mm**：看 `features.csv` 表头有没有 `px_per_mm`。
没有就是这份数据没做过比例尺定标，重跑一次测量（`measure_prediction.py`）才会算出来。

重新生成：

```cmd
python tools\make_phenotype_sample.py
```

用「本机装了 torch / ultralytics / opencv 的那个解释器」。**不要照抄某个人的
conda 路径** —— 换台机器必然不存在。不确定用哪个时问 `/api/environment`，
它回的是当前生效的解释器（`python` 留空时由它自动探测）。

脚本顺序不能换：**先定标，再推理/绘图**。检不出比例尺就直接退出 ——
「没有比例尺的示例图」等于在示范只有像素值，与这个示例的目的相反。

换图 / 换模型时，除了重跑脚本，还要同步改 `PHENOTYPE_SAMPLES` 的
`grade` / `outline` 路径与 `label`，以及它的 key（key 就是模型 id）。
细节与该目录踩过的两个坑（`loading="lazy"` 不加载、百分比双 `%`）见 `README.md`。

> 引用时写明：示例图的 mm 值来自**自动检出的比例尺**，可作为「怎么读」的示范；
> 但任何论文数字都必须回到 run 产物，不能拿这张图当证据。

## 论文权威表型数值（引用只能来自这里）

论文三作物比较使用不同来源的参考。蚕豆使用公开 SAM2.1 结果，水稻使用 MetriFuse 发布的算法掩膜和测量值，葡萄逐粒参考是自动 MobileSAM 掩膜。该比较计算的是与这些参考的匹配、误差或一致性，不是对三作物人工真值的准确度验证。引用 nMAE、F1 或覆盖率时，需同时说明使用的参考来源。

问「表型测得准不准」时，答案来自论文 §4.4，**不是某次 run 的产物**。
`data/measurements/**` 下的 `features.csv` 是一次实际测量的记录，可以引它做证据，
但它的 nMAE 与论文值不相等是正常的 —— 不要互相「校正」。

| 指标 | 论文值 | 出处 |
| --- | --- | --- |
| 三作物（各 8 张训练图）整体 nMAE | **1.220%** | §4.4 |
| 水稻 + 葡萄 七性状整体 nMAE | **1.24%** | §4.4 |
| 相对六个分割基线的误差降幅 | **66.34%–92.71%** | §4.4 / Fig. 9b |
| 实例匹配覆盖率 | **99.76%** | §4.4 |
| mask F1@0.50 / F1@0.95 | **99.06% / 86.25%** | §4.4 |
| DINOv3+LoRA（每作物 20 图）nMAE | 3.68% | §4.4 |
| SimCIS+DINOv3（每作物 20 图）nMAE | 16.97% | §4.4 |

对比 YOLOv5m+SAM（重跑 SeedRuler 流程），752 张测试图：

| 指标 | YOLOv5m+SAM | Seed-RBS | 变化 |
| --- | ---: | ---: | ---: |
| 多余实例 | 1006 | **176** | 降 82.50% |
| 漏检实例 | 206 | **23** | 降 88.83% |
| 零多余且零漏检的图 | 368 | **652** | — |
| 12 性状平均 nRMSE | 2.2699% | **1.5118%** | 降 33.40% |
| 12 性状平均 nMAE | 1.2198% | **1.1496%** | 降 5.75% |

**不要编造逐性状数字。** 正文只给了上述汇总值；七个性状（长、宽、面积、周长、
长宽比、离心率、圆度）与全部 26 个性状的相关性见 Fig. 8 / Fig. 9，逐点数值不在正文里。
要报单个性状必须现场从产物 CSV 算，并注明「本机重算，非论文表值」。

## 调用方式

```bash
H='Origin: http://127.0.0.1:5178'

# 现有模型 / 权重 / 上一次 job
curl -s -H "$H" 'http://127.0.0.1:5178/api/prediction'

# 浏览目录
curl -s -H "$H" 'http://127.0.0.1:5178/api/prediction/browse?path=data/labeled_dataset'

# 起预测（异步；随后轮询 GET /api/prediction 看 job.state）
curl -s -X POST -H "$H" -H 'Content-Type: application/json' \
  -d '{"model":"<模型 id>","checkpoint":"<权重 id>","source":"data/labeled_dataset/GL",
       "output":"data/predictions","imageSize":640,"confidence":0.25,"iou":0.7}' \
  'http://127.0.0.1:5178/api/prediction'

# 看描边图廊
curl -s -H "$H" 'http://127.0.0.1:5178/api/prediction/gallery?path=<上面返回的 output>'

# 算表型（异步），完成后下载
curl -s -X POST -H "$H" 'http://127.0.0.1:5178/api/prediction/measure'
curl -s -H "$H" 'http://127.0.0.1:5178/api/prediction/measurement/phenotypes.csv' -o phenotypes.csv
```

另外三个辅助动作：`raw/view`（把原始 TXT 转成 LabelMe JSON，供人工改）、
`raw/delete`（删原始 TXT）、`labelme`（直接用 Labelme 打开这批图）。

## 量的是哪份轮廓

研究人员可检查预测类别与轮廓，必要时转回 LabelMe 校正。人工校正不是强制步骤。开始测量后应按记录区分原始预测、部分校正与全部图像均有校正，不能把任意一项写成整批均经人工确认。旧版曾出现以下断链：

- LabelMe 把修正写回 `YOLO预测结果/<图名>.json`；
- 而 `measure_prediction.py` 只认 `<图名>.txt`；
- 旧代码固定读 `YOLO预测结果/txt/`（`raw/view` 挪进去的**原始预测**备份），
  于是人工改了半天，测量用的还是原始轮廓。

现在的规则（`predictionRunner.js::correctedLabels()`）：

| 主目录的 JSON | 判定 | `labelSource` |
| --- | --- | --- |
| 不存在 | 用户没进 LabelMe 环节，直接用原始预测 | `raw` |
| 存在，但内容与 `txt/` 里的原始 TXT 一致 | **只是点了「查看原始结果」，一个字都没改** | `raw` |
| 至少一张图的内容与原始 TXT 不同 | 真的动过手 | `corrected` / `partial` |

- **「有 JSON」不等于「人工确认过」。** 只点「查看原始结果」时，系统会把原始预测
  转成 JSON 铺在那里等用户去改——文件存在，但没人动过。把这种当成确认后的轮廓，
  等于凭空把 `labelSource` 写成 corrected。
  判定办法：用 `txt/` 备份里的原始 TXT 重新生成 JSON，再与主目录那份逐 shape 比内容。
- `partial` 表示部分图改过、其余仍是原始预测。说成 `corrected` 会让人以为整批都确认了。
  `测量结果/manifest.json` 的 `labels` 段同时给出 `correctedImages` / `untouchedImages`。
- 校正目录 `测量结果/校正标签/` **每次清空重建**。以前只覆盖当前存在的 JSON，
  于是「先测一次 → 删掉一张 JSON → 再测」会读到上一轮留下的旧 TXT，
  那张图用的是已经不存在的标注，而覆盖检查照样通过（因为旧文件在）。
- 一张都没改过时，不会生成空的「校正标签」目录，`labelSource` 保持 `raw`。
- 转换不完整会**报错挡住测量**，不退回原始 TXT —— 静默退回会让人以为量的是修正后的轮廓。
  报错会点名是哪张图、哪个类名。
- JSON 里的 `shape.label` 是**类名**，要按本次预测的 `names` 反查回类 ID，
  否则 `features.csv` 的 `class_id` 列全是错的。

## 会真的被拒绝的情况

- 输入文件夹没有图片，或有**同名不同扩展名**（YOLO TXT 会互相覆盖）。
- 输出父目录与输入相同。
- 预测或测量已有任务在跑（「预测正在运行，请等待完成」）。
- 权重不在该模型的已登记清单里。
- 主目录有 JSON 但转不回 YOLO（类名不在预测类别表里、坐标超出图片范围），
  或缺某张图的校正标签 —— 前者是标注和模型对不上，后者是标注没补齐。

## 常见问题

**问：换模型之后结果能直接对比吗？**
只有在**同一批输入图片、同一 `imgsz`/`conf`/`iou`** 下才能比。换了这些参数就不是同一条件，
报告时必须写清这三个参数。

**问：`nc=19` 但只检出几个类，是不是坏了？**
不是。`nc` 是输出头类数，跟这一次检出多少类无关。判断好坏看描边图与 `features.json` 的实例数。

**问：测出来的数值能当真实尺寸用吗？是像素还是毫米？**

**分两种情况，不能一句话答死** —— 取决于这张图有没有被读到比例尺：

| 情况 | 输出列 | 能不能当真实尺寸 |
| --- | --- | --- |
| 图里有红色 `1000μm` 比例尺，且被检出 | `*_px` **和** `*_mm` / `*_mm2` 两套都有 | **`*_mm` 可以**当物理尺寸用 |
| 没检出比例尺 | 只有 `*_px`，`px_per_mm` 为空 | 不能，只有像素 |

比例尺由 `scale_bar.py` 逐图检测（红色、横长、纯度三重判据），因为同一种种子会在
不同放大倍数下拍摄（例如 HG 的 `_scale07` 文件，标尺只有未标记文件的约 70% 长）。
所以**必须逐图读**，不能拿一批图共用一个换算系数。

面板上会写明定标状态：`{n} 张已定标 · {px} px/mm`；如果部分图没比例尺，
会单独提示「另有 {n} 张没有比例尺，只有像素值，**不能与已定标的行直接比较**」。
报告里必须照抄这个状态，不要把 px 行和 mm 行混在一张表里排名。

`maturity_proxy` / `wrinkle_index` 则是另一回事：它们**任何情况下都是外观代理量**，
不能读成成熟度或皱缩度预测；拿它们做 GWAS 性状必须写明是代理量。

**问：和 GWAS 页怎么接？**

1. 核对图像文件主名与材料编号的对应关系。只有在每图对应一份独立材料、且默认 IID 已与 VCF 样本编号一致时，当前宽表才可直接进入 GWAS 输入校验。
2. 如果一份材料有多张图像，按研究设计把逐粒或逐图测量值归并为每份材料一行。不能只把多行改成同一个 IID，也不要无条件平均各图均值。生成单独的材料级表，保留原始导出与图像至材料的映射。保留 `NA` 与零检出、缺标签的区分，不自行补值。
3. 将材料级表放进 `data/GWAS/CSV/`，VCF 放进 `data/GWAS/VCF/`，或在 GWAS 页选取实际文件。按 `seeds-gwas` 先校验 IID 是否和 VCF 样本一致，再核对材料数、可用性状和警告。表头相同不能代替样本对齐。

**问：旧的 `GlMeasurement.vue`（固定 GL-1280 那套）还在吗？**
文件还在仓库里，但**没有挂到页面上**（`App.vue` 里那行已注释掉）。
现在表型测量页用的是 `PredictionWorkbench`，支持任意模型与任意图片。
不要把它当成本页的现行能力去描述。

## 历史测量归档：不跑预测也能看结果

每次测量都落盘成一个目录，就在数据根的 `data/measurements/<id>/` 下。
所以**分级（GradePreview）只读 CSV**，不需要先跑一次预测：

| 接口 | 作用 |
| --- | --- |
| `GET /api/prediction/measurement/archives` | 列出全部历史归档（按时间新→旧，跳过没有 `features.json` 的目录） |
| `GET /api/prediction/measurement/archive?id=<归档id>` | 读单个归档，返回形状与「刚跑完的测量」一致 |
| `GET /api/prediction/measurement/phenotypes.csv?archive=<id>` | 下载归档里的宽表；先核对归档的记录单位与材料编号，再决定是否可用于 GWAS |
| `GET /api/prediction/measurement/features.csv?archive=<id>` | 下载归档里的逐实例明细（每行一个检出实例） |

两个 CSV 接口的 `archive` 参数可缺省：缺省时返回当前会话刚测完的那份。
归档 id 会做路径校验，`../` 这类越界写法一律拒绘 —— 归档目录在数据根之内，不允许指到外面。

归档里同时存着 `effective_normalize`（这次实际用的归一化开关）与 `values`（原始测量列）。
两者**必须一起看**：只看 `values` 而不看归一化状态，会把「归一化过的宽度」
当成物理尺寸去比。

## 归一化之后别看视觉宽度判断离散度

分级页可以拖动区间看分布与比例。有一个被真实误读过一次的点：

> **归一化之后几条曲线看起来一样宽，不等于它们的离散程度相同。**

归一化是把每条曲线按自己的均值/范围重新标尺，视觉宽度被拉平了。
要比较「谁更不均匀」，**不要看视觉宽度** —— 看表里的 **SD** 或 **IQR**（四分位距）。
报告里写「变异更大/更小」时必须挂在 SD 或 IQR 上，不能拿图上曲线宽度当依据。
