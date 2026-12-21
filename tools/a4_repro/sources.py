"""定位、校验并导入原历史源码（只读）。

为什么需要这一层，有两个实测到的坑：

1. **同名文件遮蔽。** `h_final_train.py` 第 26 行自己执行 `sys.path.insert(0, str(CIL))`，
   把 `过程结果/CIL_20260910/instance_region_kd.py` 推到最前。那份**缺**
   `expand_overlap_masks`，于是 `import h_final_train` 直接
   `ImportError: cannot import name 'expand_overlap_masks' from 'instance_region_kd'`。
   正确的那份在 `.opencode/hb19-relabel-3seed-20261109/compat/instance_region_kd.py`（445 行，
   9 个顶层函数，含 expand_overlap_masks）。**光调 sys.path 顺序没用** —— 目标模块自己会
   再插一次路径。唯一可靠的做法是**在 import 之前**把正确模块注册进 `sys.modules`。
   这正是指导 §10 警告的「防止误用同名旧文件」。

2. **原权重 SHA 要核。** 指导 §1 给了 `yolo11n-seg.pt` 与 `mobile_sam.pt` 的 SHA256，
   本层逐一核对，不一致就报错——不能拿别的权重充当原初始化。

本模块只读原文件，不写不改。
"""
from __future__ import annotations

import hashlib
import importlib.util
import os
import sys
from dataclasses import dataclass
from pathlib import Path

# ── 路径常量（指导 §1 的缩写）────────────────────────────────────────
A = Path(__file__).resolve().parents[2]          # 仓库根目录
R = Path(os.environ.get("SEEDS_WORKSPACE_ROOT") or (A / "workspace")).resolve()
D26 = A / "workspace" / "data" / "datasets" / "metrifuse26_20261127"

# 原源码位置
HB19 = R / ".opencode" / "hb19-relabel-3seed-20261109"
INC29 = R / ".opencode" / "inc29-a4v31-721-20261115"
MCL_SRC = R / ".opencode" / "hb19-mclv3-gl-s281-20261111"
FLOOR70 = R / ".opencode" / "hb19-last4-floor70-exec-20261110"
METRIFUSE30 = R / ".opencode" / "metrifuse30-s281-20261118"
CIL = R / "过程结果" / "CIL_20260910"
CIL_HSERIES = CIL / "h_series"
F_ROOT = R / "F系列_边界精修"
F_ALGO = F_ROOT / "算法"

# 权重（指导 §1 给出了 SHA256）
COCO_WEIGHT = R / "yolo11n-seg.pt"
MOBILE_SAM = F_ROOT / "权重" / "mobile_sam.pt"
EXPECTED_SHA = {
    "yolo11n-seg.pt": "55ed65c56c91713d23e8402371c6c49a6fd84f257f7dce452e8d70e41dcbe152",
    "mobile_sam.pt": "6dbb90523a35330fedd7f1d3dfc66f995213d81b29a5ca8108dbcdd4e37d6c2f",
}

# F3d 冻结配方：原 `common.RUN/selection/select_v1/frozen_config.json` 在交付快照里缺失，
# 但历史评价产物里保留了逐字相同的副本（core_config / thresholds / grid 全部一致）。
# 用它而不是自己编，否则 `load_recipe()` 会拒绝（见 h_final_eval.py:191-229）。
FROZEN_CONFIG_CANDIDATES = [
    HB19 / ".." / "a4v31-faba20-train-20261114/seeds/202608281/s19/evaluation/e010/old19_val/frozen_config.json",
    R / ".opencode/a4v31-faba20-train-20261114/seeds/202608281/s19/evaluation/e010/old19_val/frozen_config.json",
]

