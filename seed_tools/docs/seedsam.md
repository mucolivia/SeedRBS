# SeedSAM 精修与训练反馈

模型工作台的 SeedSAM 开关控制训练反馈使用的掩膜。开启时，评价程序对同一批检测候选计算原生和精修结果，用精修指标反馈和选模。关闭时使用 YOLO 原生掩膜。

## A4 主实验与补充表 S4d

| 用途 | 边界修正带宽 | 配置及读取方式 |
| --- | ---: | --- |
| 19 类 A4 主实验 | 1 像素 | [seedsam_a4_1px.json](../algorithms/seedsam_a4_1px.json) 的 `band_px`。训练反馈、独立评价和缓存掩膜修正共用这份配置。 |
| 补充表 S4d 敏感性实验 | 2 像素 | [seedsam_s4d_reference_2px.json](../../tools/a4_repro/seedsam_s4d_reference_2px.json) 的 `thresholds.band`。这是 e015、e025 的参照设置，保留原始参数搜索记录和 SHA-256。 |

S4d 文件原名为 `frozen_config.json`，其中 `train_dev_overlap_warning` 描述当时筛选配方使用的训练与开发划分。19 类 A4 的训练与开发验证划分见项目主页。A4 评价入口会拒绝把 S4d 参照文件用作运行配置。

## 运行评价

在项目根目录执行。示例使用模型库中的 `202608281` 权重和论文开发验证集。自有数据请替换 `--checkpoint` 和 `--dataset`，并确认标签编号与权重的类别顺序一致。

```bash
python tools/evaluate_seedsam.py --checkpoint workspace/data/model/library/seed-rbs-19class-a4/weights/seed202608281_window_e030.pt --dataset workspace/data/datasets/hb19_paper19_20261109 --split val --mode both --out output/check281
```

在 `metrics-both.json` 中，`native` 和 `f3d` 分别记录原生和精修指标。`meta.seedsam_profile`、`meta.seedsam_config_sha256` 和 `meta.band` 记录精修配置名称、文件哈希和带宽。验证集按图片内容去重，同类重复图保留按文件名排序的第一张。

## 边界修正过程

1. 整图输入尺寸为 640，保留置信度不低于 0.25 的候选。将检测框按宽、高分别向外扩展 40%，在 384 像素尺度重新推理。局部候选与整图候选须同类，框 IoU 至少为 0.5。
2. 整图和局部前景概率各占一半。局部匹配失败时使用整图概率。对融合概率做灰度导向滤波，得到边界修正所用的概率图。
3. 将原检测框向四周各扩展 8 像素作为修正区域。SAM 掩膜在该区域内须有前景，且与 YOLO 原生掩膜在整图上的 IoU 至少为 0.05。未通过时使用前景概率大于 0.5 的像素。若概率图无效，使用原生掩膜。
4. 通过检查的 `HG` 候选保留 SAM 掩膜。其他类别在边界内外各 1 像素范围内修正。外侧加入前景概率大于 0.75 的像素，内侧移除前景概率不高于 0.15 的像素。拟修改的像素总数超过区域内原 SAM 面积的 5% 时，取消该次修改并记录 `rejected_ratio`。

## 缓存掩膜修正 `seedsam_refine`

`seedsam_refine` 使用已计算的掩膜和前景概率。要通过 MCP 处理已登记的图像任务，使用 `seedsam_infer`，参数见[任务执行说明](execution.md)。

```json
{"fixture_id":"demo-seedsam"}
```

自有输入包含 `names` 和 `candidates`。`names` 是按类别编号排列的唯一名称列表。仅预测类别名称为 `HG` 且通过空间检查时直接使用 SAM 掩膜。每个候选的字段如下：

| 字段 | 含义 |
| --- | --- |
| `id` | 实例 ID |
| `class_id` | 模型预测的类别在 `names` 中的索引 |
| `box`、`confidence` | 原始检测框和置信度 |
| `sam` | 修正区域内的 SAM 二值掩膜 |
| `field` | 与掩膜对齐的融合前景概率图 |
| `frozen` | 同一区域内的 YOLO 原生二值掩膜 |
| `soft_valid` | 概率图是否有效 |
| `safe_ok` | SAM 掩膜是否通过空间一致性检查 |

按原图分辨率对齐 `sam`、`field` 和 `frozen`。空掩膜应设置 `safe_ok=false`。程序按输入顺序返回原始检测属性、`mask`、`reason` 和 `band`。`reason` 包括 `no_edit`、`ok`、`rejected_ratio`、`hg_sam_only` 和 `soft_or_frozen_fallback`。

`mode=cached_decision` 和 `sam_inference_executed=false` 表示本次调用复用了已有掩膜。论文 A3 和 A4 在训练过程中使用精修指标选择下一阶段的父模型。对已有权重运行一次评价时，结果对应所选权重和数据划分。
