# Balance 工具 balance_update

算法版本为 `wholebalance_matched_floor70_20261110`，对应等回放总量协议。Balance 调整旧类配额和 λ，总量比例 min=max=0.5。实际旧图目标为 `max(round(current_count*0.5),70,旧类数)`，没有旧类时为 0。

## 基本调用

```json
{"fixture_id":"demo-balance"}
```

Balance 关闭的 A1 必须使用 `enabled=false`，初始 λ 为 0，后续也保持 0。程序不会执行教师前向。Balance 开启时 λ 从 30 开始，根据反馈调整。

## 输入字段

| 字段 | 说明 |
|---|---|
| `names` | 完整且稳定的全局类别顺序 |
| `stage` | 当前新类，names 中位于它之前的全部是旧类 |
| `current_count` | 当前类训练图数量，正整数 |
| `capacities` | 每个旧类可用不同候选图数量，不包含新类 |
| `enabled` | 默认 true；A1 必须 false |
| `contexts` | 可选，每类的结构预测 prediction；其中第 3 个数表示小目标特征 |
| `metrics` | 可选，包含 per_class，全部已见类需有 mAP50-95 与 AP95，值为 0 到 1 |
| `state` | 首次省略，后续传上一次返回的完整 state |

`reference`、`previous`、`lambdas`、`revision` 和 A1 固定动作都包含在 state 中。不能只保存 λ，也不能把另一个阶段、类别映射或开关的 state 混入。预览复制输入状态，调用者需要明确保存下一状态。工具不会偷偷修改训练中的控制器。

## 输出与衔接

输出包含 `action` 和 `state`。action 中有 domain_quotas、lambda_by_class、replay_total 和历史原因字符串。原因字符串沿用原实现，含 increase_total 等名称，但本协议总比例被锁定，不代表实际放开了动态总量。

`teacher_required` 是动作诊断，不是已经运行教师；`training_executed=false`。容量不足明确失败，不用重复图凑够 70，不静默降低总量。

后续窗口先用固定评价器产生反馈，再把原 state 与反馈传入。A1 无反馈更新，固定动作重复返回。任何训练是否调用了 IRPD，需要另查训练日志和教师计数。

## 原函数对照

一致性实验按原 `WholeBalance`、`FixedBalance` 与 replay floor overlay 逐窗口复算，包括初始反馈、旧类 AP 下降和新类学习优先。历史动作与新接口配额和 λ 必须相同；源文件哈希保存在实验产物中。
