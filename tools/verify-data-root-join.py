"""验证 `_paths.DATA_ROOT` 拼接后的路径在本机真实存在（与旧 <DEV>/new09080952 等价）。

只读。用真实的 CIL 目录树做断言。
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

CODE = Path(__file__).resolve().parent.parent / "workspace" / "final交付文件" / "BEST_ALGORITHM_CIL_B08_20261028" / "code"
sys.path.insert(0, str(CODE))
import _paths  # noqa: E402

fails = 0


def check(name: str, path: Path, must_exist: bool = True) -> None:
    global fails
    exists = path.is_dir()
    ok = exists == must_exist
    label = "OK  " if ok else "FAIL"
    want = "应存在" if must_exist else "允许不存在"
    print(f"  {label}  {name}  ({want})")
    print(f"        {path}")
    if not ok:
        fails += 1


print("_paths 推导结果：")
print(f"  PROJECT     = {_paths.PROJECT}")
print(f"  DATA_ROOT   = {_paths.DATA_ROOT}")
print(f"  CIL_20260910= {_paths.CIL_20260910}")
print(f"  H_SERIES    = {_paths.H_SERIES}")
print()

print("每一处替换后的路径是否真实存在：")
check("DATA_ROOT/过程结果/CIL_20260910", _paths.DATA_ROOT / "过程结果" / "CIL_20260910")
check("DATA_ROOT/090819过程文件", _paths.DATA_ROOT / "090819过程文件")
check("DATA_ROOT/data", _paths.DATA_ROOT / "data")
check("DATA_ROOT/data/model/process", _paths.DATA_ROOT / "data" / "model" / "process")

# 旧数据根（可选对照）：设了 SEEDS_OLD_DATA_ROOT 才检查，因为 workspace 就是它的镜像
old = Path(os.environ["SEEDS_OLD_DATA_ROOT"]) if os.environ.get("SEEDS_OLD_DATA_ROOT") else None
if old is not None and old.is_dir():
    same = (old / "data").resolve() != (_paths.DATA_ROOT / "data").resolve()
    print(f"\n  参照：旧数据根存在 {old}")
    print(f"        新旧 data 是不同目录（预期，包里是镜像）：{same}")

# 确认没有残留的 new09080952 拼接（除了被刻意跳过的那一个文件）
leftovers = []
for path in CODE.rglob("*.py"):
    if "__pycache__" in path.parts or "runs" in path.parts:
        continue
    text = path.read_text(encoding="utf-8-sig")
    for number, line in enumerate(text.splitlines(), 1):
        stripped = line.strip()
        if stripped.startswith("#"):
            continue
        if '"new09080952"' in line:
            leftovers.append(f"{path.name}:{number} {stripped[:90]}")
print(f"\n代码里仍拼 \"new09080952\" 的位置：{len(leftovers)} 处")
for item in leftovers:
    print("  " + item)

print(f"\n结论：{'全部通过' if fails == 0 else f'{fails} 项失败'}")
sys.exit(0 if fails == 0 else 1)
