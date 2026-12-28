---
name: seeds-measurement
title: 表型测量
page: measure
order: 3
summary: 用所选权重分割种子，复核单粒轮廓和比例尺，导出逐粒与逐图表型，并按参考来源解释测量误差。
when_to_use: 批量预测、复核或校正掩膜、测量种子性状、查看测量归档、比较分布或准备材料级表型表时。
apis:
  - GET /api/environment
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
  - POST /api/prediction/grade-chart
---

# 单粒分割与表型测量

表型测量以实例轮廓为单位，按类别、图像和实例编号记录大小、形状、颜色和纹理。先确认任务是处理新图像、校正已有预测，还是从归档读取结果。已有测量表可直接用于分布查看和分级。

## 选择输入与运行预测

1. 用当前应用地址访问 `GET /api/environment` 和 `GET /api/prediction`。从返回的模型库中选择实例分割模型及其权重，记录 `model`、`checkpoint` 和类别表。模型的 `nc` 表示输出类别数，本批次的检出类别来自预测记录。
2. 用 `GET /api/prediction/browse?path=` 选择工作区内的图像目录。确认文件可读、文件主名唯一，输出父目录与输入目录分开。先处理同名不同扩展名的图像，以免共用同一个标签文件。
3. 用户要求运行时，向 `POST /api/prediction` 提交 `model`、`checkpoint`、`source`、`output`、`imageSize`、`confidence` 和 `iou`。图像尺寸取 320 至 2048 内的 32 的倍数，两个阈值均在 `(0, 1]`。记录本次参数，比较模型时保持输入与阈值一致。
4. 用 `GET /api/prediction` 查询任务状态。预测完成后，将返回的输出相对路径传给 `GET /api/prediction/gallery?path=`，核对图像、实例编号和轮廓。默认预测导出 YOLO 原生掩膜。需要评价 SeedSAM 时，使用模型工作台技能中的双输出评价流程。

## 校正轮廓与运行测量

预测目录中的 `params.json` 和 `manifest.json` 记录模型、输入及参数。`YOLO预测结果/` 保存标签，`描边结果/` 保存叠加图。先复核相接种子、漏检、重复检出及背景误分。

`POST /api/prediction/raw/view` 准备可编辑的 LabelMe JSON。需要人工修改时，经用户确认调用 `POST /api/prediction/labelme`。保存后检查类别名、图像尺寸和多边形。`raw/delete` 会删除原始预测标签，仅在用户明确指定删除范围时使用。

向 `POST /api/prediction/measure` 提交测量。通过 `GET /api/prediction` 查看进度。程序比较编辑后的轮廓与原始 TXT，并以 `labelSource` 记录本次采用的标签来源：

| `labelSource` | 测量使用的轮廓 |
| --- | --- |
| `raw` | 原生预测。仅打开查看页生成的同内容 JSON 仍属此类。 |
| `partial` | 部分图像采用校正轮廓，其余沿用原始预测。 |
| `corrected` | 采用校正后的轮廓。人工复核覆盖范围另按标注记录统计。 |

如标签缺失或转换失败，列出图像主名、标签来源和错误字段。修正后再对同一批次执行测量。对比校正前后的结果时保留两次运行记录。

## 读取结果与计量单位

| 文件 | 记录单位及用途 |
| --- | --- |
| `features.csv` | 每个检出实例一行，用于复核单粒性状和重新汇总。 |
| `phenotypes.csv` | 每张图像一行。`FID` 和 `IID` 默认取图像文件主名。 |
| `features.json`、`manifest.json` | 汇总实例数、模型、来源和运行参数；以结果目录内的实际字段为准。 |
| `测量结果/` 中的同名图像和 TXT | 将轮廓编号与逐粒测量值对应。 |

若宽表带有 `detection_state`，`ok` 表示有检出，`no_detection` 表示有标签记录但零检出，`missing_label` 表示缺少标签文件。若缺少该列，按输入清单逐图核对标签文件和实例行。报告三种状态的数量，缺失性状保留为空或 `NA`。

