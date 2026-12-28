# Seed-RBS 类增量工具

`seed_tools` 提供选图回放、Balance、SeedSAM 和 MCL 的 Python 接口、命令行工具和 MCP 服务。可以先用内置样例查看输入和返回值，再换成自己的数据。

## 选择入口

| 任务 | 入口 | 主要输出 |
| --- | --- | --- |
| 为已有模型增加类别 | [模型工作台与训练脚本](balance.md) | 阶段权重、验证指标和回放记录 |
| 用已有模型和训练图准备回放 | [选图与回放](selection.md) | 图像、标注、来源清单和候选排序 |
| 比较原生掩膜与精修掩膜 | [SeedSAM 评价](seedsam.md) | 逐类 AP、掩膜 mAP 和精修记录 |
| 在训练窗口之间更新困难图 | [MCL](mcl.md) | 困难图名单及各类配额 |

## 运行内置样例

在项目根目录使用装有 NumPy、PyTorch 和 OpenCV 的 Python 环境。先列出当前版本、样例和已登记的本地数据：

```bash
python -m seed_tools.cli call catalog_query
```

将下面的内容保存为 UTF-8 文件 `request.json`：

```json
{"fixture_id":"demo-balance"}
```

```bash
python -m seed_tools.cli call balance_update --input request.json
```

查看返回的 `result.action`。这个样例的 `replay_total` 为 70，`domain_quotas` 列出各旧类的回放张数，`lambda_by_class` 列出蒸馏权重。连续更新时，将 `result.state` 传给同一阶段的下一次调用。

下列命令在 Bash 中可直接运行。也可以把每条命令的 JSON 参数保存到文件，使用上面的 `--input` 写法。

```bash
python -m seed_tools.cli call replay_select --json '{"fixture_id":"demo-selection"}'
python -m seed_tools.cli call balance_update --json '{"fixture_id":"demo-balance"}'
python -m seed_tools.cli call seedsam_refine --json '{"fixture_id":"demo-seedsam"}'
python -m seed_tools.cli call mcl_compose --json '{"fixture_id":"demo-mcl","version":"mcl_v31_dynamic_edges_guard_recovery_boundary_v1"}'
```

这些样例在 CPU 上处理合成输入。`replay_select` 对已有特征排序，`seedsam_refine` 根据已有掩膜和前景概率决定要修改的像素，`mcl_compose` 根据已有分数分配回放名额。从图像提取特征、运行 MobileSAM 或训练分割模型时，请使用上方的对应入口。

## 使用自己的数据

每次调用四个算法工具时，选择一种输入方式：

| 字段 | 用途 |
| --- | --- |
| `fixture_id` | 选择 `catalog_query` 列出的合成样例。 |
| `input` | 直接提交符合模块格式的 JSON 对象。 |
| `artifact_id` | 选择本地注册表中的输入。服务读取文件时会核对 SHA-256。 |

例如，在项目根目录的 `seed-tools.registry.local.json` 中登记一份选图特征。`path` 相对于注册表所在目录。把 `sha256` 和 `feature_model` 换成文件的实际哈希和模型版本。

```json
{
  "inputs": {
    "my-selection": {
      "tool": "replay_select",
      "path": "my-inputs/selection.json",
      "sha256": "填写文件实际SHA256",
      "provenance": {"split":"train", "feature_model":"填写模型版本"}
    }
  },
  "runs": {}
}
```

调用 `replay_select` 时传入 `{"artifact_id":"my-selection"}`。可用 `SEED_TOOLS_REGISTRY` 指定其他注册表。各模块的输入字段见[选图](selection.md)、[Balance](balance.md)、[SeedSAM](seedsam.md) 和 [MCL](mcl.md)。

## 读取结果

每次调用返回 `ok`、`trace_id` 和 `elapsed_seconds`。成功时读取 `result`，失败时查看 `error`。命令行在 `ok=false` 时返回非零退出码。

长列表的完整结果保存在 `full_result_artifact` 指向的文件中。选图总数见 `selected_total`，逐类数量见 `selected_counts`。用 `artifact_verify` 核对文件哈希，并通过 `pointer`、`offset`、`limit` 分页读取内容。

默认输出目录为 `output/seed-tools/`，可用 `SEED_TOOLS_OUTPUT` 修改。`state.sqlite3` 记录调用、计划、任务状态和文件索引。CPU 任务日志位于 `jobs/<id>/stdout.log`。输入和结果保存在本机，分享前请检查其中的数据和路径。

## MCP 与任务管理

在项目根目录运行 `npm run tools:mcp` 启动 stdio 服务。服务使用 `SEED_TOOLS_PYTHON` 或应用配置的 Python 解释器。Harness 中的工具名带有 `mcp__seed_cil__` 前缀，例如 `mcp__seed_cil__replay_select`。调用 `module_help` 并传入 `{"module":"replay_select"}` 可查看选图参数。

使用 `cil_plan` 生成计划，`cil_submit` 提交任务，`job_status` 查询状态。CPU 样例、已登记 GPU 任务和论文训练记录的调用方法见[任务执行说明](execution.md)。

`SEEDS_CIL_TOOLS=0` 可关闭 Harness 的类增量工具。对话记录位于 `output/harness-traces/`。关闭对话后，已提交的外部任务仍由调度器管理。算法来源与第三方组件见[来源说明](SOURCES.md)。
