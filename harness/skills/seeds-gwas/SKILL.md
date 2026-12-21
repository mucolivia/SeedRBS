---
name: seeds-gwas
title: GWAS 分析
page: gwas
order: 4
summary: 校验 VCF 与材料级表型表，由 Harness 调用 PLINK、GEMMA 和绘图程序。随包没有基因型或预跑 GWAS 结果；运行后查看逐性状结果和历史状态。
when_to_use: 需要对一批材料做 GWAS、出曼哈顿图、核对某个批次的显著位点/最小 p/样本对齐情况时。
apis:
  - GET /api/gwas/inputs
  - GET /api/gwas/files?kind=vcf|table
  - POST /api/gwas/validate
  - POST /api/gwas/run
  - GET /api/gwas
  - POST /api/gwas/manhattan
  - GET /api/gwas/history
  - GET /api/gwas/tools
---

# GWAS 分析 · 总结

## 它做什么

拿基因型 VCF + 表型表跑一遍关联分析，出曼哈顿图，并把每次结果登记到侧栏历史。

公开 GitHub 仓库不含 VCF、完整关联输出、表型输入表或 PLINK/GEMMA 二进制。下文提到的随包文件指历史 Windows 安装包。论文在 §4.5、Fig. 9 和表 S9a 至 S9e 报告甘蓝 GWAS 结果，并未把这些结果预置为软件运行记录。

页面没有「本地直接运行」按钮。研究者先选文件并校验，再把任务交给已配置的 Harness。Harness 负责调用接口，PLINK 和 GEMMA 执行统计流程，绘图程序生成曼哈顿图。界面可显示当前任务的步骤和结果，历史侧栏读取已保存的摘要，两者不等于完整、永久的工具日志。

## 输入放哪

> **路径基准**：所有相对路径都相对**数据根**（自包含包里是 `Seeds_app/workspace/`），
> 不是代码目录。`GET /api/gwas/inputs` 会自报这四个目录，以它为准。

| 类型 | 目录 | 说明 |
| --- | --- | --- |
| 基因型 VCF | `data/GWAS/VCF/` | 页面选择器默认起点 |
| 表型表 CSV/TSV | `data/GWAS/CSV/` | 同上 |
| 运行产物 | `data/GWAS/runs/` | 每次跑的结果目录 |
| 旧输入 | `data/GWAS/inputs/` | 仍可读，只是不再当默认 |

`data/GWAS/` 下面原本还有历史批次目录（`manhattan_plot/`、`manhattan_plots/`、`publication_figures/`）
与两份汇总清单（`gwas_summary.json`、`texture_gwas_summary.json`），侧栏「GWAS 结果」列的就是这些。
**允许选别处**（可浏览整个工作区）。选择器顶部有 `VCF 缓存` / `CSV 缓存` / `data/GWAS/inputs` 三个快捷入口。

### 随包不带基因数据（功能不受影响）

本发布包**不附带**基因型文件与已生成的关联结果 —— 这是发布方的选择，与功能可用性无关。
历史 Windows 安装包曾随附 `plink` / `gemma` 二进制。使用 GitHub 源码时需自行安装这两个依赖并准备输入文件。

具体表现：

- `data/GWAS/VCF/` 是空目录（只有一份 README）
- `manhattan_plot*` / `publication_figures` / `paper-GL159-*` / `*_gwas_summary.json` 不存在
- 侧栏「GWAS 结果」显示「批次 0 / 还没有跑过 GWAS」

**这些都不是故障，不要当成坏了去排查**。有基因型文件时一切照常：

1. 把 `.vcf` / `.vcf.gz` 放进 `data/GWAS/VCF/`（或工作区内任意位置，用选择器浏览过去）
2. 照常 `validate → run → 轮询 → manhattan`
3. 结果自动登记到 `data/GWAS/runs/`，侧栏历史随之出现

**不要劝阻用户使用 GWAS，也不必解释「为什么不带数据」** —— 用户想用就正常用，
他要放多少基因数据、跑什么性状，都由他自己决定。缺文件时只需说一句
「本包未附带基因型文件，请放入你的 `.vcf` / `.vcf.gz`」，然后继续。

现在包里实际可用的输入：

- **基因型：无**（见上）
- 表型表：`data/GWAS/CSV/` 下有 4 张（`texture_phenotypes.tsv`、`final_mask_phenotypes.tsv`、
  `new_algorithm_phenotypes.tsv`、`phenotypes_by_plant.csv`）。它们是**自动测量产物**，不含基因型信息。

