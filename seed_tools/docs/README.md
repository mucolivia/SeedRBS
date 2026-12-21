# 类增量工具使用说明

版本为 0.1.0。四个模块已提供 Python 接口、命令行接口和 MCP 工具。接口不会修改历史源码、数据、权重或冻结训练清单。根据用户追加授权，现增加只针对已登记任务的真实 GPU 提交，详见 [execution.md](execution.md)。历史训练协议仍不重启，未登记的训练不接受。

## 开始调用

先调用 `catalog_query({})` 查看版本，再用 `module_help({"module":"replay_select"})` 读取对应模块说明。DSH 中的名称带前缀，例如 `mcp__seed_cil__replay_select`。其他 MCP 客户端可以运行 `npm run tools:mcp`，传输方式为 stdio。

在 Seeds_app 目录运行以下命令。Python 需要 NumPy、PyTorch 和 OpenCV，具体解释器由配置文件的 `python` 或 `SEED_TOOLS_PYTHON` 指定。

```powershell
python -m seed_tools.cli call catalog_query
python -m seed_tools.cli call replay_select --json '{"fixture_id":"demo-selection"}'
python -m seed_tools.cli call balance_update --json '{"fixture_id":"demo-balance"}'
python -m seed_tools.cli call seedsam_refine --json '{"fixture_id":"demo-seedsam"}'
python -m seed_tools.cli call mcl_compose --json '{"fixture_id":"demo-mcl","version":"mcl_v31_dynamic_edges_guard_recovery_boundary_v1"}'
```

PowerShell 与 Python 版本可能影响命令行内引号，正式脚本可将参数写进 JSON 文件，使用 `--input request.json`。文件内容是工具参数对象，不是 shell 命令。返回的 `ok=false` 会使 CLI 以非零码退出。

## 输入与输出

算法工具接受 `fixture_id`、`artifact_id`、`input` 三者之一。`fixture_id` 使用公开的人造示例；`artifact_id` 引用管理员登记的哈希固定输入；`input` 接受数值、数组和数据对象。MCP 不接受任意文件路径、代码、输出路径或 shell 命令。

每次返回 `ok`、`trace_id`、`elapsed_seconds`，成功时包含 `result`，失败时包含 `error`。结果说明实际版本、输入来源和执行后端。`cpu-algorithm` 表示程序执行算法核心，不表示执行了神经网络或训练。

长数组会保存为完整 JSON 产物，向模型返回程序算出的总数、有限预览与 SHA256。`artifact_verify` 先核对整个文件，再按 pointer、offset、limit 返回小页；没有完整显示的预览不能被数作总量。`catalog_query` 同时列出已登记 input 和 run 的 ID，真实 input 通过 artifact_id 调用，人造示例才使用 fixture_id。

输入、完整输出、计划、任务状态和产物索引保存在 `output/seed-tools/state.sqlite3`。`calls` 表保存每次调用，`jobs` 表保存任务，`artifacts` 表保存 SHA256。CPU 任务另有 `jobs/<id>/stdout.log` 和 `EXIT=`。不要将含私有路径和对话的运行目录直接发布。

## 四个模块

| 工具 | 文档 | 当前开放的操作 |
|---|---|---|
| `replay_select` | [selection.md](selection.md) | 缓存 P4、Poincare 特征排序和 D3 插入 |
| `balance_update` | [balance.md](balance.md) | 完整控制状态下的配额与 λ 更新 |
| `seedsam_refine` | [seedsam.md](seedsam.md) | SAM 与软场缓存上的 F3d 像素决策 |
| `mcl_compose` | [mcl.md](mcl.md) | 历史 MCL 或 v3.1 的预算内分配 |

神经网络的特征提取、SAM 推理、困难图挖掘与完整训练属于不同操作。缓存核心与新增 seedsam_infer、mcl_mine、registered-gpu 计划要分开调用。算法工具返回的 `feature_extraction_executed`、`sam_inference_executed`、`mining_executed` 和 `training_executed` 不能被报告为 true，除非对应的程序确实运行。

## 任务闭环

首先调用 `cil_plan({"kind":"algorithm-smoke"})` 得到计划和哈希。然后把返回值原样用于 `cil_submit`，并提供自己的 `idempotency_key`。服务端只执行固定的四模块 CPU 人造示例，作为本轮预授权范围。

提交返回后，用 `job_status` 查看真实终态，再用 `artifact_verify` 核对产物哈希。重复同一个幂等键返回同一任务，不重复执行。此机制不是完整训练恢复器；进程中断时任务可能保持 running，必须先查日志，不自动重提。

`cil_plan({"kind":"paper-training","arm":"A4_FULL","seed":202608281})` 返回 blocked。原因包括原活动已完成、该历史活动提交未开放。新增工程 GPU 作业使用 registered-gpu，而非放开原协议。历史 passed 不重跑，网页原有训练通道也不能被模型拿来绕过检查。

## 接入 Harness

`harnessBridge.js` 为新 DSH 子进程生成独立的 `--patch` 文件，插入 `@deepseek-ai/dsh-mcp-client`，不修改全局 profile。补丁和 Python 路径由服务端生成，不由 LLM 拼接。`SEEDS_CIL_TOOLS=0` 可以关闭新工具。

网页模式仍保留原有通用工具，不能宣称完成系统级权限隔离。试验模式禁用 shell、文件写读、网页、子代理和通用工作流工具，实际发现的工具名单会写入试验结果并检查。运行容器或独立系统账户仍是更强的隔离方式。

完整且脱敏的 SDK 轨迹在 `output/harness-traces/`，包括工具事件和模型实际路由。API Key、authorization、cookie 等字段会脱敏，前端截断聊天记录不用于评分。对话停止只停止 DSH，不代表外部训练任务停止。

## 自己的数据与开源

可在 Python API 中直接传字典，也可由管理员配置 `seed-tools.registry.local.json`。工具只能按登记 ID 读取 JSON，读取前核对 SHA256，不能临时给出任意路径。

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

登记只证明文件内容固定，不证明数据划分、特征质量或论文性能正确。需要发布输入来源和划分审计。注册表、凭据、模型与运行日志不自动打包；算法代码和 Markdown 会进入应用包。第三方许可状态见 [SOURCES.md](SOURCES.md)，没有授权前不发布原始数据和权重。

## 验证范围

使用 `experiment-runner` 的独立清单运行单测、原函数对照、真实缓存重放和 Harness 试用。小规模试用只能证明对应任务能否完成，不能替代 100 个冻结任务的正式比较。实验报告应分别给出合成数据、真实缓存、神经推理和完整训练的数量。
