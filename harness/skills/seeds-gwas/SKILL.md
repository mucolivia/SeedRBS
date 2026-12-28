---
name: seeds-gwas
title: GWAS 分析
page: gwas
order: 4
summary: 将材料级表型与 VCF 样本对齐，校验输入，调用 PLINK 和 GEMMA，并按性状读取关联结果与曼哈顿图。
when_to_use: 核对材料编号、准备表型表、执行关联分析、查看显著位点和历史批次或解释论文甘蓝纹理结果时。
apis:
  - GET /api/environment
  - GET /api/gwas/inputs
  - GET /api/gwas/files?kind=vcf|table
  - GET /api/gwas/tools
  - POST /api/gwas/validate
  - POST /api/gwas/run
  - GET /api/gwas
  - POST /api/gwas/manhattan
  - GET /api/gwas/history
---

# 材料级表型与全基因组关联分析

GWAS 的分析单位是材料。研究者在页面选择基因型和表型文件，HARNESS 按当前工作区调用校验、分析和绘图接口。询问论文结果时引用 §4.5、图 9 和表 S9a 至 S9e。分析自有材料时以所选批次的输入与逐性状结果为准。

## 检查环境与输入

1. 使用当前应用地址，请求 `GET /api/environment`、`GET /api/gwas/inputs` 和 `GET /api/gwas/tools`，核对数据根目录、PLINK、GEMMA 和绘图解释器。工具位置可通过 `GWAS_PLINK`、`GWAS_GEMMA`、`GWAS_PYTHON` 配置。使用 Windows 版 GEMMA 时核对其运行库。
2. 通过 `GET /api/gwas/files?kind=vcf` 和 `GET /api/gwas/files?kind=table` 获取可选文件。常用目录是 `data/GWAS/VCF/` 和 `data/GWAS/CSV/`。若列表为空，先确认工作区和实际文件位置。使用用户指定的 `.vcf`、`.vcf.gz` 及 CSV 或 TSV 表。
3. 测量页的 `phenotypes.csv` 默认每图一行，`features.csv` 每个检出实例一行。先建立图像与材料的对应表。同一材料有多张图或多个实例时，按研究设计聚合，另存每份材料一行的表，让 IID 对应 VCF 样本编号。记录聚合方式、有效实例数、缺失值和剔除原因。

## 校验与运行

将实际选中的工作区路径作为 `vcf` 和 `phenotype` 传给 `POST /api/gwas/validate`。读取 `ok`、`issues`、`warnings`、`matched` 和 `traits`。逐项核对：

| 字段 | 含义及检查方法 |
| --- | --- |
| `genotype.sampleCount` | VCF 中的样本数量，核对样本标题及重复编号。 |
| `phenotype.rows`、`phenotype.samples` | 表型记录行数与不同样本数。存在重复 IID 时，先确认重复测量或录入错误。 |
| `matched` | 两表匹配的唯一材料数。列出未匹配 ID，并核对前导零、大小写和命名规则。 |
| `traits` | 可分析的性状。按已匹配材料核对每列的有效值、变异和缺失比例。 |

列数不一致时检查分隔符、引号和含逗号的字段。`ok=false` 时返回具体问题，修正输入后重新校验。若某项统计在当前版本中没有返回，从实际文件核对该项。

用户确认分析范围且校验通过后，向 `POST /api/gwas/run` 提交 `vcf`、`phenotype`、所选 `traits` 和新的运行名称 `name`。通过 `GET /api/gwas` 查询 `job`，记录运行 ID、状态、进度及逐性状结果。

PLINK 将 VCF 转换为 BED、BIM、FAM。平台按 FAM 顺序对齐表型向量。GEMMA 用 `-gk 1` 计算亲缘矩阵，再以 `-lmm 4` 逐性状分析。核对实际命令和日志中的输入、协变量及质控参数。结果目录为 `data/GWAS/runs/<id>/`，其中包括表型向量和 `output/` 中的关联表。

## 逐性状结果与历史记录

在执行有效位点检查的版本中，`done` 只表示至少一个性状有可用的 SNP 结果。逐项读取 `results[].assoc`、`nSnp`、`minP`、`lead` 和实时警告。记录非法 P 值行数 `invalidP`（若有）。若某性状没有有效位点，查看表型向量、有效材料数和 GEMMA 日志。

通过 `GET /api/gwas/history` 读取历史批次。`pipeline` 对应平台任务，`batch` 对应批次清单，`figures` 对应图件。历史 `manifest.json` 不保存这一整组警告或 `invalidP`。缺少可读清单时，报告中的历史状态为 `unknown`，再依据实际关联表和日志核实。

## 绘制曼哈顿图

把该性状返回的 `assoc` 传给 `POST /api/gwas/manhattan`。可设置 `title`、`threshold` 和 `output`。省略 `threshold` 时，程序以本次可分析位点数计算 `0.05 / N`。传正数时按指定 P 值绘线，传 `0` 时关闭阈值线。

核对 `thresholdSource`、`threshold`、`plottedPoints`、`chromosomes`、`minP`、`leadSnp` 和 `significantPoints`。阈值线的纵坐标为 `−log10(threshold)`。有有效检验但 `significantPoints=0` 时，报告该性状在所用阈值下未检出显著位点。`below1e5` 统计 P 小于 10⁻⁵ 的记录，另列多重检验校正后的显著数。使用返回的 `relative` 或 `url` 定位图件。

## 论文实例：甘蓝种皮纹理（AIIA §4.5）

论文以均匀局部二值模式（LBP）编码均值描述种皮纹理。表 S9a 记录 160 份基因型材料，其中 159 份具有有效表型。原始纹理记录含 2,374 个种子实例，关联分析匹配 1,803 个实例。

| 统计项 | 论文记录 |
| --- | --- |
| 有效检验与阈值 | 共 8,190,966 个有效检验。每个性状的 Bonferroni 阈值为 `0.05 / 8,190,966`，约 6.1043 × 10⁻⁹。 |
| 显著位点（表 S9b） | 5 个位点通过 Wald 检验阈值，其中 C4 上 4 个，C3 上 1 个。C4 主位点为 `C4-V3:6683999`，T 等位基因的效应估计为 +0.0084，P = 8.9553 × 10⁻¹⁰。 |
| 基因型分组（图 9e、表 S9d） | C/C、C/T、T/T 分别为 83、8、68 份材料。正文报告两组纯合材料的均值为 4.073 和 4.090。表 S9d 按三组报告中位数，依次为 4.07242333、4.07924091、4.09055899。 |
| 剂量与区间（图 9、表 S9c） | LBP 与 T 剂量呈正相关，ρ = 0.50，P = 1.5 × 10⁻¹¹。`Boc04g00657.1` 是距离主位点最近的转录本，相距 5,032 bp。论文将 `Boc04g00656` 列为候选基因，其错义变异 F29L 与主位点的连锁不平衡为 r² = 0.97。 |

交付当前分析时，逐性状列出材料数、有效检验数、P 值字段、阈值、显著位点数、主位点及结果文件。候选基因解释应注明所用参考基因组、注释和连锁证据的来源。
