"""A3_F3D 自检命令入口（只验，不训练）。

用法：

    python -m tools.a4_repro check            # 跑 A3 自检
    python -m tools.a4_repro check --json-out r.json
    python -m tools.a4_repro stages           # 打印 26 阶段表（含 val/fit 集合）
    python -m tools.a4_repro provenance       # 源码/权重/配方 SHA 台账

真正的训练入口是 `tools/newtrain_hyperparam_v2.py`（前端调用它）。
它的 `--preflight` 会额外做数据派生与 CNN 清单实测，本命令只做静态判定。

**本入口不训练。** 指导 §8.2 末段：单元测试通过、配置开关齐全或任务已经启动，
都不代表模型训练完成或分数提升。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

if __name__ == "__main__" and __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    __package__ = "tools.a4_repro"

from . import checks, config, identity, sources, stage as stage_lib


def cmd_check(args) -> int:
    result = checks.run_all()
    print(checks.render(result))
    if args.json_out:
        checks.dump(result, Path(args.json_out))
        print(f"\nJSON 已写入 {args.json_out}")
    return 0 if result["summary"][checks.ROW_FAIL] == 0 else 1


def cmd_stages(args) -> int:
    order = list(config.ORDER)
    plans = stage_lib.stage_table(order)
    print(f"{'阶段':<6}{'类别':<20}{'head_nc':>8}{'已见':>6}{'旧类':>6}{'验证':>6}"
          f"{'拟合':>6}  head_names 末项")
    for plan in plans:
        fit = ",".join(plan.fit_names) if plan.fit_names else "—"
        print(f"s{plan.index:02d}   {plan.name:<20}{plan.head_nc:>8}"
              f"{len(plan.seen_names):>6}{len(plan.old_class_ids):>6}"
              f"{len(plan.val_names):>6}  {fit:<12}  {plan.head_names[-1]}")
    print()
    print(f"总阶段数：{len(plans)}（s00 首类 + {len(plans) - 1} 个增量）")
    print(f"总主轮数：{len(plans) * 30}")
    print(f"前 19 阶段 head_nc 恒为 19：{all(p.head_nc == 19 for p in plans[:19])}")
    print(f"s19 起逐阶段 +1：{[p.head_nc for p in plans[19:]] == list(range(20, len(plans) + 1))}")
    print(f"fit_only（无独立 val）：{list(identity.fit_only_names(order))}")
    return 0


def cmd_provenance(args) -> int:
    print("=" * 96)
    print("源码台账（指导 §9 / §10）")
    print("=" * 96)
    for row in sources.inventory():
        mark = "OK  " if row.exists else "MISS"
        short = row.sha256[:16] + "…" if row.sha256 else "—"
        print(f"  {mark} {row.name:<24}{short}")
    print()
    print("=" * 96)
    print("权重与配方（指导 §9 固定 SHA256）")
    print("=" * 96)
    rows = sources.verify_weights()
    for row in rows:
        print(f"  {'✅' if row['match'] else '❌'} {row['name']:<18}{row['actual'][:24]}…")
    profiles = sources.seedsam_provenance()
    active, reference = profiles['a4'], profiles['s4d_reference']
    print(f"  A4 主实验（{active['band_px']} px） {active['path']}  {active['sha256'][:24]}…")
    frozen = reference['path']
    if frozen:
        match = reference['sha256'] == reference['expected_sha256']
        print(f"  {'OK' if match else 'FAIL'} S4d 敏感性参照（2 px） {frozen}  {reference['sha256'][:24]}…")
    else:
        print("  缺少 S4d 的 2 px 参照文件")
    print()
    print("=" * 96)
    print("历史划分清单（§4.1 身份来源）")
    print("=" * 96)
    for key, path in identity.MANIFESTS.items():
        mark = "OK  " if path.is_file() else "MISS"
        print(f"  {mark} {key:<10}{path}")
    if args.json_out:
        payload = {
            "sources": [{"name": row.name, "path": str(row.path),
                         "exists": row.exists, "sha256": row.sha256}
                        for row in sources.inventory()],
            "weights": rows,
            "seedsam_configs": profiles,
            "frozen_config": str(frozen) if frozen else None,
            "manifests": {key: str(path) for key, path in identity.MANIFESTS.items()},
            "order": list(config.ORDER),
        }
        Path(args.json_out).write_text(json.dumps(payload, ensure_ascii=False, indent=2),
                                       encoding="utf-8", newline="\n")
        print(f"\nJSON 已写入 {args.json_out}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m tools.a4_repro",
                                     description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    p_check = sub.add_parser("check", help="跑 A3 自检（不训练）")
    p_check.add_argument("--json-out", default=None)
    p_check.set_defaults(func=cmd_check)

    p_stages = sub.add_parser("stages", help="打印 26 阶段表")
    p_stages.set_defaults(func=cmd_stages)

    p_prov = sub.add_parser("provenance", help="源码/权重/配方 SHA 台账")
    p_prov.add_argument("--json-out", default=None)
    p_prov.set_defaults(func=cmd_provenance)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
