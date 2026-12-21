"""A3_F3D 自检 —— 只验「不需要训练就能判定」的部分（指导 §8.2）。

这个文件替代了上一轮那份 A4/MCL 口径的 `checks.py`。原来那版检查的是
`MCL edge_cap==21`、`A4 回放预算四例`、`classmap` 全量转换 —— 那三件在 A3 里
要么不适用（MCL 关闭），要么已被 `pipeline`/`identity` 取代。

每行都对应指导里一条可静态判定的要求，并注明条款号。不能静态判定的显式列成
`TODO(needs_training)`，不假装通过。

> 代码检查通过只能说明机制和记录满足要求，**不能提前保证分数**
> （指导 §8.2 末段：单元测试通过、配置开关齐全或任务已经启动，都不代表模型训练
> 完成或分数提升）。
"""
from __future__ import annotations

import json
import shutil
import tempfile
from pathlib import Path

from . import config, identity, pipeline, runner, sources, stage as stage_lib

ROW_PASS = "PASS"
ROW_FAIL = "FAIL"
ROW_WARN = "WARN"
ROW_TODO = "TODO"


def _row(name: str, status: str, detail: str, note: str = "") -> dict:
    return {"check": name, "status": status, "detail": detail, "note": note}


def run_all() -> dict:
    cfg = config.default()
    order = list(config.ORDER)
    rows: list[dict] = []

    # ── §2 顺序身份（逐项，不是只查槽位）───────────────────────────
    identity_errors = stage_lib.verify_order_identity(order)
    rows.append(_row(
        "§2 顺序身份：逐项等于固定 26 类",
        ROW_PASS if not identity_errors else ROW_FAIL,
        "逐项一致" if not identity_errors else "；".join(identity_errors[:3]),
    ))

    # 反例：交换两个类之后，槽位校验还应该通过，但身份校验必须失败
    swapped = list(order)
    left, right = swapped.index("Bitter Gourd"), swapped.index("GL")
    swapped[left], swapped[right] = swapped[right], swapped[left]
    slots_ok = not stage_lib.verify_stage_table(swapped)
    order_rejected = bool(stage_lib.verify_order_identity(swapped))
    rows.append(_row(
        "§3 反例：交换 Bitter Gourd↔GL 后槽位仍合法，但身份校验必须拒绝",
        ROW_PASS if (slots_ok and order_rejected) else ROW_FAIL,
        f"槽位校验通过={slots_ok}；身份校验拒绝={order_rejected}"
        + ("" if order_rejected else "（说明只查槽位不够）"),
    ))

    # ── §2.2 阶段表结构 ──────────────────────────────────────────
    plans = stage_lib.stage_table(order)
    structure = stage_lib.verify_stage_table(order)
    rows.append(_row(
        "§2.2 阶段表：26 阶段，s00-s18 为 19 槽，s19 起逐阶段 +1",
        ROW_PASS if not structure else ROW_FAIL,
        "；".join(structure) if structure
        else (f"{len(plans)} 阶段；前缀 19 槽；末阶段 head_nc={plans[-1].head_nc}")
        if plans else "无阶段",
    ))
    fit_only = identity.fit_only_names(order)
    s19 = plans[19] if len(plans) > 19 else None
    rows.append(_row(
        "§4.1 蚕豆 fit_only：s19 起已见 20 类但独立验证只有 19 类",
        ROW_PASS if (s19 and len(s19.seen_names) == 20 and len(s19.val_names) == 19
                     and s19.fit_names == tuple(fit_only)) else ROW_FAIL,
        f"fit_only={list(fit_only)}"
        + (f"；s19 seen={len(s19.seen_names)} val={len(s19.val_names)}" if s19 else ""),
    ))

    # ── §4.1 按历史身份恢复原划分 ────────────────────────────────
    try:
        loaded = identity.load_identity(order)
        checked = identity.verify_identity(loaded["rows"], order,
                                          required_totals=identity.EXPECTED_TOTALS)
        summary = checked["summary"]
        rows.append(_row(
            "§4.1 按历史清单恢复原划分（不用 D26 的重划）",
            ROW_PASS if not checked["problems"] else ROW_FAIL,
            f"train={summary['totals']['train']} val={summary['totals']['val']} "
            f"test={summary['totals']['test']}；{summary['classes']} 个类"
            + ("" if not checked["problems"] else "；" + "；".join(checked["problems"][:3])),
            f"剔除 {len(loaded['excluded'])} 张 val 字节重复（hb19 的 within_val_byte_duplicates）",
        ))
        conventions = loaded["label_conventions"]
        diff = [item for item in conventions.values()
                if not item["declared_matches_observed"]]
        rows.append(_row(
            "§3.2 标签编号差异记录（历史首列被改写过）",
            ROW_PASS,
            f"{len(conventions)} 个 (清单, 类别) 组，其中 {len(diff)} 组声明与实际首列不一致",
            "；".join(f"{item['origin']}::{item['source_domain']}"
                      f" {item['declared_class_id']}→{item['observed_tokens']}"
                      for item in diff[:4]),
        ))
    except Exception as error:  # noqa: BLE001
        rows.append(_row("§4.1 按历史清单恢复原划分", ROW_FAIL,
                         f"{type(error).__name__}: {error}"))

    # ── §5.2 预算公式（指导给的几个真实例子）────────────────────
    cases = [
        ("Bottle Gourd", 155, 1, 78),
        ("Watermelon", 12, 22, 70),
        ("Grape_Portuguese", 20, 25, 70),
        ("Bitter Gourd", 172, 0, 0),      # s00 无旧类
    ]
    results = []
    failed = []
    for name, new_count, old_count, expected in cases:
        try:
            budget = pipeline.check_budget(name, new_count, old_count)
            actual = budget["replay_total"]
        except Exception as error:  # noqa: BLE001
            actual = f"{type(error).__name__}"
        results.append(f"{name}:{new_count}新/{old_count}旧→{actual}(期望{expected})")
        if actual != expected:
            failed.append(name)
    rows.append(_row(
        "§5.2 回放预算 B_old = max(round(0.5×N_new), 70, K_old)",
        ROW_PASS if not failed else ROW_FAIL,
        "；".join(results),
    ))

    # ── §6.3 A3 完全关闭 MCL ────────────────────────────────────
    try:
        action = _fake_a3_action()
        problems = pipeline.verify_window(action, expect_mcl=False)
        rows.append(_row(
            "§6.3 A3 关闭 MCL：困难图 0、挖掘 0、不套 21 张上限",
            ROW_PASS if not problems else ROW_FAIL,
            "；".join(problems) if problems
            else (f"replay_total={action['replay_total']} "
                  f"edge_realized={action['edge_realized']} "
                  f"mining_calls={action['mining_calls']}"),
        ))
    except Exception as error:  # noqa: BLE001
        rows.append(_row("§6.3 A3 关闭 MCL", ROW_FAIL, f"{type(error).__name__}: {error}"))

    # ── §4.2 扩头不能整文件导入 inc29 ───────────────────────────
    stage_source = Path(stage_lib.__file__).read_text(encoding="utf-8")
    inc29_common = sources.INC29 / "common.py"
    common_text = inc29_common.read_text(encoding="utf-8-sig") if inc29_common.is_file() else ""
    rows.append(_row(
        "§4.2 扩头用纯权重复制，不 import inc29/training.py（否则 H_CLASSES 26→29）",
        ROW_PASS if ('sources.load("inc29_training"' not in stage_source
                     and "PREFIX" in common_text) else ROW_FAIL,
        "stage.py 无 inc29 导入；inc29/common.py 的 NAMES 含 PREFIX+FOLDERS（29 项）"
        if "PREFIX" in common_text else "未找到 inc29/common.py 的 PREFIX 定义",
    ))

    # ── §4.2 设备标记转换 ──────────────────────────────────────
    rows.append(_row(
        "§4.2 结构 CNN 设备标记：Ultralytics \"0\" → PyTorch \"cuda:0\"",
        ROW_PASS if pipeline.torch_device("0") == "cuda:0" else ROW_FAIL,
        f'torch_device("0")={pipeline.torch_device("0")}',
    ))

    # ── §7.1 评价薄入口的三件必须事 ──────────────────────────────
    entry = Path(pipeline.__file__).parent / "eval_entry.py"
    entry_text = entry.read_text(encoding="utf-8") if entry.is_file() else ""
    checks = {
        "import 前设 H_CLASSES": (
            entry_text.find('os.environ["H_CLASSES"]') != -1
            and entry_text.find('os.environ["H_CLASSES"]') < entry_text.find("import h_final_eval")),
        "安装 semantic_route": "semantic_route.install(evaluation, head_names)" in entry_text,
        "seen-classes 走 list": "--seen-classes" in entry_text,
        "锁面板 resolve_seen_classes":
            "evaluation.resolve_seen_classes = resolve_seen_classes" in entry_text,
    }
    rows.append(_row(
        "§7.1 评价薄入口：H_CLASSES 先设、semantic_route 后装、面板显式锁定",
        ROW_PASS if all(checks.values()) else ROW_FAIL,
        "；".join(f"{key}={value}" for key, value in checks.items()),
        "子进程内安装才生效（semantic_route monkey-patch evaluation.final_crop）",
    ))

    # ── §9 固定依赖 SHA ────────────────────────────────────────
    weights = sources.verify_weights()
    bad_weights = [row["name"] for row in weights if not row["match"]]
    rows.append(_row(
        "§9 两个权重 SHA256 与指导一致",
        ROW_PASS if not bad_weights else ROW_FAIL,
        "；".join(f"{row['name']}={row['actual'][:16]}…" for row in weights)
        if not bad_weights else f"不一致：{bad_weights}",
    ))
    frozen = sources.frozen_config_path()
    if frozen:
        expected = "1d69ea1763e7a38ee514bf1f3a7ebe652b6da183de69407313b9c5cf8de5d7ca"
        actual = stage_lib.sha256_file(frozen)
        rows.append(_row(
            "§9 F3d 冻结配方 SHA256",
            ROW_PASS if actual == expected else ROW_FAIL,
            f"{actual[:16]}…（{frozen.name}）",
            "原 common.RUN/selection/select_v1/ 缺失，用历史评价产物里的同内容副本",
        ))
    else:
        rows.append(_row("§9 F3d 冻结配方", ROW_FAIL, "找不到 frozen_config.json"))

    # ── §9 §10 引用的原源码齐备 + 可导入 ────────────────────────
    inventory = sources.inventory()
    missing = [row.name for row in inventory if not row.exists]
    rows.append(_row(
        "§10 引用的原源码齐备",
        ROW_PASS if not missing else ROW_FAIL,
        f"{len(inventory) - len(missing)}/{len(inventory)} 存在"
        + (f"；缺 {missing}" if missing else ""),
    ))
    import_status = []
    for key in ("replay_policy", "mcl", "h_unified_selection", "h_final_features",
                "h_final_train", "h_final_eval", "materialization", "controllers",
                "semantic_route"):
        try:
            sources.load(key, f"a3check_{key}")
            import_status.append(f"OK {key}")
        except Exception as error:  # noqa: BLE001
            import_status.append(f"FAIL {key}: {type(error).__name__}")
    failed_imports = [item for item in import_status if item.startswith("FAIL")]
    rows.append(_row(
        "§10 原模块可导入（含 instance_region_kd 遮蔽修复）",
        ROW_PASS if not failed_imports else ROW_FAIL,
        "；".join(import_status),
        "" if failed_imports
        else "h_final_train 内部会 sys.path.insert(0, CIL)，必须预注册 compat 版",
    ))

    # ── 补改意见 §3.1 评价模式由实际布尔值决定 ──────────────────
    runner_file = Path(stage_lib.__file__).parent / "runner.py"
    runner_src = runner_file.read_text(encoding="utf-8")
    mode_ok = ('seen_names=self.val_names, mode="f3d"' not in runner_src
               and "mode=self.review_mode" in runner_src)
    rows.append(_row(
        "补改 §3.1 评价模式由实际模块布尔值决定（s00/SeedSAM 关 → native）",
        ROW_PASS if mode_ok else ROW_FAIL,
        "已用 review_mode 分支" if mode_ok else "仍有硬写 mode=\"f3d\"",
        "原生分支不做 MobileSAM 与 ROI 前向，不能只换日志名称",
    ))
    entry_src = (Path(stage_lib.__file__).parent / "eval_entry.py").read_text(encoding="utf-8")
    config_ok = ("evaluation.CONFIG = config" in entry_src
                 and "1d69ea1763e7a38ee514bf1f3a7ebe652b6da183de69407313b9c5cf8de5d7ca"
                 in entry_src)
    rows.append(_row(
        "补改 §3.1 原生分支：子进程内把 evaluation.CONFIG 指向核验副本",
        ROW_PASS if config_ok else ROW_FAIL,
        "已设 CONFIG 并校验配方 SHA" if config_ok
        else "未设 CONFIG（会报 budget evaluation uses the frozen F3d recipe only）",
    ))

    # ── 补改意见 §3.2 反馈记录与独立复算 ────────────────────────
    fb_ok = ('"feedback_scores": feedback_scores' in runner_src
             and 'result.get("feedback_scores")' in runner_src)
    rows.append(_row(
        "补改 §3.2 run_stage 返回实际 e10/e20/e30 反馈记录",
        ROW_PASS if fb_ok else ROW_FAIL,
        "已返回并持久化" if fb_ok else "缺 feedback_scores，验收会读成 0 次",
    ))
    recheck_ok = ("pipeline.run_final_eval(" in
                  runner_src.split("def reload_and_recheck")[1][:900]
                  if "def reload_and_recheck" in runner_src else False)
    rows.append(_row(
        "补改 §3.2 reload_and_recheck 另起进程重新评价（不是只重开文件）",
        ROW_PASS if recheck_ok else ROW_FAIL,
        "已调用 run_final_eval" if recheck_ok else "仍只核对类表/SHA",
    ))

    # ── 补改意见 §4.1 父参考与 FixedBalance ─────────────────────
    parent_ok = ("action = balance.action(parent_metrics)" in runner_src
                 and callable(getattr(runner, "_parent_metrics", None)))
    rows.append(_row(
        "补改 §4.1 初始动作用父模型指标（不是从 e10 才开始参考）",
        ROW_PASS if parent_ok else ROW_FAIL,
        "已用 parent_metrics，未测量类标 null" if parent_ok else "仍用无参数 action()",
    ))
    pipe_src = Path(pipeline.__file__).read_text(encoding="utf-8")
    fixed_ok = "training.FixedBalance(" in pipe_src
    rows.append(_row(
        "补改 §4.1 Balance 关闭走原 FixedBalance（λ 不会从 0 回到 30）",
        ROW_PASS if fixed_ok else ROW_FAIL,
        "已用 FixedBalance" if fixed_ok else "仍用 WholeBalance(λ=0)",
    ))

    # ── 补改意见 §4.2 蚕豆接控制器 + validate 覆写 ─────────────────
    faba_ok = ("def _faba_fit" in runner_src
               and "faba_training_fit.jsonl" in runner_src
               and "_controller_metrics" in runner_src)
    rows.append(_row(
        "补改 §4.2 蚕豆拟合接控制器并单独落盘（不进独立验证、不选 best）",
        ROW_PASS if faba_ok else ROW_FAIL,
        "已接并落盘 faba_training_fit.jsonl" if faba_ok else "只建面板未接反馈",
    ))
    validate_ok = ("wanted = [self.head_names.index(name) for name in self.val_names"
                   in runner_src)
    rows.append(_row(
        "补改 §4.2 覆写 validate()，不继承『所有已见类都要有验证真值』断言",
        ROW_PASS if validate_ok else ROW_FAIL,
        "已按 val_names 计算" if validate_ok
        else "会抛 seen validation class missing（s19 起蚕豆无独立 GT）",
    ))

    # ── 补改意见 §5 arm 判定与 λ0 ───────────────────────────────
    a3 = runner.classify_arm(order=order, use_selector=True, use_balance=True,
                             use_seedsam=True, use_mcl=False, allow_custom_order=False,
                             identity_problems=[], lambda0=runner.STRICT_A3_LAMBDA0)
    a1 = runner.classify_arm(order=order, use_selector=True, use_balance=False,
                             use_seedsam=False, use_mcl=False, allow_custom_order=False,
                             identity_problems=[], lambda0=runner.STRICT_A3_LAMBDA0)
    arm_ok = a3["arm"] == "A3_F3D" and a1["arm"] != "A3_F3D"
    rows.append(_row(
        "补改 §5 arm 按实际模块判定（A1/A2/仅 SeedSAM 不会被错标 A3_F3D）",
        ROW_PASS if arm_ok else ROW_FAIL,
        f"全开→{a3['arm']}；Balance 关→{a1['arm']}",
    ))

    # ── 补改意见 §5 标签 SHA 台账 ───────────────────────────────
    # dry_run=True 不写盘，但 build_dataset 仍然需要一个路径参数，所以给一个临时
    # 目录；用完必须删掉，否则每跑一次 check 就在 TEMP 下留一个空壳。
    probe_dir = Path(tempfile.mkdtemp(prefix="a3chk-"))
    try:
        built = pipeline.build_dataset(probe_dir, order, dry_run=True)
        audit = built["label_sha_audit"]
        sha_ok = audit["unexplained"] == 0
        rows.append(_row(
            "补改 §5 逐文件标签 SHA 台账（实际字节 SHA，可解释的变换全部记账）",
            ROW_PASS if sha_ok else ROW_FAIL,
            f"核对 {audit['checked']} 份，与清单不一致 {audit['mismatched']} 份，"
            f"无法解释 {audit['unexplained']} 份",
            "补改意见记的 198 份差异应全部能由「恢复原类 ID + 换行」复现",
        ))
        fingerprint = built.get("content_fingerprint") or {}
        rows.append(_row(
            "补改 §5 输入内容指纹（不是只有计数）",
            ROW_PASS if fingerprint.get("sha256") else ROW_FAIL,
            f"{str(fingerprint.get('sha256'))[:24]}… / {fingerprint.get('entries')} 条",
            "「同数量但成员变了」只有内容指纹才查得出",
        ))
    except Exception as error:  # noqa: BLE001
        rows.append(_row("补改 §5 逐文件标签 SHA 台账", ROW_FAIL,
                         f"{type(error).__name__}: {error}"))
    finally:
        shutil.rmtree(probe_dir, ignore_errors=True)

    # ── 只能训练时验的项，显式列出 ──────────────────────────────
    for name, need in (
        ("§8.2 s00 首类真训 30 轮 + 原生反馈", "需要真实训练"),
        ("§8.2 扩头 s18→s19 / s24→s25 六张量旧行逐项一致", "需要相邻两阶段权重"),
        ("§8.2 父链：教师用未扩头父 SHA", "需要完整阶段产物"),
        ("§8.2 三窗口 e10/e20/e30 与步数 Σceil((N_new+B_old)/16)", "需要 epochs.json"),
        ("§8.2 严格 best（0.95 后遇 0.80 仍保留）与 fixed_e30", "需要评价记录"),
        ("§8.2 教师参数/缓冲区整阶段未变", "需要 teacher 快照比对"),
        ("§8.2 独立重载 best 与 e30 按原面板复算", "需要 checkpoint 与 GPU"),
        ("§7.2 两支评价逐图分母一致（image_ledger）", "需要完整输出评价产物"),
        ("§7.1 HG(17) 走 SAM-only、Cucumber(3) 走保守 F3d", "需要真实 F3d 评价"),
        ("§4.2 蚕豆 21 次拟合评价（s19-s25 各 3 次）", "需要真实训练"),
        ("§8.2 GPU smoke：2 worker、≥2 优化步、旧类 batch 的 IRPD", "需要 GPU 授权"),
    ):
        rows.append(_row(name, ROW_TODO, need, "needs_training"))

    return _finish(rows)


