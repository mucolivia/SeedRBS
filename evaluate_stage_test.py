"""逐阶段 test 评估：输出每个阶段的 per-class 5095 与 forgetting。

用法：
    python evaluate_stage_test.py --job <job.json>

job.json 结构：
{
  "test_yaml": "…/mixed_test_nc4.yaml",
  "imgsz": 640,
  "device": "0",
  "batch": 16,
  "workers": 0,
  "output": "…/输出目录",
  "groups": [
    {
      "label": "d7a_train03_fixed_l0_e80",
      "lambda": 0,
      "stages": { "FQ": "…/FQ/weights/best.pt", "HL": "…", "HG": "…" },
      "extra": { "epochs": 80 }
    }
  ]
}

输出（写到 output 目录）：
  metrics.json   完整结构化结果
  metrics.csv    逐阶段 per-class 表
  metrics.md     人读表格（含 forgetting）
  progress.log   逐条进度
"""
from __future__ import annotations

import argparse
import csv
import json
import sys
import time
import traceback
from pathlib import Path

ROUTES = ("GL", "FQ", "HL", "HG")
STAGES = ("FQ", "HL", "HG")

# 什么算「一张测试图」。**必须与 testEvalRunner.js 的 TEST_IMAGE_SUFFIXES 一致**，
# 否则页面预检的张数与这里实际加载的张数会不同（实测 1 张 vs 3 张）。
IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff"}


def _resolve_test_target(test_yaml: Path) -> tuple[Path | None, bool]:
    """把 yaml 的 `test:` 解析成绝对路径，并说明它是目录还是清单。

    ⚠ **相对 `path:` 的基准不能想当然**。本项目「制作数据集」写的是：

        # <数据集根>/<作物>/<作物>.yaml
        path: .
        test: <作物>/images/test

    这里的 `.` 指**数据集根**（训练时以数据集根为 cwd 启动），不是 yaml 所在目录。
    按 yaml 目录解析会拼成 `<根>/<作物>/<作物>/images/test`（多一层），
    于是自建测试集在页面列表里整个消失。yaml 里没有任何字段能说明 cwd 是什么，
    所以两种候选都算，取「目标真实存在」的那个。
    """
    try:
        import yaml as pyyaml
        doc = pyyaml.safe_load(test_yaml.read_text(encoding="utf-8")) or {}
    except Exception:
        return None, False
    declared = doc.get("test")
    if not declared:
        return None, False
    declared = str(declared).strip()
    listed = Path(declared).suffix.lower() == ".txt"

    def under(root: Path) -> Path:
        t = Path(declared)
        return t if t.is_absolute() else (root / t).resolve()

    root = doc.get("path")
    yaml_dir = test_yaml.parent
    if root is not None and str(root).strip() != "":
        base = Path(str(root).strip())
        if base.is_absolute():
            return under(base), listed
        candidates = [(yaml_dir / base).resolve(), (yaml_dir.parent / base).resolve()]
    else:
        candidates = [yaml_dir, yaml_dir.parent]

    seen: list[Path] = []
    for cand in candidates:
        if cand in seen:
            continue
        seen.append(cand)
        target = under(cand)
        if target.exists():
            return target, listed
    return (under(seen[0]) if seen else None), listed


def list_test_images(test_yaml: Path) -> list[str] | None:
    """列出这个 test 集里的图片名（小写 basename，已去重排序）。

    与预检同一套规则：目录写法数图片文件，清单写法数**扩展名合格的非空行**。
    """
    target, listed = _resolve_test_target(test_yaml)
    if target is None or not target.exists():
        return None
    try:
        if listed:
            lines = [line.strip() for line in target.read_text(encoding="utf-8").splitlines() if line.strip()]
            names = [Path(line).name.lower() for line in lines if Path(line).suffix.lower() in IMAGE_SUFFIXES]
        else:
            names = [item.name.lower() for item in target.iterdir() if item.is_file() and item.suffix.lower() in IMAGE_SUFFIXES]
        return sorted(set(names))
    except Exception:
        return None


