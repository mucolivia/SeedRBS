"""Run a follow-up Ultralytics segmentation training job from an existing checkpoint."""
from __future__ import annotations

import argparse
from pathlib import Path

from ultralytics import YOLO


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--data", required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--name", required=True)
    parser.add_argument("--epochs", type=int, required=True)
    parser.add_argument("--imgsz", type=int, required=True)
    parser.add_argument("--batch", type=int, required=True)
    parser.add_argument("--lr0", type=float, required=True)
    parser.add_argument("--freeze", type=int, required=True)
    args = parser.parse_args()

    model = YOLO(args.model)
    output = Path(args.project) / args.name
    print(f"[yolo-follow-up] model={args.model}", flush=True)
    print(f"[yolo-follow-up] data={args.data}", flush=True)
    model.train(
        task="segment",
        data=args.data,
        epochs=args.epochs,
        imgsz=args.imgsz,
        batch=args.batch,
        lr0=args.lr0,
        freeze=args.freeze,
        workers=0,
        cache="disk",
        project=args.project,
        name=args.name,
        exist_ok=True,
        resume=False,
        save=True,
        plots=False,
        verbose=True,
    )
    print(f"[yolo-follow-up] output={output}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())