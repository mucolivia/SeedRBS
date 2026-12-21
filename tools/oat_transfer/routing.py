"""`unwrap_model` 的等价实现，替代开发机上的 `oat_transfer.routing`。

交付代码 `instance_region_kd.py` 只在两处用到它：

    self.teacher = attach(unwrap_model(model))
    unwrap_model(trainer.model)

语义就是「剥掉 DDP / torch.compile / EMA 的包装，拿到真正持有参数的模型」：

    DataParallel / DDP  →  .module
    torch.compile       →  ._orig_mod
    EMA 包装            →  .ema

依次剥离直到没有可剥的层。用 `seen` 集合防环（包装层自己指向自己时会死循环）。

**这是移植，不是原实现。** 原 `oat_transfer` 可能还有领域路由（`set_domain_id`）与
特征捕获（`P4FeatureCapture`）；本次训练链路没用到，若以后走到会以 ImportError 显式失败。
拿到原始 `b3_2to1_runtime` 后，用 `OAT_RUNTIME_ROOT` 指过去即可整体替换本文件。
"""

from __future__ import annotations

from typing import Any

__all__ = ["unwrap_model"]

# 常见包装层的属性名。顺序有意义：DDP 的 .module 外面通常还套着 compile 的 ._orig_mod。
_WRAPPERS = ("module", "_orig_mod", "ema")


def unwrap_model(model: Any) -> Any:
    """剥掉 DDP / compile / EMA 包装，返回最内层持有参数的模型。

    没有包装时原样返回（不复制、不包装）。
    """
    seen: set[int] = set()
    current = model
    while True:
        if id(current) in seen:  # 包装层自我指向：停手，别死循环
            return current
        seen.add(id(current))
        for attr in _WRAPPERS:
            inner = getattr(current, attr, None)
            # 只认「不是自己 + 有 forward」的属性，避免把普通字段误当包装层
            if inner is not None and inner is not current and hasattr(inner, "forward"):
                current = inner
                break
        else:
            return current
