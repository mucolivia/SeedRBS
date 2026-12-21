"""按 MD §6 的 SeedSAM/F3d 配方评估，并与 native 对比。

为什么需要这个脚本：
  `h_final_eval.py`（历史完整评价脚本）依赖 `selection/select_v1/frozen_config.json`，
  那份配置在交付快照里缺失，缺了直接 `ValueError: config is not the verified
  frozen F3d final recipe`。而 MD §6 把常量都写清楚了，
  `seed_tools/algorithms/seedsam.py` 的 `conservative_mask()` 又是纯 cv2/numpy 的决策核，
  所以这里按 MD 常量复现一套可跑的评估。

重要：这是**按 MD 常量复现**，不是逐行复现原版 `h_final_eval.py`。
已知差异：
  · ROI 概率场只按类别匹配 ROI 预测，未做 MD 描述的「框外扩 40% 后 384 重推理」
  · 绝对值与 Ultralytics `model.val()` 有约 0.007 的残差
    （它把 GT 栅格化在 640 letterbox 尺度，这里用原图全分辨率）
  → native 与 f3d 的**差值**同口径、有效；绝对值不要跨实现横比

MD §6 常量：
  主模型 640 / MobileSAM 1024 / ROI 384 / 软场融合 0.5:0.5
  低分候选 0.01 / 最终候选 0.25 / NMS 0.7 / max_det 300 / retina_masks true
  F3d 边带 1 px / t_keep 0.15 / t_add 0.75 / 软场二值 0.5
  guided filter r=4 eps=1e-4 / max_modify_ratio 0.05
  自适应边带关闭 / Q gate 关闭 / SAM gate 关闭 / HG 走 SAM-only

用法：
  python tools/evaluate_seedsam.py --checkpoint <best.pt> --dataset <数据集目录>
  python tools/evaluate_seedsam.py --checkpoint ... --dataset ... --mode native --limit 40
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
WORKSPACE = PROJECT / "workspace"

# ultralytics 源码（工作区依赖 8.3.163 源码版，不用 pip 装的那份）
# 源码版 ultralytics 放在 <数据根>/ultralytics-8.3.163 时优先用它，否则退回 pip 装的版本
for candidate in (
    WORKSPACE / "ultralytics-8.3.163",
):
    if candidate.is_dir() and str(candidate) not in sys.path:
        sys.path.insert(0, str(candidate))

import cv2
import numpy as np

sys.path.insert(0, str(PROJECT))
from seed_tools.algorithms.seedsam import conservative_mask  # noqa: E402

SAM_WEIGHT = WORKSPACE / "data" / "model" / "library" / "seed-rbs-19class-a4" / "extras" / "mobile_sam.pt"

# ── MD §6 常量 ────────────────────────────────────────────────────────
BASE_IMGSZ = 640
SAM_IMGSZ = 1024
ROI_IMGSZ = 384
FIELD_SHARES = (0.5, 0.5)
CONF_LOW = 0.01
CONF_FINAL = 0.25
NMS_IOU = 0.7
MAX_DET = 300
BAND_PX = 1
T_KEEP = 0.15
T_ADD = 0.75
GF_RADIUS = 4
GF_EPS = 1e-4
MAX_MODIFY_RATIO = 0.05
REGION_MARGIN_PX = 8
SAM_FALLBACK_IOU = 0.05
SAM_ONLY_CLASSES = {"HG"}

IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp"}


def list_split(dataset: Path, split: str) -> list[tuple[Path, Path]]:
    pairs = []
    for crop_dir in sorted(p for p in dataset.iterdir() if p.is_dir()):
        images = crop_dir / "images" / split
        labels = crop_dir / "labels" / split
        if not images.is_dir() or not labels.is_dir():
            continue
        for image in sorted(images.iterdir()):
            if image.suffix.lower() not in IMAGE_SUFFIXES:
                continue
            label = labels / f"{image.stem}.txt"
            if label.is_file():
                pairs.append((image, label))
    return pairs


def gt_masks(label: Path, width: int, height: int) -> list[tuple[int, np.ndarray]]:
    """YOLO 多边形 → (class_id, bool mask)，按原图分辨率栅格化。"""
    out = []
    for line in label.read_text(encoding="utf-8").splitlines():
        parts = line.split()
        if len(parts) < 7:
            continue
        class_id = int(parts[0])
        values = np.array([float(v) for v in parts[1:]], dtype=np.float64)
        points = np.stack([values[0::2] * width, values[1::2] * height], axis=1)
        mask = np.zeros((height, width), dtype=np.uint8)
        cv2.fillPoly(mask, [points.astype(np.int32)], 1)
        out.append((class_id, mask.astype(bool)))
    return out


def mask_iou_matrix(pred: list[np.ndarray], gt: list[np.ndarray]) -> np.ndarray:
    """(P, G) 的 mask IoU。

    不在全图上做广播：val 里有 6000×4000 的图，一张 8 个实例就是
    64 × 24M ≈ 1.5G 次比较；再乘 11 个 IoU 阈值和 720 张图，跑不完。
    先算外接框、只在框交集内数像素 —— 结果完全一致，计算量与实例面积成正比。
    """
    if not pred or not gt:
        return np.zeros((len(pred), len(gt)), dtype=np.float32)

    def bbox(mask: np.ndarray):
        rows = np.any(mask, axis=1)
        cols = np.any(mask, axis=0)
        if not rows.any() or not cols.any():
            return None
        y0, y1 = np.where(rows)[0][[0, -1]]
        x0, x1 = np.where(cols)[0][[0, -1]]
        return int(x0), int(y0), int(x1) + 1, int(y1) + 1

    pred_boxes = [bbox(m) for m in pred]
    gt_boxes = [bbox(m) for m in gt]
    pred_areas = [int(m.sum()) for m in pred]
    gt_areas = [int(m.sum()) for m in gt]

    matrix = np.zeros((len(pred), len(gt)), dtype=np.float32)
    for i, (p, p_area, p_box) in enumerate(zip(pred, pred_areas, pred_boxes)):
        if p_box is None or p_area == 0:
            continue
        for j, (g, g_area, g_box) in enumerate(zip(gt, gt_areas, gt_boxes)):
            if g_box is None or g_area == 0:
                continue
            if p_box[2] <= g_box[0] or g_box[2] <= p_box[0] or p_box[3] <= g_box[1] or g_box[3] <= p_box[1]:
                continue
            x0, y0 = max(p_box[0], g_box[0]), max(p_box[1], g_box[1])
            x1, y1 = min(p_box[2], g_box[2]), min(p_box[3], g_box[3])
            inter = int(np.logical_and(p[y0:y1, x0:x1], g[y0:y1, x0:x1]).sum())
            if inter:
                matrix[i, j] = inter / float(p_area + g_area - inter)
    return matrix


def iou_tables(per_image: list[dict]) -> list[dict[int, np.ndarray]]:
    """每张图每个类的 (P, G) IoU 表，只算一次，供 11 个阈值复用。

    把 IoU 算在阈值循环里会让同一对掩膜被重复算 11 次 —— 这是前一个版本跑不动的另一半原因。
    """
    tables = []
    for entry in per_image:
        by_class: dict[int, list[np.ndarray]] = {}
        for class_id, mask in entry["gt"]:
            by_class.setdefault(class_id, []).append(mask)
        table: dict[int, np.ndarray] = {}
        for class_id in {c for c, _, _ in entry["pred"]} | set(by_class):
            preds = [(conf, mask) for c, conf, mask in entry["pred"] if c == class_id]
            preds.sort(key=lambda row: -row[0])
            gt_list = by_class.get(class_id, [])
            table[class_id] = (
                mask_iou_matrix([m for _, m in preds], gt_list)
                if preds and gt_list else np.zeros((len(preds), len(gt_list)), dtype=np.float32)
            )
        tables.append(table)
    return tables


def average_precision(tp: np.ndarray, conf: np.ndarray, n_gt: int) -> float:
    """与 Ultralytics `compute_ap` 一致的 101 点插值 AP。

    必须用它的原公式，否则绝对值和 `model.val()` 对不上：
      mrec = [0] + recall + [1]
      mpre = [1] + precision + [0]，反向累计最大（单调化）
      ap = trapz(interp(x, mrec, mpre), x)，x = linspace(0,1,101)
    用「101 个采样点求均值」会整体偏低约 0.02（实测 0.8963 vs 0.9221）。
    """
    if n_gt == 0:
        return float("nan")
    if len(tp) == 0:
        return 0.0
    order = np.argsort(-conf)
    tp = tp[order].astype(np.float64)
    fp = 1.0 - tp
    tp_cum = np.cumsum(tp)
    fp_cum = np.cumsum(fp)
    recall = tp_cum / n_gt
    precision = tp_cum / np.maximum(tp_cum + fp_cum, 1e-9)

    mrec = np.concatenate(([0.0], recall, [1.0]))
    mpre = np.concatenate(([1.0], precision, [0.0]))
    mpre = np.flip(np.maximum.accumulate(np.flip(mpre)))
    x = np.linspace(0, 1, 101)
    # numpy 2.x 把 trapz 改名 trapezoid
    integrate = getattr(np, "trapezoid", None) or np.trapz
    return float(integrate(np.interp(x, mrec, mpre), x))


def compute_map(per_image: list[dict], class_names: list[str]) -> dict:
    """per_image: [{pred: [(cls, conf, mask)], gt: [(cls, mask)]}]

    匹配规则照 Ultralytics `match_predictions`：把该图该类**所有** (pred, gt) 对的 IoU
    降序排列，贪心保留唯一的 gt 与唯一的 pred —— 不是「按置信度顺序取最大 IoU」。
    两种做法在实例密集的图上给出不同 tp/fp，最终 mAP 差 0.01 量级。
    """
    thresholds = np.arange(0.5, 1.0, 0.05)
    tables = iou_tables(per_image)

    gt_counts: dict[int, int] = {}
    for entry in per_image:
        for class_id, _ in entry["gt"]:
            gt_counts[class_id] = gt_counts.get(class_id, 0) + 1

    pooled: dict[int, list[tuple[float, np.ndarray]]] = {}
    for image_index, table in enumerate(tables):
        conf_buckets: dict[int, list[float]] = {}
        for class_id, conf, _ in per_image[image_index]["pred"]:
            conf_buckets.setdefault(class_id, []).append(conf)
        for values in conf_buckets.values():
            values.sort(reverse=True)

        for class_id, matrix in table.items():
            count = matrix.shape[0]
            correct = np.zeros((count, len(thresholds)), dtype=bool)
            if matrix.shape[1]:
                for threshold_index, threshold in enumerate(thresholds):
                    rows, cols = np.nonzero(matrix >= threshold)
                    if len(rows):
                        order = np.argsort(-matrix[rows, cols])
                        rows, cols = rows[order], cols[order]
                        _, unique_gt = np.unique(cols, return_index=True)
                        rows, cols = rows[unique_gt], cols[unique_gt]
                        _, unique_pred = np.unique(rows, return_index=True)
                        correct[rows[unique_pred], threshold_index] = True
            confs = conf_buckets.get(class_id, [])
            bucket = pooled.setdefault(class_id, [])
            for row_index in range(count):
                bucket.append((confs[row_index] if row_index < len(confs) else 0.0, correct[row_index]))

    ap_table: dict[str, dict] = {}
    for class_id, entries in pooled.items():
        # 有预测但该 split 里没有这个类的 GT → AP 无定义（全是 FP），按惯例整类剔除，
        # 不能记成 nan 参与平均（那会把结果污染成 nan）。
        if gt_counts.get(class_id, 0) == 0:
            continue
        aps = []
        for threshold_index in range(len(thresholds)):
            tp = np.array([1.0 if flags[threshold_index] else 0.0 for _, flags in entries])
            conf = np.array([c for c, _ in entries])
            aps.append(average_precision(tp, conf, gt_counts.get(class_id, 0)))
        name = class_names[class_id] if class_id < len(class_names) else f"class_{class_id}"
        ap_table[name] = {
            "mAP50": round(float(aps[0]), 6),
            "mAP50-95": round(float(np.mean(aps)), 6),
            "AP95": round(float(aps[-1]), 6),
            "instances": gt_counts.get(class_id, 0),
        }

    # 有 GT 但完全没预测的类要记 0，不能悄悄消失
    for class_id, count in gt_counts.items():
        name = class_names[class_id] if class_id < len(class_names) else f"class_{class_id}"
        if name not in ap_table and count:
            ap_table[name] = {"mAP50": 0.0, "mAP50-95": 0.0, "AP95": 0.0, "instances": count}

    values = [row["mAP50-95"] for row in ap_table.values() if not np.isnan(row["mAP50-95"])]
    return {
        "per_class": dict(sorted(ap_table.items(), key=lambda kv: -kv[1]["mAP50-95"])),
        "mAP50-95": round(float(np.mean(values)), 6) if values else None,
        "class_count": len(values),
    }


def guided_filter(guide: np.ndarray, src: np.ndarray, radius: int, eps: float) -> np.ndarray:
    """灰度引导的 guided filter（不依赖 cv2.ximgproc）。"""
    size = 2 * radius + 1
    mean_i = cv2.blur(guide, (size, size))
    mean_p = cv2.blur(src, (size, size))
    mean_ip = cv2.blur(guide * src, (size, size))
    cov_ip = mean_ip - mean_i * mean_p
    var_i = cv2.blur(guide * guide, (size, size)) - mean_i * mean_i
    a = cov_ip / (var_i + eps)
    b = mean_p - a * mean_i
    return cv2.blur(a, (size, size)) * guide + cv2.blur(b, (size, size))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkpoint", type=Path, required=True)
    parser.add_argument("--dataset", type=Path, required=True, help="含 <作物>/images|labels/<split> 的数据集目录")
    parser.add_argument("--split", default="val")
    parser.add_argument("--mode", choices=["native", "f3d", "both"], default="both")
    parser.add_argument("--sam-weight", type=Path, default=SAM_WEIGHT, help="MobileSAM 权重；默认使用公开模型库的 extras/mobile_sam.pt")
    parser.add_argument("--limit", type=int, default=0, help="只跑前 N 张（调试用）")
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args()

    from ultralytics import SAM, YOLO

    out_dir = args.out or (PROJECT / "output" / "seedsam-eval")
    model = YOLO(str(args.checkpoint))
    class_names = [model.names[i] for i in range(model.nc)]
    print(f"权重 nc = {model.nc}   数据集 = {args.dataset}")
    print(f"split = {args.split}   mode = {args.mode}")

    sam_model = None
    if args.mode in ("f3d", "both"):
        if not args.sam_weight.is_file():
            raise SystemExit(f"缺少 MobileSAM 权重：{args.sam_weight}")
        sam_model = SAM(str(args.sam_weight))
        print(f"MobileSAM 已加载（{SAM_IMGSZ}）")

    pairs = list_split(args.dataset, args.split)
    if args.limit:
        pairs = pairs[: args.limit]
    print(f"图像数 = {len(pairs)}\n")

    native_pool: list[dict] = []
    f3d_pool: list[dict] = []
    reasons: dict[str, int] = {}

    for index, (image_path, label_path) in enumerate(pairs, 1):
        frame = cv2.imread(str(image_path))
        if frame is None:
            continue
        height, width = frame.shape[:2]
        gt = gt_masks(label_path, width, height)

        result = model.predict(str(image_path), imgsz=BASE_IMGSZ, conf=CONF_FINAL,
                               iou=NMS_IOU, max_det=MAX_DET, retina_masks=True, verbose=False)[0]
        native_pred: list[tuple[int, float, np.ndarray]] = []
        candidates = []
        if result.masks is not None and result.boxes is not None and len(result.boxes):
            masks = result.masks.data.cpu().numpy()
            classes = result.boxes.cls.cpu().numpy().astype(int)
            confs = result.boxes.conf.cpu().numpy()
            boxes = result.boxes.xyxy.cpu().numpy()
            for mask, class_id, conf, box in zip(masks, classes, confs, boxes):
                if conf < CONF_FINAL:
                    continue
                upscaled = cv2.resize(mask.astype(np.float32), (width, height), interpolation=cv2.INTER_LINEAR)
                native_pred.append((int(class_id), float(conf), upscaled > 0.5))
                if args.mode in ("f3d", "both"):
                    candidates.append({
                        "class_id": int(class_id), "conf": float(conf), "box": box,
                        "native": upscaled > 0.5,
                    })

        native_pool.append({"pred": native_pred, "gt": gt})

        if args.mode in ("f3d", "both") and candidates:
            refined: list[tuple[int, float, np.ndarray]] = []
            boxes_for_sam = [c["box"].tolist() for c in candidates]
            try:
                sam_result = sam_model(str(image_path), bboxes=boxes_for_sam, verbose=False)[0]
                sam_masks = (sam_result.masks.data.cpu().numpy()
                             if sam_result.masks is not None else np.zeros((0, 256, 256)))
            except Exception as error:  # noqa: BLE001
                key = f"sam_error:{type(error).__name__}"
                reasons[key] = reasons.get(key, 0) + 1
                sam_masks = np.zeros((0, 256, 256))

            roi_result = model.predict(str(image_path), imgsz=ROI_IMGSZ, conf=CONF_LOW,
                                       iou=NMS_IOU, max_det=MAX_DET, retina_masks=True, verbose=False)[0]
            roi_boxes = (roi_result.boxes.xyxy.cpu().numpy()
                         if roi_result.boxes is not None and len(roi_result.boxes) else np.zeros((0, 4)))
            roi_probs = (roi_result.masks.data.cpu().numpy()
                         if roi_result.masks is not None else np.zeros((0, 256, 256)))
            roi_classes = (roi_result.boxes.cls.cpu().numpy().astype(int)
                           if roi_result.boxes is not None and len(roi_result.boxes) else np.zeros(0, dtype=int))

            gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY).astype(np.float32) / 255.0

            for candidate_index, candidate in enumerate(candidates):
                box, class_id = candidate["box"], candidate["class_id"]
                class_name = class_names[class_id] if class_id < len(class_names) else f"class_{class_id}"
                x0 = max(0, int(box[0]) - REGION_MARGIN_PX)
                y0 = max(0, int(box[1]) - REGION_MARGIN_PX)
                x1 = min(width, int(box[2]) + REGION_MARGIN_PX)
                y1 = min(height, int(box[3]) + REGION_MARGIN_PX)
                if x1 - x0 < 4 or y1 - y0 < 4:
                    refined.append((class_id, candidate["conf"], candidate["native"]))
                    reasons["tiny_box"] = reasons.get("tiny_box", 0) + 1
                    continue

                sam_mask = None
                if candidate_index < len(sam_masks):
                    sam_mask = cv2.resize(sam_masks[candidate_index].astype(np.float32), (width, height),
                                          interpolation=cv2.INTER_LINEAR) > 0.5
                safe_ok = False
                if sam_mask is not None and sam_mask.any():
                    inter = np.logical_and(sam_mask, candidate["native"]).sum()
                    union = np.logical_or(sam_mask, candidate["native"]).sum()
                    safe_ok = union > 0 and (inter / union) >= SAM_FALLBACK_IOU

                # 软场：全图 + ROI，按覆盖区域 0.5/0.5 加权
                global_prob = candidate["native"].astype(np.float32)
                roi_prob = np.zeros((height, width), dtype=np.float32)
                for roi_box, roi_map, roi_class in zip(roi_boxes, roi_probs, roi_classes):
                    if roi_class != class_id:
                        continue
                    if not (roi_box[0] < box[2] and roi_box[2] > box[0]
                            and roi_box[1] < box[3] and roi_box[3] > box[1]):
                        continue
                    upscaled = cv2.resize(roi_map.astype(np.float32), (width, height),
                                          interpolation=cv2.INTER_LINEAR)
                    roi_prob = np.maximum(roi_prob, upscaled)
                coverage_global = (global_prob > 0).astype(np.float32)
                coverage_roi = (roi_prob > 0).astype(np.float32)
                weight_sum = FIELD_SHARES[0] * coverage_global + FIELD_SHARES[1] * coverage_roi
                field = np.where(
                    weight_sum > 0,
                    (FIELD_SHARES[0] * global_prob * coverage_global
                     + FIELD_SHARES[1] * roi_prob * coverage_roi) / np.maximum(weight_sum, 1e-9),
                    0.0,
                )
                field = np.clip(guided_filter(gray, field.astype(np.float32), GF_RADIUS, GF_EPS), 0.0, 1.0)

                if class_name in SAM_ONLY_CLASSES:
                    value = sam_mask if safe_ok else candidate["native"]
                    reason = "hg_sam_only" if safe_ok else "sam_unsafe_native"
                elif not safe_ok:
                    value, reason = candidate["native"], "sam_unsafe_native"
                else:
                    corrected, reason = conservative_mask(
                        sam_mask, field, t_keep=T_KEEP, t_add=T_ADD, band=BAND_PX,
                        reject_ratio=MAX_MODIFY_RATIO,
                    )
                    value = corrected if corrected is not None else candidate["native"]
                reasons[reason] = reasons.get(reason, 0) + 1
                refined.append((class_id, candidate["conf"], value.astype(bool)))
            f3d_pool.append({"pred": refined, "gt": gt})

        if index % 50 == 0 or index == len(pairs):
            print(f"  已处理 {index}/{len(pairs)}")

    print()
    native_metrics = compute_map(native_pool, class_names)
    print("=" * 90)
    print(f"【native】mAP50-95 = {native_metrics['mAP50-95']}   参与类数 = {native_metrics['class_count']}")
    results = {
        "native": native_metrics,
        "meta": {
            "checkpoint": str(args.checkpoint), "dataset": str(args.dataset),
            "split": args.split, "images": len(pairs),
            "base_imgsz": BASE_IMGSZ, "sam_imgsz": SAM_IMGSZ, "roi_imgsz": ROI_IMGSZ,
            "band": BAND_PX, "t_keep": T_KEEP, "t_add": T_ADD,
            "max_modify_ratio": MAX_MODIFY_RATIO, "gf_radius": GF_RADIUS, "gf_eps": GF_EPS,
            "gt_raster": "original-resolution polygon fill (Ultralytics uses 640 letterbox)",
        },
    }

    if args.mode in ("f3d", "both"):
        f3d_metrics = compute_map(f3d_pool, class_names)
        results["f3d"] = f3d_metrics
        results["meta"]["reasons"] = reasons
        print(f"【SeedSAM】mAP50-95 = {f3d_metrics['mAP50-95']}   参与类数 = {f3d_metrics['class_count']}")
        print(f"  Δ = {f3d_metrics['mAP50-95'] - native_metrics['mAP50-95']:+.6f}")
        print(f"  处理原因：{dict(sorted(reasons.items(), key=lambda kv: -kv[1]))}")

        rows = []
        for name, row in f3d_metrics["per_class"].items():
            native_value = native_metrics["per_class"].get(name, {}).get("mAP50-95")
            if native_value is None:
                continue
            rows.append((name, native_value, row["mAP50-95"], row["mAP50-95"] - native_value, row.get("instances")))
        rows.sort(key=lambda r: r[3])
        print()
        print(f"  {'类':<22}{'native':>9}{'SeedSAM':>10}{'Δ':>9}{'实例':>6}")
        for name, native_value, f3d_value, delta, inst in rows:
            mark = "  ← 变差" if delta < -0.001 else ("  ← 变好" if delta > 0.001 else "")
            print(f"  {name:<22}{native_value:>9.4f}{f3d_value:>10.4f}{delta:>+9.4f}{inst or 0:>6}{mark}")
        better = sum(1 for r in rows if r[3] > 0.001)
        worse = sum(1 for r in rows if r[3] < -0.001)
        print(f"\n  变好 {better} 类 / 变差 {worse} 类 / 持平 {len(rows) - better - worse} 类")

    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / f"metrics-{args.mode}.json"
    target.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8", newline="\n")
    print(f"\n结果已写入 {target}")


if __name__ == "__main__":
    main()
