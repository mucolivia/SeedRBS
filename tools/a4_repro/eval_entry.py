"""原完整输出评价的薄入口（指导 §7.1）。

**为什么需要这个文件。** 直接调 `h_final_eval.py` 的命令行有三个无法在命令行上
满足的要求：

1. **`--seen-classes` 是 `nargs="+"`**，不是逗号列表。传 `'A,B'` 会被当成一个
   类名；而 `'Bitter Gourd'` 本身含空格，也不能靠 `split()` 拆。必须在 Python
   侧传 `list`。
2. **`semantic_route.install(evaluation, head_names)` 必须在被评进程内安装**，
   它 monkey-patch 的是 `evaluation.final_crop`。在父进程装没有用。
3. **`H_CLASSES` 必须在 import `h_final_eval` 之前设成本 checkpoint 的
   `head_names`**，因为该模块在导入时就把 `H_CLASSES` 写进 `f01.ROUTES`。

还有一个只有这里能解决的细节：面板类表未必等于 `range(stage_index+1)`。
蚕豆是 `fit_only`，s19 起它在 `seen_names` 里但不在独立验证面板里。
`h_final_eval.resolve_seen_classes(stage, seen)` 会按 `stage` 推出「已见全集」
并要求两者相等，于是必然报「Faba Bean 缺 GT 支持」。这里把
`resolve_seen_classes` 精确替换成返回显式面板集合 —— 既满足 §7.1「评价还要单独
传入本次面板包含的类别」，又不改原评价器的 AP 计算与匹配规则。

**不重写任何评价算法。** AP 仍走原 `f01.evaluate_ap()`（101 点插值、
IoU 0.50:0.05:0.95），F3d 精修仍走原 `final_crop` + `semantic_route`，
原生分支仍走 `h_balance_eval` 的 `balance=0` 冻结路径。

命令行（由 `pipeline.py` 调用，一般不用手敲）::

    python -m tools.a4_repro.eval_entry \\
        --mode f3d --checkpoint X.pt --images DIR --labels DIR --out DIR \\
        --head-classes "A,B,..." --seen-classes "A,B" [--stage s01] \\
        --config frozen_config.json --base-imgsz 640 --band 1 --device 0
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
from pathlib import Path

APP = Path(__file__).resolve().parents[2]


def _split(value: str) -> list[str]:
    return [item.strip() for item in str(value or "").split(",") if item.strip()]


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m tools.a4_repro.eval_entry",
                                     description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--mode", choices=["f3d", "native"], default="f3d")
    parser.add_argument("--checkpoint", required=True)
    parser.add_argument("--images", required=True)
    parser.add_argument("--labels", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--head-classes", required=True,
                        help="该 checkpoint 的 head_names，逗号分隔；用来设 H_CLASSES")
    parser.add_argument("--seen-classes", required=True,
                        help="本次面板的类别，逗号分隔；要用 list 传给原评价器")
    parser.add_argument("--stage", default="", help="仅用于报告；不参与类别推断")
    parser.add_argument("--config", default="", help="frozen_config.json")
    parser.add_argument("--base-imgsz", type=int, default=640)
    parser.add_argument("--band", type=int, default=1)
    parser.add_argument("--device", default="0")
    parser.add_argument("--limit", type=int, default=0)

    args = parser.parse_args(argv)

    head_names = _split(args.head_classes)
    seen_names = _split(args.seen_classes)
    if len(head_names) < 2:
        print("--head-classes 至少要两项", file=sys.stderr)
        return 2
    if not seen_names:
        print("--seen-classes 不能为空", file=sys.stderr)
        return 2
    unknown = [name for name in seen_names if name not in head_names]
    if unknown:
        print(f"--seen-classes 里有不在 head_names 的类别：{unknown}", file=sys.stderr)
        return 2
    if "HG" not in head_names or "Cucumber" not in head_names:
        # semantic_route 要求唯一 HG 与 Cucumber；19 槽前缀必然同时包含两者
        print("head_names 必须同时含 HG 与 Cucumber（semantic_route 的路由前提）",
              file=sys.stderr)
        return 2

    # ① 必须在 import 原评价器之前设好（§7.1 / §2.2）
    os.environ["H_CLASSES"] = ",".join(head_names)
    os.environ["PYTHONIOENCODING"] = "utf-8"
    os.environ["PYTHONUTF8"] = "1"
    os.environ["YOLO_AUTOINSTALL"] = "false"

    if str(APP) not in sys.path:
        sys.path.insert(0, str(APP))
    from tools.a4_repro import sources

    sources.ensure_path()
    sources.preload_instance_region_kd()

    # ② 用真实模块名导入：h_balance_eval 内部是 `import h_final_eval as evaluation`，
    #    只有同一个模块对象被 patch 才能生效。
    import h_final_eval as evaluation  # noqa: E402
    import semantic_route  # noqa: E402

    if tuple(evaluation.f01.ROUTES) != tuple(head_names):
        print(
            "导入后 ROUTES 与 --head-classes 不一致："
            f"{list(evaluation.f01.ROUTES)[:6]}… vs {head_names[:6]}…",
            file=sys.stderr)
        return 2

    # ③ 安装名称路由（HG→SAM-only，Cucumber→保守 F3d）
    semantic_route.install(evaluation, head_names)

    # ④ 把「已见集合」精确锁成显式面板
    seen_ids = tuple(sorted(head_names.index(name) for name in seen_names))
    patched_calls = []

    def resolve_seen_classes(stage=None, seen_classes=None):
        patched_calls.append({"stage": stage, "seen_classes": seen_classes,
                              "returned": list(seen_ids)})
        return seen_ids

    evaluation.resolve_seen_classes = resolve_seen_classes

    config = Path(args.config).resolve() if args.config else Path(evaluation.CONFIG).resolve()
    if not config.is_file():
        print(f"冻结配方不存在：{config}", file=sys.stderr)
        return 2

    # ⑤ 补改意见 §3.1：把**子进程内同一个** evaluation 模块对象的 CONFIG 指到
    #    这份已核验副本上。
    #
    #    原因：`h_balance_eval.evaluate()` 里有
    #        if config is not None and Path(config).resolve() != evaluation.CONFIG.resolve():
    #            raise ValueError("budget evaluation uses the frozen F3d recipe only")
    #    我们传的是历史评价产物里的同内容副本（SHA 与指导一致），路径与原
    #    `common.RUN/selection/select_v1/frozen_config.json` 不同，于是必然报错。
    #    **不能**把配方复制回历史目录（那会改冻结点），所以只在子进程内改指向。
    original_config = Path(evaluation.CONFIG).resolve()
    evaluation.CONFIG = config
    expected_sha = "1d69ea1763e7a38ee514bf1f3a7ebe652b6da183de69407313b9c5cf8de5d7ca"
    actual_sha = sha256_file(config)
    if actual_sha != expected_sha:
        print(f"冻结配方 SHA256 与指导 §9 不一致：{actual_sha} != {expected_sha}",
              file=sys.stderr)
        return 2
    out = Path(args.out)
    started = time.perf_counter()

    if args.mode == "f3d":
        # 原完整 F3d：ROI 真裁剪重推理 + MobileSAM1024 + 软概率场 + 名称路由
        report = evaluation.evaluate(
            Path(args.checkpoint), Path(args.images), Path(args.labels), out,
            stage=None,                     # 类别集合已由 patch 锁定，不按 stage 推算
            seen_classes=None,
            config=config,
            device=str(args.device),
            limit=int(args.limit),
            base_imgsz=int(args.base_imgsz),
            band=int(args.band),
            allow_protocol_override=True,
        )
        arm = "f3d_final"
    else:
        # 原生分支：h_balance_eval 的 balance=0，不跑 MobileSAM 与 ROI 精修
        import h_balance_eval as native_eval  # noqa: E402

        report = native_eval.evaluate(
            Path(args.checkpoint), Path(args.images), Path(args.labels), out,
            balance=0.0,
            stage=None,
            config=config,
            device=str(args.device),
            limit=int(args.limit),
            base_imgsz=int(args.base_imgsz),
            band=int(args.band),
            protocol_override=True,
        )
        arm = "raw_frozen"

    elapsed = time.perf_counter() - started
    metrics = (report.get("metrics") or {}).get(arm)
    if not metrics:
        print(f"评价报告缺少 {arm} 支指标", file=sys.stderr)
        return 3

    wrapper = {
        "schema": "a4_repro_eval_wrapper_v1",
        "mode": args.mode,
        "arm": arm,
        "stage": args.stage or None,
        "head_names": head_names,
        "seen_names": list(seen_names),
        "seen_ids": list(seen_ids),
        "semantic_route_installed": bool(getattr(evaluation, "_last4_semantic_route", False)),
        "seen_resolution_patched": True,
        "seen_resolution_calls": patched_calls,
        "evaluation_module": str(Path(evaluation.__file__).resolve()),
        "evaluation_sha256": sha256_file(Path(evaluation.__file__)),
        "config": str(config),
        "config_sha256": sha256_file(config) if Path(config).is_file() else None,
        "checkpoint": str(Path(args.checkpoint).resolve()),
        "checkpoint_sha256": sha256_file(Path(args.checkpoint)),
        "base_imgsz": int(args.base_imgsz),
        "band": int(args.band),
        "score": float(metrics["seen_class_macro_mask_map5095"]),
        "gt_support": metrics.get("gt_support"),
        "per_class": metrics.get("per_class"),
        "raw_report": str(out / "report.json"),
        "wall_seconds": elapsed,
        "native_metrics": (report.get("metrics") or {}).get("raw_frozen"),
        "f3d_metrics": (report.get("metrics") or {}).get("f3d_final"),
    }
    wrapper_path = out.parent / f"wrapper_{out.name}.json"
    wrapper_path.write_text(json.dumps(wrapper, ensure_ascii=False, indent=2),
                            encoding="utf-8", newline="\n")
    print(json.dumps({"mode": args.mode, "arm": arm, "score": wrapper["score"],
                      "seen": len(seen_names), "wrapper": str(wrapper_path)},
                     ensure_ascii=True), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