下面的历史实测值（160 份材料、5 个性状各 159 个观测值）只是当年那份输入的记录：
**换过输入文件就必须重新 validate，不要照抄结论**。

### 表型表必须一行一份材料

表型测量页默认按图像输出 `phenotypes.csv`，FID 和 IID 来自图像文件主名。将逐图表接入本页前，先确认图像与材料的对应关系。多图属于同一材料时，按研究设计聚合，单独导出每份材料一行的表，并让 IID 对应 VCF 中的样本编号。改过任一输入后，对实际文件重新 `validate`，核对匹配材料数、性状和警告。详情见 `seeds-measurement`。

`validate` 会拦住两类会让结果变味的问题（都写进 `issues`，`ok=false`）：

**① 列数与表头不一致。** 常见原因是字段里含逗号却没加引号，或引号未闭合。
标准 CSV 里 `"note, with comma"` 是一个字段；不认引号的切分会把它拆成两格，
**后面所有列整体错位一格** —— `length` 那列读到的是备注片段，而 `traitsOf` 按 index
取值，错位后取到什么全看数据，恰好是数字就会被静默当成性状值。现在会先按引号解析，
再核对每行的列数。

**② 重复样本 ID。** 一行应只对应一份材料。同一个 IID 出现两行时，同一材料会被计入两次。
报错文案会给出重复个数、示例 ID，以及「N 行只对应 M 份材料」。

**性状只在「能对上 VCF 的材料」上统计。** 以前在全表上数，于是「只在没对上的材料里有值」
的列也被列为可分析；真跑时那些材料全被丢掉，该性状实际一个有效值都没有，得到一个空关联，
而校验早已放行。现在若匹配材料上一个性状都没有足够有效值，会明确阻断并指出
「全表统计时有 N 列看起来可用」。

**三个数字要分清，别互相顶替**：

| 字段 | 含义 |
| --- | --- |
| `phenotype.rows` | 表型表**行数**（含重复行） |
| `phenotype.samples` | **唯一**样本数 |
| `matched` | 与 VCF 对得上的**唯一**样本数 |

三者关系：`rows > samples` 说明有重复；`samples > matched` 说明有不属于该 VCF 的样本。

> 这里踩过两个坑，都在同一段代码里：
> ① 重复 IID 一路绿灯，`ok=true`，直到 GEMMA 把同一材料算两次；
> ② `extra` 用「行数 − 去重后的对数」算，分子带重复、分母去重，
> 于是明明全对得上也会报一句**假的**「有 N 行样本不在 VCF 里」，
> 把重复问题伪装成命名不匹配 —— 会把人带去查 ID 命名，方向完全错。

## 流水线（`gwasPipeline.js`）

```
plink --vcf <VCF> --make-bed --out geno --double-id --allow-extra-chr
  → 把 geno.fam 第 6 列改成 1        # 全是 -9 时 GEMMA 会报「analyzed individuals equals 0」
  → gemma -bfile geno -gk 1 -o kinship
  → 逐性状：gemma -bfile geno -p pheno_<trait>.txt -k kinship -lmm 4 -o gwas_<trait>
  → 汇总 output/*.assoc.txt（SNP 数、最小 p、p<1e-5 计数、Lead SNP）
  → plot_manhattan.py 出 PNG
```

工具路径的默认顺序是**先包内、再旧位置**：

| 工具 | 默认 | 覆盖变量 |
| --- | --- | --- |
| PLINK | `bin/plink.exe`（包内自带，35 MB） | `GWAS_PLINK` |
| GEMMA | `bin/gemma.exe`（包内自带，1.5 MB） | `GWAS_GEMMA` |
| Python（只用于出图） | `config.json` 的 `python`；没配时自动探测 PATH 与常见 anaconda 位置 | `GWAS_PYTHON` |

只有 plink/gemma 两个二进制是包内自带的；**Python 不随包**，
所以出图这一步依赖收件人自己装好解释器。

### 「文件在」不等于「能跑」（GEMMA 的 DLL）

`bin/gemma.exe` 是 MinGW 构建，**必须和它的一组运行期 DLL 放在同一目录**：

```
libgsl-19.dll  libgslcblas-0.dll  libopenblas.dll
libgcc_s_seh-1.dll  libstdc++-6.dll  libwinpthread-1.dll
libgfortran-3.dll  libquadmath-0.dll  zlib1.dll
```

