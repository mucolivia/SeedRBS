# 选图工具 replay_select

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

所有记录的 split 必须是 train，不允许验证、测试和未来类。记录 ID 全局唯一。当前工具最多处理 2500 行，距离矩阵随候选数平方增长，不为方便扩大内存预算。输入记录中的标签或特征由调用者负责准备与核验。

## 输出

程序把完整 `selected` 排序写入 `full_result_artifact`。MCP 和 CLI 返回精确 `selected_counts`、`selected_total` 与每类前 3 项 `selected_preview`，预览不代表候选总数。`input_source` 与 `input_sha256` 用于追溯。

调用 `artifact_verify` 时可带 `pointer=["selected","旧类名称"]`、`offset=0`、`limit=3` 查看经过整文件哈希核验的一页。limit 只能为 1 到 5。完整清单仍在本地 JSON 产物，不依赖聊天窗口展示，以免 DSH 长结果裁剪造成误计数。

`mode=cached_feature_ranking`，`feature_extraction_executed=false`，`training_executed=false`。LLM 不得声称提取了 CNN 特征或完成训练。把返回排序写进新的窗口之前，需要核对候选容量、来源哈希和类 ID。

## 错误与校验

形状不一致、非有限值、重复 ID、类缺失和非训练划分会失败。原函数对照使用历史真实 `joint_features.npz`，排序与原始选图清单逐 ID 比较，同时核对 D3 插入。来源见 SOURCES.md。
