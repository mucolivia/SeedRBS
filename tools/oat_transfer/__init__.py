"""`oat_transfer` 的最小兼容层（只为 `unwrap_model` 而存在）。

为什么需要这个目录
------------------
交付代码 `workspace/final交付文件/.../cil_shared/instance_region_kd.py` 里有：

    RUNTIME_ROOT = <开发机>\\experiment_versions\\GL_MOTHER_V1_20260830\\scripts\\b3_2to1_runtime
    sys.path.insert(0, str(RUNTIME_ROOT))
    from oat_transfer.routing import unwrap_model

`b3_2to1_runtime` 属于开发机的 `experiment_versions` 目录树，**没有随包分发**。
于是这份代码到别的机器就在 import 阶段 `ModuleNotFoundError: No module named 'oat_transfer'`，
报错位置在训练启动阶段，看起来像训练器坏了。

为什么放在 `tools/` 下
---------------------
`tools/newtrain_hyperparam_v2.py` 是训练入口，Python 会把**主脚本所在目录**放进 `sys.path[0]`，
也就是 `tools/`。所以把包放在这里就能被 `import oat_transfer` 找到，
**不需要改任何交付代码**。

三层兜底（从真实到内置）
-----------------------
1. 环境变量 `OAT_RUNTIME_ROOT` 指向真正的 `b3_2to1_runtime` → 用原实现
2. 本目录 → 用这里的等价实现（`routing.unwrap_model`）
3. 都没有 → `instance_region_kd.py` 里的内置实现（它自己也有一层 try/except）

所以即使在 `tools/` 不在 `sys.path` 的调用方式下也不会崩，只是走第 3 层。

明确声明：这是**移植，不是原实现**
----------------------------------
原 `oat_transfer` 可能还有 `set_domain_id`、`P4FeatureCapture` 等成员。本层只补了
`routing.unwrap_model`。若后续代码走到别的成员，会以 `ImportError` / `AttributeError`
**显式失败**，而不是静默给出错误行为。
"""

from .routing import unwrap_model

__all__ = ["unwrap_model"]
