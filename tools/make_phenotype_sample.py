# -*- coding: utf-8 -*-
"""生成「表型测量」页的内置示例图（A4 特例示意）。

产出两类，都落在 `public/samples/phenotype/`：

  A4-s18-grade-mm.jpg/.json    分级叠加图，**x 轴用 mm**（界面主展示这一张）
  A4-s18-<stem>.jpg/.json      描边 + 比例尺标注（备查：毫米是怎么来的）

为什么单独一个脚本：
  · `yolo_predict.py` 只画描边，不画比例尺、不换 mm；
  · `plot_phenotype_grade.py` 是通用绘图器，不知道「这张是给界面用的示例」，
    也不会记录 px_per_mm 的来源；
  · 示例图必须自证来源（权重、imgsz、比例尺检出参数），所以元数据和图一起写。

**顺序不能换：先定标，再推理/绘图。** 检不出比例尺就没有 mm，
分级图只能画 px —— 那正是这组示例要回答的问题。

用法：
    python tools/make_phenotype_sample.py            # 两类都做
    python tools/make_phenotype_sample.py --kind grade
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT))

import cv2
import numpy as np

from scale_bar import ALL_CORNERS, detect_scale_bar

# 与 yolo_predict.py 同一套描边配色，保持界面观感一致
OUTLINE_COLORS = ((38, 182, 121), (66, 119, 233), (204, 157, 36), (174, 92, 209))

DEFAULT_MODEL = (
    "workspace/.opencode/abl19-e30-order15-20261107/runs/A4_FULL/s18/checkpoints/window_e030.pt"
)
DEFAULT_IMAGE = "workspace/data/labeled_dataset/GL/0000_mother_train_GL_26.jpg"
# 分级图的数据源：必须是**带 _mm 列**的 features.csv（当年跑过测量且有比例尺）。
# GL-20261120 是现有两份测量归档里唯一有 mm 的那份。
DEFAULT_GRADE_FEATURES = "workspace/data/measurements/GL-20261120/features.csv"
DEFAULT_OUT = "public/samples/phenotype"

FONT = cv2.FONT_HERSHEY_SIMPLEX
TEXT_LIGHT = (255, 255, 255)
WARN = (56, 148, 232)       # 比例尺高亮（BGR，偏橙）

# 分级图用三个同为 mm 的尺寸指标，共享一条 mm 轴（不需要 min-max 归一化）
GRADE_METRIC = "equivalent_diameter_mm"
GRADE_TRAITS = ("equivalent_diameter_mm", "feret_max_mm", "feret_min_mm")


def label_box(image, text, org, *, scale=0.55, bg=(46, 58, 50), fg=TEXT_LIGHT, thickness=1,
              align="left"):
    """带底色的小标签。直接 putText 在浅色种子图上会看不清。

    `align="right"` 时 `org[0]` 是**右边缘** —— 贴右边缘的说明文字必须右对齐，
    否则会超出画布被裁掉（实测比例尺标签就被截断过）。
    """
    (width, height), baseline = cv2.getTextSize(text, FONT, scale, thickness)
    box_w = width + 10
    box_h = height + baseline + 8
    x = org[0] - box_w if align == "right" else org[0]
    x = max(4, min(x, image.shape[1] - box_w - 4))
    y = org[1]
    cv2.rectangle(image, (x, y - height - 6), (x + box_w, y + baseline + 2), bg, -1)
    cv2.putText(image, text, (x + 5, y - 3), FONT, scale, fg, thickness, cv2.LINE_AA)
    return box_w, box_h


def mask_of(result, index, shape):
    mask = result.masks.data[index].cpu().numpy().astype("uint8")
    if mask.shape != shape:
        mask = cv2.resize(mask, (shape[1], shape[0]), interpolation=cv2.INTER_NEAREST)
    return mask


def measure_mm(mask, px_per_mm):
    """等效直径 / 最大最小 Feret / 面积（mm）。与 measure_prediction.py 同口径。"""
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    if not contours:
        return None
    contour = max(contours, key=cv2.contourArea)
    area_px = float(cv2.contourArea(contour))
    if area_px <= 0:
        return None
    equivalent_diameter_px = float(np.sqrt(4.0 * area_px / np.pi))
    box = cv2.boxPoints(cv2.minAreaRect(contour))
    edges = [float(np.linalg.norm(box[i] - box[(i + 1) % 4])) for i in range(4)]
    feret_max_px, feret_min_px = max(edges), min(edges)
    return {
        "equivalent_diameter_px": equivalent_diameter_px,
        "feret_max_px": feret_max_px,
        "feret_min_px": feret_min_px,
        "area_px": area_px,
        "perimeter_px": float(cv2.arcLength(contour, True)),
        "equivalent_diameter_mm": equivalent_diameter_px / px_per_mm,
        "feret_max_mm": feret_max_px / px_per_mm,
        "feret_min_mm": feret_min_px / px_per_mm,
        "area_mm2": area_px / (px_per_mm * px_per_mm),
    }


def draw_scale_bar(image, bar, px_per_mm):
    """把检出的比例尺圈出来，并写明换算关系。"""
    height, width = image.shape[:2]
    x0, x1, y = int(bar["x0"]), int(bar["x1"]), int(bar["y"])
    # 用 bar_px（连续红色笔画跨度），不要用 x1-x0 —— 后者受端点像素计法影响，
    # 实测会差 1px，于是图上写 93px、manifest 写 94px，自相矛盾。
    span = int(round(bar["bar_px"]))
    um_per_px = 1000.0 / px_per_mm
    pad = 10
    cv2.rectangle(
        image,
        (max(0, x0 - pad), max(0, y - pad)),
        (min(width - 1, x1 + pad), min(height - 1, y + pad)),
        WARN, 2, cv2.LINE_AA,
    )
    text = f"scale bar 1000um = {span}px  ->  {um_per_px:.1f} um/px"
    ly = y + pad + 26
    if ly > height - 8:
        ly = max(24, y - pad - 10)
    label_box(image, text, (min(width - 6, x1 + pad), ly),
              scale=0.5, bg=WARN, fg=(255, 255, 255), align="right")


def draw_instances(image, result, px_per_mm, *, top_n=3):
    shape = image.shape[:2]
    records = []
    count = 0 if result.masks is None else len(result.masks.data)
    for index in range(count):
        mask = mask_of(result, index, shape)
        contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        if not contours:
            continue
        category = int(result.boxes.cls[index].item()) if result.boxes is not None else 0
        color = OUTLINE_COLORS[category % len(OUTLINE_COLORS)]
        cv2.drawContours(image, contours, -1, (28, 34, 38), 4, cv2.LINE_AA)
        cv2.drawContours(image, contours, -1, color, 2, cv2.LINE_AA)
        metrics = measure_mm(mask, px_per_mm) if px_per_mm else None
        if metrics is None:
            continue
        x, y, w, h = cv2.boundingRect(max(contours, key=cv2.contourArea))
        confidence = float(result.boxes.conf[index].item()) if result.boxes is not None else None
        records.append({**metrics, "bbox": [int(x), int(y), int(w), int(h)],
                        "confidence": round(confidence, 6) if confidence is not None else None})

    # 只给最大的几个标字，否则整张图会被标签盖住
    for record in sorted(records, key=lambda item: item["feret_max_mm"], reverse=True)[:top_n]:
        x, y, _w, _h = record["bbox"]
        text = f'{record["feret_max_mm"]:.2f}x{record["feret_min_mm"]:.2f} mm'
        label_box(image, text, (x + 2, max(20, y - 2)), scale=0.52, bg=(28, 34, 38))
    return records


def write_json(path: Path, payload: dict) -> None:
    """UTF-8 无 BOM + LF：仓库里其它 JSON 都这个写法。"""
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2),
                    encoding="utf-8", newline="\n")


def build_outline(model_path: Path, image_path: Path, out_dir: Path, args) -> dict:
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
    if image is None:
        raise SystemExit(f"无法读取图片：{image_path}")

    # 先定标：没有比例尺就没有 mm，示例图的意义也就没了
    bar = detect_scale_bar(image, corners=ALL_CORNERS)
    if not bar:
        raise SystemExit("这张图没有检出比例尺，换一张（GL 图通常都有）")
    px_per_mm = float(bar["px_per_mm"])

    from ultralytics import YOLO

    model = YOLO(str(model_path))
    if getattr(model, "task", None) != "segment":
        raise SystemExit("需要分割权重，当前不是 segment 任务")
    result = model.predict(
        source=str(image_path), imgsz=args.imgsz, conf=args.conf, iou=args.iou,
        save=False, save_txt=False, save_crop=False, verbose=False, retina_masks=True,
    )[0]

    records = draw_instances(image, result, px_per_mm)
    draw_scale_bar(image, bar, px_per_mm)
    label_box(image, f"Native YOLO masks | GL | imgsz={args.imgsz} | auto scale bar",
              (14, 30), scale=0.6, bg=(28, 34, 38))
    if not records:
        raise SystemExit("这个模型在这张图上没检出实例，换一张")

    stem = f"A4-s18-{image_path.stem}"
    target = out_dir / f"{stem}.jpg"
    cv2.imwrite(str(target), image, [cv2.IMWRITE_JPEG_QUALITY, 92])
    payload = {
        "schema": "phenotype_sample_v1",
        "kind": "outline",
        "modelId": "paper:A4:s18",
        "model": "Native YOLO segmentation",
        "maskOutput": "native_yolo",
        "checkpoint": str(model_path.relative_to(PROJECT)).replace("\\", "/"),
        "sourceImage": str(image_path.relative_to(PROJECT)).replace("\\", "/"),
        "imgsz": args.imgsz, "conf": args.conf, "iou": args.iou,
        "scaleBar": {
            "bar_px": bar["bar_px"], "px_per_mm": px_per_mm,
            "um_per_px": round(1000.0 / px_per_mm, 3), "corner": bar["corner"],
            "detected": True,
        },
        "instanceCount": len(records),
        "instances": records,
        "image": target.name,
        "note": "比例尺由 scale_bar.py 自动检出；mm 值 = px / px_per_mm。",
    }
    write_json(out_dir / f"{stem}.json", payload)
    return {"image": target.name, "instances": len(records), "px_per_mm": px_per_mm}


def build_grade(features: Path, out_dir: Path, args) -> dict:
    """分级图：x 轴用 mm。

    三个指标同为 mm，共享一条轴 —— 所以**不做 min-max 归一化**。
    归一化会把绝对尺寸藏起来（每个值压到 0–1），而这张示例的作用恰恰是
    让人看到「毫米是多少」。

    比例尺信息从 features.csv 的 `px_per_mm` 列读：逐图定标，同一批里可能不同，
    所以记 min/median/max，不假定一个数。
    """
    import csv

    px_values: list[float] = []
    values: list[float] = []
    row_count = 0
    with features.open(newline="", encoding="utf-8-sig") as handle:
        reader = csv.DictReader(handle)
        names = reader.fieldnames or []
        if "px_per_mm" not in names:
            raise SystemExit(f"{features.name} 没有 px_per_mm 列，无法证明 mm 来自比例尺")
        if GRADE_METRIC not in names:
            raise SystemExit(f"{features.name} 没有 {GRADE_METRIC} 列")
        for row in reader:
            row_count += 1
            raw_px = (row.get("px_per_mm") or "").strip()
            if raw_px and raw_px.upper() != "NA":
                try:
                    px_values.append(float(raw_px))
                except ValueError:
                    pass
            raw_v = (row.get(GRADE_METRIC) or "").strip()
            if raw_v and raw_v.upper() != "NA":
                try:
                    values.append(float(raw_v))
                except ValueError:
                    pass
    if not px_values:
        raise SystemExit("px_per_mm 列存在但没有数值")
    if not values:
        raise SystemExit(f"{GRADE_METRIC} 列没有数值")
    px_values.sort()
    median = px_values[len(px_values) // 2]

    target = out_dir / "A4-s18-grade-mm.jpg"
    command = [
        sys.executable, "-X", "utf8", str(PROJECT / "plot_phenotype_grade.py"),
        "--features", str(features),
        "--metric", GRADE_METRIC,
        "--metrics", ",".join(GRADE_TRAITS),
        "--min", f"{args.grade_min:g}", "--max", f"{args.grade_max:g}",
        "--output", str(target),
    ]
    completed = subprocess.run(command, capture_output=True, text=True, encoding="utf-8")
    if completed.returncode != 0 or not target.is_file():
        raise SystemExit(f"分级图生成失败：{completed.stderr or completed.stdout}")

    # 自己算命中率，别去抠 stdout 的字符串 —— 那里自带 `%`，
    # 前端再拼一个就成了 `25.00%%`（实际踩过）。
    inside = sum(1 for v in values if args.grade_min <= v <= args.grade_max)
    ratio = inside / len(values)

    payload = {
        "schema": "phenotype_sample_v1",
        "kind": "grade",
        "modelId": "paper:A4:s18",
        "model": "A4_F3D_MCLv3.1",
        "sourceFeatures": str(features.relative_to(PROJECT)).replace("\\", "/"),
        "metric": GRADE_METRIC,
        "traits": list(GRADE_TRAITS),
        "unit": "mm",
        "normalize": False,
        "band": {
            "min": args.grade_min, "max": args.grade_max, "unit": "mm",
            "inside": inside, "total": len(values),
            "ratio": round(ratio, 6), "percent": round(ratio * 100, 2),
        },
        "instanceRows": row_count,
        "scaleBar": {
            "px_per_mm_median": median,
            "px_per_mm_min": px_values[0],
            "px_per_mm_max": px_values[-1],
            "varies": px_values[0] != px_values[-1],
            "detected": True,
            "note": "逐图定标；不同拍摄距离的 px/mm 不同，mm 列已按各自图的系数换算。",
        },
        "image": target.name,
        "note": "x 轴是毫米，不是像素 —— 这批图有自动检出的红色 1000um 比例尺。",
    }
    write_json(out_dir / "A4-s18-grade-mm.json", payload)
    return {"image": target.name, "px_per_mm": median,
            "band": [args.grade_min, args.grade_max],
            "inside": inside, "total": len(values), "percent": payload["band"]["percent"]}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--kind", choices=["all", "outline", "grade"], default="all")
    parser.add_argument("--model", default=DEFAULT_MODEL)
    parser.add_argument("--image", default=DEFAULT_IMAGE)
    parser.add_argument("--features", default=DEFAULT_GRADE_FEATURES)
    parser.add_argument("--out", default=DEFAULT_OUT)
    parser.add_argument("--imgsz", type=int, default=640)
    parser.add_argument("--conf", type=float, default=0.25)
    parser.add_argument("--iou", type=float, default=0.7)
    parser.add_argument("--grade-min", type=float, default=1.7, help="分级区间下限（mm）")
    parser.add_argument("--grade-max", type=float, default=1.9, help="分级区间上限（mm）")
    args = parser.parse_args()

    out_dir = (PROJECT / args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    results: dict[str, object] = {}

    if args.kind in ("all", "outline"):
        model_path = (PROJECT / args.model).resolve()
        image_path = (PROJECT / args.image).resolve()
        if not model_path.is_file():
            raise SystemExit(f"模型不存在：{model_path}")
        if not image_path.is_file():
            raise SystemExit(f"图片不存在：{image_path}")
        results["outline"] = build_outline(model_path, image_path, out_dir, args)

    if args.kind in ("all", "grade"):
        features = (PROJECT / args.features).resolve()
        if not features.is_file():
            raise SystemExit(f"features.csv 不存在：{features}")
        results["grade"] = build_grade(features, out_dir, args)

    print(json.dumps({"ok": True,
                      "out": str(out_dir.relative_to(PROJECT)).replace("\\", "/"),
                      "results": results}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
