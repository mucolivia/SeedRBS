from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
from pathlib import Path

import cv2
import numpy as np

from scale_bar import ALL_CORNERS, detect_scale_bar
from shape_metrics import feret_diameters

# Columns that only exist when a scale bar was found. Written as "" (not 0.0)
# when uncalibrated, so "not measured" can never be read as "measured as zero".
MM_COLUMNS = (
    "scale_bar_px", "px_per_mm",
    "equivalent_diameter_mm", "area_mm2", "perimeter_mm",
    "bbox_width_mm", "bbox_height_mm",
    "feret_max_mm", "feret_min_mm",
)


def read_image(path: Path) -> np.ndarray:
    data = np.fromfile(str(path), dtype=np.uint8)
    image = cv2.imdecode(data, cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError(f"cannot decode image: {path}")
    return image


def write_image(path: Path, image: np.ndarray) -> None:
    encoded, buffer = cv2.imencode(path.suffix.lower() or ".png", image)
    if not encoded:
        raise ValueError(f"cannot encode image: {path}")
    buffer.tofile(str(path))


def parse_polygons(path: Path, width: int, height: int) -> list[tuple[int, np.ndarray]]:
    if not path.is_file():
        raise FileNotFoundError(f"missing segmentation label: {path.name}")
    polygons = []
    for line in path.read_text(encoding="utf-8").splitlines():
        values = line.split()
        if len(values) < 7 or len(values[1:]) % 2:
            raise ValueError(f"invalid YOLO polygon: {path.name}")
        class_id = int(values[0])
        if class_id < 0:
            raise ValueError(f"invalid class id: {path.name}")
        coordinates = np.asarray([float(value) for value in values[1:]], dtype=np.float32).reshape(-1, 2)
        if not np.all(np.isfinite(coordinates)) or np.any(coordinates < 0) or np.any(coordinates > 1):
            raise ValueError(f"polygon coordinates outside 0..1: {path.name}")
        polygons.append((class_id, np.rint(coordinates * [width, height]).astype(np.int32)))
    return polygons


def eccentricity_of(mu20: float, mu02: float, mu11: float) -> float:
    """二阶中心矩的偏心率：``sqrt(1 - λ2 / λ1)``，λ 是协方差矩阵的两个特征值。

    必须用**两个特征值**，不能只看 ``mu20`` 与 ``mu02`` 的大小关系 ——
    那正是这里踩过的坑：形状没变、只是转了个角度，数值就会崩。

    为什么：``mu20`` / ``mu02`` 是**沿 x / y 轴**的二阶矩。椭圆转到 45° 时，
    两个方向的方差恰好相等（mu20 ≈ mu02），于是 ``1 - min/max ≈ 0``，
    偏心率被算成 0 —— 一枚细长的种子被报成「接近正圆」。实测同一枚 a=100、b=39
    的椭圆：0° 时 0.9195（正确），45° 时 0.0237（严重错误）。

    真正的长短轴来自惯性张量的特征值，``mu11`` 是惯性积，缺了它就没有旋转不变性：

        λ1,2 = (mu20 + mu02 ± sqrt(4·mu11² + (mu20 - mu02)²)) / 2
        e     = sqrt(1 - λ2 / λ1)

    这样任何朝向都得到同一个值（实测 0°/15°/30°/45°/60°/90° 均在 0.9195–0.9199）。
    """
    common = math.sqrt(max(0.0, 4.0 * mu11 * mu11 + (mu20 - mu02) ** 2))
    major = (mu20 + mu02 + common) / 2.0
    minor = (mu20 + mu02 - common) / 2.0
    if major <= 0.0:
        return 0.0
    return float(math.sqrt(max(0.0, 1.0 - minor / major)))


def quantized_glcm(gray: np.ndarray, mask: np.ndarray) -> dict[str, float]:
    pixels = gray[mask > 0]
    if pixels.size < 16:
        return {"glcm_contrast": 0.0, "glcm_homogeneity": 1.0, "glcm_entropy": 0.0}
    levels = np.clip(np.floor(pixels.astype(np.float32) / 16.0), 0, 15).astype(np.int32)
    ys, xs = np.where(mask > 0)
    values = {(int(y), int(x)): int(level) for y, x, level in zip(ys, xs, levels)}
    matrix = np.zeros((16, 16), dtype=np.float64)
    for (y, x), value in values.items():
        for dy, dx in ((0, 1), (1, 0), (1, 1), (1, -1)):
            neighbour = values.get((y + dy, x + dx))
            if neighbour is not None:
                matrix[value, neighbour] += 1.0
                matrix[neighbour, value] += 1.0
    total = matrix.sum()
    if total == 0:
        return {"glcm_contrast": 0.0, "glcm_homogeneity": 1.0, "glcm_entropy": 0.0}
    probability = matrix / total
    indices = np.arange(16)
    distance = np.abs(indices[:, None] - indices[None, :])
    nonzero = probability > 0
    return {
        "glcm_contrast": float((distance ** 2 * probability).sum()),
        "glcm_homogeneity": float((probability / (1.0 + distance)).sum()),
        "glcm_entropy": float(-(probability[nonzero] * np.log2(probability[nonzero])).sum()),
    }


def lbp_uniform(gray: np.ndarray, mask: np.ndarray) -> float:
    if min(gray.shape) < 3:
        return 0.0
    center = gray[1:-1, 1:-1]
    neighbours = [gray[:-2, :-2], gray[:-2, 1:-1], gray[:-2, 2:], gray[1:-1, 2:],
                  gray[2:, 2:], gray[2:, 1:-1], gray[2:, :-2], gray[1:-1, :-2]]
    binary = np.stack([neighbour >= center for neighbour in neighbours], axis=0)
    transitions = np.sum(binary != np.roll(binary, -1, axis=0), axis=0)
    ones = binary.sum(axis=0)
    valid = (transitions <= 2) & (mask[1:-1, 1:-1] > 0)
    return float(ones[valid].mean()) if valid.any() else 0.0


def skewness(values: np.ndarray) -> float:
    if values.size < 3:
        return 0.0
    mean = values.mean()
    std = values.std()
    return float(((values - mean) ** 3).mean() / (std ** 3 + 1e-8))


def measure(image: np.ndarray, polygon: np.ndarray, class_id: int, instance_id: int, name: str,
            scale: dict | None = None) -> dict[str, float | int | str]:
    height, width = image.shape[:2]
    mask = np.zeros((height, width), dtype=np.uint8)
    cv2.fillPoly(mask, [polygon], 255)
    binary = (mask > 0).astype(np.uint8)
    area = int(binary.sum())
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    contour = max(contours, key=cv2.contourArea) if contours else np.empty((0, 1, 2), np.int32)
    perimeter = float(cv2.arcLength(contour, True)) if len(contour) else 0.0
    hull = cv2.convexHull(contour) if len(contour) >= 3 else contour
    hull_perimeter = float(cv2.arcLength(hull, True)) if len(hull) else perimeter
    hull_area = float(cv2.contourArea(hull)) if len(hull) else 0.0
    x, y, box_width, box_height = cv2.boundingRect(contour) if len(contour) else (0, 0, 0, 0)
    # Caliper (Feret) diameters -- the correct seed length / width.
    # boundingRect is axis-aligned, so a seed lying diagonally measures up to
    # sqrt(2) too wide; calipers are rotation invariant. Measured on real GL
    # data, the short side of a tilted seed is inflated by up to +42% by bbox.
    feret = feret_diameters(contour) if len(contour) else {
        "feret_max_px": 0.0, "feret_min_px": 0.0,
        "feret_ratio": 0.0, "feret_angle_deg": 0.0,
    }
    moments = cv2.moments(contour) if len(contour) else {}
    mu20 = float(moments.get("mu20", 0.0))
    mu02 = float(moments.get("mu02", 0.0))
    mu11 = float(moments.get("mu11", 0.0))
    mu00 = float(moments.get("m00", 0.0))
    # Position coordinates. Downstream "grade a metric and tell me where those
    # instances sit" needs a locator, and bbox width/height alone cannot give one.
    # Centroid comes from the image moments; a degenerate contour falls back to
    # the bounding-box centre so the column is never empty.
    if mu00:
        centroid_x = float(moments.get("m10", 0.0)) / mu00
        centroid_y = float(moments.get("m01", 0.0)) / mu00
    else:
        centroid_x = float(x) + box_width / 2.0
        centroid_y = float(y) + box_height / 2.0
    pixels = image[binary > 0]
    lab = cv2.cvtColor(image, cv2.COLOR_BGR2LAB)[binary > 0].astype(np.float32)
    hsv = cv2.cvtColor(image, cv2.COLOR_BGR2HSV)[binary > 0].astype(np.float32)
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    gray_instance = np.where(binary > 0, gray, 0).astype(np.uint8)
    sobel_x = cv2.Sobel(gray_instance, cv2.CV_32F, 1, 0)
    sobel_y = cv2.Sobel(gray_instance, cv2.CV_32F, 0, 1)
    gradient = np.sqrt(sobel_x ** 2 + sobel_y ** 2)[binary > 0]
    exg = 2.0 * pixels[:, 1] - pixels[:, 2] - pixels[:, 0]
    maturity_proxy = float(np.clip(0.5 + 0.002 * (lab[:, 0].mean() - 128.0)
                                   - 0.015 * (hsv[:, 1].mean() / 255.0)
                                   - 0.02 * (gradient.mean() / 255.0), 0.0, 1.0)) if area else 0.0
    result = {
        "image": name,
        "instance_id": instance_id,
        "class_id": class_id,
        "area_px": area,
        "equivalent_diameter_px": 2.0 * math.sqrt(area / math.pi) if area else 0.0,
        "perimeter_px": perimeter,
        "bbox_width_px": box_width,
        "bbox_height_px": box_height,
        "bbox_x": int(x),
        "bbox_y": int(y),
        "centroid_x": round(centroid_x, 1),
        "centroid_y": round(centroid_y, 1),
        **feret,
        "aspect_ratio": float(max(box_width, box_height) / max(1, min(box_width, box_height))),
        "eccentricity": eccentricity_of(mu20, mu02, mu11) if mu00 else 0.0,
        "solidity": float(area / (hull_area + 1e-8)) if hull_area else 0.0,
        "circularity": float(4.0 * math.pi * area / (perimeter * perimeter + 1e-8)),
        "wrinkle_index": float(max(0.0, perimeter / (hull_perimeter + 1e-8) - 1.0)),
        "gradient_energy": float(gradient.mean() if gradient.size else 0.0),
        "red_mean": float(pixels[:, 2].mean()) if area else 0.0,
        "green_mean": float(pixels[:, 1].mean()) if area else 0.0,
        "blue_mean": float(pixels[:, 0].mean()) if area else 0.0,
        "exg_mean": float(exg.mean()) if area else 0.0,
        "lab_l_mean": float(lab[:, 0].mean()) if area else 0.0,
        "lab_a_mean": float(lab[:, 1].mean()) if area else 0.0,
        "lab_b_mean": float(lab[:, 2].mean()) if area else 0.0,
        "lab_l_std": float(lab[:, 0].std()) if area else 0.0,
        "hsv_h_mean": float(hsv[:, 0].mean()) if area else 0.0,
        "hsv_s_mean": float(hsv[:, 1].mean()) if area else 0.0,
        "hsv_v_mean": float(hsv[:, 2].mean()) if area else 0.0,
        "gray_skewness": skewness(pixels.mean(axis=1)) if area else 0.0,
        "lbp_uniform_mean": lbp_uniform(gray_instance, mask),
        "maturity_proxy": maturity_proxy,
    }
    # Physical units. The red 1000um bar in a photo corner is the only source of
    # scale, and it must be read per image: the same crop can be resized between
    # shots, so a single global px/mm would silently mis-scale whole batches.
    if scale:
        per_mm = scale["px_per_mm"]
        result.update({
            "scale_bar_px": scale["bar_px"],
            "px_per_mm": per_mm,
            "equivalent_diameter_mm": result["equivalent_diameter_px"] / per_mm,
            "area_mm2": area / (per_mm * per_mm),
            "perimeter_mm": perimeter / per_mm,
            "bbox_width_mm": box_width / per_mm,
            "bbox_height_mm": box_height / per_mm,
            "feret_max_mm": result["feret_max_px"] / per_mm,
            "feret_min_mm": result["feret_min_px"] / per_mm,
            "scale_unit": "px+mm",
        })
    else:
        result.update({column: "" for column in MM_COLUMNS})
        result["scale_unit"] = "px"
    result.update(quantized_glcm(gray, mask))
    return result


def draw_text(image: np.ndarray, text: str, origin: tuple[int, int], scale: float = 0.42) -> None:
    x, y = origin
    thickness = 1
    cv2.putText(image, text, (x + 1, y + 1), cv2.FONT_HERSHEY_SIMPLEX, scale, (20, 20, 20), 3, cv2.LINE_AA)
    cv2.putText(image, text, (x, y), cv2.FONT_HERSHEY_SIMPLEX, scale, (255, 255, 255), thickness, cv2.LINE_AA)


def format_annotation(row: dict[str, float | int | str]) -> list[str]:
    lines = [
        f"#{row['instance_id']} class={row['class_id']} d={float(row['equivalent_diameter_px']):.1f}px A={int(row['area_px'])} bbox={row['bbox_width_px']}x{row['bbox_height_px']}px",
        f"Feret {float(row['feret_max_px']):.1f}x{float(row['feret_min_px']):.1f}px "
        f"ratio={float(row['feret_ratio']):.2f} axis={float(row['feret_angle_deg']):.0f}deg",
        f"RGB {float(row['red_mean']):.0f}/{float(row['green_mean']):.0f}/{float(row['blue_mean']):.0f} ExG={float(row['exg_mean']):.1f}",
        f"LAB {float(row['lab_l_mean']):.1f}/{float(row['lab_a_mean']):.1f}/{float(row['lab_b_mean']):.1f} Lstd={float(row['lab_l_std']):.1f} HSV={float(row['hsv_h_mean']):.1f}/{float(row['hsv_s_mean']):.1f}/{float(row['hsv_v_mean']):.1f}",
        f"C={float(row['circularity']):.2f} W={float(row['wrinkle_index']):.2f} Sol={float(row['solidity']):.2f} AR={float(row['aspect_ratio']):.2f}",
        f"Per={float(row['perimeter_px']):.1f} Ecc={float(row['eccentricity']):.2f} G={float(row['gradient_energy']):.1f}",
        f"GLCM={float(row['glcm_contrast']):.2f}/{float(row['glcm_homogeneity']):.2f}/{float(row['glcm_entropy']):.2f}",
        f"LBP={float(row['lbp_uniform_mean']):.2f} Skew={float(row['gray_skewness']):.2f} M={float(row['maturity_proxy']):.3f}",
    ]
    # Only print physical units when the photo actually had a scale bar; an
    # empty row here would read as "0 mm", which is a different claim entirely.
    if row.get("px_per_mm") not in ("", None):
        lines.insert(1, f"MM d={float(row['equivalent_diameter_mm']):.2f}mm "
                        f"feret={float(row['feret_max_mm']):.2f}x{float(row['feret_min_mm']):.2f}mm "
                        f"A={float(row['area_mm2']):.3f}mm2 "
                        f"({float(row['px_per_mm']):.1f}px/mm)")
    return lines


# `calibration`, not `scale`: inside this function `scale` already means the
# font size used by draw_text(), and shadowing it silently broke the mm label.
def draw_preview(image: np.ndarray, polygons: list[tuple[int, np.ndarray]], rows: list[dict[str, float | int | str]],
                 calibration: dict | None = None) -> np.ndarray:
    """把测量结果画在**与原图等尺寸**的副本上，写进 `测量结果/`。

    ## 为什么不拼文字面板（2026-12-06 改）

    以前这里会在原图**下方拼接一整块逐实例指标面板**（每实例 9~10 行 × 17px）。
    GL 一张十几粒的图，面板就有上千像素高、比图本身还高：测量结果成了
    「图 + 一大片黑底小字」，缩略图里几乎全是黑块，被当成「测量时把图改了」。

    数字本来就在 `features.csv` / `features.json` 里，没必要压回图片。
    现在图上只留真正需要**看**的三样：

      · 每个实例的多边形轮廓 + 编号 —— 确认有没有漏检/错分
      · 最大 3 个实例的尺寸标签 —— 直观核对量级
      · 右下角比例尺 + 左上角一行汇总（实例数 / px per mm）—— 核对定标是否生效

    逐实例完整指标改写到同名 `.txt` 伴生文件（`preview_annotations`），
    想逐项核对打开文本即可，图片保持原样尺寸。
    """
    height, width = image.shape[:2]
    preview = image.copy()
    colors = ((38, 182, 121), (66, 119, 233), (204, 157, 36), (174, 92, 209))

    for index, (_, polygon) in enumerate(polygons):
        cv2.polylines(preview, [polygon], True, colors[index % len(colors)], 2, cv2.LINE_AA)
        x, y, _, _ = cv2.boundingRect(polygon)
        draw_text(preview, f"#{rows[index]['instance_id']}", (min(max(4, x), width - 28), max(15, y - 5)))

    # 只给最大的几个实例标尺寸：全标会把图盖住。有 mm 标 mm，否则标 px（写明单位）。
    for index in sorted(range(min(len(rows), len(polygons))),
                        key=lambda i: float(rows[i]["feret_max_px"]), reverse=True)[:3]:
        _, polygon = polygons[index]
        row = rows[index]
        x, y, _, _ = cv2.boundingRect(polygon)
        if calibration:
            label = f"{float(row['feret_max_mm']):.2f}x{float(row['feret_min_mm']):.2f}mm"
        else:
            label = f"{float(row['feret_max_px']):.0f}x{float(row['feret_min_px']):.0f}px"
        draw_text(preview, label, (min(max(4, x), width - 90), min(height - 6, y + 26)))

    # 右下角比例尺。有真实标尺时画**同样的物理长度**，预览可直接量；
    # 否则退化成任意像素尺并写明 "px"，免得被当成定标标记。
    if calibration:
        px_per_mm = float(calibration["px_per_mm"])
        for millimetres in (1.0, 0.5, 0.2, 0.1):
            length = int(round(px_per_mm * millimetres))
            if 20 <= length <= width * 0.4:
                label = f"{millimetres:g} mm ({length} px)"
                break
        else:
            length = max(20, min(height, width) // 5)
            label = f"{length} px"
    else:
        px_per_mm = None
        length = max(20, min(height, width) // 5)
        label = f"{length} px"
    x = max(12, width - length - 18)
    y = max(24, height - 24)
    cv2.line(preview, (x, y), (x + length, y), (255, 255, 255), 4, cv2.LINE_AA)
    cv2.line(preview, (x, y), (x + length, y), (30, 30, 30), 2, cv2.LINE_AA)
    # 标签右端夹在画布内：比例尺本身贴右下角，文字从 x 起画很容易冲出右边缘被截断。
    label_width = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, 0.55, 1)[0][0]
    label_x = max(6, min(x, width - label_width - 8))
    draw_text(preview, label, (label_x, y - 9), 0.55)

    # 左上角一行汇总：核对「这张图到底定标了没有」只需看这一行。
    # 只用 ASCII：cv2.putText 的 Hershey 字体画不出 `·`（U+00B7）这类字符，
    # 实测会变成 `??`，看起来像乱码。
    summary = f"{len(rows)} instances"
    summary += f" | {px_per_mm:.1f} px/mm" if px_per_mm else " | no scale bar (px only)"
    draw_text(preview, summary, (12, 22), 0.50)

    return preview


def preview_annotations(rows: list[dict[str, float | int | str]]) -> str:
    """逐实例文字版，写成 `<stem>.txt` 与预览图并列。

    这段文字以前直接拼在图下方，把图压成一条；现在独立成文件，
    格式仍沿用 `format_annotation`，既有核对脚本不必改。
    """
    blocks = ["\n".join(format_annotation(row)) for row in rows]
    return "\n\n".join(blocks) + ("\n" if blocks else "")



def write_phenotypes(path: Path, manifest: dict, rows: list[dict],
                     missing_label_images: list[str] | None = None) -> list[str]:
    """写与 GWAS 表型表完全同构的宽表：FID、IID + 逐样本性状列。

    对齐目标（工作区现有 GWAS 输入 final_mask_phenotypes.tsv）：
        FID / IID / instance_count / confidence_mean / area_mean / circularity_mean /
        wrinkle_index_mean / maturity_proxy_mean / gradient_energy_mean / glcm_contrast /
        glcm_homogeneity / glcm_entropy / lbp_uniform_mean / gray_skewness
    每张图一个样本（IID = 图片名去扩展名），无检出时全部写 NA。
    """
    columns = [
        "instance_count", "confidence_mean", "area_mean", "circularity_mean",
        "wrinkle_index_mean", "maturity_proxy_mean", "gradient_energy_mean", "glcm_contrast",
        "glcm_homogeneity", "glcm_entropy", "lbp_uniform_mean", "gray_skewness",
        "feret_max_px_mean", "feret_min_px_mean", "feret_ratio_mean",
        "equivalent_diameter_mm_mean", "area_mm2_mean",
        "feret_max_mm_mean", "feret_min_mm_mean",
    ]
    # 逐实例指标 → 宽表列名
    sources = {
        "confidence_mean": "confidence",
        "area_mean": "area_px",
        "circularity_mean": "circularity",
        "wrinkle_index_mean": "wrinkle_index",
        "maturity_proxy_mean": "maturity_proxy",
        "gradient_energy_mean": "gradient_energy",
        "glcm_contrast": "glcm_contrast",
        "glcm_homogeneity": "glcm_homogeneity",
        "glcm_entropy": "glcm_entropy",
        "lbp_uniform_mean": "lbp_uniform_mean",
        "gray_skewness": "gray_skewness",
        # Caliper diameters: seed length / width, rotation invariant.
        "feret_max_px_mean": "feret_max_px",
        "feret_min_px_mean": "feret_min_px",
        "feret_ratio_mean": "feret_ratio",
        # Physical traits. "NA" for images without a scale bar; gwasPipeline
        # drops traits with fewer than 3 observed values, so an uncalibrated
        # batch simply loses these columns instead of getting garbage.
        "equivalent_diameter_mm_mean": "equivalent_diameter_mm",
        "area_mm2_mean": "area_mm2",
        "feret_max_mm_mean": "feret_max_mm",
        "feret_min_mm_mean": "feret_min_mm",
    }
    by_image: dict[str, list[dict]] = {}
    for row in rows:
        by_image.setdefault(row["image"], []).append(row)
    # 「零检出」与「缺标签」是两件事，必须在产物里**分别标明**：
    #   ok            有实例，指标可用
    #   no_detection  标签文件存在但为空（模型/人工确认「这张图没有目标」）
    #   missing_label 标签文件不存在（还没跑预测或文件丢了）
    # 以前两种都写成 NA，事后完全分不清是「确实没有种子」还是「漏了一张」。
    samples = []
    missing_set = set(missing_label_images or [])
    for name in manifest["images"]:
        instances = by_image.get(name, [])
        label_missing = name in missing_set
        sample = {"FID": Path(name).stem, "IID": Path(name).stem}
        sample["instance_count"] = len(instances) if instances else "NA"
        sample["detection_state"] = (
            "missing_label" if label_missing else ("ok" if instances else "no_detection")
        )
        for column, key in sources.items():
            values = [float(item[key]) for item in instances if isinstance(item.get(key), (int, float))]
            sample[column] = f"{sum(values) / len(values):.6g}" if values else "NA"
        samples.append(sample)
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=["FID", "IID", "detection_state", *columns])
        writer.writeheader()
        writer.writerows(samples)
    return columns


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--labels", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, required=True)
    # 这批标签是不是人工校正过的（predictionRunner 的 correctedLabels 产物）。
    # 校正后实例数量/顺序都可能变，而 manifest 里的 scores 还是**预测时**的旧顺序 ——
    # 按位置贴置信度就会把 A 实例的分数记到 B 实例上。
    parser.add_argument("--labels-source", default="", choices=["", "raw", "corrected"])
    args = parser.parse_args()
    manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    args.output.mkdir(parents=True, exist_ok=True)
    # 标签来源：显式参数优先；没给就按目录名推断（校正标签目录固定叫「校正标签」）。
    labels_source = args.labels_source or ("corrected" if args.labels.name == "校正标签" else "raw")
    rows = []
    scales: list[dict[str, object]] = []
    # 置信度贴不上的图：单独记账，不静默当 0。
    confidence_skipped: list[dict[str, object]] = []
    # 缺标签的图：与「零检出」区分开
    missing_label_images: list[str] = []
    source_root = args.source.resolve()
    for name, size in manifest["images"].items():
        image_path = (args.source / name).resolve()
        if Path(name).name != name or image_path.parent != source_root:
            raise ValueError(f"invalid manifest image name: {name}")
        image = read_image(image_path)
        if image.shape[1] != size["width"] or image.shape[0] != size["height"]:
            raise ValueError(f"image dimensions changed: {name}")
        # 宽高相同**不足以**说明是同一张图：换成同尺寸的另一张（重拍 / 重新导出）
        # 时宽高校验照样过，旧掩膜就被套到新图上量了 —— 数字看着正常，量的却是别的种子。
        # manifest 里有内容指纹时逐个核对（老产物没有这个字段，跳过以保持兼容）。
        expected_sha = size.get("sha256")
        if expected_sha:
            actual_sha = hashlib.sha256(image_path.read_bytes()).hexdigest()
            if actual_sha != expected_sha:
                raise ValueError(
                    f"source image replaced after prediction: {name}"
                    f"（预测时 sha256={expected_sha[:12]}…，现在={actual_sha[:12]}…）。"
                    "原图换过就必须重新预测，旧掩膜不能套到新图上。"
                )
        elif "size" in size:
            if image_path.stat().st_size != int(size["size"]):
                raise ValueError(f"source image replaced after prediction: {name}（字节数变了）")
        # Detect the bar on the raw pixel array, the same space the masks live in.
        # All corners are searched because read_image() goes through cv2.imdecode,
        # which ignores EXIF: an image shot in portrait can carry its bar in a
        # corner other than the bottom-right once decoded. Masks and the bar are
        # still in one coordinate space, so px/mm stays valid either way.
        scale = detect_scale_bar(image, corners=ALL_CORNERS)
        scales.append({
            "image": name,
            "corner": (scale or {}).get("corner"),
            "bar_px": (scale or {}).get("bar_px"),
            "px_per_mm": (scale or {}).get("px_per_mm"),
        })
        label_path = args.labels / f"{Path(name).stem}.txt"
        if not label_path.is_file():
            # 缺标签不再整批崩：记进 missing_label_images，宽表里标 missing_label。
            # 这样「漏了一张」和「这张确实没有种子」能分开，而不是都变成 NA 或直接失败。
            missing_label_images.append(name)
            continue
        polygons = parse_polygons(label_path, image.shape[1], image.shape[0])
        image_rows = [measure(image, polygon, class_id, index, name, scale)
                      for index, (class_id, polygon) in enumerate(polygons)]
        # 置信度只在「数量与顺序都对得上」时才按位置贴。
        #
        # manifest 里的 scores 是**预测当时**的顺序。人工在 LabelMe 里删掉/新增/重排
        # 实例后，TXT 的顺序与长度都变了 —— 继续按 index 贴就会把第 1 个实例的分数
        # 记到另一个实例上（数值看着正常，归属是错的）。
        # 所以：校正过的标签、或数量对不上时，一律不猜，留空并记账。
        scores = (manifest.get("scores") or {}).get(name) or []
        can_align = labels_source == "raw" and len(scores) == len(image_rows)
        if can_align:
            for index, value in enumerate(scores):
                image_rows[index]["confidence"] = float(value)
        elif image_rows:
            for row in image_rows:
                row["confidence"] = None
            confidence_skipped.append({
                "image": name,
                "reason": "labels corrected by hand" if labels_source == "corrected" else "instance count changed",
                "scores": len(scores),
                "instances": len(image_rows),
            })
        rows.extend(image_rows)
        write_image(args.output / name, draw_preview(image, polygons, image_rows, scale))
        # 逐实例指标写成同名 .txt：以前这些文字是拼在图下面的，把图压成一条；
        # 现在图保持原尺寸，数字挪到伴生文本，想核对就打开它。
        (args.output / f"{Path(name).stem}.txt").write_text(
            preview_annotations(image_rows), encoding="utf-8", newline="\n"
        )
    fields = [
        "image", "instance_id", "class_id", "area_px", "equivalent_diameter_px", "perimeter_px",
        "bbox_width_px", "bbox_height_px", "bbox_x", "bbox_y", "centroid_x", "centroid_y",
        "feret_max_px", "feret_min_px", "feret_ratio", "feret_angle_deg",
        "aspect_ratio", "eccentricity", "solidity", "circularity",
        "wrinkle_index", "gradient_energy", "red_mean", "green_mean", "blue_mean", "exg_mean",
        "lab_l_mean", "lab_a_mean", "lab_b_mean", "lab_l_std", "hsv_h_mean", "hsv_s_mean", "hsv_v_mean",
        "gray_skewness", "lbp_uniform_mean", "maturity_proxy", "glcm_contrast", "glcm_homogeneity",
        "glcm_entropy", "confidence", *MM_COLUMNS, "scale_unit",
    ]
    with (args.output / "features.csv").open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)
    phenotype_columns = write_phenotypes(args.output / "phenotypes.csv", manifest, rows, missing_label_images)
    calibrated = [item for item in scales if item["px_per_mm"]]
    # The checkpoint's own class names travel with the prediction manifest. They
    # are echoed here so the grading figure can label each phenotype series with
    # a real crop name instead of "class 7".
    class_names = manifest.get("names") or {}
    report = {
        "images": len(manifest["images"]),
        "instances": len(rows),
        "names": class_names,
        "features": fields,
        "phenotypes": phenotype_columns,
        "phenotype_format": "GWAS-aligned wide table: FID/IID + per-sample trait columns, NA when no instance",
        "scale": ("per-image scale bar (red 1000um corner mark); _mm / _mm2 columns are available "
                  "only for images where a bar was detected"
                  if calibrated else "pixel only; no scale bar was found in any image"),
        "scale_bar": {
            "bar_um": 1000,
            "images_with_bar": len(calibrated),
            "images_without_bar": len(scales) - len(calibrated),
            "px_per_mm_median": (float(np.median([item["px_per_mm"] for item in calibrated]))
                                 if calibrated else None),
            "px_per_mm_range": ([float(min(item["px_per_mm"] for item in calibrated)),
                                  float(max(item["px_per_mm"] for item in calibrated))]
                                 if calibrated else None),
            "per_image": scales,
        },
        "scale_warning": ("px_per_mm is read from each image separately because magnification "
                          "differs between shots; empty _mm cells mean no bar was found, so "
                          "those rows are pixel-only and must not be compared with calibrated ones."),
        "diameter_definition": "2*sqrt(area_px/pi)",
        "feret_definition": ("feret_max_px = longest caliper diameter (seed length); "
                             "feret_min_px = shortest caliper diameter (seed width); "
                             "feret_ratio = max/min; feret_angle_deg = orientation of the max axis "
                             "in [0,180). Rotation invariant, unlike bbox_*, which is axis-aligned "
                             "and inflates tilted seeds."),
        "rgb_definition": "mean BGR source pixels reported as red/green/blue inside each predicted polygon",
        # 置信度归属：只有在「标签是原始预测、且实例数与 scores 一致」时才按位置贴。
        # 人工校正后顺序/数量都可能变，那时留空并记账 —— 贴错实例比留空更糟。
        "confidence_alignment": {
            "labels_source": labels_source,
            "aligned_images": len(manifest["images"]) - len(confidence_skipped),
            "skipped_images": len(confidence_skipped),
            "rule": ("Only raw (uncorrected) labels with the same instance count as the stored "
                     "scores get per-instance confidence. After hand correction the order may "
                     "change, so confidence is left empty instead of being attached to the wrong instance."),
            "skipped": confidence_skipped,
        },
        # 零检出 vs 缺标签：宽表 detection_state 列用的就是这两个判定。
        "detection_state": {
            "missing_label": missing_label_images,
            "missing_label_count": len(missing_label_images),
            "no_detection_count": sum(1 for name in manifest["images"]
                                      if name not in missing_label_images
                                      and not any(item["image"] == name for item in rows)),
            "rule": ("missing_label = no label file at all (prediction not run or file lost); "
                     "no_detection = label file exists but empty, i.e. confirmed no target. "
                     "Both used to be written as NA, which made them indistinguishable."),
        },
        "rows": rows,
    }
    (args.output / "features.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