def _fake_a3_action() -> dict:
    """用伪造 rankings 构造一个 A3 动作，验证 §6.3 的门控与 §5.2 的预算。"""
    import os

    order = list(config.ORDER)
    previous = os.environ.get("H_CLASSES", "")
    os.environ["H_CLASSES"] = ",".join(order)
    try:
        rankings = {}
        for position in range(1):     # 一个旧类，够算出 78 的预算
            name = order[position]
            rankings[name] = [{
                "source_id": f"{name}_{index:03d}.jpg",
                "image": f"/fake/{name}/{index:03d}.jpg",
                "label": f"/fake/{name}/{index:03d}.txt",
                "image_sha256": "0" * 64, "label_sha256": "0" * 64,
                "rank": index, "selection_lane": "b7_cnn_poincare",
            } for index in range(120)]
        balance = pipeline.make_balance("Bottle Gourd", 155, rankings, {},
                                       order=order, use_mcl=False)
        return balance.action()
    finally:
        if previous:
            os.environ["H_CLASSES"] = previous
        else:
            os.environ.pop("H_CLASSES", None)


def _finish(rows: list[dict]) -> dict:
    summary = {ROW_PASS: 0, ROW_FAIL: 0, ROW_WARN: 0, ROW_TODO: 0}
    for row in rows:
        summary[row["status"]] = summary.get(row["status"], 0) + 1
    return {
        "rows": rows,
        "summary": summary,
        "note": "代码检查通过只说明机制与记录满足要求，不能提前保证分数（§8.2）",
    }


def render(result: dict) -> str:
    marks = {ROW_PASS: "✅", ROW_FAIL: "❌", ROW_WARN: "⚠️ ", ROW_TODO: "○ "}
    lines = [
        "=" * 96,
        "A3_F3D 自检（只验不需要训练就能判定的部分）",
        "=" * 96,
    ]
    for row in result["rows"]:
        lines.append(f"{marks[row['status']]} {row['check']}")
        lines.append(f"     {row['detail'][:220]}")
        if row.get("note") and row["note"] != "needs_training":
            lines.append(f"     注：{row['note'][:200]}")
    lines.append("")
    summary = result["summary"]
    lines.append(f"PASS {summary[ROW_PASS]}  FAIL {summary[ROW_FAIL]}  "
                 f"WARN {summary[ROW_WARN]}  TODO(需训练) {summary[ROW_TODO]}")
    lines.append(result["note"])
    return "\n".join(lines)


def dump(result: dict, path: Path) -> None:
    Path(path).write_text(json.dumps(result, ensure_ascii=False, indent=2),
                          encoding="utf-8", newline="\n")
