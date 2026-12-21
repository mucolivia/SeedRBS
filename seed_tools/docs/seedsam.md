# SeedSAM 工具 seedsam_refine

算法版本为 `f3d_semantic_hg_band1_20261110`，实现缓存 SAM 掩膜、冻结原生掩膜和软场上的 F3d 像素决策。默认 band 为 1 像素，t_keep 为 0.15，t_add 为 0.75，修改比例上限为 SAM 面积的 5%。

## 基本调用

需要执行 YOLO、MobileSAM 和软场构造时，请使用新增的 `seedsam_infer`，按 [execution.md](execution.md) 读取已授权任务的 spec_sha256 后提交，再检查 job_status。下面的 seedsam_refine 保持原来的缓存像素决策语义，不会悄悄启动 GPU。

```json
{"fixture_id":"demo-seedsam"}
```

输入无 GT。一个请求处理同一名称映射下的候选实例，输出顺序和数量不变。名称映射必须显式包含 HG 与 Cucumber，避免把旧版数字 3 的路由错用于新版 HG。

## 输入

顶层 input 包含 `names` 和 `candidates`。每个候选含以下字段。

| 字段 | 说明 |
|---|---|
| `id` | 固定实例 ID |
| `class_id` | names 中的类别索引，不能由 GT 选择 |
| `box`、`confidence` | 原始冻结框与检测置信度 |
| `sam` | 同一 crop 的 SAM 二值掩膜 |
| `field` | 同尺寸、0 到 1 的两尺度融合软场 |
| `frozen` | 同尺寸的原生二值掩膜 |
| `soft_valid` | 软场是否有效 |
| `safe_ok` | SAM 是否通过前置安全检查 |

safe_ok=false 时，程序返回有效软场 `field>0.5`，无有效软场则返回 frozen。安全 HG 候选只取 SAM；其他安全候选做保守边界修改。safe_ok=true 但 SAM 为空是无效输入，调用者应先将其标为不安全。

本接口不在 crop 外加像素，不改变框、类别、分数或实例顺序。软场、SAM 和冻结掩膜必须一一对齐，不能把 resized SAM 当作原分辨率 crop。

## 输出

每个候选返回 mask、reason、band 及原冻结属性。reason 保留原决策核心的 no_edit、rejected_ratio、ok 等名称，回退单独记录。

`mode=cached_decision` 和 `sam_inference_executed=false` 表示没有调用 MobileSAM 模型。该操作不能证明 SAM 权重、图像解码、框提示和软场构造都正确，也不能代替原始单图神经推理验证。

论文 A3/A4 中精修结果参与反馈和 best 选择。对已经训练好的模型后处理一次，不等于重新得到 A3 或 A4 的父链。报告应区分 raw、deployed、best 与 e30。

## 校验

测试对比原 `conservative_mask` 和语义 HG 路由，包括空候选、无修改、超过 5% 修改的拒绝、软场/冻结回退和 HG 专用分支。原图、权重和历史报告保持只读。
