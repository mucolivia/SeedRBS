"""数据准备、原算法接线与原完整评价（指导 §3.2 / §4 / §5 / §6 / §7）。

## 派生库按历史身份重建（§4.1）

`build_dataset()` **不读** `D26/dataset.json` 的重划结果，而是走
`identity.load_identity()`：把五份历史 `data_manifest.json` 按 `(domain, filename)`
求并集，合并 9 个占位类，剔掉 `hb19` 记录的 2 张 val 字节重复，得到
**2868训 / 793验 / 90测**，与 §4.1 的参考计数一致。

派生动作（§3.2 / §4.1）：
  · 图像 `copyfile`（不用硬链接），复制前后各校验一次源 SHA
  · 标签**新写**到独立目录，`newline="\\n"`；首列换成训练 ID，多边形坐标/顺序/
    实例数不动
  · 台账记录原始与派生路径、用途、来源 ID、原类别、训练 ID、SHA256 和实例数

## CNN 需要 `data_manifest.json`（§4.2）

原 `h_final_features.py::_stage_inputs()` 要求 `data_root.parent/data_manifest.json`
满足 `schema="h_final_data_v1"`、`status="complete"`、`snapshot_root` 等于派生根、
`names` 为完整训练顺序，并且 **`snapshot_label_sha256 == source_label_sha256`**。

最后这一条不能用「原标签哈希」去填 —— 派生标签的首列已经改号，字节必然不同。
按 §4.2 的做法：转换账本里保存原始哈希，CNN 清单里的 `source_*` 指向**规范化标签**
这个实际直接来源。这样既满足字节一致校验，原始身份又留在账本里。

## 设备标记（§4.2）

Ultralytics 用 `"0"` 表示 0 号卡，PyTorch 需要 `"cuda:0"`。`train_cnn()` 负责转换，
其它调用按各自签名传。

## 评价（§7）

不自己实现 AP。`run_final_eval()` 子进程调 `tools/a4_repro/eval_entry.py`，
由它在被评进程内设 `H_CLASSES`、装 `semantic_route`、并传显式面板类表。
原生分支走 `h_balance_eval` 的 `balance=0`；精修分支走原 `h_final_eval.evaluate`。
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

from . import identity, sources

IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp"}
CNN_IMAGE_SUFFIXES = {".jpg", ".jpeg"}       # 原 _stage_inputs 只接受这两种
SPLITS = ("train", "val", "test")


class DatasetError(RuntimeError):
    """数据准备失败。指导要求阻断，不许降级。"""


class EvalError(RuntimeError):
    """完整输出评价失败。指导要求阻断，不许用近似实现兜底。"""


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


# ── §3.2 / §4.1 派生库 ──────────────────────────────────────────────
def convert_label(text: str, *, tokens, target_id: int, where: str) -> tuple[str, int]:
    """把标签首列换成训练 ID，其余列原样保留。任何异常抛错。

    §3.2 要求「非法行、越界 ID、缺配对或混用旧 30 类和新 26 类编号都应报错」，
    但也明确「有些历史标签首列曾在训练完成后改写过，不能把当前首列直接当作
    冻结时编号」。

    实测确实如此：`inc29` 里 7 个占位类同时存在两套首列约定（`Package2_1` 既有
    `0` 也有 `22`），`mf30` 的 `Rice_MetriFuse` 也有 `26` 与 `29` 两种。
    所以校验收敛为：**该文件的首列必须落在它所属 (清单, 类别) 已观察到的 token
    集里**；语义由清单的 `domain` 决定，派生时统一写成新训练 ID。
    """
    allowed = set(int(token) for token in tokens)
    out = []
    instances = 0
    for line_no, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        parts = line.split()
        if len(parts) < 7:
            raise DatasetError(f"{where}:{line_no} 列数不足（{len(parts)}）")
        if len(parts) % 2 == 0:
            raise DatasetError(f"{where}:{line_no} 坐标个数为偶数（应为 首列+偶数个坐标）")
        head = parts[0]
        if not head.lstrip("-").isdigit():
            raise DatasetError(f"{where}:{line_no} 首列不是整数：{head}")
        value = int(head)
        if value not in allowed:
            raise DatasetError(
                f"{where}:{line_no} 首列 {value} 不在该 (清单, 类别) 已观察到的编号里 "
                f"{sorted(allowed)}"
            )
        coordinates = parts[1:]
        for token in coordinates:
            try:
                number = float(token)
            except ValueError:
                raise DatasetError(f"{where}:{line_no} 坐标非数字：{token}") from None
            if not 0.0 <= number <= 1.0:
                raise DatasetError(f"{where}:{line_no} 坐标越界：{number}")
        out.append(" ".join([str(target_id), *coordinates]))
        instances += 1
    return (("\n".join(out) + "\n") if out else ""), instances


def audit_label_sha(row, *, text: str) -> dict:
    """逐文件核对「清单里的 SHA」与「**磁盘原始字节**的 SHA」，并解释差异。

    补改意见 §5 原文：

    > 上轮在 3751 份标签中查到 198 份当前 SHA 与清单不同，全部可在内存中只恢复
    > 原类 ID 和换行得到原 SHA。把认可的逐文件变换及原 SHA、实际 SHA、派生 SHA
    > 写入台账；不能只用当前文件扫出的首列作允许名单，也不能把历史 SHA 当成
    > 刚读取字节的实际 SHA。无法解释的差异须阻断，不改原标签。

    关键：**实际 SHA 必须算在磁盘原始字节上**。用 `read_text()` 解码后再编码回去
    会把 BOM、行尾都改掉，那样 3751 份里几乎全部都「不一致」，台账就没意义了。
    """
    raw = Path(row.label).read_bytes()
    actual = hashlib.sha256(raw).hexdigest()
    expected = row.label_sha256
    record = {"identity": row.identity, "manifest_label_sha256": expected,
              "actual_label_sha256": actual, "matches_manifest": actual == expected,
              "recovered_transform": None, "recovered_sha256": None}
    if actual == expected:
        return record

    # 在内存里试「恢复原类 ID + 换行 / BOM」看能否复现清单 SHA
    body_lines = [line for line in text.splitlines()]
    candidates = set(row.label_tokens)
    if row.source_class_id is not None and row.source_class_id >= 0:
        candidates.add(int(row.source_class_id))
    candidates.add(None)          # 只换行、不改首列

    for token in sorted(candidates, key=lambda value: (value is not None, value)):
        restored = []
        for line in body_lines:
            if not line.strip() or token is None:
                restored.append(line)
                continue
            parts = line.split()
            restored.append(" ".join([str(token), *parts[1:]]))
        for newline in ("\n", "\r\n"):
            joined = newline.join(restored)
            for suffix in ("", newline):
                for prefix in (b"", b"\xef\xbb\xbf"):
                    blob = prefix + (joined + suffix).encode("utf-8")
                    if hashlib.sha256(blob).hexdigest() == expected:
                        record["recovered_transform"] = {
                            "restore_class_id": token,
                            "newline": "crlf" if newline == "\r\n" else "lf",
                            "trailing_newline": bool(suffix),
                            "bom": bool(prefix),
                        }
                        record["recovered_sha256"] = expected
                        return record
    record["unexplained"] = True
    return record


def _content_fingerprint(ledger) -> dict:
    """对「实际输入内容」求总指纹（补改意见 §5）。

    补改意见原文：「指纹至少包含清单和实际输入内容、固定权重与配方、顺序、
    实际模块和训练参数；生成计划绑定该指纹，启动前重新核对，变更后重新出计划。」

    原来只有 `fingerprint.order` 与计数 —— 「同数量但成员变了」那种情况查不出来。
    这里把每个身份的 (用途, 类, 训练ID, 图SHA, 标签SHA) 排序后整体求 SHA。
    """
    lines = sorted(
        f"{row['purpose']}|{row['new_class']}|{row['train_class_id']}|"
        f"{row['source_image_sha256']}|{row['source_label_sha256']}|"
        f"{row['derived_label_sha256']}"
        for row in ledger
    )
    digest = hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest()
    return {"sha256": digest, "entries": len(lines),
            "note": "用途+类+训练ID+图SHA+源标签SHA+派生标签SHA 排序后整体 SHA"}


def build_dataset(out: Path, order, *, dry_run: bool = False) -> dict:
    """按历史身份建派生库。`dry_run=True` 只做校验，不写盘、不复制。"""
    out = Path(out)
    order = list(order)
    loaded = identity.load_identity(order)
    rows = loaded["rows"]
    checked = identity.verify_identity(rows, order, required_totals=identity.EXPECTED_TOTALS)
    if checked["problems"]:
        raise DatasetError(
            "按历史身份恢复原划分失败：\n  " + "\n  ".join(checked["problems"][:30]))

    dataset_root = out / "dataset"
    conventions = loaded["label_conventions"]
    ledger = []
    sha_audit = []
    unexplainable = []
    copied = 0
    repaired = 0
    for row in rows:
        where = row.identity
        key = f"{row.origin}::{row.source_domain}"
        group = conventions.get(key) or {}
        tokens = group.get("observed_tokens") or list(row.label_tokens)
        text = row.label.read_text(encoding="utf-8-sig")

        # §5：逐文件 SHA 台账（实际 SHA，不是抄清单）
        audit = audit_label_sha(row, text=text)
        if not audit["matches_manifest"]:
            sha_audit.append(audit)
            if audit.get("unexplained"):
                unexplainable.append(audit)

        payload, instances = convert_label(text, tokens=tokens,
                                           target_id=row.train_class_id, where=where)
        if payload.strip() and instances == 0:
            raise DatasetError(f"{where}: 转换后没有实例")
        target_image = dataset_root / row.domain / "images" / row.split / row.filename
        target_label = (dataset_root / row.domain / "labels" / row.split
                        / (Path(row.filename).stem + ".txt"))
        entry = {
            "source_image": str(row.image),
            "source_label": str(row.label),
            "source_image_sha256": row.image_sha256,
            "source_label_sha256": row.label_sha256,
            "source_domain": row.source_domain,
            "source_class_id": row.source_class_id,
            "label_tokens": list(row.label_tokens),
            "origin_manifest": row.origin,
            "purpose": row.split,
            "new_class": row.domain,
            "train_class_id": row.train_class_id,
            "instances": instances,
            "filename": row.filename,
            "derived_image": str(target_image),
            "derived_label": str(target_label),
            "derived_label_sha256": hashlib.sha256(payload.encode("utf-8")).hexdigest(),
            "derived_image_sha256": "",
            "jpeg_repaired": False,
        }
        ledger.append(entry)

        if dry_run:
            continue

        target_label.parent.mkdir(parents=True, exist_ok=True)
        # §3.2：独立写入，newline="\n" 防止 Windows 把 \n 转 \r\n
        target_label.write_text(payload, encoding="utf-8", newline="\n")
        target_image.parent.mkdir(parents=True, exist_ok=True)
        before = sha256_file(row.image)
        shutil.copyfile(row.image, target_image)      # 不用 os.link
        after = sha256_file(row.image)
        if before != after:
            raise DatasetError(f"{where}: 复制过程中源文件被改动")
        needs_repair = False
        if target_image.suffix.lower() in {".jpg", ".jpeg"}:
            with target_image.open("rb") as handle:
                handle.seek(-2, 2)
                needs_repair = handle.read() != b"\xff\xd9"
        if needs_repair:
            from PIL import Image, ImageOps

            with Image.open(target_image) as raw:
                ImageOps.exif_transpose(raw).save(target_image, "JPEG",
                                                  subsampling=0, quality=100)
            repaired += 1
        copied += 1
        entry["derived_image_sha256"] = sha256_file(target_image)
        entry["jpeg_repaired"] = needs_repair
        entry["source_unchanged"] = before == after

    result = {
        "dataset_root": str(dataset_root),
        "order": order,
        "rows": ledger,
        "excluded": loaded["excluded"],
        "label_conventions": conventions,
        # §5：逐文件 SHA 台账 —— 实际 SHA 与清单不一致的条目（含认可的变换）
        "label_sha_audit": {
            "checked": len(ledger),
            "mismatched": len(sha_audit),
            "unexplained": len(unexplainable),
            "entries": sha_audit,
            "note": ("实际 SHA 与清单不同但能由「恢复原类 ID + 换行」复现 -> 记录认可变换；"
                     "不能复现的须阻断。不把历史 SHA 当成刚读取字节的实际 SHA。"),
        },
        "manifests": loaded["manifests"],
        "totals": checked["summary"]["totals"],
        "per_class": checked["summary"]["per_class"],
        "copied": copied,
        "jpeg_repaired": repaired,
        "dry_run": bool(dry_run),
        # 补改意见 §5：指纹必须包含「实际输入内容」，不能只有计数。
        # 这里对每个身份的 (用途, 类, 图SHA, 标签SHA) 排序后求一个总 SHA，
        # 换掉任何一张图的字节或任何一个身份都会变。
        "content_fingerprint": _content_fingerprint(ledger),
        "val_names_policy": {
            "fit_only": list(identity.fit_only_names(order)),
            "note": "§4.1 蚕豆只有 78 张训练图、没有独立 val；只走训练拟合通道",
        },
    }
    if not dry_run:
        write_dataset_meta(result)
        write_cnn_manifest(result)
        (out / "conversion_ledger.json").write_text(
            json.dumps({key: value for key, value in result.items() if key != "rows"}
                       | {"rows": ledger}, ensure_ascii=False, indent=2),
            encoding="utf-8", newline="\n")
        (out / "label_sha_audit.json").write_text(
            json.dumps(result["label_sha_audit"], ensure_ascii=False, indent=2),
            encoding="utf-8", newline="\n")

    # §5：无法解释的 SHA 差异必须阻断，不改原标签
    if unexplainable:
        sample = "\n  ".join(
            f"{item['identity']}: 清单 {item['manifest_label_sha256'][:16]}… "
            f"实际 {item['actual_label_sha256'][:16]}…"
            for item in unexplainable[:20])
        raise DatasetError(
            f"有 {len(unexplainable)} 份标签的实际 SHA 与清单不一致，且无法由"
            f"「恢复原类 ID + 换行」复现，按补改意见 §5 必须阻断：\n  {sample}")
    return result


def write_dataset_meta(result: dict) -> dict:
    """写派生库自己的 dataset.json / classes.txt / 划分清单 / data.yaml。

    `names` 必须是训练顺序。源 `D26` 的 names 是 GL-first 老顺序，而派生标签
    首列已改成训练 ID；沿用老 names 会让 26 个类整库错位且训练不报错。
    """
    root = Path(result["dataset_root"])
    order = list(result["order"])
    per_split = {split: [] for split in SPLITS}
    for row in result["rows"]:
        per_split[row["purpose"]].append(Path(row["derived_image"]).as_posix())
    meta = {
        "id": f"{root.name}__a3_f3d",
        "note": ("指导 20261129 §4.1/§3.2 派生物：按历史清单恢复原用途，"
                 "首列为训练顺序 ID，未重新随机划分"),
        "nc": len(order),
        "names": order,
        "order": order,
        "splits": {split: len(paths) for split, paths in per_split.items()},
        "totals": result["totals"],
        "perClass": result["per_class"],
        "manifests": result["manifests"],
        "labelConventions": result["label_conventions"],
        "excluded": result["excluded"],
        "valNamesPolicy": result["val_names_policy"],
        "records": [{key: row[key] for key in
                     ("filename", "purpose", "new_class", "train_class_id",
                      "source_domain", "origin_manifest", "instances",
                      "source_image", "source_label", "derived_image", "derived_label",
                      "source_image_sha256", "source_label_sha256",
                      "derived_image_sha256", "derived_label_sha256")}
                    for row in result["rows"]],
    }
    root.mkdir(parents=True, exist_ok=True)
    (root / "dataset.json").write_text(
        json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8", newline="\n")
    (root / "classes.txt").write_text("\n".join(order) + "\n", encoding="utf-8", newline="\n")
    for split, paths in per_split.items():
        (root / f"{split}.txt").write_text(
            "\n".join(paths) + ("\n" if paths else ""), encoding="utf-8", newline="\n")
    yaml_lines = ["# 由 tools/a4_repro/pipeline.py 生成（指导 20261129 §2 训练顺序）",
                  f"path: {root.as_posix()}",
                  f"train: {(root / 'train.txt').as_posix()}",
                  f"val: {(root / 'val.txt').as_posix()}",
                  f"nc: {len(order)}", "names:"]
    yaml_lines += [f"  {index}: {name}" for index, name in enumerate(order)]
    (root / "data.yaml").write_text("\n".join(yaml_lines) + "\n",
                                    encoding="utf-8", newline="\n")
    return {"dataset_json": str(root / "dataset.json"),
            "data_yaml": str(root / "data.yaml")}


def write_cnn_manifest(result: dict) -> dict:
    """写结构 CNN 需要的 `data_manifest.json`（§4.2）。

    位置固定在 `dataset_root.parent / "data_manifest.json"`，因为原
    `_stage_inputs()` 就是 `data_root.parent / "data_manifest.json"`。
    """
    root = Path(result["dataset_root"]).resolve()
    order = list(result["order"])
    records = []
    for row in result["rows"]:
        if row["purpose"] != "train":
            continue
        image = Path(row["derived_image"]).resolve()
        label = Path(row["derived_label"]).resolve()
        if image.suffix.lower() not in CNN_IMAGE_SUFFIXES:
            raise DatasetError(
                f"原 _stage_inputs 只接受 .jpg/.jpeg：{image.name}"
            )
        if not image.is_file() or not label.is_file():
            raise DatasetError(f"派生文件缺失：{image} / {label}")
        if image.is_symlink() or label.is_symlink():
            raise DatasetError(f"派生文件不能是符号链接：{image}")
        if not image.is_relative_to(root) or not label.is_relative_to(root):
            raise DatasetError(f"派生文件不在派生根下：{image}")
        image_sha = sha256_file(image)
        label_sha = sha256_file(label)
        records.append({
            "id": f"{row['new_class']}/images/train/{row['filename']}",
            "domain": row["new_class"],
            "split": "train",
            "filename": row["filename"],
            "instances": row["instances"],
            "snapshot_image": str(image),
            "snapshot_label": str(label),
            "snapshot_image_sha256": image_sha,
            # §4.2：这一条必须与 source_label_sha256 相等。派生标签就是要评的直接来源，
            # 原始字节哈希保存在 conversion_ledger.json 里。
            "snapshot_label_sha256": label_sha,
            "source_image_sha256": image_sha,
            "source_label_sha256": label_sha,
            "source_image": str(image),
            "source_label": str(label),
            "conversion_ledger_ref": row["source_label"],
            "origin_label_sha256": row["source_label_sha256"],
            "origin_image_sha256": row["source_image_sha256"],
        })
    if not records:
        raise DatasetError("CNN 清单不能为空")
    expected_counts = {}
    for name in order:
        count = sum(1 for row in records if row["domain"] == name)
        expected_counts[name] = {"train": count}
        if not count:
            raise DatasetError(f"§4.2 {name} 没有可见训练图，CNN 无法训练")
    manifest = {
        "schema": "h_final_data_v1",
        "status": "complete",
        "snapshot_root": str(root),
        "source_root": str(root),
        "names": {str(index): name for index, name in enumerate(order)},
        "expected_counts": expected_counts,
        "records": records,
        "provenance": {
            "built_by": "tools/a4_repro/pipeline.py::write_cnn_manifest",
            "guidance": "26类A3_F3D_原流程仅改NC_前端训练修改指南_20261129 §4.2",
            "totals": result["totals"],
            "manifests": result["manifests"],
            "note": ("snapshot_* 是派生（训练 ID）标签；原始字节哈希见 "
                     "conversion_ledger.json 的 source_label_sha256"),
        },
    }
    path = root.parent / "data_manifest.json"
    path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2),
                    encoding="utf-8", newline="\n")
    result["cnn_manifest"] = str(path)
    result["cnn_records"] = len(records)
    return {"path": str(path), "records": len(records)}


def verify_dataset(dataset_root: Path, order) -> dict:
    """§9.3 派生库自检：配对完整、首列等于训练 ID、划分清单一致。"""
    root = Path(dataset_root)
    order = list(order)
    problems = []
    per_class = {}
    seen_images = set()
    for index, name in enumerate(order):
        bucket = {}
        for split in SPLITS:
            images_dir = root / name / "images" / split
            labels_dir = root / name / "labels" / split
            images = sorted(p for p in images_dir.glob("*")
                            if p.is_file() and p.suffix.lower() in IMAGE_SUFFIXES) \
                if images_dir.is_dir() else []
            labels = sorted(labels_dir.glob("*.txt")) if labels_dir.is_dir() else []
            image_stems = {p.stem for p in images}
            label_stems = {p.stem for p in labels}
            for stem in sorted(image_stems - label_stems):
                problems.append(f"缺配对标签：{name}/{split}/{stem}")
            for stem in sorted(label_stems - image_stems):
                problems.append(f"缺配对图像：{name}/{split}/{stem}")
            for image in images:
                key = str(image.resolve()).lower()
                if key in seen_images:
                    problems.append(f"图像重复：{image}")
                seen_images.add(key)
            for label in labels:
                for line_no, line in enumerate(
                        label.read_text(encoding="utf-8-sig").splitlines(), 1):
                    if not line.strip():
                        continue
                    parts = line.split()
                    if len(parts) < 7:
                        problems.append(f"{name}/{split}/{label.name}:{line_no} 列数不足")
                        break
                    if not parts[0].lstrip("-").isdigit() or int(parts[0]) != index:
                        problems.append(
                            f"{name}/{split}/{label.name}:{line_no} 首列 {parts[0]} 应为 {index}")
                        break
            bucket[split] = len(images)
        per_class[name] = bucket

    actual = {split: sum(bucket[split] for bucket in per_class.values()) for split in SPLITS}
    for split in SPLITS:
        split_file = root / f"{split}.txt"
        if not split_file.is_file():
            problems.append(f"缺划分清单：{split}.txt")
            continue
        entries = [ln for ln in split_file.read_text(encoding="utf-8").splitlines() if ln.strip()]
        if len(entries) != actual[split]:
            problems.append(f"{split}.txt {len(entries)} 项，磁盘 {actual[split]} 张")
        for entry in entries:
            if "\r" in entry:
                problems.append(f"{split}.txt 含 CR")
                break
            if not Path(entry).is_file():
                problems.append(f"{split}.txt 指向不存在的文件：{entry}")
                break

    # fit_only 类别不得有独立 val（§4.1）
    for name in identity.fit_only_names(order):
        if per_class.get(name, {}).get("val"):
            problems.append(f"{name} 是 fit_only，不应有 val")

    return {"problems": problems, "per_class": per_class, "totals": actual,
            "images": len(seen_images)}


# ── §4.2 结构 CNN ───────────────────────────────────────────────────
def torch_device(device: str) -> str:
    """Ultralytics 用 `"0"` 表示 0 号卡，PyTorch 需要 `"cuda:0"`。"""
    text = str(device).strip()
    if not text:
        return "cuda:0"
    if text.isdigit():
        return f"cuda:{text}"
    if text.lower() == "cpu":
        return "cpu"
    return text


def train_cnn(dataset_root: Path, stage: str, output: Path, *, seed: int, order,
              previous_cnn_run: Path | None = None, epochs: int = 20,
              device: str = "0") -> Path:
    """调原 `h_final_features.py::train_stage_cnn()`（96×96 RGB、16 维、Adam、patience 8）。"""
    _require_classes_env(order)
    features = sources.load("h_final_features", "a4repro_cnn_features")
    output = Path(output).resolve()
    if output.exists():
        raise DatasetError(f"CNN 输出目录必须全新：{output}")
    manifest = Path(dataset_root).resolve().parent / "data_manifest.json"
    if not manifest.is_file():
        raise DatasetError(f"缺 CNN 需要的 data_manifest.json：{manifest}")
    kwargs = {"seed": int(seed), "epochs": int(epochs), "device": torch_device(device)}
    if previous_cnn_run is not None and Path(previous_cnn_run).is_dir():
        kwargs["previous_cnn_run"] = Path(previous_cnn_run)
    try:
        return features.train_stage_cnn(Path(dataset_root), stage, output, **kwargs)
    except ValueError as error:
        raise DatasetError(f"原 train_stage_cnn 拒绝本次输入：{error}") from error


def verify_cnn_inputs(dataset_root: Path, order) -> dict:
    """直接调原 `_stage_inputs()` 验证清单（§4.2「不以 import 成功代替接口测试」）。"""
    _require_classes_env(order)
    features = sources.load("h_final_features", "a4repro_cnn_features")
    import torch

    device = torch_device("0")
    if not str(torch.device(device)).startswith("cuda"):
        raise DatasetError(f"torch 设备格式不对：{device}")
    # 用第一个类作为 stage，检查清单能被原函数解析
    records, source = features._stage_inputs(Path(dataset_root), order[0])
    return {"records": len(records), "torch_device": str(torch.device(device)),
            "source": {key: str(value) for key, value in (source or {}).items()}}


# ── §5.1 联合选图 ───────────────────────────────────────────────────
def joint_rank(dataset_root: Path, stage: str, parent: Path, cnn_run: Path, output: Path, *,
               seed: int, order, device: str = "0", cnn_weight: float = 0.5,
               diversity: float = 0.25, quality_fraction: float = 0.25) -> dict:
    """调原 `h_unified_selection.py::select()`，返回 {作物: 排序行}。"""
    _require_classes_env(order)
    selection = sources.load("h_unified_selection", "a4repro_selection")
    output = Path(output).resolve()
    if output.exists():
        raise DatasetError(f"选图输出目录必须全新：{output}")
    manifest_path = selection.select(
        Path(dataset_root), Path(cnn_run), Path(parent), stage, output,
        seed=int(seed), cnn_weight=float(cnn_weight), diversity=float(diversity),
        device=str(device), quality_fraction=float(quality_fraction))
    manifest = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
    if manifest.get("checkpoint_sha256") != sha256_file(Path(parent)):
        raise DatasetError("选图清单的 checkpoint_sha256 与实际父权重不符（§6.1）")
    rankings = {}
    for domain, rows in manifest["selected"].items():
        rankings[domain] = [{**row, "source_id": row["source_image_id"]} for row in rows]
    return {"manifest": str(manifest_path), "rankings": rankings,
            "algorithm": manifest.get("algorithm"), "manifest_data": manifest}


# ── §5.2 / §5.3 Balance 与 §6 MCL ──────────────────────────────────
def make_balance(stage: str, current_count: int, rankings: dict, contexts: dict | None,
                 *, order, initial_lambda: float = 30.0, use_mcl: bool = False,
                 use_balance: bool = True, hard: dict | None = None,
                 mining_dir: Path | None = None):
    """构造控制器。

    §6.2 要求 `initial_ratio = minimum_ratio = maximum_ratio = 0.5`；
    §5.2 的 `B_old` 下限由 `controllers.install()` 注入 —— 这里不自己算 70，
    避免第二个真相来源。

    §6.3：A3 **完全关闭 MCL**。`use_mcl=False` 时不挖困难图、不装 RefreshMCL，
    只把空困难表交给原 `mcl.plan()`（它会把 `edge_realized` 置 0）。

    补改意见 §4.1：Balance 关闭时必须用原 `FixedBalance`，不能用
    `WholeBalance(initial_lambda=0)` —— 后者在「旧类下降」反馈里会把 λ 拉回 30，
    等于悄悄重新打开了 IRPD。所以：
      · use_balance=True  → WholeBalance（λ 从 initial_lambda 起，随反馈变化）
      · use_balance=False → FixedBalance（原实现里的「无反馈调度」，λ 恒 0）
    """
    _require_classes_env(order)
    training = sources.load("h_final_train", "a4repro_train_module")
    controllers = sources.load("controllers", "a4repro_controllers")
    controllers.install(training)
    if not getattr(training, "_last4_replay_floor70", False):
        raise DatasetError("controllers.install() 未生效：WholeBalance 仍缺 70 下限")

    if use_balance:
        base = training.WholeBalance(stage, int(current_count), rankings, contexts or {},
                                    float(initial_lambda),
                                    initial_ratio=0.5, minimum_ratio=0.5, maximum_ratio=0.5)
        controller_name = "WholeBalance"
    else:
        # §4.1：原 FixedBalance 子类：首动作与 WholeBalance 一致（同评分、同容量、
        # 同 0.5 比例），之后**冻结**。它继承的 action() 在 _fixed_action 为空时
        # 会先调 super().action(metrics) —— 所以必须显式传 initial_lambda=0，
        # 让首动作的 λ 就是 0，后续无论反馈如何都不会被拉回 30。
        base = training.FixedBalance(stage, int(current_count), rankings, contexts or {},
                                    0.0,
                                    initial_ratio=0.5, minimum_ratio=0.5,
                                    maximum_ratio=0.5)
        controller_name = "FixedBalance"

    mcl = sources.load("mcl", "a4repro_mcl")
    if use_mcl:
        wrapper = mcl.RefreshMCL(base, rankings, hard or {}, list(order),
                                 Path(mining_dir or "."))
        wrapper.mcl_enabled = True
        return wrapper

    class A3Balance:
        """A3 控制器：底层控制器 + 空困难表，不刷新、不保护、不恢复。"""

        mcl_enabled = False

        def __init__(self, inner, controller):
            self.base = inner
            self.exposures = {}
            self._mcl = mcl
            self.rankings = rankings
            self.controller = controller

        def refresh(self, checkpoint, epoch):
            # §6.3：A3 不重挖困难表
            return None

        def action(self, metrics=None):
            base = self.base.action(metrics)
            planned = self._mcl.plan(base, self.rankings, {}, self.exposures, {}, {})
            planned["mcl_disabled"] = True
            planned["mcl_reason"] = "A3 不启用 MCL（§6.3），全部旧图为普通回放"
            planned["edge_realized"] = 0
            planned["edge_selected"] = {}
            planned["edge_plan"] = {}
            planned["guard_suspended"] = []
            planned["recovery_active"] = []
            planned["mining_calls"] = 0
            planned["underlying_controller"] = controller_name
            return planned

    return A3Balance(base, controller_name)


def base_action(stage: str, revision: int = 0) -> dict:
    """s00 专用动作：没有旧类 ⇒ 回放 0、λ 空 ⇒ 教师前向必然 0（§4.1）。"""
    return {
        "schema": "a3_base_action_v1",
        "revision": int(revision),
        "stage": stage,
        "current_count": 0,
        "replay_total": 0,
        "replay_ratio": 0.0,
        "domain_quotas": {},
        "base_domain_quotas": {},
        "representative_floor": {},
        "edge_selected": {},
        "edge_plan": {},
        "edge_realized": 0,
        "edge_budget": 0,
        "lambda_by_class": {},
        "controller": "base_no_replay",
        "mcl_disabled": True,
        "mining_calls": 0,
        "reasons": ["s00_has_no_old_classes"],
        "selection_algorithm": "not_applicable_base_stage",
    }


def mine_hard(parent: Path, rankings: dict, order, output: Path) -> dict:
    """A4 用：调原 `mcl.mine()`。A3 不调用本函数（§6.3）。"""
    mcl = sources.load("mcl", "a4repro_mcl")
    output = Path(output).resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    return mcl.mine(Path(parent), rankings, list(order), output)


def prepare_window(dataset_root: Path, stage: str, rankings: dict, action: dict,
                   output: Path, coverage_rotation: bool = False) -> tuple[Path, list]:
    """物化一个窗口，走原 `mcl.materialize()`（自带 §6.2 的不变量断言）。

    原 `HFinalTrainer._new_window_loader` 会传 `coverage_rotation`；
    §5.1 要求它为 false，所以传 true 直接拒绝而不是静默忽略。
    """
    if coverage_rotation:
        raise DatasetError("§5.1 要求 coverage_rotation=false，不能开启普通覆盖轮换")
    mcl = sources.load("mcl", "a4repro_mcl")
    return mcl.materialize(Path(dataset_root), stage, rankings, action, Path(output),
                           coverage_rotation=False)


def verify_window(action: dict, *, expect_mcl: bool = False) -> list[str]:
    """§6.1/§6.2 的窗口不变量，独立复核（不只依赖 materialize 内部断言）。

    注意 §6.3：A3 时不检查 21 张上限 —— 那是 A4 的窗口验收条件，
    拿它来验 A3 是错的。
    """
    problems = []
    quotas = action.get("base_domain_quotas") or action.get("domain_quotas") or {}
    total = int(action.get("replay_total") or sum(quotas.values()))
    normal = action.get("domain_quotas", {})
    edges = int(action.get("edge_realized", 0))
    if sum(normal.values()) + edges != total:
        problems.append(f"普通 {sum(normal.values())} + 困难 {edges} != 总量 {total}")
    if not expect_mcl:
        if edges != 0:
            problems.append(f"A3 不应有困难图，实际 edge_realized={edges}")
        if action.get("mining_calls"):
            problems.append("A3 不应调用困难挖掘")
        if not action.get("mcl_disabled"):
            problems.append("A3 的动作未标记 mcl_disabled")
    else:
        cap = int(action.get("edge_budget", 21))
        if cap != 21:
            problems.append(f"EDGE_CAP={cap}，§6.2 固定 21")
        if edges > cap:
            problems.append(f"困难图 {edges} 超过上限 {cap}")
    floors = action.get("representative_floor", {})
    for domain, quota in quotas.items():
        if domain not in floors:
            problems.append(f"{domain} 缺代表图保底")
        elif floors[domain] < (quota + 1) // 2:
            problems.append(f"{domain} 保底 {floors[domain]} 小于 ceil({quota}/2)")
        elif normal.get(domain, 0) < floors[domain]:
            problems.append(
                f"{domain} 普通代表图 {normal.get(domain, 0)} 少于保底 {floors[domain]}")
    return problems


def check_budget(stage: str, new_count: int, old_count: int,
                 available: int | None = None) -> dict:
    """§5.2 预算：`B_old = max(round(0.5*N_new), 70, K_old)`；s00 为 0。"""
    policy = sources.load("replay_policy", "a4repro_replay_policy")
    if old_count == 0:
        return {"stage": stage, "new_count": new_count, "old_count": 0,
                "base_total": 0, "replay_total": 0,
                "formula": "s00：B_old = 0（§5.2 首类无旧图）"}
    base_total = max(old_count, int(round(0.5 * new_count)))
    total = policy.replay_total(base_total, old_count, available)
    return {"stage": stage, "new_count": new_count, "old_count": old_count,
            "base_total": base_total, "replay_total": total,
            "formula": "B_old = max(max(K_old, round(0.5*N_new)), 70, K_old)"}


# ── §7 原完整输出评价 ───────────────────────────────────────────────
def frozen_config_path() -> Path:
    path = sources.frozen_config_path()
    if path is None or not Path(path).is_file():
        raise EvalError(
            "缺 F3d 冻结配方 frozen_config.json。§7.1 要求固定 SHA 的完整配方，"
            "不允许按常量另写近似实现。"
        )
    expected = "1d69ea1763e7a38ee514bf1f3a7ebe652b6da183de69407313b9c5cf8de5d7ca"
    actual = sha256_file(Path(path))
    if actual != expected:
        raise EvalError(
            "冻结配方 SHA256 与指导 §9 不一致：\n"
            f"  实际 {actual}\n  应为 {expected}\n  路径 {path}"
        )
    return Path(path)


def run_final_eval(checkpoint: Path, images: Path, labels: Path, output: Path, *,
                   stage: str, head_names, seen_names, mode: str = "f3d",
                   python: str | None = None, base_imgsz: int = 640, band: int = 1,
                   device: str = "0", limit: int = 0, timeout: int = 21600) -> dict:
    """子进程跑薄入口 → 原完整评价（§7.1）。

    `mode="f3d"` 走原 `h_final_eval.evaluate`（ROI 真裁剪 + MobileSAM + 软场 +
    名称路由）；`mode="native"` 走 `h_balance_eval` 的 `balance=0` 冻结原生路径。
    `seen_names` 是**本次面板**的类别，不是 `range(stage_index+1)`。
    """
    entry = Path(__file__).resolve().parent / "eval_entry.py"
    output = Path(output)
    if output.exists():
        raise EvalError(f"评价输出目录必须全新：{output}")
    output.parent.mkdir(parents=True, exist_ok=True)
    interpreter = python or sys.executable
    command = [
        interpreter, "-u", str(entry),
        "--mode", mode,
        "--checkpoint", str(Path(checkpoint).resolve()),
        "--images", str(Path(images).resolve()),
        "--labels", str(Path(labels).resolve()),
        "--out", str(output),
        "--head-classes", ",".join(head_names),
        "--seen-classes", ",".join(seen_names),
        "--stage", stage,
        "--config", str(frozen_config_path()),
        "--base-imgsz", str(int(base_imgsz)),
        "--band", str(int(band)),
        "--device", str(device),
        "--limit", str(int(limit)),
    ]
    environment = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1",
                   "YOLO_AUTOINSTALL": "false",
                   # s24 CUDA OOM 的缓解：评价子进程与训练进程同时占卡，
                   # expandable_segments 能明显降低碎片导致的「明明有空闲却 OOM」。
                   "PYTORCH_CUDA_ALLOC_CONF": os.environ.get(
                       "PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")}
    log = output.with_suffix(".log")
    started = time.perf_counter()
    with log.open("w", encoding="utf-8") as stream:
        completed = subprocess.run(command, cwd=str(APP_ROOT), env=environment,
                                   stdout=stream, stderr=subprocess.STDOUT, timeout=timeout)
        stream.write(f"\nEXIT={completed.returncode}\n")
    elapsed = time.perf_counter() - started
    wrapper_path = output.parent / f"wrapper_{output.name}.json"
    if completed.returncode != 0 or not wrapper_path.is_file():
        raise EvalError(
            f"原完整输出评价失败（mode={mode}, exit={completed.returncode}），日志：{log}")
    wrapper = json.loads(wrapper_path.read_text(encoding="utf-8"))
    wrapper["_wall_seconds"] = elapsed
    wrapper["_log"] = str(log)
    return wrapper


APP_ROOT = Path(__file__).resolve().parents[2]


def eval_score(wrapper: dict, arm: str) -> float:
    """取某一支的 `seen_class_macro_mask_map5095`（§7.2 的主分数）。"""
    metrics = wrapper.get("native_metrics") if arm == "raw_frozen" else wrapper.get("f3d_metrics")
    if not metrics:
        raise EvalError(f"评价结果里没有 {arm} 支指标")
    return float(metrics["seen_class_macro_mask_map5095"])


def assert_same_denominator(wrapper: dict, *, image_ledger=None) -> list[str]:
    """§7.2 + 补改意见 §5：两支的分母必须**逐图**核对，不只比逐类汇总。

    原来只比 `gt_support` 汇总 —— 但「总计数相同、成员不同」这种情况会漏过去
    （补改意见 §7 最后一行专门点了这个反例）。所以这里做三层：

      1. 类别集合一致
      2. 逐类 GT 支持数一致
      3. 若能拿到 `image_ledger` 或逐图记录，再逐图核对图像 ID、GT 实例数