def count_test_images(test_yaml: Path) -> int | None:
    """数这个 test 集有几张图 —— 保留给只要数字的调用方。"""
    names = list_test_images(test_yaml)
    return None if names is None else len(names)


def compare_test_images(expected: list[str] | None, test_yaml: Path, label: str = "test") -> str | None:
    """核对「预检认定的成员」与「加载器实际拿到的成员」是否是**同一批图片**。

    ⚠ 只比张数是不够的：两个不同的 test 集完全可能都是 155 张。
    以前只比 count，于是「预检指 A 集、加载器读 B 集」这种错配一路绿灯 ——
    页面显示 A 的成绩，实际评估的是 B。现在比**名字集合**。

    返回错误描述；一致或无从比较时返回 None。
    """
    if expected is None:
        return None
    actual = list_test_images(test_yaml)
    if actual is None:
        return None
    want = sorted({Path(str(item)).name.lower() for item in expected})
    if want == actual:
        return None
    only_expected = [name for name in want if name not in set(actual)][:3]
    only_actual = [name for name in actual if name not in set(want)][:3]
    detail = []
    if only_expected:
        detail.append(f"预检有而加载器没有：{'、'.join(only_expected)}")
    if only_actual:
        detail.append(f"加载器有而预检没有：{'、'.join(only_actual)}")
    return (
        f"测试集成员不一致（{label}）：预检 {len(want)} 张 / 加载器 {len(actual)} 张"
        + (f"；{'；'.join(detail)}" if detail else "")
    )


def log(message: str) -> None:
    print(message, flush=True)


def evaluate(checkpoint: Path, data_yaml: Path, imgsz: int, device: str, batch: int, workers: int) -> dict:
    """在 test split 上评估单个 checkpoint，返回 seg 指标与逐类 5095。"""
    from ultralytics import YOLO

    model = YOLO(str(checkpoint))
    metrics = model.val(
        data=str(data_yaml), split="test", imgsz=imgsz, batch=batch,
        device=device, workers=workers, cache=False, plots=False,
        save_json=False, retina_masks=True, verbose=False,
    )
    seg = metrics.seg
    # seg.maps 是 numpy 数组，不能用 `or []` 判空（会触发数组真值歧义）
    raw_maps = getattr(seg, "maps", None)
    maps = [float(value) for value in raw_maps] if raw_maps is not None else []
    per_class = {route: maps[index] for index, route in enumerate(ROUTES) if index < len(maps)}
    seen = [route for route in ROUTES if route in per_class]
    return {
        "map50": float(seg.map50),
        "map50_95": float(seg.map),
        "per_class": per_class,
        "seen_mean": float(sum(per_class.values()) / len(per_class)) if per_class else None,
        "all4_mean": float(sum(per_class.values()) / len(ROUTES)) if len(per_class) == len(ROUTES) else None,
        "class_count": len(per_class),
        "seen_classes": seen,
    }


