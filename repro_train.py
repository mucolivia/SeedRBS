"""Replay archived Ultralytics training runs to check reproducibility.

Reads the ``args.yaml`` that Ultralytics wrote into each original run package and
re-runs training with exactly those hyper-parameters, overriding only the paths
that must point at the reproduction output directory.

The original run is never touched: everything is written under ``--project/--name``.

Usage
-----
    python repro_train.py --project <dir> --name <sub> \
        --item '{"key": "...", "argsYaml": "...", "model": "...", "data": "...", "epochs": 80, "seed": 202608281}' \
        [--item '...'] [--device 0] [--dry-run]

Each ``--item`` is trained in order. Progress is printed as JSON lines so the Node
side can follow it from train.log.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

# Keys that belong to predict/export/benchmark and must not be handed to train().
DENY = {
    "mode", "task", "model", "data", "project", "name", "exist_ok", "resume",
    "save_dir", "time", "source", "vid_stride", "stream_buffer", "visualize",
    "augment", "agnostic_nms", "classes", "retina_masks", "embed", "show",
    "save_frames", "save_txt", "save_conf", "save_crop", "show_labels",
    "show_conf", "show_boxes", "line_width", "format", "keras", "optimize",
    "int8", "dynamic", "simplify", "opset", "workspace", "nms", "half", "dnn",
    "plots", "save_json", "save_period", "cfg", "tracker", "conf", "iou",
    "max_det",
}


def parse_yaml_flat(text: str) -> dict:
    """Parse the flat ``key: value`` mapping Ultralytics prints into args.yaml."""
    out: dict = {}
    for line in text.splitlines():
        if not line or line[0] in " \t-#" or ":" not in line:
            continue
        key, _, raw = line.partition(":")
        key = key.strip()
        raw = raw.strip().strip("'\"")
        if not key:
            continue
        if not raw or raw == "null":
            out[key] = None
        elif raw in {"true", "false"}:
            out[key] = raw == "true"
        elif raw == "[]":
            out[key] = []
        elif raw.startswith("[") and raw.endswith("]"):
            out[key] = [item.strip() for item in raw[1:-1].split(",") if item.strip()]
        else:
            try:
                out[key] = int(raw)
            except ValueError:
                try:
                    out[key] = float(raw)
                except ValueError:
                    out[key] = raw
    return out


def safe_name(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", value)[:110]


def build_kwargs(archived: dict) -> tuple[dict, list[str]]:
    try:
        from ultralytics.cfg import DEFAULT_CFG_DICT
    except Exception:  # pragma: no cover - very old ultralytics
        DEFAULT_CFG_DICT = {}

    kwargs: dict = {}
    dropped: list[str] = []
    for key, value in archived.items():
        if key in DENY or value is None:
            continue
        if DEFAULT_CFG_DICT and key not in DEFAULT_CFG_DICT:
            dropped.append(key)
            continue
        kwargs[key] = value
    return kwargs, dropped


def run_item(item: dict, project: Path, sub: str, name: str, device, dry_run: bool) -> dict:
    result = {"key": item.get("key"), "status": "failed", "reason": None}
    args_file = Path(str(item.get("argsYaml") or "")) if item.get("argsYaml") else None
    params = item.get("params") or None
    if args_file is not None and not args_file.exists():
        result["reason"] = f"args.yaml 不存在: {args_file}"
        print("[repro-item] " + json.dumps(result, ensure_ascii=False), flush=True)
        return result
    if args_file is not None:
        base_params = parse_yaml_flat(args_file.read_text(encoding="utf-8", errors="replace"))
        source = str(args_file)
    elif params:
        base_params = dict(params)
        source = "run_config.json 合成"
    else:
        result["reason"] = "既没有 args.yaml 也没有合成超参"
        print("[repro-item] " + json.dumps(result, ensure_ascii=False), flush=True)
        return result

    model_path = item.get("model") or base_params.get("model")
    data_path = item.get("data") or base_params.get("data")
    if not model_path or not Path(str(model_path)).exists():
        result["reason"] = f"起始权重不存在: {model_path}"
        print("[repro-item] " + json.dumps(result, ensure_ascii=False), flush=True)
        return result
    if not data_path or not Path(str(data_path)).exists():
        result["reason"] = f"训练数据集不存在: {data_path}"
        print("[repro-item] " + json.dumps(result, ensure_ascii=False), flush=True)
        return result

    kwargs, dropped = build_kwargs(base_params)
    kwargs.update(
        data=str(data_path),
        project=str((project / sub).resolve()),
        name=name,
        exist_ok=True,
        save=True,
        plots=False,
        resume=False,
        verbose=True,
    )
    if item.get("epochs") is not None:
        kwargs["epochs"] = int(item["epochs"])
    if item.get("seed") is not None:
        kwargs["seed"] = int(item["seed"])
    if device is not None:
        kwargs["device"] = device

    result.update(
        status="planned" if dry_run else "running",
        paramsSource=source,
        model=str(model_path),
        data=str(data_path),
        epochs=kwargs.get("epochs"),
        imgsz=kwargs.get("imgsz"),
        seed=kwargs.get("seed"),
        batch=kwargs.get("batch"),
        droppedKeys=dropped,
        output=str((project / sub / name).resolve()),
    )
    print("[repro-item] " + json.dumps(result, ensure_ascii=False), flush=True)
    if dry_run:
        return result

    try:
        from ultralytics import YOLO

        model = YOLO(str(model_path))
        model.train(**kwargs)
        result["status"] = "done"
    except Exception as error:  # noqa: BLE001 - report and continue with the next item
        result["status"] = "failed"
        result["reason"] = f"{type(error).__name__}: {error}"
        print(f"[repro-item-error] {result['reason']}", flush=True)
    print("[repro-item] " + json.dumps(result, ensure_ascii=False), flush=True)
    return result


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--item", action="append", default=[], help="JSON description of one reproduction item")
    parser.add_argument("--project", required=True)
    parser.add_argument("--name", default="runs")
    parser.add_argument("--device", default=None)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    if not args.item:
        print("[repro] no --item given", flush=True)
        return 2

    project = Path(args.project).resolve()
    project.mkdir(parents=True, exist_ok=True)
    results = []
    for position, raw in enumerate(args.item, start=1):
        try:
            item = json.loads(raw)
        except json.JSONDecodeError as error:
            print(f"[repro] item {position} is not valid JSON: {error}", flush=True)
            results.append({"key": None, "status": "failed", "reason": str(error)})
            continue
        name = f"{position:02d}_{safe_name(str(item.get('key') or f'item{position}'))}"
        results.append(run_item(item, project, args.name, name, args.device, args.dry_run))

    summary = {
        "total": len(results),
        "done": sum(1 for row in results if row["status"] == "done"),
        "failed": sum(1 for row in results if row["status"] == "failed"),
        "items": results,
    }
    (project / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
    print("[repro-summary] " + json.dumps({key: value for key, value in summary.items() if key != "items"}, ensure_ascii=False), flush=True)
    return 0 if summary["failed"] == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
