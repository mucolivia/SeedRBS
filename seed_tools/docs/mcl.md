# MCL 工具 mcl_compose

调用必须给出 `version`，程序不默认把历史 A4 替换为改进版。可选值为 `mcl_legacy_round_20261110` 和 `mcl_v31_dynamic_edges_guard_recovery_boundary_v1`。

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

## 与刷新和训练的区别

新增的 `mcl_mine` 对已授权训练候选池执行真实 YOLO 前向，返回逐实例困难图表。registered-gpu 训练任务还会在 e10/e20 以当前 EMA 重新挖掘，完整流程见 [execution.md](execution.md)。本页的 mcl_compose 仍只计算预算动作，不能混称两种操作。

v3.1 原完整算法会在反馈点用当前 EMA 学生刷新挖掘表。本工具只接收给定 hard 表并更新动作和状态，返回 `mining_executed=false` 与 `refresh_executed=false`，不能据此声称执行了动态神经挖掘。刷新后的 hard 表须另行登记，并保留父权重哈希和训练图来源。

`action.domain_quotas` 是扣除困难图后的普通配额，`edge_selected` 是困难图，二者共同构成原 base 总量。还需按 source_id 去重、核对标签和图片哈希，才能物化训练窗口。包装接口没有写训练图目录。

## 版本与结论

历史三 seed A4、MCL v2、v3 和 v3.1 是不同实验版本。接口一致性只验证原程序与封装在相同输入下相同，不保证更高 mAP 或更低遗忘，不把单 seed 改进结果拼进三 seed 统计。
