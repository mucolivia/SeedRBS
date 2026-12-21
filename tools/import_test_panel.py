# -*- coding: utf-8 -*-
"""把论文的「后四类 155 张冻结测试面板」导入 Seeds_app。

## 来源与用途

论文表 4.2-1 用的是 **FQ/HL/HG/GL 后四类留出测试集**：
155 张（FQ 30、HL 50、HG 50、GL 25），2,104 个实例。
来源目录：

    <原工程>/.opencode/hb19-test4-20261202/test/
        <crop>/images/*.jpg          155 张原图
        <crop>/labels1/*.txt         类号 1（单类场景）
        <crop>/labels19/*.txt        ★ 类号按十九类表映射：FQ=15 HL=16 HG=17 GL=18

`test_manifest.json` 声明 `no_training_no_selection: true` ——
这份面板只用于「对已完成的模型做一次性冻结评价」，**不得参与训练与选模**。

## 为什么要导入

Seeds_app 的测试页只会列出 `data/datasets/` 下声明了 `test:` 键的数据集。
这份 155 面板原本只在原工程的 `.opencode` 里，没随包分发，所以测试页选不到它；
而 App 里那两份带 test 的数据集（`seed8_test22_20261122` 是 22 类含
Grape_Portuguese=20）与 19 类模型**类别表不匹配**，一选就被覆盖校验挡下。

## 类号选择

一律用 `labels19`（十五/十六/十七/十八），因为它与十九类模型 `nc=19` 的槽位对得上。
`labels1` 全是 0，只适合「一类一个检测器」的单类场景，导入后会与 19 类模型错位。

## 产物

    workspace/data/datasets/hb19_test4_155_20261202/
    ├── <crop>/images/test/*.jpg
    ├── <crop>/labels/test/*.txt
    ├── test.txt              155 行
    ├── dataset.yaml          nc=19，names 与十九类表逐位一致
    └── protocol.json         用途、来源、计数、一次性声明

用法：
    python tools/import_test_panel.py            # 导入
    python tools/import_test_panel.py --force    # 目标已存在时重建
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parent.parent
WORKSPACE = PROJECT / "workspace"

# 来源默认取数据根下的历史测试面板；可用 --source 覆盖。
DEFAULT_SOURCE = (
    WORKSPACE / ".opencode" / "hb19-test4-20261202" / "test"
)

DATASET_ID = "hb19_test4_155_20261202"

# 十九类顺序（与论文 E.1 / 训练链一致）。测试面板用的就是这套槽位。
CLASSES_19 = [
    "Bitter Gourd", "Bottle Gourd", "Corn", "Cucumber", "Hyacinth Bean",
    "Malabar Spinach", "Okra", "Papaya", "Pea", "Pumpkin", "Ribbed Gourd",
    "Snake Gourd", "Sponge Gourd", "String Bean", "Wax Gourd",
    "FQ", "HL", "HG", "GL",
]

# 后四类在十九类表里的槽位，用于校验来源标签的类号
EXPECTED_IDS = {"FQ": 15, "HL": 16, "HG": 17, "GL": 18}
EXPECTED_IMAGES = {"FQ": 30, "HL": 50, "HG": 50, "GL": 25}      # 合计 155
EXPECTED_INSTANCES = {"FQ": 619, "HL": 997, "HG": 205, "GL": 283}  # 合计 2104

IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


def fail(message: str) -> None:
    print(f"[中止] {message}", file=sys.stderr)
    raise SystemExit(1)


def verify_source(source: Path) -> dict:
    """先核对来源，数字不对就不导入 —— 宁可停下也不留一份半对的测试面板。"""
    if not source.is_dir():
        fail(f"来源目录不存在：{source}")

    summary = {}
    total_images = 0
    total_instances = 0
    for crop, expected in EXPECTED_IMAGES.items():
        images_dir = source / crop / "images"
        labels_dir = source / crop / "labels19"
        if not images_dir.is_dir() or not labels_dir.is_dir():
            fail(f"{crop} 缺 images 或 labels19")

        images = sorted(p for p in images_dir.iterdir() if p.suffix.lower() in IMAGE_SUFFIXES)
        if len(images) != expected:
            fail(f"{crop} 图数 {len(images)}，期望 {expected}")

        # 图与标签必须一一对应（YOLO 靠同名 stem 配对）
        stems = {p.stem for p in images}
        label_stems = {p.stem for p in labels_dir.glob("*.txt")}
        if stems != label_stems:
            fail(f"{crop} 图与标签不配对：缺标签 {sorted(stems - label_stems)[:3]}，多标签 {sorted(label_stems - stems)[:3]}")

        # 标签类号必须全部等于该类的十九类槽位
        instances = 0
        bad = set()
        for label in labels_dir.glob("*.txt"):
            for line in label.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                instances += 1
                token = line.split()[0]
                if token != str(EXPECTED_IDS[crop]):
                    bad.add(token)
        if bad:
            fail(f"{crop} 标签类号应为 {EXPECTED_IDS[crop]}，实际出现 {sorted(bad)} —— 应当用 labels19 而不是 labels1")
        if instances != EXPECTED_INSTANCES[crop]:
            fail(f"{crop} 实例数 {instances}，期望 {EXPECTED_INSTANCES[crop]}")

        summary[crop] = {"images": len(images), "instances": instances, "classId": EXPECTED_IDS[crop]}
        total_images += len(images)
        total_instances += instances

    if total_images != 155 or total_instances != 2104:
        fail(f"合计 {total_images} 图 / {total_instances} 实例，期望 155 / 2104")
    return summary


def build(source: Path, dest: Path) -> dict:
    (dest).mkdir(parents=True, exist_ok=True)
    lines: list[str] = []

    for crop in EXPECTED_IMAGES:
        images_out = dest / crop / "images" / "test"
        labels_out = dest / crop / "labels" / "test"
        images_out.mkdir(parents=True, exist_ok=True)
        labels_out.mkdir(parents=True, exist_ok=True)

        for image in sorted((source / crop / "images").iterdir()):
            if image.suffix.lower() not in IMAGE_SUFFIXES:
                continue
            shutil.copy2(image, images_out / image.name)
            shutil.copy2(source / crop / "labels19" / f"{image.stem}.txt", labels_out / f"{image.stem}.txt")
            # Ultralytics 的相对路径约定：相对 yaml 所在目录
            lines.append(f"./{crop}/images/test/{image.name}")

    # 155 行清单，顺序稳定（按作物 → 文件名）
    (dest / "test.txt").write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")

    # dataset.yaml：nc=19，names 与十九类表逐位一致。
    # train/val 也指到 test.txt —— check_det_dataset() 强制要求 train 键；
    # 这份面板**只读**，评估时必须显式传 split='test'。
    names = "\n".join(f"  {index}: {name}" for index, name in enumerate(CLASSES_19))
    yaml_text = (
        "# 后四类冻结测试面板 · 155 张 / 2104 实例（论文表 4.2-1）\n"
        "# 由 tools/import_test_panel.py 从 .opencode/hb19-test4-20261202/test 生成。\n"
        "# **只用于一次性冻结评价，不得参与训练与选模。**\n"
        "#\n"
        "# train/val 也指到 test.txt：Ultralytics 的 check_det_dataset() 要求 train 键。\n"
        "# 评估时显式传 split='test'；这份数据集不要拿去训练。\n"
        "#\n"
        "# **不写 `path:`**。check_det_dataset() 的逻辑是：\n"
        "#     path = Path(data.get(\"path\") or Path(data[\"yaml_file\"]).parent)\n"
        "#     if not path.exists() and not path.is_absolute(): path = DATASETS_DIR / path\n"
        "# 注意最后那个 `and not path.is_absolute()` —— 绝对路径**不存在时它不回退**，\n"
        "# 后面 (path / \"test.txt\") 就指到空处，报 \"images not found\"。\n"
        "# 缺省 path 时它会取 yaml 自身目录，那是唯一可移植的写法：\n"
        "# 整个数据集文件夹搬走、换个盘符、换个机器都还有效。\n"
        "train: test.txt\n"
        "val: test.txt\n"
        "test: test.txt\n"
        f"nc: {len(CLASSES_19)}\n"
        "names:\n"
        f"{names}\n"
        "task: segment\n"
    )
    (dest / "dataset.yaml").write_text(yaml_text, encoding="utf-8", newline="\n")

    protocol = {
        "id": DATASET_ID,
        "kind": "test-only",
        "order": list(EXPECTED_IMAGES),
        "names": list(CLASSES_19),
        "totals": {"test": len(lines), "instances": 2104},
        "perCrop": {
            crop: {
                "test": EXPECTED_IMAGES[crop],
                "instances": EXPECTED_INSTANCES[crop],
                "classId": EXPECTED_IDS[crop],
            }
            for crop in EXPECTED_IMAGES
        },
        "source": {
            "root": "new09080952/.opencode/hb19-test4-20261202/test",
            "labels": "labels19（类号 15/16/17/18，对应十九类表）",
            "manifest": "hb19_last4_test_panel_v1",
        },
        "usage": "one-time frozen test evaluation of already-finished models",
        "noTraining": True,
        "noSelection": True,
        "note": "论文表 4.2-1 的面板。测试集在训练与选模全程保持不可见；"
                "不要用它调参。labels1（全 0）只适合单类检测器，不要混用。",
    }
    (dest / "protocol.json").write_text(
        json.dumps(protocol, ensure_ascii=False, indent=2), encoding="utf-8", newline="\n"
    )
    return protocol


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", default=str(DEFAULT_SOURCE))
    parser.add_argument("--out", default=str(WORKSPACE / "data" / "datasets" / DATASET_ID))
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()

    source = Path(args.source)
    dest = Path(args.out)

    summary = verify_source(source)

    if dest.exists():
        if not args.force:
            fail(f"目标已存在：{dest}（加 --force 重建）")
        shutil.rmtree(dest)
        print(f"已删除旧目录：{dest}")

    protocol = build(source, dest)
    print(json.dumps({
        "ok": True,
        "out": str(dest),
        "verified": summary,
        "totals": protocol["totals"],
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
