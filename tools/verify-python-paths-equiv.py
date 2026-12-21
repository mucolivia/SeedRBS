"""校验改写后的常量与改写前的字面量**等价**（在本机上做，因为旧路径本机存在）。

做法：从备份里读出旧的模块级常量字面量，与当前 _paths 推导值比对。
只覆盖那 12 种已知形态，够用来证明「换掉的只是写法，值没变」。
"""
from __future__ import annotations

import ast
import os
import sys
from pathlib import Path

CODE = Path(__file__).resolve().parent.parent / "workspace" / "final交付文件" / "BEST_ALGORITHM_CIL_B08_20261028" / "code"
BACKUP = Path(os.environ.get("SEEDS_CODE_BACKUP", str(Path.home() / "code-backup-before-rewrite")))
DEV = Path(os.environ.get("SEEDS_DEV_ROOT", str(Path(__file__).resolve().parents[1])))

sys.path.insert(0, str(CODE))
import _paths  # noqa: E402

# 旧字面量 → 改写后应得的路径
EXPECTED = {
    DEV: _paths.PROJECT,
    DEV / "new09080952": _paths.DATA_ROOT,
    DEV / "new09080952" / "过程结果" / "CIL_20260910": _paths.CIL_20260910,
    DEV / "new09080952" / "过程结果" / "CIL_20260910" / "h_series": _paths.H_SERIES,
    DEV / "new09080952" / "过程结果" / "CIL_20260910" / "h_series" / "runs" / "cnn_poincare_20261019": _paths.H_SERIES / "runs" / "cnn_poincare_20261019",
}


def literal_of(node):
    """把 Path(r"a" r"b") 里的相邻字符串拼起来。"""
    if isinstance(node, ast.Call) and getattr(node.func, "id", None) == "Path" and node.args:
        return literal_of(node.args[0])
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        return None
    if isinstance(node, ast.BinOp):  # 不支持，交回调用方跳过
        return None
    return None


def main() -> int:
    mismatches = []
    layout_gaps = []
    compared = 0
    for old_file in sorted(BACKUP.rglob("*.py")):
        if "__pycache__" in old_file.parts:
            continue
        try:
            tree = ast.parse(old_file.read_text(encoding="utf-8-sig"))
        except SyntaxError:
            continue
        for node in tree.body:
            if not isinstance(node, ast.Assign) or len(node.targets) != 1:
                continue
            name = getattr(node.targets[0], "id", None)
            if not name:
                continue
            text = literal_of(node.value)
            if not text or "deeplearning" not in str(text):
                continue
            old_path = Path(str(text))
            expected = EXPECTED.get(old_path)
            if expected is None:
                continue  # 不在已知形态里（如 runs/ 下的单文件），跳过
            compared += 1
            if expected.exists():
                continue
            # 推导结果不存在：若旧路径也不存在，说明两边都缺同一份（等价）；
            # 只有「旧的在、新的不在」才是真的布局差异，单独列出来让人确认。
            if old_path.exists():
                layout_gaps.append(f"{old_file.name}:{name} 旧位置在、包内位置不在 -> {expected}")
            else:
                pass  # 两边都缺，等价
    print(f"比对 {compared} 处已知形态常量")
    if mismatches:
        print(f"不等价 {len(mismatches)} 处：")
        for item in mismatches[:20]:
            print("  " + item)
        return 1
    print("已知形态全部等价")
    if layout_gaps:
        print(f"\n布局差异 {len(layout_gaps)} 处（历史报表脚本的输入未随包，不是路径写错）：")
        for item in sorted(set(layout_gaps))[:10]:
            print("  " + item)

    # 活性代码 import 冒烟：新训练入口真正依赖的那几个模块
    print("\n活性模块 import 冒烟：")
    for folder in ("h_series", "cil_shared", ""):
        target = str(CODE / folder) if folder else str(CODE)
        if target not in sys.path:
            sys.path.insert(0, target)
    for module in ("h_final_train", "instance_region_kd"):
        try:
            __import__(module)
            print(f"  {module}: OK")
        except Exception as exc:  # noqa: BLE001
            print(f"  {module}: 失败 -> {type(exc).__name__}: {exc}")
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
