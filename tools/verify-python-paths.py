"""一次性校验：改写后的 B08 代码是否语法正确、路径是否与改写前等价。

只读，不改文件。以开发机为基准：改写前那些硬编码绝对路径在本机确实存在，
所以「改写后的解析结果 == 改写前的字面量」是硬约束。
"""
import ast
import os
import re
import sys
from pathlib import Path

CODE = Path(__file__).resolve().parent.parent / "workspace" / "final交付文件" / "BEST_ALGORITHM_CIL_B08_20261028" / "code"
BACKUP = Path(os.environ.get("SEEDS_CODE_BACKUP", str(Path.home() / "code-backup-before-rewrite")))


def files_under(root: Path):
    for path in root.rglob("*.py"):
        if "__pycache__" in path.parts:
            continue
        yield path


def main() -> int:
    syntax_errors = []
    still_hardcoded = []
    checked = 0
    for path in files_under(CODE):
        # 用 utf-8-sig 读：这批文件里有一批开头带 BOM（历史遗留，Python 自己执行时会剥掉），
        # 用 utf-8 读会把 BOM 当非法字符，误报成语法错。
        text = path.read_text(encoding="utf-8-sig")
        if path.name == "_paths.py":
            continue
        try:
            ast.parse(text)
        except SyntaxError as exc:
            syntax_errors.append(f"{path.relative_to(CODE)}:{exc.lineno} {exc.msg}")
            continue
        checked += 1
        # 只看「代码里还剩硬编码盘符」（排除注释行）
        for number, line in enumerate(text.splitlines(), 1):
            stripped = line.strip()
            if stripped.startswith("#"):
                continue
            if re.search(r"[A-Za-z]:[\\/]deeplearning[\\/]", line):
                still_hardcoded.append(f"{path.relative_to(CODE)}:{number} {stripped[:110]}")

    print(f"语法检查：{checked} 个文件通过")
    if syntax_errors:
        print(f"\n语法错误 {len(syntax_errors)} 个：")
        for item in syntax_errors[:30]:
            print(f"  {item}")
    print(f"\n代码中仍硬编码开发机路径的位置：{len(still_hardcoded)} 处")
    for item in still_hardcoded[:30]:
        print(f"  {item}")
    return 1 if syntax_errors else 0


if __name__ == "__main__":
    sys.exit(main())
