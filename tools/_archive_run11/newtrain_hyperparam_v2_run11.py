"""新训练入口：把往期训练的「超参机制」搬到独立的新训练，不依赖往期权重/目录/评价。

复用的机制来自 B08 交付包 h_final_train（不是重写）：
  · 窗口回放 materialize_window  —— 选图/回放配额（selector）
  · 逐类 λ 语义                   —— balance
  · HCriterion 实例区域 KD        —— 教师=冻结父模型，λ 加权蒸馏
去掉的：F3d/MobileSAM 评价（原 _final_feedback 会调 h_balance_eval.py）。
本文件的 _final_feedback 只用训练器自带的 native val（raw mAP）记录。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import time
from pathlib import Path

import yaml

WORKSPACE = Path(__file__).resolve().parents[1] / "workspace"
B08 = WORKSPACE / "final交付文件" / "BEST_ALGORITHM_CIL_B08_20261028" / "code"
for extra in ("h_series", "", "g_series", "cil_shared", "f_series"):
    path = str(B08 / extra) if extra else str(B08)
    if path not in sys.path:
        sys.path.insert(0, path)

import h_final_train as H  # noqa: E402
from ultralytics import YOLO  # noqa: E402


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def remap_label(text, mapping):
    """把 YOLO 多边形标签里的类 ID 换成新 ID，其余列（坐标）原样保留。

    每行格式：`<class> <x1> <y1> <x2> <y2> ...`。只动第一个 token。
    """
    out = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        parts = stripped.split()
        try:
            old = int(parts[0])
        except ValueError:
            continue  # 不是合法的 YOLO 行，跳过而不是静默写坏
        if old not in mapping:
            # 出现了不在本次训练顺序里的类：直接报错比训出一个错模型好。
            raise ValueError(f"标签里有不在训练顺序中的类 ID {old}（已知 {sorted(mapping)}）")
        parts[0] = str(mapping[old])
        out.append(" ".join(parts))
    return ("\n".join(out) + "\n") if out else ""


def build_remapped_dataset(dataset, order, target):
    """按训练顺序把标签的类 ID 重映射成 0..n-1，图片用硬链接（不占额外空间）。

    为什么需要这一步：数据集的标签用的是**自己的 ID 方案**（例如 19 类全局 ID 里
    GL=18、FQ=15、HL=16、HG=17），而这条训练链按 `--order` 生成 names
    （0=第一个作物, 1=第二个…）。两边对不上就会被静默学成别的类，所以这里统一
    重映射一次：原 ID → 顺序下标。

    图片：`os.link` 硬链接（同盘零成本），跨盘失败时退回复制。
    标签：重写（体积很小，几百 KB 级）。

    返回 (影子数据集路径, 是否真的做了重映射)。已经符合约定时返回原数据集。
    """
    dataset = Path(dataset)
    # 先探测：抽样每个作物的第一个 train 标签，看 ID 是否已经等于下标
    needs_remap = False
    sample = {}
    for index, name in enumerate(order):
        folder = dataset / name / "labels" / "train"
        label = next(iter(sorted(folder.glob("*.txt"))), None)
        if label is None:
            raise SystemExit(f"missing labels: {folder}")
        first = next((line for line in label.read_text(encoding="utf-8").splitlines() if line.strip()), "")
        if not first:
            raise SystemExit(f"empty label: {label}")
        old = int(first.split()[0])
        sample[name] = old
        if old != index:
            needs_remap = True
    if not needs_remap:
        return dataset, False

    mapping = {sample[name]: index for index, name in enumerate(order)}
    if len(mapping) != len(order):
        raise SystemExit(f"原始类 ID 有重复，无法按顺序重映射：{sample}")
    target = Path(target)
    if target.exists():
        shutil.rmtree(target)  # 同名影子目录必然是上一次残留，重建
    for index, name in enumerate(order):
        for split in ("train", "val"):
            src_images = dataset / name / "images" / split
            src_labels = dataset / name / "labels" / split
            if not src_images.is_dir():
                raise SystemExit(f"missing split: {src_images}")
            out_images = target / name / "images" / split
            out_labels = target / name / "labels" / split
            out_images.mkdir(parents=True, exist_ok=True)
            out_labels.mkdir(parents=True, exist_ok=True)
            for image in sorted(src_images.glob("*.jpg")):
                label = src_labels / (image.stem + ".txt")
                if not label.is_file():
                    continue
                destination = out_images / image.name
                if not destination.exists():
                    try:
                        os.link(image, destination)
                    except OSError:
                        shutil.copyfile(image, destination)
                text = remap_label(label.read_text(encoding="utf-8-sig"), mapping)
                (out_labels / (image.stem + ".txt")).write_text(text, encoding="utf-8")
    return target, True


class RawFeedbackTrainer(H.HFinalTrainer):
    """只把每窗口的 F3d 评价换成 native val；KD/窗口/λ 全部沿用原实现。"""

    def _final_feedback(self, epoch):
        checkpoint = self._export(epoch)
        self.best_final_path = checkpoint
        self.best_final_score = float(self.fitness or 0.0)
        self.best_final_metrics = {"per_class": getattr(self, "native_per_class", {})}
        H.append_json(self.h_out / "feedback_raw_val.jsonl", {
            "stage": self.h_stage,
            "epoch": epoch + 1,
            "checkpoint": str(checkpoint),
            "native_per_class": getattr(self, "native_per_class", {}),
            "fitness": float(self.fitness or 0.0),
            "replay_total": self.action.get("replay_total"),
            "lambda": self.action.get("lambda_by_class"),
            "kd_total": float(self.last_kd_diag.get("total", 0.0)),
            "teacher_calls": self.teacher_calls,
            "optimizer_steps": self.optimizer_steps,
            "evaluation": "native_val_raw_map (no F3d / no SAM)",
        })
        self.window_anchor_counts.clear()
        self.window_train_seconds = 0.0


class FixedBalance:
    """λ 由 --balance/--lambda0 给定，1 epoch 没有反馈窗口。"""

    def __init__(self, action):
        self._action = action

    def action(self, metrics=None):
        return self._action


_DIFFICULTY_CACHE = {}


def _difficulty(parent, image):
    if parent not in _DIFFICULTY_CACHE:
        _DIFFICULTY_CACHE[parent] = YOLO(parent)
    model = _DIFFICULTY_CACHE[parent]
    result = model.predict(image, verbose=False, conf=0.05)[0]
    if result.boxes is None or len(result.boxes) == 0:
        return 1.0
    return 1.0 - float(result.boxes.conf.max())


def prepare_stage(args, dataset, stage, previous_classes, parent, stage_dir, order):
    stage_dir.mkdir(parents=True, exist_ok=True)
    quota = {}
    lambda_by_class = {}
    ranking = {}
    for name in previous_classes:
        index = order.index(name)
        images = sorted((dataset / name / "images" / "train").glob("*.jpg"))
        rows = []
        for image in images:
            label = dataset / name / "labels" / "train" / (image.stem + ".txt")
            if not label.is_file():
                continue
            rows.append({"image": str(image), "label": str(label),
                         "image_sha256": sha256(image), "label_sha256": sha256(label),
                         "selection_lane": "newtrain"})
        if not rows:
            continue
        take = min(len(rows), args.replay_per_class if args.selector == "on" else 0)
        if args.mcl == "on" and take:
            rows = sorted(rows, key=lambda row: _difficulty(parent, row["image"]), reverse=True)
        ranking[name] = rows
        quota[name] = take
        lambda_by_class[str(index)] = float(args.lambda0 if args.balance == "on" else 0.0)
    action = {
        "schema": "newtrain_hyperparam_action_v1",
        "revision": 0,
        "replay_total": sum(quota.values()),
        "domain_quotas": quota,
        "lambda_by_class": lambda_by_class,
        "controller": "fixed" if args.balance == "on" else "off",
        "reasons": ["lambda fixed by --lambda0; no feedback window at 1 epoch"],
    }
    panel = stage_dir / "panel"
    for part in ("images", "labels"):
        (panel / part).mkdir(parents=True, exist_ok=True)
    for name in order[:order.index(stage) + 1]:
        for image in sorted((dataset / name / "images" / "val").glob("*.jpg")):
            label = dataset / name / "labels" / "val" / (image.stem + ".txt")
            if not label.is_file():
                continue
            stem = name.replace(" ", "_") + "__" + image.stem
            target = panel / "images" / (stem + ".jpg")
            if not target.exists():
                target.write_bytes(image.read_bytes())
                (panel / "labels" / (stem + ".txt")).write_bytes(label.read_bytes())
    # 先物化回放窗口（当前类 + 回放配额），yaml 的 train 指向这个窗口
    window_images, _rows = H.materialize_window(dataset, stage, ranking, action,
                                                stage_dir / "replay" / "window_000")
    train_yaml = stage_dir / "training.yaml"
    train_yaml.write_text(yaml.safe_dump({
        "path": str(dataset.resolve()),
        "train": str(window_images),
        "val": str(panel / "images"),
        "nc": len(order),
        "names": {i: name for i, name in enumerate(order)},
        "task": "segment",
    }, allow_unicode=True, sort_keys=False), encoding="utf-8")
    return action, ranking, train_yaml


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset", required=True)
    parser.add_argument("--order", required=True)
    parser.add_argument("--init", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--epochs", type=int, default=1)
    parser.add_argument("--imgsz", type=int, default=640)
    parser.add_argument("--batch", type=int, default=1)
    parser.add_argument("--lr0", type=float, default=0.003)
    parser.add_argument("--freeze", type=int, default=10)
    parser.add_argument("--seed", type=int, default=202608281)
    parser.add_argument("--selector", choices=["on", "off"], default="on")
    parser.add_argument("--balance", choices=["on", "off"], default="on")
    parser.add_argument("--lambda0", type=float, default=30.0)
    parser.add_argument("--replay-per-class", type=int, default=1)
    parser.add_argument("--mcl", choices=["on", "off"], default="off")
    parser.add_argument("--mcl-share", type=float, default=0.3)
    args = parser.parse_args()

    dataset = Path(args.dataset).resolve()
    order = [name.strip() for name in args.order.split(",") if name.strip()]
    if len(order) < 2:
        raise SystemExit("order needs at least two crops")
    for name in order:
        if not (dataset / name / "images" / "train").is_dir():
            raise SystemExit("missing " + str(dataset / name / "images" / "train"))
    H.ROUTES = tuple(order)

    out = Path(args.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    # 标签类 ID 重映射：数据集可能用 19/20 类全局 ID（GL=18, FQ=15, …），
    # 而本链按 --order 生成 names（0=第一个作物…）。不重映射就会被静默学成别的类。
    # 图片走硬链接（同盘不占空间），只有标签真的重写文件。
    dataset, remapped = build_remapped_dataset(dataset, order, out / "_dataset")
    total_started = time.perf_counter()
    parent = str(Path(args.init).resolve())
    report = {"schema": "newtrain_hyperparam_run_v1", "dataset": str(dataset), "order": order,
              "label_id_remapped": bool(remapped), "source_dataset": args.dataset,
              "init": parent, "hyperparameters": vars(args), "stages": {}}
    previous = []
    for stage in order[1:]:
        stage_dir = out / "stages" / stage
        action, ranking, train_yaml = prepare_stage(args, dataset, stage, order[:order.index(stage)], parent, stage_dir, order)
        config = {
            "stage": stage,
            "parent": parent,
            "data_root": str(dataset),
            "campaign_dir": str(out),
            "stage_dir": str(stage_dir),
            "initial_action": action,
            "initial_rows": [],
            "ranking": ranking,
            "balance": FixedBalance(action),
            "yaml": str(train_yaml),
            "val_images": str(stage_dir / "panel" / "images"),
            "val_labels": str(stage_dir / "panel" / "labels"),
            "seed": args.seed,
            "imgsz": args.imgsz,
            "band": 1,
            "batch": args.batch,
        }
        model = YOLO(parent)
        factory = lambda **kwargs: RawFeedbackTrainer(h_config=config, **kwargs)  # noqa: E731
        model.train(trainer=factory, data=config["yaml"], epochs=args.epochs, imgsz=args.imgsz,
                    batch=args.batch, nbs=args.batch, workers=0, device=0, amp=False,
                    freeze=args.freeze, lr0=args.lr0, lrf=0.05, optimizer="SGD", warmup_epochs=0,
                    momentum=0.937, weight_decay=0.0005, cache=False, plots=False, save=True,
                    val=True, patience=15, close_mosaic=0, seed=args.seed,
                    project=str(stage_dir), name="train", exist_ok=False)
        summary = json.loads((stage_dir / "training_summary.json").read_text(encoding="utf-8"))
        report["stages"][stage] = {
            "status": summary.get("status"),
            "epochs": summary.get("epochs"),
            "optimizer_steps": summary.get("optimizer_steps"),
            "teacher_forward_calls": summary.get("teacher_forward_calls"),
            "best_final_checkpoint": summary.get("best_final_checkpoint"),
            "lambda_by_class": action["lambda_by_class"],
            "domain_quotas": action["domain_quotas"],
            "replay_total": action["replay_total"],
        }
        parent = summary["best_final_checkpoint"]
        previous.append(stage)
        (out / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(json.dumps({"stage": stage, "status": summary.get("status"),
                          "steps": summary.get("optimizer_steps"),
                          "teacher_calls": summary.get("teacher_forward_calls"),
                          "replay_total": action["replay_total"],
                          "lambda": action["lambda_by_class"]}, ensure_ascii=True), flush=True)
    report["stage_count"] = len(report["stages"])
    report["wall_seconds"] = time.perf_counter() - total_started
    report["final_checkpoint"] = parent
    (out / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({"run": str(out), "stages": report["stage_count"],
                      "final": parent, "wall_seconds": round(report["wall_seconds"], 1)},
                     ensure_ascii=True), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
