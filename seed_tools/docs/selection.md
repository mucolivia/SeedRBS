# 在自己的训练中使用选图和回放

`python -m seed_tools.replay` 准备一个增量阶段的首个训练窗口。输入是已学旧类的分割模型和已有标注的训练图片。程序在这些图片上拟合结构 CNN，提取父模型的 P4 前景特征，再按新类和旧类之间的相似性排列候选图。Balance 分配旧图名额，MCL 在名额内替换困难图。它不需要论文实验目录。训练分割模型和应用蒸馏权重由调用者的训练器负责。

### 示例：已有小麦和水稻，新增大麦

父模型必须是本地 Ultralytics 实例分割权重，支持从分割头第二个输入读取 P4。旧类名称和编号必须与模型一致。每张图可以有多粒，每个多边形必须属于该目录的同一个类别。标签使用全局编号和归一化坐标。文件名可以跨类别重复。支持 JPG、JPEG、PNG 和 WebP。

```text
data/
  Wheat/images/train/001.jpg
  Wheat/labels/train/001.txt    # 每行以 0 开头
  Rice/images/train/001.jpg
  Rice/labels/train/001.txt     # 每行以 1 开头
  Barley/images/train/001.jpg
  Barley/labels/train/001.txt   # 每行以 2 开头
```

示意图每类只列一张。实际旧图总数至少要满足回放预算。在仓库根目录运行：

```bash
python -m seed_tools.replay --data data --order Wheat Rice Barley --stage Barley --parent wheat_rice.pt --output runs/barley01 --device cpu
```

输出目录必须是数据目录以外的新目录。`window_000/images/train` 和 `window_000/labels/train` 是新旧图及标注，`window_000/exposure_manifest.json` 记录每张图的来源。`selection/` 保存特征和排序，`mining/` 保存困难图表。`--cnn-run` 可以复用本阶段已核对的 CNN 目录。`--previous-cnn` 从上一阶段初始化新 CNN，要求保留旧训练记录。两种方式都需要带清单的目录，不能用论文末阶段的单个 CNN 文件代替。

| 参数 | 独立入口的行为 |
| --- | --- |
| `--order`、`--stage` | 由全局 ID 从小到大列出目录名。只读取当前类和排在它之前的训练目录。每阶段新增一类。 |
| `--replay-minimum` | 默认 70，可提高。每窗口旧图数为 `max(下限, round(新图数 × 0.5), 旧类数)`。候选文件不够时提示实际缺口。 |
| `--edge-cap` | 默认最多 21 张困难图。困难图包含在回放总数内，每类至少一半名额向上取整留给普通代表图。 |
| `--no-balance --no-mcl` | 只做选图，λ 全为 0。同一预算设置下旧图总数不变。单独使用 `--no-mcl` 保留 Balance。 |
| `--cnn-weight`、`--diversity`、`--quality-fraction` | 结构分支权重、多样性权重和质量图比例默认分别为 0.5、0.25 和 0.25。 |
| `--imgsz`、`--conf` | P4 与挖掘的输入尺寸默认 640。困难图挖掘置信度默认 0.25。 |

### 在自己的训练循环里刷新

```python
from seed_tools.replay import ReplayStage

stage = ReplayStage('data', ['Wheat', 'Rice', 'Barley'], 'Barley',
                    'wheat_rice.pt', 'runs/barley02', edge_cap=12)
images, action = stage.window()
# 训练器使用 images 及对应标签。完成一段训练后，再传入该轮 EMA 和验证指标。
# images, action = stage.window(metrics, checkpoint='ema_e010.pt', epoch=10)
```

每阶段保留同一 `ReplayStage` 实例。调用者决定何时刷新。首窗口可以传入父模型的 `metrics`，省略时从初始配额开始。反馈格式为 `{"per_class":{"Wheat":{"mAP50-95":0.8,"AP95":0.6}, ...}}`，需包含全部已见类和当前类。`action['lambda_by_class']` 交给支持 IRPD 的训练器。独立入口默认关闭论文中的 HG 阶段 HL 加权特例，可通过 `paper_pair=True` 显式启用。

### 已经计算好特征时使用 `replay_select`

算法版本为 `h_b7_p4_cnn_poincare_diversity_v1`。程序复用论文的 P4 余弦距离与 CNN Poincare 距离稳定排序，再按 D3 质量排序插入部分样本。默认 CNN 权重 0.5、多样性权重 0.25、D3 比例 0.25。

## 何时调用

旧类候选图和当前新类支持图已有固定特征时调用。输出是每个旧类的完整排序，不是训练窗口。回放配额由 Balance 决定，MCL 可以在该总预算内替换困难图。

```json
{"fixture_id":"demo-selection"}
```

正式输入可用 `{"artifact_id":"registered-selection"}`，也可使用 `{"input":{...}}`。一个请求只选一种输入来源。

## 输入字段

| 字段 | 含义和限制 |
|---|---|
| `target` | 当前新类名称，不能出现在 old_classes 中 |
| `old_classes` | 有序旧类名称，不能为空、不能重复 |
| `records` | 与特征行一一对应，每行含 id、class_name、split；可含 d3_quality_score |
| `p4` | N×D 的有限数矩阵，来自固定父模型的归一化前景特征 |
| `poincare` | N×K 的有限数矩阵，每行范数小于 1，来自对应结构 CNN |
| `cnn_weight` | 可选，0 到 1，默认 0.5 |
| `diversity` | 可选，0 到 1，默认 0.25 |
| `quality_fraction` | 可选，0 到 0.5，默认 0.25 |

所有记录的 split 必须是 train，不允许验证、测试和未来类。记录 ID 全局唯一。按旧类分别计算距离。较大的候选池分块计算距离并逐次更新多样性惩罚，运行时间仍随单类候选数近似平方增长。输入记录中的标签或特征由调用者负责准备与核验。

## 输出

程序把完整 `selected` 排序写入 `full_result_artifact`。MCP 和 CLI 返回精确 `selected_counts`、`selected_total` 与每类前 3 项 `selected_preview`，预览不代表候选总数。`input_source` 与 `input_sha256` 用于追溯。

调用 `artifact_verify` 时可带 `pointer=["selected","旧类名称"]`、`offset=0`、`limit=3` 查看经过整文件哈希核验的一页。limit 只能为 1 到 5。完整清单仍在本地 JSON 产物，不依赖聊天窗口展示，以免 DSH 长结果裁剪造成误计数。

`mode=cached_feature_ranking` 表示本次调用对已有特征排序，`feature_extraction_executed` 和 `training_executed` 均为 `false`。组装新窗口时，请核对候选容量、来源哈希和类别 ID。

## 错误与校验

形状不一致、非有限值、重复 ID、类缺失和非训练划分会失败。原函数对照使用历史真实 `joint_features.npz`，排序与原始选图清单逐 ID 比较，同时核对 D3 插入。来源见 SOURCES.md。
