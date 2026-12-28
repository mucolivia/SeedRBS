# Balance 工具 balance_update

## 训练自己的新增类别

在模型库选择 YOLO 实例分割父权重，在原训练页选择带旧类和新增类别的数据集。设置选图、Balance、SeedSAM 和 MCL，生成训练配置后开始训练。后台使用原脚本：

```bash
python tools/newtrain_hyperparam_v2.py --dataset data --init wheat_rice.pt --order Wheat,Rice,Barley --out runs/barley --device cpu --epochs 30 --lambda0 30 --allow-nontrivial-init
```

父模型中的全部类别按原 ID 保留，新增类别排在最后。各类别按 [选图示例](selection.md) 提供 `images/train`、`labels/train`，还需同结构的 `images/val`、`labels/val`。每个类别目录内的标注必须使用该类的全局 ID。每次调用新增一个类别。可用 `--preflight` 检查训练图数量、类别、验证标注和跨集合图像重复。选图使用完整旧类训练库，每窗口至少回放 70 张旧图。

初始 λ 默认 30。关闭 Balance 后，λ 固定为 0，旧图回放总预算不变。开启时，冻结的父模型提供教师特征。每 10 轮和末轮评价一次。开启 SeedSAM 用精修结果，关闭时用相同候选的原生结果。每阶段保留末轮权重，下一阶段继承反馈得分最高的窗口。MCL 在下一窗口前按当前 EMA 权重刷新困难图。

`seed_tools/algorithms/irpd.py` 只计算旧类实例掩膜内的空间 KL。每图最多 8 个旧实例，每个至少 4 个有效原型像素。先取类内实例均值，乘该类 λ，再除以全部旧类数。新类实例不参与蒸馏。每个批次的蒸馏项只加入一次。反馈文件记录配额、逐类 λ、累计教师调用数、蒸馏实例数和优化步数。训练结束可用 `train/weights/last.pt` 接下一阶段。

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

`state` 包含 `reference`、`previous`、`lambdas`、`revision` 和 A1 固定动作。预览使用输入状态的副本。下一窗口继续使用完整的返回状态。切换阶段、类别映射或开关时，请重新初始化状态。

## 输出与衔接

输出包含 `action` 和 `state`。action 中有 domain_quotas、lambda_by_class、replay_total 和历史原因字符串。原因字符串沿用原实现，含 increase_total 等名称，但本协议总比例被锁定，不代表实际放开了动态总量。

`teacher_required` 是动作诊断，不是已经运行教师；`training_executed=false`。容量不足明确失败，不用重复图凑够 70，不静默降低总量。

后续窗口先用固定评价器产生反馈，再把原 state 与反馈传入。A1 无反馈更新，固定动作重复返回。任何训练是否调用了 IRPD，需要另查训练日志和教师计数。

## 原函数对照

一致性实验按原 `WholeBalance`、`FixedBalance` 与 replay floor overlay 逐窗口复算，包括初始反馈、旧类 AP 下降和新类学习优先。历史动作与新接口配额和 λ 必须相同；源文件哈希保存在实验产物中。