# 需要原文件的清单（指导 §10）
SOURCES = {
    "campaign": HB19 / "campaign.py",
    "hb19_common": HB19 / "common.py",
    "trainer": HB19 / "trainer.py",
    "instance_region_kd": HB19 / "compat" / "instance_region_kd.py",
    "inc29_training": INC29 / "training.py",
    "materialization": INC29 / "materialization.py",
    "mcl": MCL_SRC / "mcl.py",
    "replay_policy": FLOOR70 / "replay_policy.py",
    "controllers": FLOOR70 / "controllers.py",
    "semantic_route": FLOOR70 / "semantic_route.py",
    "h_unified_selection": CIL_HSERIES / "h_unified_selection.py",
    "h_final_features": CIL_HSERIES / "h_final_features.py",
    "h_final_train": CIL_HSERIES / "h_final_train.py",
    "h_final_eval": CIL_HSERIES / "h_final_eval.py",
    "h_final_data": CIL_HSERIES / "h_final_data.py",
    "mf30_protocol": METRIFUSE30 / "protocol.json",
    "mf30_args": METRIFUSE30 / "seeds/202608281/s29/train/args.yaml",
    "mf30_training": METRIFUSE30 / "training.py",
    "mf30_eval_entry": METRIFUSE30 / "eval_entry.py",
}

# 导入顺序：compat 必须比 CIL 早生效（见模块文档第 1 点）
PATH_ORDER = [HB19 / "compat", F_ALGO, CIL_HSERIES, CIL, MCL_SRC, INC29, FLOOR70, HB19]


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def frozen_config_path() -> Path | None:
    for candidate in FROZEN_CONFIG_CANDIDATES:
        resolved = candidate.resolve()
        if resolved.is_file():
            return resolved
    return None


@dataclass
class SourceStatus:
    name: str
    path: Path
    exists: bool
    sha256: str

    @property
    def mark(self) -> str:
        return "OK  " if self.exists else "MISS"


def inventory() -> list[SourceStatus]:
    """列出 §10 引用的全部原文件及其 SHA256。"""
    rows = []
    for name, path in SOURCES.items():
        exists = path.is_file()
        rows.append(SourceStatus(name, path, exists, sha256_file(path) if exists else ""))
    return rows


def verify_weights() -> list[dict]:
    """核对两个权重的 SHA256（指导 §1）。"""
    rows = []
    for path, key in ((COCO_WEIGHT, "yolo11n-seg.pt"), (MOBILE_SAM, "mobile_sam.pt")):
        expected = EXPECTED_SHA[key]
        actual = sha256_file(path) if path.is_file() else ""
        rows.append({
            "name": key, "path": str(path), "exists": path.is_file(),
            "expected": expected, "actual": actual, "match": actual == expected,
        })
    return rows


def ensure_path() -> None:
    """把原源码目录塞进 sys.path（顺序见 PATH_ORDER）。"""
    for folder in reversed(PATH_ORDER):
        if folder.is_dir():
            entry = str(folder)
            if entry in sys.path:
                sys.path.remove(entry)
            sys.path.insert(0, entry)


def preload_instance_region_kd():
    """在 import h_final_train 之前注册正确的 instance_region_kd。

    不做这一步的话，`h_final_train.py` 内部的 `sys.path.insert(0, CIL)` 会让
    `过程结果/CIL_20260910/instance_region_kd.py`（缺 expand_overlap_masks）抢先命中。
    """
    correct = SOURCES["instance_region_kd"]
    if not correct.is_file():
        raise FileNotFoundError(f"缺少正确的 instance_region_kd：{correct}")
    if "instance_region_kd" in sys.modules:
        loaded = Path(sys.modules["instance_region_kd"].__file__).resolve()
        if loaded == correct.resolve():
            return sys.modules["instance_region_kd"]
    spec = importlib.util.spec_from_file_location("instance_region_kd", correct)
    module = importlib.util.module_from_spec(spec)
    sys.modules["instance_region_kd"] = module
    spec.loader.exec_module(module)
    if not hasattr(module, "expand_overlap_masks"):
        raise ImportError(f"{correct} 里没有 expand_overlap_masks，不是正确的 IRPD 版本")
    return module


def load(name: str, module_name: str | None = None):
    """按文件路径加载原模块。会自动处理 instance_region_kd 的预注册。"""
    path = SOURCES[name]
    if not path.is_file():
        raise FileNotFoundError(f"缺少原源码：{path}")
    ensure_path()
    if name in {"h_final_train", "inc29_training"}:
        preload_instance_region_kd()
    module_name = module_name or f"a4repro_{name}"
    if module_name in sys.modules:
        return sys.modules[module_name]
    spec = importlib.util.spec_from_file_location(module_name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module