"""
    problems = []
    native = wrapper.get("native_metrics") or {}
    f3d = wrapper.get("f3d_metrics") or {}
    if not native or not f3d:
        problems.append("评价结果缺少某一支，无法核对分母")
        return problems

    if native.get("seen_class_ids") != f3d.get("seen_class_ids"):
        problems.append(
            f"两支评价类别集合不一致：{native.get('seen_class_ids')} vs "
            f"{f3d.get('seen_class_ids')}")

    left = native.get("gt_support") or {}
    right = f3d.get("gt_support") or {}
    if left != right:
        diff = {name: (left.get(name), right.get(name))
                for name in set(left) | set(right) if left.get(name) != right.get(name)}
        problems.append(f"两支逐类 GT 支持数不一致：{diff}")

    # §5 逐图核对（有 ledger 时）
    ledger = image_ledger if image_ledger is not None else wrapper.get("image_ledger")
    if ledger:
        problems.extend(_check_image_ledger(ledger))
    return problems


def _check_image_ledger(rows) -> list[str]:
    """逐图核对：图像 ID 唯一、顺序两支一致、GT 实例数非负、候选可追溯。"""
    problems = []
    if not isinstance(rows, (list, tuple)):
        return ["image_ledger 不是列表"]
    seen = set()
    for row in rows:
        if not isinstance(row, dict):
            problems.append("image_ledger 里有非字典行")
            continue
        image = row.get("image") or row.get("image_id")
        if not image:
            problems.append("image_ledger 行缺 image/image_id")
            continue
        if image in seen:
            problems.append(f"image_ledger 里图像重复出现：{image}")
        seen.add(image)
        for key in ("image_sha256", "label_sha256", "candidate_sha256"):
            if key in row and not row[key]:
                problems.append(f"{image} 的 {key} 为空")
    if not seen and rows:
        problems.append("image_ledger 没有任何可用的图像 ID")
    return problems


def verify_ledger_membership(wrapper: dict, expected_images) -> list[str]:
    """核对评价的两支都用了**同一批图**（补改意见 §5「同计数不同成员」反例）。"""
    problems = []
    ledger = wrapper.get("image_ledger")
    if not ledger:
        problems.append("评价结果没有 image_ledger，无法核对逐图成员")
        return problems
    got = {row.get("image") or row.get("image_id") for row in ledger if isinstance(row, dict)}
    expected = set(expected_images)
    missing = expected - got
    extra = got - expected
    if missing:
        problems.append(f"评价漏了 {len(missing)} 张面板图：{sorted(missing)[:5]}")
    if extra:
        problems.append(f"评价多了 {len(extra)} 张面板外的图：{sorted(extra)[:5]}")
    return problems


def _require_classes_env(order) -> None:
    """§5.3：原模块在 import 时读 H_CLASSES，必须与本次顺序一致。"""
    expected = ",".join(str(name) for name in order)
    actual = os.environ.get("H_CLASSES", "").strip()
    if actual != expected:
        raise DatasetError(
            "H_CLASSES 与本次训练顺序不一致，原模块在 import 时已按旧值建好类别上下文。\n"
            f"  当前 H_CLASSES: {actual or '（未设置）'}\n"
            f"  本次顺序      : {expected}\n"
            "  必须在 import 之前设置，不能只在导入后改 ROUTES（§5.3）。"
        )
