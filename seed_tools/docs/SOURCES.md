# 算法来源与依赖

下表列出各模块与研究归档中原始实现的对应关系。源码对照测试从归档中读取指定函数，将相同输入分别交给原函数和仓库实现。

| 新模块 | 原实现 |
|---|---|
| algorithms/selection.py | `过程结果/CIL_20260910/h_series/h_unified_selection.py` 的 rank_fused 与 D3 插入；`g_series/representation.py` 的 Poincare 距离 |
| algorithms/structure.py | `h_final_features.py`、`h_cnn.py`、`representation.py` 和 `train_visual.py` 的训练集分组、结构回归及图像预处理，改为显式传入类别顺序 |
| algorithms/replay_selection.py | `build_similarity_memory.py` 的 P4 前景池化、`h_cnn_poincare.py` 的共享尺度映射和 `d3_memory.py` 的质量评分。每个候选池只含单一类别，类频率项归一化后为零。 |
| algorithms/balance.py | `h_series/h_final_train.py` 的 allocate、WholeBalance、FixedBalance；`.opencode/hb19-last4-floor70-exec-20261110/controllers.py` 的 floor overlay |
| algorithms/irpd.py | `hb19-relabel-3seed-20261109/compat/instance_region_kd.py` 中的实例解码、原型捕获和区域 KL。模型工作台通过 `tools/a4_repro/dataset_training.py` 调用。 |
| algorithms/seedsam_runtime.py | `h_final_eval.py` 与 F 系列中的全图和 ROI 软场、MobileSAM 框提示、精修回退和逐类 raster AP。 |
| algorithms/seedsam.py | `F系列_边界精修/算法/f03d_common.py` 的 band_masks、conservative_mask；上述执行目录 semantic_route.py |
| algorithms/mcl.py | 论文 A4 使用的 MCL v3.1 来自 `hb19-mclv3-gl-s281-20261111/mcl.py`，包括困难图挖掘、窗口刷新、保护与恢复、分配及训练图组装。旧版逐边 round 来自 `v_link_runner.py`。这些名称用来追溯来源，运行 MCL 不需要原文件。 |

依赖包括 NumPy、PyTorch、OpenCV，真实神经推理适配还用 Ultralytics 与 MobileSAM。DSH 集成通过可选 MCP 插件运行，本包不包含或分发 DSH 桌面二进制与账号凭据。

项目许可见根目录 `LICENSE`。Ultralytics、MobileSAM 和其他第三方组件的许可与来源见 `THIRD_PARTY_NOTICES.md`。

内置样例使用合成数据。论文的 A4 末阶段权重、选图 CNN 和 MobileSAM 位于 `workspace/data/model/library/seed-rbs-19class-a4/`。研究数据和训练归档可向通讯作者申请。本地注册表和运行日志可能含有机器路径，分享前请核对内容。