缺任何一个，进程**根本不会启动**，退出码 `3221225781` = `0xC0000135` = STATUS_DLL_NOT_FOUND。
现场表现是「VCF 转 PLINK 成功 → 算亲缘矩阵秒失败」，非常容易误判成算法或数据问题。

所以判断 GWAS 能不能跑，**不要只看 `exists`**：

```bash
curl -s -H 'Origin: http://127.0.0.1:5178' 'http://127.0.0.1:5178/api/gwas/tools'
# 看 bins.ready（布尔）与 bins.gemma.loadable / bins.gemma.reason
```

`bins.*` 是真去启动一次二进制得到的结论（`loadable` + `reason` + `exitCode`）。
`GET /api/gwas` 的 `tools` 字段给同样的信息。

## 三个动作 + 一个轮询

| 动作 | 调用 | 什么时候用 |
| --- | --- | --- |
| 校验 | `POST /api/gwas/validate` | **必须先调**。返回 `ok / issues / warnings / matched / traits[]`；`ok=false` 不要继续 |
| 运行 | `POST /api/gwas/run` | 立刻返回 job，异步执行 |
| 轮询 | `GET /api/gwas` | 看 `state`（running/done/error）与 `results[]` |
| 出图 | `POST /api/gwas/manhattan` | 对 `results[].assoc` 出 PNG。**不传 `threshold` 就自动按 Bonferroni 画红线**（详见「曼哈顿图样式」）；传 `threshold: 0` 才不画 |

```bash
H='Origin: http://127.0.0.1:5178'
# 本包未附带基因型文件。下面的 <你的基因型>.vcf.gz 要换成用户实际放进
# data/GWAS/VCF/ 的文件名（或任意工作区内路径）。
curl -s -X POST -H "$H" -H 'Content-Type: application/json' \
  -d '{"vcf":"data/GWAS/VCF/<你的基因型>.vcf.gz","phenotype":"data/GWAS/CSV/texture_phenotypes.tsv"}' \
  'http://127.0.0.1:5178/api/gwas/validate'

curl -s -X POST -H "$H" -H 'Content-Type: application/json' \
  -d '{"vcf":"data/GWAS/VCF/<你的基因型>.vcf.gz","phenotype":"data/GWAS/CSV/texture_phenotypes.tsv",
       "traits":["lbp_uniform_mean_mean"],"name":"lbp-check"}' \
  'http://127.0.0.1:5178/api/gwas/run'

curl -s -H "$H" 'http://127.0.0.1:5178/api/gwas'                       # 轮询
```

## 结果与历史

- 已启动的运行在 `data/GWAS/runs/<id>/` 下写产物。按实际进度核对基因型中间文件、`pheno_<trait>.txt` 和 `output/` 的关联表。绘图成功后才有曼哈顿图。后端在任务结束时尝试写入 `manifest.json`，记录输入路径、状态、错误、样本匹配数和逐性状摘要。
- `done` 只表示至少一个性状有可用的 SNP 结果，不表示全部性状成功。实时状态会提示无结果性状，逐性状结果还可能有非法 p 值行数 `invalidP`。历史 `manifest.json` 不保存这一整组警告或 `invalidP`。报告本次运行时逐性状核对 `nSnp` 和实时警告；只看到历史清单时，不要把没记录的项目报成零或没发生。
- 侧栏 `GET /api/gwas/history` 收三类：`pipeline`（本页跑的）、`batch`（旧批次 `MANHATTAN_*_MANIFEST.json`）、`figures`（只有图片没清单的目录）。
- 新运行目录缺少或读不到清单时，历史状态为 `unknown`，不能按完成报告。
- 图片代理 `/api/gwas/history-image` 只放行工作区内 PNG。

## 曼哈顿图样式

复刻已确认满意的那版：蓝灰交替点、超阈值红点、**红色虚线阈值**、Lead SNP 白底圆角标注、
只留 y 向淡网格、`13×4.8` 英寸 `300 dpi`（输出 3900×1440）。

### 阈值：不传也会画

| 传入 | 行为 |
| --- | --- |
| **不传 `threshold`**（推荐） | 按本次结果的 `0.05 / 可分析 SNP 数` 自动算 Bonferroni，并画红色虚线 |
| `threshold: <正数>` | 用你给的值画线，超阈值的点变红 |
| `threshold: 0` | **明确不要**阈值线（脚注写 `no threshold`），只在做样式对比时用 |

