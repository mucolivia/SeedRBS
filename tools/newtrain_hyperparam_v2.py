"""模型工作台训练脚本。模型库权重和所选数据集使用 dataset_training，历史清单使用 runner。

本文件是页面上「开始训练」实际调用的脚本。依据
`26类A3_F3D_原流程仅改NC_前端训练修改指导_20261129.md`。

## 前端调用链

```text
TrainingWorkbench.vue::requestBody()
  → trainingRunner.js::prepareNewtrain / planNewtrain / launchNewtrain
  → tools/newtrain_hyperparam_v2.py::main()              ← 本文件
  → tools/a4_repro/runner.py、pipeline.py、stage.py、identity.py
  → 原训练器、结构 CNN、联合选图、WholeBalance/IRPD、原完整评价器
```

## 历史清单模式的校验

1. **在 import 原模块之前**把 `H_CLASSES` 设成本次 26 类顺序。
   原 `h_final_train`、`h_unified_selection`、`h_final_features`、`h_final_eval`
   都在**导入时**读 `H_CLASSES` 决定 `ROUTES`。导入后再改 `H.ROUTES` 时
   `NAMES` 仍是旧值 —— 指导 §5.3 明确禁止这种做法。
2. **逐项校验 26 类顺序身份**（`stage.verify_order_identity`）。
   只查槽位不够：把 Bitter Gourd 和 GL 互换后槽位仍然合法（§3）。
3. **严格模式校验参数**，偏离 §3 固定值时必须由调用方显式传
   `--allow-nonstandard-params`。**Node 侧不会自动加这个开关**（§3）。
4. 打印/写出一份可核对的摘要；`--preflight` 时只校验、不训练、不占输出目录。

## A3 的模块开关（§3）

A3 实际参数是 `--selector on --balance on --seedsam on --mcl off --lambda0 30`。
IRPD 随 Balance 开启并由逐类 λ 控制；MCL 完全关闭。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

# ── ① 必须在导入原模块之前设好 H_CLASSES（§5.3）─────────────────────
def _scan(argv: list[str], flag: str) -> str | None:
    for index, item in enumerate(argv):
        if item == flag and index + 1 < len(argv):
            return argv[index + 1]
        if item.startswith(flag + "="):
            return item.split("=", 1)[1]
    return None


_CLI_ORDER = [name.strip() for name in (_scan(sys.argv[1:], "--order") or "").split(",")
              if name.strip()]
if len(_CLI_ORDER) >= 2:
    os.environ["H_CLASSES"] = ",".join(_CLI_ORDER)
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    os.environ.setdefault("PYTHONUTF8", "1")
    os.environ["YOLO_AUTOINSTALL"] = "false"

HERE = Path(__file__).resolve().parent
APP = HERE.parent
if str(APP) not in sys.path:
    sys.path.insert(0, str(APP))

from tools.a4_repro import identity, pipeline, runner, sources, stage as stage_lib  # noqa: E402

# §3 的五个页面参数固定值
STANDARD = {
    "epochs": runner.TRAIN_ARGS["epochs"],
    "imgsz": runner.TRAIN_ARGS["imgsz"],
    "batch": runner.TRAIN_ARGS["batch"],
    "lr0": runner.TRAIN_ARGS["lr0"],
    "freeze": runner.TRAIN_ARGS["freeze"],
}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="newtrain_hyperparam_v2.py",
        description="26 类 A3_F3D 原流程（仅改 NC）训练入口",
        formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dataset", required=False, default="",
                        help="模型库续训的数据根目录；严格复现使用冻结清单。")
    parser.add_argument("--order", required=True, help="学习顺序，逗号分隔")
    parser.add_argument("--out", required=True, help="输出目录（训练时必须全新）")
    parser.add_argument("--init", default=str(sources.COCO_WEIGHT),
                        help="首类起点权重。§4.1 只接受固定 SHA 的 yolo11n-seg.pt")
    parser.add_argument("--python", default=sys.executable, help="子进程解释器")

    parser.add_argument("--epochs", type=int, default=STANDARD["epochs"])
    parser.add_argument("--imgsz", type=int, default=STANDARD["imgsz"])
    parser.add_argument("--batch", type=int, default=STANDARD["batch"])
    parser.add_argument("--lr0", type=float, default=STANDARD["lr0"])
    parser.add_argument("--freeze", type=int, default=STANDARD["freeze"])
    parser.add_argument("--seed", type=int, default=runner.TRAIN_ARGS["seed"])
    parser.add_argument("--device", default="0")

    parser.add_argument("--selector", choices=["on", "off"], default="on")
    parser.add_argument("--balance", choices=["on", "off"], default="on")
    parser.add_argument("--seedsam", choices=["on", "off"], default="on")
    # §6.3：A3 默认关闭 MCL。要跑 A4 需显式 --mcl on，且报告会标 A4_FULL。
    parser.add_argument("--mcl", choices=["on", "off"], default="off")
    parser.add_argument("--lambda0", type=float, default=30.0)

    parser.add_argument("--preflight", action="store_true",
                        help="只校验：顺序身份、派生身份、预算、CNN 清单，不训练、不写权重")
    # 指导 §7 第 4 步：先跑最小 smoke 证明接线能跑通，再谈正式 26 阶段。
    parser.add_argument("--smoke", action="store_true",
                        help="smoke 模式：只跑前几个阶段的少量轮，证明三个覆写方法能跑通")
    parser.add_argument("--smoke-epochs", type=int, default=2,
                        help="smoke 每阶段轮数（默认 2）")
    parser.add_argument("--smoke-stages", type=int, default=1,
                        help="smoke 跑前几个阶段（默认 1 = 仅 s00）")
    parser.add_argument("--json-out", default=None,
                        help="把摘要写成 UTF-8 JSON（PowerShell 管道会把中文写乱）")
    parser.add_argument("--allow-nontrivial-init", action="store_true",
                        help="显式放行非 COCO 起点（§4.1 原始复现条件不满足，写进报告）")
    parser.add_argument("--allow-nonstandard-params", action="store_true",
                        help="显式放行非 §3 的 epochs/imgsz/batch/lr0/freeze")


    # 已废弃参数：保留只为不打断既有调用，值被忽略并提示
    parser.add_argument("--replay-per-class", type=int, default=None,
                        help="（已废弃）回放量由 §5.2 公式决定")
    parser.add_argument("--mcl-share", type=float, default=None,
                        help="（已废弃）A3 不启用 MCL")
    return parser


def module_errors(args) -> list[str]:
    """§3 / §6 的模块依赖。按实际布尔值判断，不是只写进报告。"""
    errors = []
    if args.balance == "on" and args.selector == "off":
        errors.append("Balance 依赖选图回放：--selector 必须 on")
    if args.mcl == "on" and not (args.selector == "on" and args.balance == "on"
                                 and args.seedsam == "on"):
        errors.append("MCL 依赖选图 + Balance + SeedSAM 全部开启")
    return errors


def emit(payload: dict, path: str | None, *, indent: int | None) -> None:
    text = json.dumps(payload, ensure_ascii=False, indent=indent)
    print(text, flush=True)
    if path:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text + "\n", encoding="utf-8", newline="\n")


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    order = [name.strip() for name in args.order.split(",") if name.strip()]
    if args.allow_nontrivial_init and args.dataset and Path(args.dataset).is_dir():
        errors = module_errors(args)
        if errors:
            parser.error('；'.join(errors))
        if args.smoke:
            parser.error('历史流程的 smoke 参数不能用于模型库续训')
        from tools.a4_repro import dataset_training
        result = dataset_training.run(args, order)
        if args.json_out:
            Path(args.json_out).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
        else:
            print(json.dumps(result, ensure_ascii=True))
        return 0

    # ── ② 顺序身份（逐项，硬失败）──────────────────────────────
    #
    # 补改意见 §6 Q3：「保留严格 A3 专用入口。若需要自定义顺序/参数，另做自定义
    # 入口；本轮不把 CUSTOM_ORDER 写成『已可运行』。」
    #
    # 所以本入口**只接受** §2 的固定 26 类顺序，没有放行开关。
    # `runner.run_campaign(allow_custom_order=...)` 仍保留在库里，供将来单独的
    # 自定义实验入口复用；但前端调的这条链永远传 False。
    identity_errors = stage_lib.verify_order_identity(order)
    custom_order = False
    if identity_errors:
        print("训练顺序不符合 §2：", file=sys.stderr)
        for line in identity_errors:
            print("  " + line, file=sys.stderr)
        print("\n  本入口是原 A3 专用入口，只接受 §2 的固定 26 类顺序。\n"
              "  自定义顺序请用独立的实验入口（本轮不提供）。", file=sys.stderr)
        return 2

    if os.environ.get("H_CLASSES", "").strip() != ",".join(order):
        parser.error(
            "H_CLASSES 与 --order 不一致。这通常意味着 import 顺序被破坏："
            "原模块在导入时读 H_CLASSES，导入后再改 ROUTES 无效（§5.3）")

    errors = module_errors(args)
    if errors:
        parser.error("模块开关依赖不成立：" + "；".join(errors))

    # ── ③ 参数严格性（§2）──────────────────────────────────────
    nonstandard = {}
    for key, expected in STANDARD.items():
        actual = getattr(args, key)
        if actual != expected:
            nonstandard[key] = {"actual": actual, "expected": expected}
    if nonstandard and not args.allow_nonstandard_params:
        detail = "；".join(f"{key}={value['actual']}（§2 要求 {value['expected']}）"
                          for key, value in nonstandard.items())
        print(
            f"训练参数与 §2 固定值不符：{detail}\n"
            "  资源不足应报告阻塞，不能未经登记换参。\n"
            "  确实要换请显式加 --allow-nonstandard-params（Node 侧不会替你加）。",
            file=sys.stderr)
        return 2

    # ── ③b λ0 严格校验（补改意见 §5）────────────────────────────
    #
    # 补改意见原文：「严格 A3 的 λ 初值必须由后端校验为30，不只锁页面滑条。
    # 已核对的反例是请求未带滑条值时 Node 可传 `--lambda0 0`。」
    #
    # 所以这里不能只信页面。λ0≠30 时：
    #   · 若本次是严格 A3（模块组合 + 顺序都对）→ 直接拒绝
    #   · 否则降级成 CUSTOM，并如实记进报告
    strict_modules = (args.selector == "on" and args.balance == "on"
                      and args.seedsam == "on" and args.mcl == "off")
    strict_order = not identity_errors and not custom_order
    lambda_is_strict = abs(float(args.lambda0) - runner.STRICT_A3_LAMBDA0) < 1e-9
    if strict_modules and strict_order and not lambda_is_strict:
        print(
            f"严格 A3 的 λ0 必须是 {runner.STRICT_A3_LAMBDA0}，实际 {args.lambda0}。\n"
            "  补改意见 §5 要求后端校验，不只锁页面滑条。\n"
            "  Balance 关闭时 λ 必须为 0；那是 --balance off 的独立组合，"
            "不是把 A3 的 λ0 改成 0。",
            file=sys.stderr)
        return 2
    if args.replay_per_class is not None:
        print("[deprecated] --replay-per-class 已废弃：回放量由 §5.2 公式决定，值被忽略",
              flush=True)
    if args.mcl_share is not None:
        print("[deprecated] --mcl-share 已废弃：A3 不启用 MCL，值被忽略", flush=True)

    out = Path(args.out).resolve()
    if not args.preflight and out.exists() and any(out.iterdir()):
        parser.error(f"--out 必须全新（已有内容）：{out}")

    overrides = {key: getattr(args, key) for key in STANDARD}
    overrides.update({
        "patience": runner.TRAIN_ARGS["patience"],
        "close_mosaic": runner.TRAIN_ARGS["close_mosaic"],
        "workers": runner.TRAIN_ARGS["workers"],
        "cache": runner.TRAIN_ARGS["cache"],
        "amp": runner.TRAIN_ARGS["amp"],
        "deterministic": runner.TRAIN_ARGS["deterministic"],
        "multi_scale": runner.TRAIN_ARGS["multi_scale"],
    })

    summary = {
        # 补改意见 §5：arm 由**实际模块布尔值**判定，不能只看 mcl
        **runner.classify_arm(
            order=order, use_selector=args.selector == "on",
            use_balance=args.balance == "on", use_seedsam=args.seedsam == "on",
            use_mcl=args.mcl == "on", allow_custom_order=custom_order,
            identity_problems=identity_errors, lambda0=args.lambda0),
        "custom_order": custom_order,
        "order_identity_deviations": identity_errors,
        "order": order,
        "stage_count": len(order),
        "main_epochs": runner.TRAIN_ARGS["epochs"] * len(order),
        "modules": {"selector": args.selector, "balance": args.balance,
                    "seed_sam": args.seedsam, "mcl": args.mcl},
        "mcl_disabled": args.mcl == "off",
        "lambda0": args.lambda0,
        "preflight": bool(args.preflight),
        "nonstandard_params": nonstandard,
        "allow_nonstandard_params": bool(args.allow_nonstandard_params),
        "head_policy": {
            "prefix_nc": stage_lib.HEAD_PREFIX,
            "prefix_stages": [f"s{index:02d}" for index in range(stage_lib.HEAD_PREFIX)],
            "final_nc": len(order),
            "expand_from": f"s{stage_lib.HEAD_PREFIX:02d}",
        },
        "expected_lr": {str(key): value for key, value in runner.EXPECTED_LR.items()},
    }

    structural = stage_lib.verify_stage_table(order)
    if structural:
        print("阶段表不符合 §2：", file=sys.stderr)
        for line in structural:
            print("  " + line, file=sys.stderr)
        return 2

    # ── ④ 起点权重（§4.1）──────────────────────────────────────
    try:
        summary["init_weight"] = stage_lib.check_init_weight(
            Path(args.init), allow_nontrivial=args.allow_nontrivial_init)
    except stage_lib.StageError as error:
        print(f"起点权重不符合 §4.1：\n{error}", file=sys.stderr)
        return 3

    # ── ⑤ 派生身份 + 阶段表（preflight 与训练共用）───────────────
    try:
        built = pipeline.build_dataset(out, order, dry_run=True)
    except pipeline.DatasetError as error:
        print(f"按历史身份恢复原划分失败：\n{error}", file=sys.stderr)
        return 4
    summary["dataset"] = {
        "totals": built["totals"],
        "per_class": built["per_class"],
        "excluded": built["excluded"],
        "manifests": built["manifests"],
        "val_names_policy": built["val_names_policy"],
        # §3.2「保留差异记录」：声明的 class_id 与实际标签首列不一致的组
        "label_conventions": built.get("label_conventions", {}),
    }
    summary["stage_table"] = [plan.as_record() for plan in stage_lib.stage_table(order)]
    summary["budgets"] = [
        pipeline.check_budget(plan.name, built["per_class"].get(plan.name, {}).get("train", 0),
                              len(plan.old_class_ids))
        for plan in stage_lib.stage_table(order)
    ]
    summary["fit_only"] = list(identity.fit_only_names(order))

    if args.preflight:
        # 预检不训练、不做模型前向、不占正式输出目录。
        # 但要把「输入指纹」写出来，供 launch 前再做一次比对（§3）。
        summary["input_fingerprint"] = {
            "order": ",".join(order),
            "epochs": args.epochs, "imgsz": args.imgsz, "batch": args.batch,
            "lr0": args.lr0, "freeze": args.freeze, "seed": args.seed,
            "init_sha256": summary["init_weight"]["sha256"],
            "dataset_totals": built["totals"],
            # 补改意见 §5：指纹必须包含**实际输入内容**，不能只有计数
            "dataset_content_sha256": (built.get("content_fingerprint") or {}).get("sha256"),
            "dataset_content_entries": (built.get("content_fingerprint") or {}).get("entries"),
            "modules": summary["modules"],
            "lambda0": args.lambda0,
        }
        emit(summary, args.json_out, indent=2)
        return 0

    report = runner.run_campaign(
        order=order,
        out=out,
        coco_weight=Path(args.init),
        python=args.python,
        seed=args.seed,
        use_selector=args.selector == "on",
        use_balance=args.balance == "on",
        use_mcl=args.mcl == "on",
        use_seedsam=args.seedsam == "on",
        initial_lambda=args.lambda0,
        allow_nontrivial_init=args.allow_nontrivial_init,
        allow_custom_order=custom_order,
        order_deviations=identity_errors,
        dry_run=False,
        overrides=overrides,
        eval_options={"device": args.device},
        device=args.device,
        smoke_epochs=(args.smoke_epochs if args.smoke else 0),
        smoke_stages=(args.smoke_stages if args.smoke else 0),
    )
    summary["report"] = str(runner.report_path(out))
    summary["final_checkpoint"] = report.get("final_checkpoint")
    summary["wall_seconds"] = report.get("wall_seconds")
    emit(summary, args.json_out, indent=None)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
