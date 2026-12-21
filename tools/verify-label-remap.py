"""一次性验证：标签类 ID 重映射是否真的按训练顺序生效。

只读原始数据集（图片用硬链接、标签写到临时目录），不改任何源文件。
"""
import importlib.util
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# 注意：不要往 sys.modules 里塞短名字（如 "nt"）——numpy 内部有同名变量，
# 会被污染成 AttributeError: module 'nt' has no attribute '_add_dll_directory'。
spec = importlib.util.spec_from_file_location("_newtrain_probe", ROOT / "tools" / "newtrain_hyperparam_v2.py")
nt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(nt)

dataset = ROOT / "workspace" / "data" / "datasets" / "clean_source"
target = Path("D:/tmp/remap-test")
order = ["GL", "FQ", "HL", "HG"]

src, remapped = nt.build_remapped_dataset(dataset, order, target)
print("返回的数据集 :", src)
print("是否做了重映射:", remapped)
print()

ok = True
for index, name in enumerate(order):
    folder = src / name / "labels" / "train"
    label = next(iter(sorted(folder.glob("*.txt"))), None)
    if label is None:
        print(f"  {name}: 找不到标签")
        ok = False
        continue
    first = next((line for line in label.read_text(encoding="utf-8").splitlines() if line.strip()), "")
    actual = first.split()[0] if first else "EMPTY"
    flag = "OK" if actual == str(index) else "MISMATCH"
    if actual != str(index):
        ok = False
    print(f"  {name}: 期望 ID={index}  实际 ID={actual}  [{flag}]")

# 顺带核对图片是不是硬链接（同一 inode = 不占额外空间）
sample_original = next(iter(sorted((dataset / order[0] / "images" / "train").glob("*.jpg"))), None)
sample_remapped = src / order[0] / "images" / "train" / sample_original.name if sample_original else None
if sample_original and sample_remapped and sample_remapped.exists():
    import os
    same = os.stat(sample_original).st_ino == os.stat(sample_remapped).st_ino
    print(f"\n图片是硬链接（不占额外空间）: {same}")
    if same:
        print(f"  原图 {sample_original.stat().st_size} 字节 / 影子图 {sample_remapped.stat().st_size} 字节")

print("\n结论:", "全部按顺序重映射成功" if ok else "存在未重映射的类，需检查")
sys.exit(0 if ok else 1)