按图像读取 `px_per_mm`。检测到 1000 μm 比例尺且标定有效时，像素长度除以 `px_per_mm` 得到毫米，像素面积除以其平方得到平方毫米。标尺缺失的图像保留像素单位。分别报告已定标与未定标图数。`maturity_proxy` 和 `wrinkle_index` 是外观代理量。

准备 GWAS 输入时，先用对应表把图像文件主名关联到材料编号。按研究设计汇总同一材料的多张图或多个实例，另存每份材料一行的表，核对 IID 与 VCF 样本编号。记录汇总方式、纳入粒数、缺失和剔除原因，再转交 GWAS 分析。

## 归档与分级

使用 `GET /api/prediction/measurement/archives` 列出 `data/measurements/` 下的可用归档。将返回的 ID 传给 `GET /api/prediction/measurement/archive?id=`。下载 `features.csv` 或 `phenotypes.csv` 时用 `?archive=<id>` 指定归档，省略该参数时读取当前任务。

通过 `POST /api/prediction/grade-chart` 绘制分布。拖动分级区间后记录性状、单位、纳入数量和区间比例。`values` 保存原始测量值，`effective_normalize` 记录绘图时采用的归一化状态。归一化之后几条曲线看起来一样宽时，比较离散程度应读取同单位原始数据的标准差（SD）或四分位距（IQR），不要看视觉宽度。

需要重新生成示例图时，在应用根目录运行 `python tools/make_phenotype_sample.py --help`，用 `--model`、`--image`、`--features` 和 `--out` 明确指定当前项目的输入与新输出位置。轮廓示例选用带可识别标尺的图像，分级示例选用含相应毫米字段的测量表。

## 论文结果与参考来源（AIIA §4.4）

**甘蓝人工参考（表 4、S8）。** 论文记录 26 项逐粒性状。在 93 张甘蓝图像上，分别按图像汇总自动掩膜与人工多边形所得的性状均值。适合采用人工多边形作参考的 23 项性状，Pearson 相关系数为 0.9441 至 0.9995。外接框长短边比、圆度和凸度保留自动测量值。相关系数描述图像均值的相关性，逐粒偏差按配对误差报告。

**公开数据的参考来源（图 8）。** 蚕豆使用公开的 SAM2.1 结果，水稻使用 MetriFuse 发布的掩膜和测量值，葡萄使用 MobileSAM 生成的逐粒掩膜。这里比较的是与各自参考的测量一致性，不是对三作物人工真值的准确度验证。

| 比较对象 | 样本及统计方法 | 结果 |
| --- | --- | --- |
| 水稻与葡萄的七性状误差 | 每种作物 8 张训练图。对共同匹配的种子比较长度、宽度、面积、周长、长宽比、偏心率和圆度，两作物等权汇总。 | Seed-RBS 综合 nMAE 为 1.24%，相对六个分割基线降低 66.34% 至 92.71%。 |
| 水稻与葡萄的检出和轮廓 | 623 张水稻和 67 张葡萄测试图，按整套测试图统计。 | 匹配覆盖率 99.76%，掩膜 F1@0.50 为 99.06%，F1@0.95 为 86.25%。 |
| 三作物整图计数 | 共 752 张测试图，对照为按 SeedRuler 重建的 YOLOv5m + SAM 流程。 | 多检从 1,006 降至 176，漏检从 206 降至 23。无多检且无漏检的图像从 368 张（48.9%）增加到 652 张（86.7%）。 |
| 三作物逐粒测量 | 对两种方法共同匹配的种子比较 12 项性状。 | 平均 nRMSE 从 2.2699% 降至 1.5118%，相对降低 33.40%。平均 nMAE 从 1.2198% 降至 1.1496%，相对降低 5.75%。 |

报告本次测量时给出模型、图像数、检出实例数、轮廓来源、标定情况和两份 CSV 的相对路径。报告方法比较时，同时给出参考来源、配对条件和统计单位。
