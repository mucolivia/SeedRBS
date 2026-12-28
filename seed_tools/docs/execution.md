# 任务执行与结果核对

在项目根目录运行 `python -m seed_tools.cli call catalog_query` 查看本机的样例和任务。`registered_gpu_tasks` 列出当前可用的 GPU 任务。使用自有模型和数据集训练时，按[训练指南](balance.md)操作。

## 选择任务类型

| `cil_plan` 的 `kind` | 用途 | 提交方式 |
| --- | --- | --- |
| `algorithm-smoke` | 在 CPU 上运行四个模块的合成样例。 | 使用返回的计划 ID 和哈希提交。 |
| `registered-gpu` | 运行本机已登记的任务。权重、数据、输出目录和训练参数由任务配置指定。 | 提供 `task_id` 获取计划，再提交计划。 |
| `paper-training` | 查看指定实验组和随机种子的论文协议。 | 只读，返回 `status=blocked` 和 `ready_to_run=false`。 |

## 运行 CPU 样例

1. 调用 `cil_plan`，传入 `{"kind":"algorithm-smoke"}`。
2. 从 `result` 复制 `plan_id` 和 `plan_hash`，再提供一个 `idempotency_key`，将这三个字段传给 `cil_submit`。用同一个键重试相同计划时，服务返回已有任务。
3. 将返回的 `job_id` 传给 `job_status`。任务完成后，用 `artifact_verify` 核对结果文件。

命令行传参示例见[工具使用说明](README.md)。如果程序中断，先查 `job_status` 和 `jobs/<id>/stdout.log` 中的退出码。

## 运行已登记的 GPU 任务

从 `registered_gpu_tasks` 中选择任务，核对 `operation`、`task_id` 和 `spec_sha256`。以下 ID 用于说明调用格式，实际可用任务以本机目录为准。

| 操作 | 调用方式 | 输出 |
| --- | --- | --- |
| `seedsam_infer` | 传入 `task_id` 和 `spec_sha256`。 | 检测结果和 NPZ 掩膜。 |
| `mcl_mine` | 传入 `task_id` 和 `spec_sha256`。 | 逐图困难样本记录。 |
| 训练 | 将 `{"kind":"registered-gpu","task_id":"TRAIN30-GL"}` 传给 `cil_plan`，再按上面的步骤提交计划。 | 阶段权重、评价结果、回放来源和教师调用次数。 |

例如，`seedsam_infer` 的请求格式为：

```json
{"task_id":"SAM-INFER","spec_sha256":"从 registered_gpu_tasks 复制该任务的哈希"}
```

已登记的任务由 Windows 任务计划程序调度。用返回的 `job_id`（例如 `gpu:TRAIN30-GL`）查询状态。停止 Harness 对话后，仍可通过 `job_status` 查询作业。

任务启动前会核对配置、文件哈希和资源余量。运行记录中的 `scope` 说明评价范围。以 `TRAIN30-GL` 为例，该任务只训练 GL 阶段，使用 65 张新类训练图，每窗口回放 70 张旧图。第 10、20 轮刷新困难图，训练共 30 轮。该任务的验证样例为每类 1 张，共 19 张。论文 19 类开发验证集为 730 张。

任务完成后查看 `result.json`、日志退出码和结果文件。用 `artifact_verify` 检查登记的产物。检查点应来自可信来源。
