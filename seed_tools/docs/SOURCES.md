# 代码来源与发布限制

本包从本地历史实现中提取无顶层副作用的算法核心。原文件不修改，测试独立读取原函数定义后执行，避免导入带训练、文件移动或删除入口的旧主脚本。

| 新模块 | 原实现 |
|---|---|
| algorithms/selection.py | `过程结果/CIL_20260910/h_series/h_unified_selection.py` 的 rank_fused 与 D3 插入；`g_series/representation.py` 的 Poincare 距离 |
| algorithms/balance.py | `h_series/h_final_train.py` 的 allocate、WholeBalance、FixedBalance；`.opencode/hb19-last4-floor70-exec-20261110/controllers.py` 的 floor overlay |
| algorithms/seedsam.py | `F系列_边界精修/算法/f03d_common.py` 的 band_masks、conservative_mask；上述执行目录 semantic_route.py |
| algorithms/mcl.py | `j系列/过程文件/V系列_阶段消融_20261102/code/v_link_runner.py` 的逐边 round；`.opencode/hb19-mclv3-gl-s281-20261111/mcl.py` 的实例困难度与 plan |

依赖包括 NumPy、PyTorch、OpenCV，真实神经推理适配还用 Ultralytics 与 MobileSAM。DSH 集成通过可选 MCP 插件运行，本包不包含或分发 DSH 桌面二进制与账号凭据。

发布前需确认用户原算法代码的著作权归属，并按实际安装版本检查第三方许可证。Ultralytics 的许可义务、MobileSAM/SAM 代码和权重许可需分别核对。当前目录未擅自套用 MIT，不代表已经完成对外发布许可审核。

人造 fixture 可用于开发示例；原始图片、标注、模型和真实缓存不随包分发。管理员本地注册表和实验日志含私有路径，不应提交公开仓库。实验清单记录源文件 SHA256，便于核对提取和验证的版本。
