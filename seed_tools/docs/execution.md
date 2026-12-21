# 真实 GPU 执行与训练提交

本入口接受管理员已经登记并由用户授权的任务 ID，不接受 LLM 给出的 shell、任意权重路径、输出目录或训练轮数。历史 `paper-training` 协议依旧保护，不能借真实执行入口重启旧队列。

## 当前登记的工程任务

本次用户要求验证 tool 能否运行真实 SAM、MCL 挖掘和训练。登记任务为 SAM-INFER、MCL31-MINE、TRAIN-SMOKE、TRAIN30-GL，串行依赖，分别只授权一次。是否已经完成以 job_status 和实际日志为准，不以这份文档代替运行状态。

| 任务 | 操作 | 实际范围 |
|---|---|---|
| SAM-INFER | seedsam_infer | 现有父权重的 YOLO、MobileSAM 和 F3d，3 张真实图，不读取 GT 决定掩膜 |
| MCL31-MINE | mcl_mine | 全部已登记旧类训练候选，真实 YOLO 前向，逐实例匹配、MISS 与 BOUNDARY |
| TRAIN-SMOKE | cil_plan + cil_submit | 真实优化 2 步，检查双 worker、IRPD 教师与初始回放，不称完整训练 |
| TRAIN30-GL | cil_plan + cil_submit | 单 seed281、一个 GL 阶段，30 实际 epoch、无早停、70 张旧图、三窗口反馈 |

TRAIN30-GL 使用全量 65 张新类训练图，既有本臂父权重与同父模型选图缓存，只在新目录运行。MCL 为 v3.1，e10/e20 使用当前 EMA 权重重新神经挖掘。其 19 类评价面板每类取 1 张，共 19 张，不等于论文的 730 图评价或全 19 阶段训练链。best 与 e30 分开重载。单个完整工程任务完成不代表论文实验完整复现。

## 调用顺序

先用 `catalog_query` 获取 registered_gpu_tasks。每个条目提供 task_id、operation、spec_sha256 和用户授权范围。SAM 和 MCL 直接传精确任务 ID 与哈希。

```json
{"task_id":"SAM-INFER","spec_sha256":"从catalog读取实际值"}
```

训练先调用 `cil_plan({"kind":"registered-gpu","task_id":"TRAIN30-GL"})`，再把返回的 plan_id 和 plan_hash 用于 cil_submit，同时提供幂等键。哈希绑定任务、父权重、数据、源码和预算；不能把 confirm=true 当作授权，不能通过自然语言修改 epochs。

GPU 作业通过 experiment-runner 和 Windows Task Scheduler 独立运行，工具快速返回 `job_id=gpu:任务ID`。随后调用 `job_status({"job_id":"gpu:TRAIN30-GL"})`。返回 running 只代表任务正在运行，只有日志 EXIT=0、result.json 与真实产物全部齐备才可报告 completed。

结果可以生成 SHA256 产物，继续调用 artifact_verify 核验。SAM 掩膜以 NPZ 保存，MCL 的逐图挖掘记录以 JSON 保存，训练保留阶段权重、优化状态、e10/e20/e30 评价、回放图来源和教师计数。

## 持久化与保护

任务注册文件在私有 output 目录，调度清单和状态在独立 `.opencode` 目录。不同聊天会话共用该活动的提交数据库，重复任务 ID 返回原作业，不重复启动。失败任务由开发者检查日志、备份并显式修复，LLM 不能删除目录后重来。

任务启动前要求至少 9.5 GiB 可用 RAM、8 GiB 空闲 VRAM 和 6 GiB 磁盘。不足时明确失败，不能杀其他程序、改 AMP/batch 或降低门槛。GPU 作业串行，其他会话不能同时启动重任务。Python 模型导入仍需要可信本地权重，工具封装并不是恶意 checkpoint 的安全沙箱。

原图和标注只读使用，物化训练窗口使用副本，YOLO 缓存仅写本次目录。启动和结束核对源代码、权重、图片与标签哈希。长任务日志都有 EXIT 标记，Harness 对话停止不等于训练作业停止。用户需要停止任务时应通过受监督的任务管理处理，不能以退出聊天冒充取消训练。

## 尚未支持

目前不是任意数据上的无条件训练接口，也没有自动扩展到额外 seed、四类整链或全部19阶段。新任务必须由用户确认预算后登记，当前活动以外不能自增训练臂。运行报告要写清调用者、真实图数、轮数、模型版本和评价范围，不能只给“可用”二字。
