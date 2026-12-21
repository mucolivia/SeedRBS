import argparse
import hashlib
import json
from pathlib import Path

import cv2
from ultralytics import YOLO


OUTLINE_COLORS = ((38, 182, 121), (66, 119, 233), (204, 157, 36), (174, 92, 209))


def save_outlines(result, target):
    if result.masks is None and len(result.boxes):
        raise ValueError("Detected objects have no segmentation masks; select a segmentation checkpoint")
    image = result.orig_img.copy()
    height, width = image.shape[:2]
    for mask, category in zip(result.masks.data if result.masks is not None else [], result.boxes.cls):
        binary = mask.cpu().numpy().astype("uint8")
        if binary.shape != (height, width):
            binary = cv2.resize(binary, (width, height), interpolation=cv2.INTER_NEAREST)
        contours, _ = cv2.findContours(binary, cv2.RETR_TREE, cv2.CHAIN_APPROX_SIMPLE)
        if contours:
            color = OUTLINE_COLORS[int(category.item()) % len(OUTLINE_COLORS)]
            cv2.drawContours(image, contours, -1, (28, 34, 38), 4, cv2.LINE_AA)
            cv2.drawContours(image, contours, -1, color, 2, cv2.LINE_AA)
    extension = target.suffix.lower()
    options = [cv2.IMWRITE_JPEG_QUALITY, 95] if extension in {".jpg", ".jpeg"} else []
    encoded, buffer = cv2.imencode(extension, image, options)
    if not encoded:
        raise RuntimeError(f"Could not save outline image: {target}")
    buffer.tofile(str(target))


def save_segments(result, target):
    lines = []
    if result.masks is not None:
        for polygon, category in zip(result.masks.xyn, result.boxes.cls):
            if len(polygon) >= 3:
                coords = " ".join(f"{max(0.0, min(1.0, float(value))):.6f}" for point in polygon for value in point)
                lines.append(f"{int(category.item())} {coords}")
    target.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")


def predict_folder(model_path, source, output, imgsz, conf, iou):
    source = Path(source).resolve()
    output = Path(output).resolve()
    if source == output:
        raise ValueError("Input and output folders must differ")
    images = sorted(path for path in source.iterdir() if path.is_file() and path.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp", ".bmp"})
    if not images:
        raise ValueError("No supported images")
    if len({path.stem.lower() for path in images}) != len(images):
        raise ValueError("Images with the same stem would overwrite YOLO TXT files")
    if any((output / name).exists() for name in ("YOLO预测结果", "描边结果", "测量结果")):
        raise ValueError("Prediction folders already exist")
    output.mkdir(parents=True, exist_ok=True)
    model = YOLO(model_path)
    if model.task != "segment":
        raise ValueError("Outline rendering requires a segmentation checkpoint")
    labels = output / "YOLO预测结果"
    outlines = output / "描边结果"
    measurements = output / "测量结果"
    for folder in (labels, outlines, measurements):
        folder.mkdir()
    manifest = {"names": {str(key): value for key, value in model.names.items()}, "images": {}, "scores": {}}
    for index, path in enumerate(images, start=1):
        result = model.predict(source=str(path), imgsz=imgsz, conf=conf, iou=iou, save=False, save_txt=False, save_crop=False, verbose=False, retina_masks=True)[0]
        target = outlines / path.name
        # 记下原图的**内容指纹**，不只记宽高。
        #
        # 为什么：测量阶段是拿这份 manifest + 同名 TXT 去读原图的。如果原图被
        # 换成了「同名、同尺寸」的另一张（重拍、重新导出），宽高校验照样通过，
        # 于是旧掩膜被套到新图上去量 —— 数字看着正常，量的却是另一粒种子。
        # 有 size + mtime + sha256 之后，measure_prediction.py 能当场发现不一致。
        try:
            raw = path.read_bytes()
            fingerprint = {
                "size": len(raw),
                "sha256": hashlib.sha256(raw).hexdigest(),
            }
        except OSError:
            fingerprint = {}
        manifest["images"][path.name] = {
            "width": int(result.orig_shape[1]),
            "height": int(result.orig_shape[0]),
            **fingerprint,
        }
        # 逐实例置信度，顺序与 TXT 里的多边形一致，测量阶段用它算 confidence_mean。
        manifest["scores"][path.name] = [round(float(value), 6) for value in (result.boxes.conf if result.boxes is not None else [])]
        save_segments(result, labels / f"{path.stem}.txt")
        save_outlines(result, target)
        if not target.is_file():
            raise RuntimeError(f"Missing output: {target}")
        print(json.dumps({"completed": index, "name": path.name}), flush=True)
    (output / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--source", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--imgsz", type=int, default=1280)
    parser.add_argument("--conf", type=float, default=0.25)
    parser.add_argument("--iou", type=float, default=0.7)
    args = parser.parse_args()
    predict_folder(args.model, args.source, args.output, args.imgsz, args.conf, args.iou)