两条硬约束，出图后要自己核对：

1. **即使 `hits=0`，红线也必须在** —— 它标的是判定标准，不是命中数。
   曾经出现过「默认 `--threshold 0` → 图上没有参考线、脚注写 `no threshold`」，
   与本文档不符，已修。
2. 红线位置 = `-log10(threshold)`。当本次 `minP` 大于阈值时，`hits=0` 是正确的运行结果。旧示例的 `minP=3.50e-7` 不代表论文的 LBP 结果。

### 返回字段

`POST /api/gwas/manhattan` 直接返回脚本的最后一行 JSON，重点看：

| 字段 | 含义 |
| --- | --- |
| `output` / `relative` / `url` | PNG 路径（绝对 / 工作区相对 / 可直接 `<img src>` 的代理地址） |
| `threshold` | 实际用的阈值；`null` 表示本次没画线 |
| `thresholdSource` | `bonferroni-auto`（自动算）或 `explicit`（你给的） |
| `significantPoints` | 超阈值点数（`hits`）。**0 不代表失败** |
| `minP` / `leadSnp` | 最小 p 与其位点，用于核对标注 |
| `plottedPoints` / `chromosomes` | 画了多少点、几条染色体 |

脚本的其它可选参数（要自己调时用）：`--max-points`（背景抽稀，显著点全留）、
`--title`、`--validity`（诊断性性状会标暗红标题）、`--footer`。

## 报结果时只认这次跑出来的

本包不附历史关联输出。本次运行的显著位点、最小 p 和候选基因应按本次结果报告。若用户问论文已报告的结果，应说明是论文结果，并引用 §4.5、Fig. 9 或表 S9a 至 S9e，不从空侧栏推断论文没有报告关联。

- 用户跑了，就报 `run` / `history` 返回的实际数字（`minP`、`lead_rs`、`n_p_lt_bonferroni` 等）
- 用户没跑，就如实说「本包未附带关联结果，需要你自己的基因型数据跑一遍」
- **不要凭记忆或论文印象编造位点、P 值、候选基因**；也不要拿别处的历史数字冒充本次结果

表型侧不受影响：纹理性状（GLCM 对比度 / 同质性 / 熵、均匀 LBP 均值、灰度偏度）
与按材料平均的做法，见本文件「它做什么」与 `seeds-measurement`；
那部分是自动测量产物，包里就有。

## 常见问题

**问：`hits=0` / `significantPoints=0` 是不是跑失败了？**
不是。它表示「没有任何位点超过 Bonferroni 阈值」。要区分两种情况：
- `minP` 大于阈值 → 数据本身没有强关联信号，这是**真实结果**，如实报告即可
- 图上**没有**红线 → 那才是样式 bug（应该自动画，见上节）

`p<1e-5` 的宽松计数（`p_lt_1e5`）可以一起报，用来描述信号强弱，但**不能**当成显著性结论。

**问：为什么页面没有「运行」按钮了？**
按要求去掉了本地跑。现在只有「交给 Harness 运行」：把路径、样本数、性状、接口用法一并交给它，
它按 `validate → run → 轮询 → manhattan` 走。要自己调也可以，接口同样对 Harness 开放。

**问：VCF 从哪来的？**
**本包没有附带**。`data/GWAS/VCF/` 只有一份 README，其余留给用户自己放。
需要跑关联分析时，让用户把 `.vcf` / `.vcf.gz` 放进那个目录，或指定工作区内任意路径即可，
流程与接口没有任何区别。不要凭空编造路径，也不要因为目录是空的说「GWAS 坏了」。
用户愿意用多少基因数据、跑哪些性状，都是他自己的事，正常配合就行。

**问：为什么侧栏「GWAS 结果」是空的？**
本包没有附带已生成的关联结果（曼哈顿图、显著位点列表、`lead_snp` 汇总）。
用户自己跑一次就会生成在 `data/GWAS/runs/`，之后 `history` 与 `history-image` 自然列得出来。
空侧栏是「还没跑过」，不是「功能缺失」。

**问：能不能直接读 `data/GWAS/assoc_files.zip` 里的大表？**
那约 4 GB，是历史归档，本包也没有附带。要有结果就走 `history` 与 `history-image`；
用户自己跑出来的新结果同样能被这两条接口列出来。

