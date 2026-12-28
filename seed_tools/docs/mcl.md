# 论文 A4 的 MCL v3.1

论文的 19 类 A4 主实验在三个随机种子下都使用 MCL v3.1。训练入口和独立工具共用[同一份代码](../algorithms/mcl.py)。训练时先用父模型给旧类训练图打分。第 10 轮和第 20 轮结束后，用当前 EMA 模型重新计算难度，供下一个窗口使用。到第 30 轮结束时不再刷新。

自有数据可直接调用 [ReplayStage](selection.md)。该入口允许指定刷新时机、图像尺寸、置信度和困难图上限。下面介绍底层函数的用法。

## 在自己的训练循环中使用

准备一个有序的旧类训练图清单 `rankings`，按类别名分组。每行包含配对的 `image`、`label` 路径及 `image_sha256`、`label_sha256`。文件放在各类的 `images/train` 和 `labels/train` 中。图像文件名在旧图池中唯一，标签是使用全局类别编号的 YOLO 多边形。`names` 按模型的全局类别编号排列。

以下是接入训练循环的示例。`base` 是提供 `domains` 和 `action(metrics)` 的 Balance 控制器。训练器提供父模型、每个窗口的 EMA 权重和逐类反馈。输出目录 `out` 使用新的 `Path`，每阶段创建一次控制器，以保留困难图使用次数。

```python
from seed_tools.algorithms import mcl

hard = mcl.mine(parent, rankings, names, out / 'initial.json', device=0)
controller = mcl.RefreshMCL(base, rankings, hard, names, out / 'mining', device=0)
metrics = parent_metrics
for window in range(3):
    action = controller.action(metrics)
    images, rows = mcl.materialize(data_root, stage, rankings, action, out / f'window_{window:03d}')
    # train_window 代表调用者的训练函数。它从上个窗口继续训练十轮。
    ema_checkpoint, metrics = train_window(images, action)
    if window < 2:
        controller.refresh(ema_checkpoint, (window + 1) * 10)
```

`mine` 用 Ultralytics 预测旧类训练图，输入尺寸为 640，置信度阈值为 0.25。它以框 IoU 做一对一匹配。漏检、错类或定位不足的实例都能让整图进入候选池，即使该图的平均难度低于 0.15。已见类验证指标用于调配名额和保护弱类，不用验证图挖掘难例。

`refresh` 登记权重，下一次 `action` 执行挖掘并更新名单。`replay_rows` 返回本窗口的旧图顺序。`materialize` 复制新图、困难旧图和普通旧图，核对旧图及标注哈希后写出 `exposure_manifest.json`。每个窗口使用新目录。MCL 自身无需作者的实验目录，复跑论文全链还需要匹配的上游选图、训练器和数据归档。

## 只计算回放名额

独立工具 `mcl_compose` 需要显式指定版本。论文主实验使用 `mcl_v31_dynamic_edges_guard_recovery_boundary_v1`。`mcl_legacy_round_20261110` 只用于核对早期实验。

## 历史 MCL

```json
{"fixture_id":"demo-mcl-legacy","version":"mcl_legacy_round_20261110"}
```

input 含 base 和 edges。base 包含 replay_total 与 domain_quotas，全部配额之和必须等于总量。edges 每项含 src、dst、capacity，表示父模型在旧训练图上测得的混淆边容量。接口不自动挖掘混淆边。

历史规则先取 `round(总量*0.3)` 名义预算，再逐边独立 round 分配，从源类普通图配额中扣除。因此困难图可能超出名义 21 张。已有历史窗口出现 24/22/22 张，程序保留 strict_edge_cap_met=false，不修饰为严格上限通过。普通图加困难图仍保持原总量。

## v3.1 预算内分配

```json
{"fixture_id":"demo-mcl","version":"mcl_v31_dynamic_edges_guard_recovery_boundary_v1"}
```

input 包含 base、rankings、hard，可选 state 和 metrics。rankings 是按类有序候选清单，每行以 image 的文件名识别图片；文件名全局唯一。hard 每行含 source_id、score、lane，必须属于该类训练候选池。

每类普通 top 排名图至少保留原配额的一半并向上取整。困难图总上限为 21，按类归一化困难度分配，同类优先选择历史使用次数少的图片，不增加回放总量。

state 保存 exposures、previous、guard、recovery。metrics.per_class 使用 0 到 1 的 mAP50-95。类别低于 0.50 或下降超过 0.20 时暂停其困难图；恢复到 0.70 后保留一个全普通图窗口。参数来自原 v3.1，不由 LLM 重调。

## 测试与复核

`mcl_compose` 只接收已有的 `hard` 表，返回 `mining_executed=false` 和 `refresh_executed=false`。注册任务 `mcl_mine` 单独执行 YOLO 推理，见 [execution.md](execution.md)。

在仓库根目录执行以下命令。训练窗口测试使用模拟预测，检查刷新后入选图片的变化。仅与历史源码对照的两项测试需要研究归档，缺少原文件时会标为跳过。

```bash
python -m unittest seed_tools.tests.test_mcl_runtime seed_tools.tests.test_algorithms.MclTests
```

有配套实验归档时，可用各阶段父模型和 e10、e20 保存的困难图表复算三个窗口。按原顺序比较 `replay_rows` 与 `exposure_manifest.json` 中去掉 `current` 后的记录，逐项核对角色、类别、文件名、选择原因和图像及标注哈希。三个 seed 的 54 个增量阶段共 162 个窗口，12,456 条回放记录均一致，其中 2,476 条为困难图。这里按使用次数计数。另在 GL 阶段用 seed 202608281 的父模型和两个 EMA 权重对同一批 16 张旧图实际推理，48 条难度记录与归档一致。