def derive_forgetting(stage_scores: dict[str, dict[str, float]]) -> dict:
    """forgetting[stage][route] = 该阶段之前所有阶段对该 route 的最佳 5095 - 当前阶段该 route 的 5095。

    正值表示性能下降（遗忘），负值表示相对历史最好值上升。

    只统计「在之前的阶段确实学过」的类别：若历史最佳值为 0（模型当时完全无法检出该类，
    说明该类尚未引入），则不计入遗忘——否则会把「新学到的类」误算成巨大遗忘。
    """
    forgetting: dict[str, dict[str, float]] = {}
    means: dict[str, float | None] = {}
    ordered = [stage for stage in STAGES if stage in stage_scores]
    EPSILON = 1e-9
    for index, stage in enumerate(ordered):
        history = ordered[:index]
        if not history:
            continue
        current = stage_scores[stage]["per_class"]
        row: dict[str, float] = {}
        for route in ROUTES:
            past = [stage_scores[prev]["per_class"].get(route) for prev in history]
            past = [value for value in past if value is not None]
            if not past or route not in current:
                continue
            historical_best = float(max(past))
            # 历史最佳为 0 → 该类在之前阶段尚未学会，不构成遗忘
            if historical_best <= EPSILON:
                continue
            row[route] = historical_best - current[route]
        if row:
            forgetting[stage] = row
            means[stage] = float(sum(row.values()) / len(row))
    return {"per_stage": forgetting, "mean": means}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--job", required=True, help="任务描述 JSON 路径")
    args = parser.parse_args()

    job_path = Path(args.job).resolve()
    # utf-8-sig 兼容 Windows 工具写出的 BOM
    job = json.loads(job_path.read_text(encoding="utf-8-sig"))

    # 自定义 checkpoint 里可能引用了训练时的模块（如 instance_region_kd、d5_trainer）。
    # 这些模块不在 site-packages，必须把对应目录加入 sys.path 才能加载权重。
    for entry in job.get("sys_path") or []:
        resolved = Path(entry).resolve()
        if resolved.is_dir() and str(resolved) not in sys.path:
            sys.path.insert(0, str(resolved))
            log(f"[path] 已加入 {resolved}")
    test_yaml = Path(job["test_yaml"]).resolve()
    output = Path(job["output"]).resolve()
    output.mkdir(parents=True, exist_ok=True)
    imgsz = int(job.get("imgsz") or 640)
    device = str(job.get("device") or "0")
    batch = int(job.get("batch") or 16)
    workers = int(job.get("workers") or 0)
    groups = job.get("groups") or []

    if not test_yaml.exists():
        log(f"[error] test yaml 不存在：{test_yaml}")
        return 2
    if not groups:
        log("[error] groups 为空")
        return 2

    # 核对「页面预检认定的成员」与「加载器实际拿到的成员」是否是同一批图片。
    #
    # 为什么需要：列表/预检（testEvalRunner.js）与这里曾经是三套规则 ——
    #   · 预检只认 jpg|jpeg|png|webp，这里认 jpg|jpeg|png|webp|bmp|tif|tiff
    #     → 目录写法下同一个测试集，页面 1 张、实际评估 3 张；
    #   · 清单写法下预检只要非空行就数，这里按扩展名过滤
    #     → 清单里混一行非图片路径，页面多数 1 张。
    # 而且**只比张数还不够**：两个不同的集也可能都是 155 张，
    # 「预检指 A 集、加载器读 B 集」会静默给出 A 的成绩。所以比名字集合。
    expected_images = job.get("test_images")
    if isinstance(expected_images, list):
        mismatch = compare_test_images(expected_images, test_yaml, "test")
        if mismatch:
            log(f"[error] {mismatch}")
            log("[error] 两侧的图片规则或 yaml 的 test: 指向不同，请先对齐：")
            log("[error]   预检 = testEvalRunner.js 的 listTestImages()")
            log("[error]   加载器 = evaluate_stage_test.py 的 list_test_images()")
            return 2
        log(f"[check] 测试集成员一致：{len(expected_images)} 张")

    started = time.time()
    result = {
        "test_yaml": test_yaml.as_posix(),
        "imgsz": imgsz,
        "device": device,
        "started_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "stage_order": list(STAGES),
        "routes": list(ROUTES),
        "groups": [],
        "errors": [],
    }

    for group in groups:
        label = str(group.get("label") or "group")
        stage_map = group.get("stages") or {}
        log(f"[group] {label} 阶段={list(stage_map)}")
        entry = {
            "label": label,
            "lambda": group.get("lambda"),
            "extra": group.get("extra") or {},
            "stages": {},
            "forgetting": {"per_stage": {}, "mean": {}},
        }
        for stage in STAGES:
            checkpoint = stage_map.get(stage)
            if not checkpoint:
                continue
            path = Path(checkpoint).resolve()
            if not path.exists():
                message = f"{label}/{stage} checkpoint 不存在：{path}"
                log(f"[skip] {message}")
                result["errors"].append(message)
                continue
            log(f"[eval] {label}/{stage} imgsz={imgsz} <- {path.name}")
            try:
                entry["stages"][stage] = evaluate(path, test_yaml, imgsz, device, batch, workers)
                score = entry["stages"][stage]["map50_95"]
                entry["stages"][stage]["checkpoint"] = path.as_posix()
                log(f"[ok] {label}/{stage} map50_95={score:.5f}")
            except Exception as error:  # noqa: BLE001
                message = f"{label}/{stage} 评估失败：{error}"
                log(f"[error] {message}")
                log(traceback.format_exc())
                result["errors"].append(message)
        if entry["stages"]:
            entry["forgetting"] = derive_forgetting(entry["stages"])
        result["groups"].append(entry)

    result["elapsed_seconds"] = round(time.time() - started, 1)
    result["finished_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")

    (output / "metrics.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    # CSV：逐 group × 阶段 × 类别
    with (output / "metrics.csv").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(["label", "lambda", "stage", *ROUTES, "seen_mean", "all4_mean", "map50_95"])
        for entry in result["groups"]:
            for stage, metrics in entry["stages"].items():
                row = [entry["label"], entry["lambda"], stage]
                row.extend(f"{metrics['per_class'].get(route, '')}" for route in ROUTES)
                row.extend([metrics["seen_mean"], metrics["all4_mean"], metrics["map50_95"]])
                writer.writerow(row)

    # MD：人读表格
    lines: list[str] = []
    lines.append("# 逐阶段 test 评估")
    lines.append("")
    lines.append(f"- test：`{test_yaml.as_posix()}`")
    lines.append(f"- imgsz：{imgsz}（评估分辨率；训练分辨率见各 group 的 extra）")
    lines.append(f"- 生成时间：{result['finished_at']} · 耗时 {result['elapsed_seconds']}s")
    lines.append("- 指标：分割 mAP50-95（5095），逐类来自 Ultralytics `seg.maps`")
    lines.append("")
    lines.append("## 逐阶段 5095")
    lines.append("")
    lines.append("| group | λ | stage | GL | FQ | HL | HG | 已见类均值 | 四类均值 |")
    lines.append("|---|---:|---:|---:|---:|---:|---:|---:|---:|")
    for entry in result["groups"]:
        for stage, metrics in entry["stages"].items():
            cells = [f"{metrics['per_class'][route]:.5f}" if route in metrics["per_class"] else "—" for route in ROUTES]
            seen = f"{metrics['seen_mean']:.5f}" if metrics["seen_mean"] is not None else "—"
            all4 = f"{metrics['all4_mean']:.5f}" if metrics["all4_mean"] is not None else "—"
            lines.append(f"| {entry['label']} | {entry['lambda'] if entry['lambda'] is not None else '—'} | {stage} | " + " | ".join(cells) + f" | {seen} | {all4} |")
    lines.append("")
    lines.append("## Forgetting")
    lines.append("")
    lines.append("> 正值 = 相对历史最佳值下降（遗忘）；负值 = 相对历史最佳值上升。")
    lines.append("")
    lines.append("| group | λ | stage | GL | FQ | HL | 均值 |")
    lines.append("|---|---:|---:|---:|---:|---:|---:|")
    for entry in result["groups"]:
        for stage, row in entry["forgetting"]["per_stage"].items():
            cells = [f"{row[route]:.5f}" if route in row else "—" for route in ("GL", "FQ", "HL")]
            mean = entry["forgetting"]["mean"].get(stage)
            lines.append(f"| {entry['label']} | {entry['lambda'] if entry['lambda'] is not None else '—'} | {stage} | " + " | ".join(cells) + f" | {mean:.5f} |" if mean is not None else f"| {entry['label']} | — | {stage} | " + " | ".join(cells) + " | — |")
    if result["errors"]:
        lines.append("")
        lines.append("## 错误")
        lines.append("")
        for message in result["errors"]:
            lines.append(f"- {message}")
    lines.append("")
    (output / "metrics.md").write_text("\n".join(lines), encoding="utf-8")

    log(f"[done] 输出：{output}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
