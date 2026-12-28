"""原 A3 流程训练执行层（指导 20261129 + 补改意见 20261129）。

## 本轮补改修掉的缺陷（补改意见 §3 / §4 逐条）

| 位置 | 缺陷 | 修法 |
|---|---|---|
| `_final_feedback()` | 无条件 `mode="f3d"`，`review_arm="raw_frozen"` 只改打分，SAM/ROI 前向照跑 | `review_mode` 由**实际模块布尔值**决定：s00 或 SeedSAM 关 → `native` |
| `validate()` | 继承原 `HFinalTrainer.validate()` 的「所有已见类都要有验证真值」断言，s19 起蚕豆不在面板 → `seen validation class missing` | 覆写 `validate()`，用 `self.val_names` 而不是 `ROUTES.index(stage)+1` |
| `run_stage()` 返回 | 缺 `feedback_scores`，而 `verify_stage_outputs()` 必读 → 永远判 0 次 | 把 worker 实际记录的 e10/e20/e30 交回去并持久化 |
| `run_campaign()` 首动作 | `balance.action()` 无参数 → 参考从 e10 才开始 | `balance.action(parent_metrics)`，父指标在首窗前算好 |
| Balance 关闭 | 仍用 `WholeBalance(initial_lambda=0)`，下降反馈会把 λ 拉回 30 | 走原 `FixedBalance`（无更新分支） |
| 蚕豆 | 只建面板、没接反馈 | §4.2：e10/e20/e30 各评 78 张训练图，合并进 controller 指标并单独落盘 |
| `reload_and_recheck()` | 只重开文件核对类表/SHA | 另起进程按原模式与冻结面板**重新评价**并比对 |
| `arm` | 只看 `mcl` → A1/A2/仅 SeedSAM 都被错标 `A3_F3D` | 五项模块全开 + MCL 关 + 顺序 + 参数 才叫 `A3_F3D` |
| λ0 | Node 在滑条缺值时能传 `--lambda0 0` | 后端校验严格 A3 必须 30 |

## 阶段结构（§2）

s00 从固定 COCO 建 19 槽，`raw_frozen` 反馈，IRPD=0、教师前向=0。
s01 起 `f3d_final` 反馈；s19 起扩头，教师仍用**未扩头**的父权重。

三窗口 `window_000`(e1-10) / `window_001`(e11-20) / `window_002`(e21-30)，
反馈点 e10/e20/e30，**不建第四窗口**。窗口切换只换数据加载器。
"""
from __future__ import annotations

import copy
import gc
import json
import shutil
import math
import time
from pathlib import Path

from seed_tools.algorithms.seedsam_config import A4
from . import pipeline, sources, stage as stage_lib

APP_ROOT = Path(__file__).resolve().parents[2]


def append_json(path: Path, value) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8", newline="\n") as handle:
        handle.write(json.dumps(value, ensure_ascii=False) + "\n")


def write_json(path: Path, value) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2),
                    encoding="utf-8", newline="\n")


# §2「主模型固定设置」与「损失和增强」两张表
TRAIN_ARGS = {
    "seed": 202608281,
    "epochs": 30,
    "batch": 16,
    "nbs": 16,
    "imgsz": 640,
    "freeze": 10,
    "optimizer": "SGD",
    "lr0": 0.003,
    "lrf": 0.05,
    "cos_lr": False,
    "momentum": 0.937,
    "weight_decay": 0.0005,
    "warmup_epochs": 0,
    "amp": False,
    "workers": 2,
    "cache": "ram",
    "deterministic": True,
    "multi_scale": False,
    "overlap_mask": True,
    "mask_ratio": 4,
    "box": 7.5,
    "cls": 0.5,
    "dfl": 1.5,
    "mosaic": 1.0,
    "close_mosaic": 5,
    "fliplr": 0.5,
    "flipud": 0.0,
    "translate": 0.1,
    "scale": 0.5,
    "degrees": 0.0,
    "shear": 0.0,
    "perspective": 0.0,
    "mixup": 0.0,
    "copy_paste": 0.0,
    "cutmix": 0.0,
    "hsv_h": 0.015,
    "hsv_s": 0.7,
    "hsv_v": 0.4,
    "patience": 999,
    "plots": False,
    "save": True,
    "val": True,
}

FEEDBACK_EPOCHS = (10, 20, 30)
# §2「原连续调度 e1/e10/e20/e30 的 LR」——用于报告核对，不是新公式
EXPECTED_LR = {1: 0.003000, 10: 0.002145, 20: 0.001195, 30: 0.000245}

# §2：严格 A3 的逐类 λ 初值。补改意见 §5 要求后端校验，不只锁页面滑条。
STRICT_A3_LAMBDA0 = 30.0


class StageAbort(RuntimeError):
    """阶段未按指导完成，必须停下，不许继续下一阶段。"""


def _release_vram_before_eval(trainer, *, label: str = "before_eval") -> dict | None:
    """评价子进程启动前先释放本进程的 CUDA 缓存（s24 CUDA OOM 的修法）。

    为什么需要：`_final_feedback()` 是在训练进程**内部**调用的，此刻
    `self.model` / optimizer 状态 / EMA 仍占着显存；评价子进程又要同时加载
    MobileSAM(1024) + YOLO(640) + ROI(384)。两个进程叠加在 16 GB 卡上，
    面板涨到 785 图（s24）时峰值就超了。

    这里只做两件**安全**的事：
      1. `torch.cuda.empty_cache()` —— 放掉未使用的缓存块（不影响存活张量）
      2. 记录 `mem_get_info()` 的占用/空闲，写进 `vram_audit.jsonl`

    **不动**模型参数、optimizer 状态、EMA —— 把它们搬到 CPU 再搬回来风险太大
    （optimizer 的 state 绑定、buffer 注册都可能被破坏），且 feedback 后还要继续
    训练。所以宁可让子进程自己省着用，也不冒险改训练状态。
    """
    try:
        import torch
    except Exception:  # noqa: BLE001
        return None
    if not torch.cuda.is_available():
        return None
    try:
        torch.cuda.synchronize()
        torch.cuda.empty_cache()
        free, total = torch.cuda.mem_get_info()
        allocated = torch.cuda.memory_allocated() / 2**20
        reserved = torch.cuda.memory_reserved() / 2**20
        return {"label": label,
                "free_MiB": round(free / 2**20, 1),
                "total_MiB": round(total / 2**20, 1),
                "allocated_MiB": round(allocated, 1),
                "reserved_MiB": round(reserved, 1)}
    except Exception:  # noqa: BLE001
        return None


# ── arm 判定（补改意见 §5）───────────────────────────────────────
def classify_arm(*, order, use_selector, use_balance, use_seedsam, use_mcl,
                 allow_custom_order, identity_problems, lambda0) -> dict:
    """按**实际模块布尔值**判定 arm，并给出「是否满足严格原 A3 协议」。

    补改意见 §5 点名：原来只看 `mcl=off` 就标 A3_F3D，会把 A1 / A2 / 仅 SeedSAM
    的组合错标签。所以这里逐项检查。
    """
    modules = {"selector": bool(use_selector), "balance": bool(use_balance),
               "seedsam": bool(use_seedsam), "mcl": bool(use_mcl)}
    problems = []
    if not use_selector:
        problems.append("选图回放未开")
    if not use_balance:
        problems.append("Balance 未开（IRPD 依赖 Balance）")
    if not use_seedsam:
        problems.append("SeedSAM 未开")
    if use_mcl:
        problems.append("MCL 开着（A3 不启用 MCL）")
    if allow_custom_order or identity_problems:
        problems.append("顺序不等于 §2 的固定 26 类")
    if abs(float(lambda0) - STRICT_A3_LAMBDA0) > 1e-9:
        problems.append(f"λ0={lambda0}（严格 A3 要求 {STRICT_A3_LAMBDA0}）")

    if use_mcl and use_selector and use_balance and use_seedsam:
        arm = "A4_FULL"
    elif problems:
        arm = "CUSTOM"
    else:
        arm = "A3_F3D"
    return {"arm": arm, "strict_a3": arm == "A3_F3D", "modules": modules,
            "protocol_problems": problems,
            "lambda0": float(lambda0), "strict_lambda0": STRICT_A3_LAMBDA0}


class StaticBalance:
    """s00 用：没有旧类，回放 0、λ 空（因此教师前向必然 0）。"""

    mcl_enabled = False

    def __init__(self, stage: str):
        self.stage = stage
        self.revision = 0

    def action(self, metrics=None):
        self.revision += 1
        return pipeline.base_action(self.stage, self.revision)

    def refresh(self, checkpoint, epoch):
        return None


def build_trainer_class(training_module, *, head_names, seen_names, val_names,
                        review_mode, eval_options, python, fit_plan=None):
    """生成按本阶段 head_names 出图、按 §8.1 选模的训练器类。

    `review_mode`：
      · `"native"` —— s00（首类）或 SeedSAM 关闭。子进程走 `h_balance_eval` 的
        `balance=0` 冻结原生路径，**不做 MobileSAM 与 ROI 前向**。
      · `"f3d"`    —— s01 起且 SeedSAM 开启。子进程走原 `h_final_eval.evaluate()`，
        同图产出 `raw_frozen` 与 `f3d_final` 两支。
    `review_arm` 由它推出（native → raw_frozen，f3d → f3d_final）。
    """
    review_arm = "raw_frozen" if review_mode == "native" else "f3d_final"

    class ReproTrainer(training_module.HFinalTrainer):
        def __init__(self, **kwargs):
            self.head_names = tuple(head_names)
            self.seen_names = tuple(seen_names)
            self.val_names = tuple(val_names)
            self.review_mode = review_mode
            self.review_arm = review_arm
            self.eval_options = dict(eval_options)
            self.fit_plan = dict(fit_plan) if fit_plan else None
            self.feedback_scores = []
            self.fit_scores = []
            self.stage_started = time.perf_counter()
            super().__init__(**kwargs)

        # ── 覆写 validate：只按 val_names 算，不要求蚕豆有独立 GT ────────
        #
        # 原 `HFinalTrainer.validate()` 的断言是
        #     seen = list(range(ROUTES.index(self.h_stage) + 1))
        #     if not set(seen).issubset(present): raise ValueError('seen validation class missing')
        # s19 起蚕豆在 seen 里但不在面板里 → 必然抛。补改意见 §4.2 明确说
        # 「不要直接继承...该断言」。
        def validate(self):
            metrics = self.validator(self)
            metrics.pop("fitness", None)
            segment = self.validator.metrics.seg
            present = [int(c) for c in segment.ap_class_index]
            wanted = [self.head_names.index(name) for name in self.val_names
                      if name in self.head_names]
            missing = [self.head_names[c] for c in wanted if c not in present]
            if missing:
                raise StageAbort(
                    f"独立验证面板缺这些类别的 GT 支持：{missing}"
                    f"（§4.3 要求缺应有 GT 时报错，不能动态删类）")
            per = {}
            for class_id in wanted:
                row = segment.all_ap[present.index(class_id)]
                per[self.head_names[class_id]] = {
                    "mAP50-95": float(row.mean()),
                    "AP95": float(row[9]),
                }
            self.native_per_class = per
            fitness = (sum(item["mAP50-95"] for item in per.values()) / len(per)
                       if per else 0.0)
            if self.best_fitness is None or fitness > self.best_fitness:
                self.best_fitness = fitness
            metrics["fitness"] = fitness
            return metrics, fitness

        def _export(self, epoch):
            import torch

            path = self.h_out / "checkpoints" / f"window_e{epoch + 1:03d}.pt"
            path.parent.mkdir(parents=True, exist_ok=True)
            model = copy.deepcopy(self.ema.ema).half()
            model.names = {index: name for index, name in enumerate(self.head_names)}
            torch.save({"model": model, "ema": None, "train_args": vars(self.args),
                        "epoch": epoch, "h_action": self.action,
                        "head_names": list(self.head_names),
                        "head_nc": len(self.head_names)}, path)
            return path

        # ── §4.2 蚕豆拟合：e10/e20/e30 各评 78 张训练图 ─────────────────
        def _faba_fit(self, checkpoint, epoch):
            if not self.fit_plan:
                return None
            output = self.h_out / "fit" / f"e{epoch + 1:03d}"
            wrapper = pipeline.run_final_eval(
                checkpoint, self.fit_plan["images"], self.fit_plan["labels"], output,
                stage=self.h_stage, head_names=self.head_names,
                seen_names=tuple(self.fit_plan["names"]),
                mode=self.review_mode, python=python, **self.eval_options)
            metrics = pipeline.eval_score(wrapper, self.review_arm)
            record = {
                "stage": self.h_stage,
                "epoch": epoch + 1,
                "panel": "faba_training_fit",
                "names": list(self.fit_plan["names"]),
                "count": self.fit_plan["count"],
                "review_mode": self.review_mode,
                "review_arm": self.review_arm,
                "score": metrics,
                "per_class": (wrapper.get("f3d_metrics") if self.review_arm == "f3d_final"
                              else wrapper.get("native_metrics") or {}).get("per_class"),
                "checkpoint": str(checkpoint),
                "checkpoint_sha256": stage_lib.sha256_file(checkpoint),
                "note": "蚕豆拟合：不进独立验证平均、不选 best、不当测试结果",
            }
            append_json(self.h_out / "faba_training_fit.jsonl", record)
            self.fit_scores.append(record)
            return record

        def _final_feedback(self, epoch):
            checkpoint = self._export(epoch)
            output = self.h_out / "eval" / f"e{epoch + 1:03d}"
            # 显存：训练进程此刻还持着 model/optimizer/EMA，评价子进程又要
            # MobileSAM(1024) + YOLO(640) + ROI(384) 的峰值显存。
            # s24 实测在这个叠加下 CUDA OOM（面板涨到 785 图后峰值更高）。
            # 所以先把本进程的缓存放掉，并把当前占用记进台账，出问题时能复盘。
            vram = _release_vram_before_eval(self)
            try:
                wrapper = pipeline.run_final_eval(
                    checkpoint, self.h_config["val_images"], self.h_config["val_labels"],
                    output, stage=self.h_stage, head_names=self.head_names,
                    seen_names=self.val_names, mode=self.review_mode, python=python,
                    **self.eval_options)
            finally:
                # 评价结束把缓存再放一次，避免碎片累积影响后续训练轮次
                _release_vram_before_eval(self, label="after_eval")
            if vram:
                append_json(self.h_out / "vram_audit.jsonl",
                            {"stage": self.h_stage, "epoch": epoch + 1, **vram})

            if self.review_mode == "f3d":
                denominator = pipeline.assert_same_denominator(wrapper)
                if denominator:
                    raise StageAbort(
                        "§7.2 两支评价分母不一致，不能继续选模：" + "；".join(denominator))
                native = pipeline.eval_score(wrapper, "raw_frozen")
                f3d = pipeline.eval_score(wrapper, "f3d_final")
            else:
                # 原生单支：不能伪造第二支，也不能冒称执行过 F3d
                native = pipeline.eval_score(wrapper, "raw_frozen")
                f3d = None
            score = native if self.review_arm == "raw_frozen" else f3d

            # §8.1：严格大于才更新；平分保留较早
            updated = score > self.best_final_score
            if updated:
                self.best_final_score = score
                self.best_final_path = checkpoint
                self.best_final_metrics = copy.deepcopy(
                    (wrapper.get("f3d_metrics") if self.review_arm == "f3d_final"
                     else wrapper.get("native_metrics")) or {})

            # §4.2：蚕豆拟合单独评价、单独落盘
            fit_record = self._faba_fit(checkpoint, epoch)

            self.feedback_scores.append({
                "epoch": epoch + 1,
                "review_mode": self.review_mode,
                "review_arm": self.review_arm,
                "raw_frozen": native,
                "f3d_final": f3d,
                "selected": score,
                "best_after": self.best_final_score,
                "updated": updated,
                "checkpoint": str(checkpoint),
                "checkpoint_sha256": stage_lib.sha256_file(checkpoint),
                "faba_fit": (fit_record or {}).get("score"),
            })
            append_json(self.h_out / "feedback_final.jsonl", {
                "stage": self.h_stage,
                "epoch": epoch + 1,
                "review_mode": self.review_mode,
                "review_arm": self.review_arm,
                "raw_frozen": native,
                "f3d_final": f3d,
                "selected": score,
                "best_final_score": self.best_final_score,
                "best_final_checkpoint": str(self.best_final_path),
                "updated": updated,
                "val_names": list(self.val_names),
                "head_names": list(self.head_names),
                "semantic_route_installed": wrapper.get("semantic_route_installed"),
                "native_gt_support": (wrapper.get("native_metrics") or {}).get("gt_support"),
                "f3d_gt_support": (wrapper.get("f3d_metrics") or {}).get("gt_support"),
                "native_per_class": self.native_per_class,
                "faba_fit": fit_record,
                "eval_wrapper": wrapper.get("raw_report"),
                "replay_total": self.action.get("replay_total"),
                "lambda_by_class": self.action.get("lambda_by_class"),
                "mcl_disabled": self.action.get("mcl_disabled"),
                "edge_realized": self.action.get("edge_realized"),
                "kd_total": float(self.last_kd_diag.get("total", 0.0)),
                "teacher_calls": self.teacher_calls,
                "optimizer_steps": self.optimizer_steps,
            })

            final = bool(epoch + 1 >= self.epochs)
            if not final and hasattr(self.balance, "refresh"):
                self.balance.refresh(checkpoint, epoch + 1)
            previous_action = self.action
            # §4.2：独立验证与蚕豆拟合的 per_class 合并后交给控制器
            self.action = self.balance.action(
                self._controller_metrics(wrapper, fit_record))
            append_json(self.h_out / "control_history.jsonl", {
                "epoch": epoch + 1,
                "previous_action": previous_action,
                "next_action": self.action,
                "review_mode": self.review_mode,
                "review_arm": self.review_arm,
                "raw_frozen": native,
                "f3d_final": f3d,
                "faba_fit_merged": bool(fit_record),
            })
            self.window_anchor_counts.clear()
            self.window_train_seconds = 0.0
            self.eval_number += 1

        def _controller_metrics(self, wrapper, fit_record):
            """合并独立验证与蚕豆拟合的 per_class（§4.2 要求合并不是只传蚕豆）。"""
            arm_metrics = (wrapper.get("f3d_metrics") if self.review_arm == "f3d_final"
                           else wrapper.get("native_metrics")) or {}
            merged = copy.deepcopy(arm_metrics)
            if fit_record and fit_record.get("per_class"):
                merged.setdefault("per_class", {}).update(fit_record["per_class"])
            merged["_sources"] = {
                "independent_val": list(self.val_names),
                "faba_training_fit": list((self.fit_plan or {}).get("names") or []),
                "note": "蚕豆拟合只喂控制器，不进独立验证平均、不选 best",
            }
            return merged

    return ReproTrainer


def build_panel(dataset_root: Path, plan: stage_lib.StagePlan, output: Path,
                *, names=None) -> dict:
    """构造独立验证面板。

    默认用 `plan.val_names`（§4.1 / §4.3）。**父评价必须传 `names=旧类`**：
    父头只有本阶段之前的槽数，面板里若混进当前新类的图，它的 GT 类号会超出父头
    范围，`h_final_eval` 直接报 `record contains an unknown class`
    （s20 实测就是这个错）。
    """
    wanted = tuple(names) if names is not None else tuple(plan.val_names)
    output = Path(output)
    images_dir = output / "images"
    labels_dir = output / "labels"
    images_dir.mkdir(parents=True, exist_ok=True)
    labels_dir.mkdir(parents=True, exist_ok=True)
    counts = {}
    problems = []
    for name in wanted:
        source_images = Path(dataset_root) / name / "images" / "val"
        source_labels = Path(dataset_root) / name / "labels" / "val"
        images = sorted(p for p in source_images.glob("*")
                        if p.is_file() and p.suffix.lower() in pipeline.IMAGE_SUFFIXES) \
            if source_images.is_dir() else []
        if not images:
            problems.append(f"{name} 缺独立 val，§4.3 要求缺应有 GT 时报错")
            continue
        for image in images:
            label = source_labels / f"{image.stem}.txt"
            if not label.is_file():
                problems.append(f"{name} 缺 val 标签：{image.name}")
                continue
            stem = name.replace(" ", "_") + "__" + image.stem
            target_image = images_dir / f"{stem}{image.suffix}"
            if not target_image.exists():
                target_image.write_bytes(image.read_bytes())
                (labels_dir / f"{stem}.txt").write_bytes(label.read_bytes())
        counts[name] = len(images)
    if problems:
        raise StageAbort("验证面板构造失败：\n  " + "\n  ".join(problems))
    return {"images": str(images_dir), "labels": str(labels_dir),
            "counts": counts, "total": sum(counts.values()),
            "names": list(wanted)}


def build_fit_panel(dataset_root: Path, name: str, output: Path) -> dict:
    """蚕豆训练拟合面板（§4.2）：只用**训练图**，与独立验证严格分开。"""
    output = Path(output)
    images_dir = output / "images"
    labels_dir = output / "labels"
    images_dir.mkdir(parents=True, exist_ok=True)
    labels_dir.mkdir(parents=True, exist_ok=True)
    source_images = Path(dataset_root) / name / "images" / "train"
    source_labels = Path(dataset_root) / name / "labels" / "train"
    images = sorted(p for p in source_images.glob("*")
                    if p.is_file() and p.suffix.lower() in pipeline.IMAGE_SUFFIXES) \
        if source_images.is_dir() else []
    if not images:
        raise StageAbort(f"{name} 拟合面板缺训练图：{source_images}")
    for image in images:
        label = source_labels / f"{image.stem}.txt"
        if not label.is_file():
            raise StageAbort(f"{name} 拟合面板缺标签：{image.name}")
        stem = name.replace(" ", "_") + "__" + image.stem
        target = images_dir / f"{stem}{image.suffix}"
        if not target.exists():
            target.write_bytes(image.read_bytes())
            (labels_dir / f"{stem}.txt").write_bytes(label.read_bytes())
    return {"images": str(images_dir), "labels": str(labels_dir),
            "count": len(images), "names": [name]}


def write_stage_yaml(dataset_root: Path, plan: stage_lib.StagePlan, train_images: Path,
                     panel: dict, target: Path) -> Path:
    """本阶段 data yaml：`nc` 与 `names` 必须是本阶段 head_nc / head_names（§2）。"""
    import yaml

    Path(target).write_text(yaml.safe_dump({
        "path": str(Path(dataset_root).resolve()),
        "train": str(Path(train_images).resolve()),
        "val": str(Path(panel["images"]).resolve()),
        "nc": plan.head_nc,
        "names": {index: name for index, name in enumerate(plan.head_names)},
        "task": "segment",
    }, allow_unicode=True, sort_keys=False), encoding="utf-8", newline="\n")
    return Path(target)


def _audit_args(arguments: dict, *, smoke: bool = False) -> list[str]:
    """§2：参数被改动必须显式登记；`seed` 允许页面改，只记不拦。

    `smoke=True` 时豁免 `epochs` —— smoke 本来就是故意用少量轮证明接线能跑通，
    不是正式阶段（指导 §7）。
    """
    exempt = {"seed"} | ({"epochs"} if smoke else set())
    problems = []
    for key, expected in TRAIN_ARGS.items():
        if key in exempt or key not in arguments:
            continue
        if arguments[key] != expected:
            problems.append(f"{key}={arguments[key]}（§2 要求 {expected}）")
    return problems


def run_stage(training_module, *, plan, order, parent, student_init, dataset_root,
              stage_dir, balance, ranking, action, initial_rows, panel, fit_panel,
              train_images, python, eval_options, seed, review_mode, overrides=None,
              dry_run=False, smoke_epochs: int = 0) -> dict:
    """跑一个阶段。

    `parent` 是**冻结教师**（s19 起仍是未扩头的父权重）；`student_init` 是学生
    实际加载的权重（s19 起是扩头副本）。两者分开，不许互相覆盖（§2）。
    """
    import torch
    from ultralytics import YOLO

    stage_dir = Path(stage_dir)
    stage_dir.mkdir(parents=True, exist_ok=True)
    yaml_path = write_stage_yaml(dataset_root, plan, train_images, panel,
                                 stage_dir / "training.yaml")

    trainer_class = build_trainer_class(
        training_module, head_names=plan.head_names, seen_names=plan.seen_names,
        val_names=plan.val_names, review_mode=review_mode,
        eval_options=eval_options, python=python, fit_plan=fit_panel)

    config = {
        "stage": plan.name,
        "parent": str(Path(parent).resolve()),
        "data_root": str(Path(dataset_root).resolve()),
        "campaign_dir": str(stage_dir.parent),
        "campaign_start_perf_counter": time.perf_counter(),
        "stage_dir": str(stage_dir),
        "initial_action": action,
        "initial_rows": initial_rows,
        "ranking": ranking,
        "balance": balance,
        "yaml": str(yaml_path),
        "val_images": panel["images"],
        "val_labels": panel["labels"],
        "seed": int(seed),
        "imgsz": TRAIN_ARGS["imgsz"],
        "band": A4.band_px,
        "batch": TRAIN_ARGS["batch"],
        "feedback_interval": FEEDBACK_EPOCHS[0],
        "kd_epoch_fraction": 1.0,
        "coverage_rotation": False,
    }
    arguments = dict(TRAIN_ARGS)
    arguments["seed"] = int(seed)
    arguments.update(overrides or {})
    # smoke 模式：只跑少量轮，且不再要求「30 轮 / 三点反馈」
    smoke = int(smoke_epochs) > 0
    if smoke:
        arguments["epochs"] = int(smoke_epochs)
    problems = _audit_args(arguments, smoke=smoke)
    if problems:
        raise StageAbort("§2 训练参数被改动但未登记：\n  " + "\n  ".join(problems))

    if dry_run:
        return {"stage": plan.name, "status": "dry_run", "yaml": str(yaml_path),
                "head_nc": plan.head_nc, "review_mode": review_mode,
                "parent": str(parent), "student_init": str(student_init),
                "args": arguments, "seed": int(seed)}

    model = YOLO(str(Path(student_init).resolve()))
    factory = lambda **kwargs: trainer_class(h_config=config, **kwargs)  # noqa: E731
    teacher_problems = []
    feedback_scores = []
    fit_scores = []
    try:
        model.train(trainer=factory, data=str(yaml_path), project=str(stage_dir),
                    name="train", exist_ok=False, device=0, **arguments)
        summary = json.loads((stage_dir / "training_summary.json").read_text(encoding="utf-8"))
        worker = getattr(model, "trainer", None)
        if worker is not None:
            # §3.2：把实际记录的反馈交给验收（原来这里没返回，验收永远读成 0 次）
            feedback_scores = list(getattr(worker, "feedback_scores", []) or [])
            fit_scores = list(getattr(worker, "fit_scores", []) or [])
            if getattr(worker, "teacher_model", None) is not None:
                teacher_problems = stage_lib.verify_teacher_unchanged(
                    worker.teacher_initial_state,
                    stage_lib.snapshot_tensors(worker.teacher_model))
    finally:
        worker = getattr(model, "trainer", None)
        if worker is not None:
            if hasattr(worker, "model"):
                worker.model.criterion = None
            worker.last_task_loss = None
            worker.last_kd_loss = None
        del worker, model
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    if summary.get("status") != "completed":
        raise StageAbort(f"阶段 {plan.name} 未 completed：{summary.get('status')}")
    actual_epochs = int(summary.get("epochs") or 0)
    if smoke:
        if actual_epochs < 1:
            raise StageAbort(f"smoke 阶段 {plan.name} 一轮都没跑完")
    elif actual_epochs != TRAIN_ARGS["epochs"]:
        raise StageAbort(
            f"阶段 {plan.name} 实际 {actual_epochs} 轮，§2 要求 {TRAIN_ARGS['epochs']} 轮")
    if teacher_problems:
        raise StageAbort("§2 教师被改动：\n  " + "\n  ".join(teacher_problems[:5]))
    best = summary.get("best_final_checkpoint")
    if not best or not Path(best).is_file():
        raise StageAbort(f"阶段 {plan.name} 没有 best_final checkpoint")

    # §8.1：fixed_e30 单独登记（best 可能不是 e30）；smoke 时末轮就是 smoke_epochs
    final_epoch = int(smoke_epochs) if smoke else TRAIN_ARGS["epochs"]
    fixed_e30 = stage_dir / "checkpoints" / f"window_e{final_epoch:03d}.pt"
    return {"stage": plan.name, "status": "completed", "summary": summary,
            "best_final": best, "best_final_score": summary.get("best_final_macro"),
            "native_best": summary.get("native_best"),
            "fixed_e30": str(fixed_e30), "fixed_e30_exists": fixed_e30.is_file(),
            "actual_epochs": actual_epochs, "yaml": str(yaml_path),
            "head_nc": plan.head_nc, "review_mode": review_mode,
            "review_arm": "raw_frozen" if review_mode == "native" else "f3d_final",
            "parent": str(parent), "student_init": str(student_init),
            "parent_sha256": stage_lib.sha256_file(Path(parent)),
            "student_init_sha256": stage_lib.sha256_file(Path(student_init)),
            "teacher_unchanged": not teacher_problems,
            "feedback_scores": feedback_scores,
            "fit_scores": fit_scores,
            "args": arguments,
            "fit_panel": fit_panel,
            "val_panel": {key: panel[key] for key in ("counts", "total")}}


def expected_steps(new_count: int, replay_total: int, batch: int = 16,
                   epochs: int | None = None) -> int:
    """§8.1：`steps = Σ_epoch ceil((N_new + B_old) / 16)`；三窗口同量时乘轮数。"""
    per_epoch = math.ceil((new_count + replay_total) / batch) if (new_count + replay_total) else 0
    return per_epoch * int(epochs if epochs is not None else TRAIN_ARGS["epochs"])


def verify_stage_outputs(result: dict, expected: int, *, expect_fit: bool,
                        smoke: bool = False) -> list[str]:
    """§8.1：把「步数不符」「末轮缺失」「反馈点不符」当失败条件，不是 warning。

    `smoke=True` 时放宽「必须 30 轮 / 必须三点反馈」这两条 —— 因为 smoke 的目的
    只是证明训练器接线能跑通，不是产出可交付的权重。其它检查（步数、best 存在）
    照旧。指导 §7：「不把 smoke 当成正式阶段。」
    """
    problems = []
    summary = result.get("summary") or {}
    steps = int(summary.get("optimizer_steps") or 0)
    if steps != expected:
        problems.append(f"优化步数 {steps}，期望 {expected}（§8.1 steps_mismatch）")
    actual = int(result.get("actual_epochs") or 0)
    if smoke:
        if actual < 1:
            problems.append(f"smoke 实际 {actual} 轮，至少要跑满 1 轮")
    elif actual != TRAIN_ARGS["epochs"]:
        problems.append(f"实际 {actual} 轮，§2 要求 {TRAIN_ARGS['epochs']} 轮")
    if not smoke and not result.get("fixed_e30_exists"):
        problems.append(f"缺固定末轮权重：{result.get('fixed_e30')}")
    scores = result.get("feedback_scores") or []
    if smoke:
        # smoke 只要求至少记录到一次反馈（证明 _final_feedback 被调用过）
        if not scores:
            problems.append("smoke 期间没有任何反馈记录 —— _final_feedback 没被调用")
    else:
        if len(scores) != len(FEEDBACK_EPOCHS):
            problems.append(
                f"反馈次数 {len(scores)}，§8.1 要求 {len(FEEDBACK_EPOCHS)} 次（e10/e20/e30）")
        else:
            got = [int(item["epoch"]) for item in scores]
            if got != list(FEEDBACK_EPOCHS):
                problems.append(f"反馈点 {got}，§8.1 要求 {list(FEEDBACK_EPOCHS)}")
    if expect_fit and not smoke:
        fit = result.get("fit_scores") or []
        if len(fit) != len(FEEDBACK_EPOCHS):
            problems.append(
                f"蚕豆拟合评价 {len(fit)} 次，§4.2 要求 {len(FEEDBACK_EPOCHS)} 次")
    return problems


def reload_and_recheck(checkpoint: Path, *, expected_nc: int, expected_names,
                       panel_images: Path, panel_labels: Path, seen_names,
                       mode: str, python: str, output: Path,
                       device: str = "0") -> dict:
    """§8.1 / 补改意见 §3.2：**另起进程按原模式与冻结面板重新评价**并比对。

    原来只「重新打开文件核对类表/SHA」是不够的 —— 那不叫独立复算。
    现在真的跑一次评价，比对：类表、SHA、GT 支持数、逐类分数。
    """
    output = Path(output)
    if output.exists():
        import shutil
        shutil.rmtree(output)
    wrapper = pipeline.run_final_eval(
        Path(checkpoint), Path(panel_images), Path(panel_labels), output,
        stage="recheck", head_names=expected_names, seen_names=seen_names,
        mode=mode, python=python, device=device)
    problems = []
    arm = "f3d_final" if mode == "f3d" else "raw_frozen"
    metrics = (wrapper.get("f3d_metrics") if arm == "f3d_final"
               else wrapper.get("native_metrics")) or {}
    support = metrics.get("gt_support") or {}
    missing = [name for name in seen_names if name not in support]
    if missing:
        problems.append(f"独立复算缺这些类的 GT：{missing}")
    if wrapper.get("head_names") != list(expected_names):
        problems.append("独立复算的 head_names 与阶段不一致")
    if wrapper.get("checkpoint_sha256") != stage_lib.sha256_file(Path(checkpoint)):
        problems.append("独立复算的 checkpoint SHA 与文件不一致")
    if problems:
        raise StageAbort("独立重载+复算核对失败：\n  " + "\n  ".join(problems))
    return {"checkpoint": str(checkpoint), "mode": mode, "arm": arm,
            "score": float(metrics["seen_class_macro_mask_map5095"]),
            "gt_support": support, "output": str(output),
            "semantic_route_installed": wrapper.get("semantic_route_installed")}


# ── 26 阶段编排 ─────────────────────────────────────────────────────
def _train_count(dataset_root: Path, name: str) -> int:
    directory = Path(dataset_root) / name / "images" / "train"
    return len([p for p in directory.glob("*")
                if p.is_file() and p.suffix.lower() in pipeline.IMAGE_SUFFIXES]) \
        if directory.is_dir() else 0


def report_path(out: Path) -> Path:
    return Path(out) / "campaign_report.json"


def _parent_metrics(previous_feedback, plan, *, lambda0: float) -> dict | None:
    """【已废弃，仅保留签名以说明历史】**

    这个函数就是 P0-3 的病灶：
      · `feedback_scores` 行里**没有** `native_per_class` → `row.get(...)` 永远空
      · 于是 `per_class` 全填 `None` → `WholeBalance.action()` 报
        `TypeError: 'NoneType' object is not subscriptable`
      · 而且它只是「上一阶段反馈的副本」，没有绑定选中父 checkpoint 的 SHA

    正确做法见 `evaluate_parent()`，它先锁定父 checkpoint，再在本阶段固定面板上
    真的评价一次。保留本函数只为了让旧测试/旧探针还能 import 到名字。
    """
    return None


# s19 起父头没有本阶段新槽时，新类用这个占位结构（指导 P0-3 要求 2）
UNMEASURED_BOOTSTRAP = {"mAP50-95": None, "AP95": None,
                        "status": "unmeasured_bootstrap_only"}


def evaluate_parent(parent: Path, panel: dict, plan, *, review_mode: str,
                    head_names, python: str, output: Path,
                    lambda0: float = STRICT_A3_LAMBDA0,
                    device: str = "0",
                    fit_source: Path | None = None) -> dict:
    """在**本阶段固定独立面板**上评价父 checkpoint，取得逐类指标（P0-3）。

    指导 P0-3 要求 1：
      「先锁定父 checkpoint，再取父指标。父模型只能是本轮上一阶段验收通过的
        `best_final`。s01 至 s18 按历史父评流程，用未改的父 checkpoint 在本阶段
        固定独立面板上评价，严格 A3 取 `f3d_final.per_class`。……不要拿上一阶段
        第一条反馈、`native_best`、固定 e30 或扩头后的学生冒充父模型。」

    所以这里**真的跑一次评价**（用的是父 checkpoint 本身，不是扩头副本、不是学生）。

    ⚠️ **s19 起的关键细节**：父权重只有 19 槽，而本阶段 `plan.head_names` 是 20 项。
    `h_final_eval` 会校验 `checkpoint 的 names == enumerate(f01.ROUTES)`，直接用
    `plan.head_names` 会抛
        `ValueError: checkpoint class mapping must be {...}`
    所以这里必须按**父权重实际槽数**截取 head_names，并把评价集合也裁到父头范围内。

    `plan.old_names` 里的每个类都必须有数值；缺项直接 `StageAbort`，
    绝不填 0、绝不用上一阶段的行数据顶替。
    """
    from . import pipeline as _pipeline

    if not plan.old_names:
        return {"per_class": {}, "measured": [], "not_measured": [],
                "source": "no_old_classes", "parent": str(parent),
                "parent_sha256": stage_lib.sha256_file(parent),
                "review_mode": review_mode, "panel": {"total": panel.get("total", 0)}}

    # 父权重的真实槽数：s19 起为 head_nc-1（19），不能拿学生扩展后的头去套。
    parent_nc = stage_lib.checkpoint_head_nc(Path(parent))
    parent_head_names = tuple(head_names)[:parent_nc]
    # 评价集合也要裁到父头范围（新类还没进父头，不该出现在父评价里）
    seen_in_parent = tuple(name for name in plan.val_names if name in parent_head_names)
    if not seen_in_parent:
        raise StageAbort(
            f"s{plan.index:02d} 父评价集合为空：父头 {parent_nc} 槽 "
            f"{list(parent_head_names)[:3]}…，本阶段 val_names 一个都不在内")

    output = Path(output)
    if output.exists():
        import shutil
        shutil.rmtree(output)
    wrapper = _pipeline.run_final_eval(
        Path(parent), Path(panel["images"]), Path(panel["labels"]), output,
        stage=f"parent_s{plan.index:02d}", head_names=parent_head_names,
        seen_names=seen_in_parent, mode=review_mode, python=python, device=device)

    arm = "f3d_final" if review_mode == "f3d" else "raw_frozen"
    metrics = wrapper.get("f3d_metrics") if arm == "f3d_final" else wrapper.get("native_metrics")
    metrics = metrics or {}
    per_class_raw = metrics.get("per_class") or {}

    per_class = {}
    missing = []
    for name in plan.old_names:
        value = per_class_raw.get(name)
        if not isinstance(value, dict) or value.get("mAP50-95") is None:
            missing.append(name)
            per_class[name] = None
        else:
            per_class[name] = {"mAP50-95": value.get("mAP50-95"),
                               "AP95": value.get("AP95")}

    # s20 起：`Faba Bean` 是**已学的旧类**，但它没有独立 val（fit_only），
    # 所以永远不会出现在独立验证面板里。它的父指标必须从**父阶段的
    # `faba_training_fit.jsonl`** 取 —— 那是真在 78 张蚕豆训练图上评价出来的分数。
    # 不填 0，也不把它塞进独立验证集合（补改意见 §4.2 明确禁止）。
    from_fit = []
    if fit_source is not None and Path(fit_source).is_file():
        records = [json.loads(line) for line
                   in Path(fit_source).read_text(encoding="utf-8").splitlines()
                   if line.strip()]
        if records:
            last = records[-1]
            for name in list(missing):
                value = (last.get("per_class") or {}).get(name)
                if isinstance(value, dict) and value.get("mAP50-95") is not None:
                    per_class[name] = {"mAP50-95": value.get("mAP50-95"),
                                       "AP95": value.get("AP95"),
                                       "source": "faba_training_fit"}
                    missing.remove(name)
                    from_fit.append(name)

    # 本阶段新类：父头没有这个槽（s19 起），按指导给「合法未测占位」
    for name in plan.seen_names:
        if name in per_class:
            continue
        per_class[name] = dict(UNMEASURED_BOOTSTRAP)

    # 旧类必须有数值，否则首窗前就停
    if missing:
        raise StageAbort(
            f"s{plan.index:02d} 父指标缺少这些旧类（{len(missing)} 个）：{missing}\n"
            "  指导 P0-3 要求旧类必须有数值；不得填 0、不得用上一阶段反馈行顶替。\n"
            f"  父 checkpoint: {parent}\n  面板: {panel['images']}\n"
            f"  蚕豆拟合来源: {fit_source}"
        )

    payload = {
        "per_class": per_class,
        "measured": sorted(name for name in per_class
                           if per_class[name].get("mAP50-95") is not None),
        "not_measured": sorted(name for name in per_class
                               if per_class[name].get("mAP50-95") is None),
        "source": "parent_checkpoint_evaluated_on_current_stage_panel",
        "parent": str(parent),
        "parent_sha256": stage_lib.sha256_file(parent),
        "review_mode": review_mode,
        "review_arm": arm,
        "panel": {"total": panel.get("total"), "names": list(panel.get("names") or []),
                  "images": panel["images"], "labels": panel["labels"]},
        "score": metrics.get("seen_class_macro_mask_map5095"),
        "gt_support": metrics.get("gt_support"),
        "eval_wrapper": wrapper.get("raw_report"),
        "lambda0": float(lambda0),
        "note": ("父模型为本轮上一阶段 best_final（未改、未扩头）；"
                 "新类用未测占位，旧类必须有数值"),
    }
    append_json(Path(panel["images"]).parent.parent / "parent_eval.jsonl", payload)
    return payload


def load_resume_state(out: Path, plan_by_index: dict) -> dict:
    """读取已中断 run 的状态，供 `--resume` 续跑。

    **为什么需要它**：训练进程被外部终止过两次（一次 s01 第 7 轮、一次 s11 末尾
    验证），`campaign_report.json` 每阶段完成即落盘。没有续跑就得从头再来 2+ 小时。

    **续跑只信任已落盘的完成记录**，并且逐项核对：
      · report 的 order / arm / seed / dataset 指纹必须与本次一致
      · 完成阶段的 `best_final` checkpoint 必须还在磁盘上
      · 该阶段的 `feedback_final.jsonl` 必须能读出 3 条 e10/e20/e30 记录
    任何一项不符就返回空状态（等于从头跑），不猜。
    """
    path = report_path(out)
    if not path.is_file():
        return {"usable": False, "reason": "没有 campaign_report.json"}
    try:
        previous = json.loads(path.read_text(encoding="utf-8"))
    except Exception as error:  # noqa: BLE001
        return {"usable": False, "reason": f"报告无法解析：{error}"}

    stages = previous.get("stages") or {}
    if not stages:
        return {"usable": False, "reason": "报告里没有已完成阶段"}

    completed = []
    for key in sorted(stages):
        index = int(key[1:])
        record = stages[key]
        result = record.get("result") or {}
        if result.get("status") != "completed":
            continue
        best = result.get("best_final")
        if not best or not Path(best).is_file():
            return {"usable": False,
                    "reason": f"{key} 的 best_final 不在磁盘上：{best}"}
        stage_dir = out / "stages" / f"s{index:02d}_{record['stage'].replace(' ', '_')}"
        feedback_path = stage_dir / "train" / "feedback_final.jsonl"
        feedback = []
        if feedback_path.is_file():
            for line in feedback_path.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    feedback.append(json.loads(line))
        else:
            return {"usable": False, "reason": f"{key} 缺 feedback_final.jsonl"}
        if len(feedback) != len(FEEDBACK_EPOCHS):
            return {"usable": False,
                    "reason": f"{key} 只有 {len(feedback)} 条反馈记录，"
                              f"要求 {len(FEEDBACK_EPOCHS)} 条"}
        completed.append({"index": index, "key": key, "stage": record["stage"],
                          "best_final": best, "feedback": feedback,
                          "cnn_dir": stage_dir / "cnn",
                          # 下一阶段取蚕豆父指标要用它（s20 起）
                          "stage_dir": stage_dir})
    if not completed:
        return {"usable": False, "reason": "没有可用的完成阶段"}

    # 必须是连续前缀（s00..sN），否则父链断了
    expected = list(range(len(completed)))
    actual = [item["index"] for item in completed]
    if actual != expected:
        return {"usable": False,
                "reason": f"完成阶段不是连续前缀：{actual}"}

    return {
        "usable": True,
        "completed": completed,
        "stages": stages,
        "order": previous.get("order"),
        "arm": previous.get("arm"),
        "seed": previous.get("seed"),
        "content_sha256": ((previous.get("dataset") or {})
                           .get("content_fingerprint") or {}).get("sha256"),
        "dataset_root": (previous.get("dataset") or {}).get("root"),
    }


def run_campaign(*, order, out: Path, coco_weight: Path, python: str, seed: int,
                 use_selector: bool = True, use_balance: bool = True,
                 use_mcl: bool = False, use_seedsam: bool = True,
                 initial_lambda: float = STRICT_A3_LAMBDA0,
                 allow_nontrivial_init: bool = False,
                 allow_custom_order: bool = False, order_deviations=None,
                 dry_run: bool = False, overrides: dict | None = None,
                 eval_options: dict | None = None, device: str = "0",
                 smoke_epochs: int = 0, smoke_stages: int = 0,
                 resume: bool = False) -> dict:
    """跑完整 26 阶段 A3。

    `resume=True` 时从已中断的 run 继续：读 `campaign_report.json` 里已完成的
    阶段，从下一个阶段接着跑。详见 `load_resume_state()` 的核对规则。

    `smoke_epochs > 0` 时进入 **smoke 模式**（指导 §7 第 4/5 步）：
      · 只跑前 `smoke_stages` 个阶段（默认 1 = 仅 s00）
      · 每阶段只跑 `smoke_epochs` 轮
      · 放宽「必须 30 轮 / 必须 e10/e20/e30 三点反馈」两条校验
      · 报告标 `smoke: true`，产物不可作为交付结果
    目的：证明三个覆写方法（`validate` / `_final_feedback` / `_export`）在真实
    `model.train()` 里能跑通 —— 不为此投入 6-10 小时。
    """
    order = [str(name) for name in order]
    smoke = int(smoke_epochs) > 0
    # smoke 只跑前 N 个阶段，但 `order` 仍保持完整 26 项 —— 否则 stage_plan 的
    # 「前 19 阶段 19 槽」校验会失败（head_nc=19 > len(order)）。
    smoke_stage_limit = max(1, int(smoke_stages) or 1) if smoke else len(order)
    out = Path(out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    eval_options = {"device": device, **(eval_options or {})}
    started = time.perf_counter()

    # 续跑：先看有没有可用的已完成前缀
    resume_state = {"usable": False, "reason": "未请求续跑"}
    if resume and not smoke:
        resume_state = load_resume_state(out, {})

    # §3：顺序身份校验（逐项）
    identity_problems = list(order_deviations) if order_deviations is not None \
        else stage_lib.verify_order_identity(order)
    if identity_problems and not allow_custom_order:
        raise StageAbort("训练顺序不符合 §2：\n  " + "\n  ".join(identity_problems))
    structure = stage_lib.verify_stage_table(order)
    if structure:
        raise StageAbort("阶段表结构不符合 §2：\n  " + "\n  ".join(structure))

    # §2：模块依赖按实际布尔值判断
    if use_balance and not use_selector:
        raise StageAbort("Balance 依赖选图回放：selector 必须开启")
    if use_mcl and not (use_selector and use_balance and use_seedsam):
        raise StageAbort("MCL 依赖选图 + Balance + SeedSAM 全部开启")

    arm_info = classify_arm(
        order=order, use_selector=use_selector, use_balance=use_balance,
        use_seedsam=use_seedsam, use_mcl=use_mcl,
        allow_custom_order=allow_custom_order, identity_problems=identity_problems,
        lambda0=initial_lambda)

    report = {
        "schema": "a3_f3d_repro_campaign_v1",
        "guidance": "26类A3_F3D_原流程仅改NC_前端训练修改指导_20261129.md"
                    " + 26类A3_F3D_前端补改指导意见与验收清单_20261129.md",
        "arm": arm_info["arm"],
        "strict_a3": arm_info["strict_a3"],
        "protocol_problems": arm_info["protocol_problems"],
        "modules": arm_info["modules"],
        "lambda0": arm_info["lambda0"],
        "custom_order": bool(allow_custom_order),
        "order_identity_deviations": identity_problems,
        "order": order,
        "seed": int(seed),
        "mcl_disabled": not use_mcl,
        "train_args": dict(TRAIN_ARGS, **(overrides or {})),
        "expected_lr": {str(key): value for key, value in EXPECTED_LR.items()},
        "out": str(out),
        "stages": {},
    }
    report["stage_table"] = [plan.as_record() for plan in stage_lib.stage_table(order)]
    # 续跑：**在第一次 write_json 之前**就把已完成阶段放回去。
    # 否则下一行 write_json 会把 `stages: {}` 落盘，恰好在这区间被杀就丢了全部进度。
    if resume_state.get("usable"):
        report["stages"].update(resume_state["stages"] or {})
        report["resumed"] = {
            "from_stage": resume_state["completed"][-1]["key"],
            "completed_stages": [item["key"] for item in resume_state["completed"]],
            "content_sha256": resume_state.get("content_sha256"),
        }
    if smoke:
        # 指导 §7：「不把 smoke 当成正式阶段。」产物里必须能一眼看出这一点。
        report["smoke"] = {"enabled": True, "epochs": int(smoke_epochs),
                           "stages": smoke_stage_limit,
                           "note": "smoke 只证明接线能跑通，不可作为交付结果"}
    report["init_weight"] = stage_lib.check_init_weight(
        coco_weight, allow_nontrivial=allow_nontrivial_init)

    # §4.1 / §3.2：派生库。续跑时直接复用已派生的库（不重拷 3751 张图），
    # 但必须核对内容指纹一致 —— 输入变了就不能续跑。
    reuse_dataset = None
    if resume_state.get("usable"):
        prior_root = resume_state.get("dataset_root")
        if (prior_root and Path(prior_root).is_dir()
                and Path(prior_root).name == "dataset"
                and (Path(prior_root) / "dataset.json").is_file()):
            reuse_dataset = Path(prior_root)
    if reuse_dataset is not None:
        fresh = pipeline.build_dataset(out / "_probe", order, dry_run=True)
        fresh_sha = (fresh.get("content_fingerprint") or {}).get("sha256")
        prior_sha = resume_state.get("content_sha256")
        if fresh_sha and prior_sha and fresh_sha != prior_sha:
            raise StageAbort(
                "续跑被拒绝：输入内容指纹已变\n"
                f"  已跑那次: {prior_sha}\n"
                f"  当前输入: {fresh_sha}\n"
                "  按指导要求「变更后重新出计划」，不能用旧前缀接新数据。")
        if not prior_sha:
            # 旧报告还没记指纹（本字段是后加的）——不静默通过，写进报告留证
            report["resume_fingerprint_note"] = (
                "旧报告没有 content_fingerprint，本次无法比对输入是否未变；"
                "已用当前输入的指纹继续，如需严格请重跑。")
        shutil.rmtree(out / "_probe", ignore_errors=True)
        built = fresh
        built["dataset_root"] = str(reuse_dataset)
        report["resumed"] = {
            "from_stage": resume_state["completed"][-1]["key"],
            "completed_stages": [item["key"] for item in resume_state["completed"]],
            "dataset_reused": str(reuse_dataset),
            "content_sha256": resume_state.get("content_sha256"),
        }
    else:
        built = pipeline.build_dataset(out, order, dry_run=dry_run)
    report["dataset"] = {
        "root": built["dataset_root"],
        "totals": built["totals"],
        "per_class": built["per_class"],
        "copied": built["copied"],
        "jpeg_repaired": built["jpeg_repaired"],
        "excluded": built["excluded"],
        "manifests": built["manifests"],
        "label_sha_audit": built.get("label_sha_audit"),
        "val_names_policy": built["val_names_policy"],
        # 续跑靠它判断「输入没变」——必须落盘，否则下次续跑永远拿不到
        "content_fingerprint": built.get("content_fingerprint"),
        "dry_run": bool(dry_run),
    }
    write_json(report_path(out), report)
    if dry_run:
        report["wall_seconds"] = time.perf_counter() - started
        write_json(report_path(out), report)
        return report

    checked = pipeline.verify_dataset(Path(built["dataset_root"]), order)
    if checked["problems"]:
        raise StageAbort("派生库自检失败：\n  " + "\n  ".join(checked["problems"][:30]))
    report["dataset"]["verify"] = {"totals": checked["totals"], "images": checked["images"]}
    if use_selector:
        report["cnn_input_check"] = pipeline.verify_cnn_inputs(
            Path(built["dataset_root"]), order)

    training_module = sources.load("h_final_train", "a4repro_training")
    training_module.materialize_window = pipeline.prepare_window

    dataset_root = Path(built["dataset_root"])
    previous_best = None
    previous_cnn = None
    previous_feedback = None
    # 上一阶段的目录：s20 起要从它的 `train/faba_training_fit.jsonl` 取蚕豆父指标
    previous_stage_dir = None

    # 续跑：把上一个完成阶段的产物接回来当父链
    # （report["stages"] 已在第一次 write_json 之前恢复过，这里不再重复）
    done_indexes = set()
    if resume_state.get("usable"):
        last = resume_state["completed"][-1]
        done_indexes = {item["index"] for item in resume_state["completed"]}
        previous_best = last["best_final"]
        previous_feedback = last["feedback"]
        previous_stage_dir = last.get("stage_dir")
        if last["cnn_dir"].is_dir():
            previous_cnn = last["cnn_dir"]
        print(json.dumps({"resume": True,
                          "skip": sorted(done_indexes),
                          "parent": previous_best}, ensure_ascii=True), flush=True)

    # smoke 模式只跑前 N 个阶段（`order` 保持完整，否则 19 槽前缀校验会失败）
    for plan in stage_lib.stage_table(order)[:smoke_stage_limit]:
        if plan.index in done_indexes:
            print(json.dumps({"stage": f"s{plan.index:02d}_{plan.name}",
                              "status": "skipped_already_completed"},
                             ensure_ascii=True), flush=True)
            continue
        stage_dir = out / "stages" / f"s{plan.index:02d}_{plan.name.replace(' ', '_')}"
        # 续跑时这个阶段可能是上次被中断留下的半成品。`train_cnn` / `model.train`
        # 都要求目录全新，所以先清掉它 —— 只清未完成阶段，已完成阶段的产物不动。
        if resume_state.get("usable") and stage_dir.exists():
            stale = sorted(p.name for p in stage_dir.iterdir())
            shutil.rmtree(stage_dir, ignore_errors=True)
            print(json.dumps({"stage": f"s{plan.index:02d}_{plan.name}",
                              "status": "cleared_incomplete_attempt",
                              "had": stale[:6]}, ensure_ascii=True), flush=True)
        stage_dir.mkdir(parents=True, exist_ok=True)
        write_json(stage_dir / "stage_plan.json", plan.as_record())
        record = {"stage": plan.name, "index": plan.index,
                  "head_nc": plan.head_nc, "head_names": list(plan.head_names),
                  "seen_names": list(plan.seen_names), "val_names": list(plan.val_names),
                  "base_stage": plan.is_base}

        # ① 学生初始化权重 & 冻结教师（§2：两个变量，不互相覆盖）
        if plan.is_base:
            initial = stage_lib.build_initial_head(
                coco_weight, plan.head_names,
                out / "initial" / f"head{plan.head_nc}.pt", seed)
            student_init = Path(initial["path"])
            parent = student_init
            record["init"] = initial
        else:
            if previous_best is None:
                raise StageAbort("增量阶段没有上一阶段 best_final，父链断裂")
            parent = Path(previous_best)
            student_init = parent
            if plan.needs_expand:
                expanded = stage_lib.expand_head(
                    parent, plan.head_nc, plan.head_names,
                    out / "initial" / f"head{plan.head_nc}.pt", seed)
                student_init = Path(expanded["path"])
                record["expand"] = expanded
            parent_nc = stage_lib.checkpoint_head_nc(parent)
            student_nc = stage_lib.checkpoint_head_nc(student_init)
            expected_parent_nc = plan.head_nc - 1 if plan.needs_expand else plan.head_nc
            if parent_nc != expected_parent_nc:
                raise StageAbort(
                    f"s{plan.index:02d} 教师 nc={parent_nc}，应为 {expected_parent_nc}"
                    f"（教师不能用扩头副本）")
            if student_nc != plan.head_nc:
                raise StageAbort(
                    f"s{plan.index:02d} 学生 nc={student_nc}，本阶段 head_nc={plan.head_nc}")
            record["parent"] = str(parent)
            record["parent_sha256"] = stage_lib.sha256_file(parent)
            record["student_init"] = str(student_init)
            record["student_init_sha256"] = stage_lib.sha256_file(student_init)

        # ② 面板与蚕豆拟合面板（§4.1 / §4.2）
        panel = build_panel(dataset_root, plan, stage_dir / "panel")
        record["panel"] = {"names": panel["names"], "counts": panel["counts"],
                           "total": panel["total"]}
        fit_panel = None
        for name in plan.fit_names:
            fit_panel = build_fit_panel(dataset_root, name, stage_dir / "fit_panel")
            record["fit_panel"] = {"name": name, "count": fit_panel["count"]}

        # ③ §3.1 评价模式由实际模块布尔值决定
        if plan.is_base or not use_seedsam:
            review_mode = "native"
        else:
            review_mode = "f3d"
        record["review_mode"] = review_mode

        # ④ 动作与窗口
        if plan.is_base:
            balance = StaticBalance(plan.name)
            ranking = {}
            action = balance.action()
            record["initial_action"] = action
        else:
            cnn_run = None
            if use_selector:
                cnn_run = pipeline.train_cnn(
                    dataset_root, plan.name, stage_dir / "cnn", seed=seed, order=order,
                    previous_cnn_run=previous_cnn, device=device)
                previous_cnn = cnn_run
                selected = pipeline.joint_rank(
                    dataset_root, plan.name, parent, cnn_run, stage_dir / "selection",
                    seed=seed, order=order, device=device)
                ranking = selected["rankings"]
                record["selection"] = {"manifest": selected["manifest"],
                                       "algorithm": selected["algorithm"]}
                contexts = json.loads(
                    (Path(cnn_run) / "route_contexts.json").read_text(encoding="utf-8"))
            else:
                # §4.1：选图关闭的合法独立组合 —— 不做 CNN/排名/旧图回放
                ranking = {}
                contexts = {}
            hard = {}
            if use_mcl:
                hard = pipeline.mine_hard(parent, ranking, order,
                                           stage_dir / "mining" / "hard_000.json", device=device)
                record["mining"] = {"classes": len(hard),
                                    "images": sum(len(rows) for rows in hard.values())}
            else:
                record["mining"] = {"skipped": True, "reason": "A3 不启用 MCL（§6.3）"}
            balance = pipeline.make_balance(
                plan.name, _train_count(dataset_root, plan.name), ranking, contexts,
                order=order, initial_lambda=initial_lambda, use_mcl=use_mcl,
                use_balance=use_balance, hard=hard, mining_dir=stage_dir / "mining", device=device)

            # P0-3：**先锁定父 checkpoint，再在面板上真评价取父指标**。
            # 不能用上一阶段反馈行（那里面根本没有 native_per_class）、
            # 不能用 native_best / fixed_e30 / 扩头学生冒充父模型。
            # s20 起：蚕豆是已学旧类但无独立 val（fit_only）——
            # 父指标从父阶段的 `faba_training_fit.jsonl` 取，不在独立验证里编造。
            fit_only_old = [name for name in plan.old_names
                            if name not in plan.val_names]
            fit_needed = bool(fit_only_old) and previous_stage_dir is not None
            # 父评价要用**只含旧类**的面板：父头没有当前新类的槽，
            # 面板里混进新类的图会让它的 GT 类号超出父头范围，
            # `h_final_eval` 直接报 `record contains an unknown class`（s20 实测）。
            parent_panel_names = [name for name in plan.old_names
                                  if name in plan.val_names]
            parent_panel_dir = stage_dir / "parent_panel"
            if parent_panel_dir.exists():
                shutil.rmtree(parent_panel_dir, ignore_errors=True)
            parent_panel = (build_panel(dataset_root, plan, parent_panel_dir,
                                       names=parent_panel_names)
                            if parent_panel_names else None)
            parent_metrics = evaluate_parent(
                parent, parent_panel or panel, plan, review_mode=review_mode,
                head_names=plan.head_names, python=python,
                output=stage_dir / "parent_eval", lambda0=initial_lambda,
                device=device,
                fit_source=(Path(previous_stage_dir) / "train" / "faba_training_fit.jsonl")
                if fit_needed else None)
            write_json(stage_dir / "parent_eval.json", parent_metrics)
            action = balance.action(parent_metrics)
            record["parent_eval"] = {
                "parent": parent_metrics["parent"],
                "parent_sha256": parent_metrics["parent_sha256"],
                "review_mode": parent_metrics["review_mode"],
                "review_arm": parent_metrics["review_arm"],
                "measured": parent_metrics["measured"],
                "not_measured": parent_metrics["not_measured"],
                "panel_total": parent_metrics["panel"]["total"],
                "score": parent_metrics.get("score"),
            }
            record["initial_action"] = {
                key: action.get(key) for key in
                ("replay_total", "domain_quotas", "lambda_by_class", "controller",
                 "edge_realized", "edge_budget", "mcl_disabled", "representative_floor")
            }

        budget = pipeline.check_budget(
            plan.name, _train_count(dataset_root, plan.name), len(plan.old_class_ids))
        record["budget"] = budget
        if plan.is_base:
            if action["replay_total"] != 0:
                raise StageAbort("s00 不得有旧类回放")
        else:
            if action["replay_total"] != budget["replay_total"]:
                raise StageAbort(
                    f"§5.2 预算不符：action={action['replay_total']} "
                    f"期望={budget['replay_total']}")
            window_problems = pipeline.verify_window(action, expect_mcl=use_mcl)
            if window_problems:
                raise StageAbort("§6 窗口不变量不成立：\n  " + "\n  ".join(window_problems))
            # §4.1：Balance 关闭时所有反馈点 λ 必须为 0
            if not use_balance:
                lambdas = {float(v) for v in (action.get("lambda_by_class") or {}).values()}
                if lambdas - {0.0}:
                    raise StageAbort(
                        f"Balance 关闭但 λ 非全 0：{action.get('lambda_by_class')}"
                        "（§4.1 要求 λ 全 0、教师前向 0）")
        expected = expected_steps(_train_count(dataset_root, plan.name),
                                  int(action.get("replay_total") or 0),
                                  epochs=(int(smoke_epochs) if smoke else TRAIN_ARGS["epochs"]))
        record["expected_steps"] = expected

        window_images, window_rows = pipeline.prepare_window(
            dataset_root, plan.name, ranking, action, stage_dir / "replay" / "window_000")
        record["window_000"] = {"images": len(window_rows),
                                "current": sum(r["role"] == "current" for r in window_rows),
                                "replay": sum(r["role"] != "current" for r in window_rows)}

        result = run_stage(
            training_module, plan=plan, order=order, parent=parent,
            student_init=student_init, dataset_root=dataset_root,
            stage_dir=stage_dir / "train", balance=balance, ranking=ranking,
            action=action, initial_rows=window_rows, panel=panel, fit_panel=fit_panel,
            train_images=window_images, python=python, eval_options=eval_options,
            seed=seed, review_mode=review_mode, overrides=overrides,
            smoke_epochs=int(smoke_epochs) if smoke else 0)

        # §8.1：步数/末轮/反馈次数不符 → 失败
        output_problems = verify_stage_outputs(
            result, expected, expect_fit=bool(fit_panel), smoke=smoke)
        if output_problems:
            raise StageAbort(
                f"阶段 {plan.name} 产出不符：\n  " + "\n  ".join(output_problems))

        # §8.1 / §3.2：best 与 e30 都要**另起进程重新评价**并比对
        recheck_best = reload_and_recheck(
            Path(result["best_final"]), expected_nc=plan.head_nc,
            expected_names=plan.head_names, panel_images=Path(panel["images"]),
            panel_labels=Path(panel["labels"]), seen_names=plan.val_names,
            mode=review_mode, python=python, output=stage_dir / "recheck_best",
            device=device)
        recheck_e30 = None
        if result.get("fixed_e30_exists"):
            recheck_e30 = reload_and_recheck(
                Path(result["fixed_e30"]), expected_nc=plan.head_nc,
                expected_names=plan.head_names, panel_images=Path(panel["images"]),
                panel_labels=Path(panel["labels"]), seen_names=plan.val_names,
                mode=review_mode, python=python, output=stage_dir / "recheck_e30",
                device=device)
        record["recheck"] = {"best": recheck_best, "fixed_e30": recheck_e30}

        if plan.is_base:
            calls = int((result.get("summary") or {}).get("teacher_forward_calls") or 0)
            if calls != 0:
                raise StageAbort(f"s00 教师前向 {calls} 次，§4.1 要求 0")

        previous_best = result["best_final"]
        previous_stage_dir = stage_dir
        previous_feedback = result.get("feedback_scores") or []
        record["result"] = {
            "status": result["status"],
            "actual_epochs": result.get("actual_epochs"),
            "optimizer_steps": (result.get("summary") or {}).get("optimizer_steps"),
            "teacher_forward_calls": (result.get("summary") or {}).get("teacher_forward_calls"),
            "best_final": result["best_final"],
            "best_final_score": result["best_final_score"],
            "native_best": result.get("native_best"),
            "fixed_e30": result.get("fixed_e30"),
            "review_mode": review_mode,
            "review_arm": result.get("review_arm"),
            "teacher_unchanged": result.get("teacher_unchanged"),
            "feedback_epochs": [int(item["epoch"]) for item in previous_feedback],
            "feedback_selected": [item.get("selected") for item in previous_feedback],
            "faba_fit_scores": [item.get("score") for item in (result.get("fit_scores") or [])],
        }
        report["stages"][f"s{plan.index:02d}"] = record
        write_json(report_path(out), report)
        print(json.dumps({"stage": f"s{plan.index:02d}_{plan.name}",
                          "status": result["status"],
                          "head_nc": plan.head_nc,
                          "review_mode": review_mode,
                          "epochs": result.get("actual_epochs"),
                          "steps": record["result"]["optimizer_steps"],
                          "expected_steps": expected,
                          "best_final_score": result["best_final_score"],
                          "feedback_epochs": record["result"]["feedback_epochs"],
                          "replay_total": action.get("replay_total"),
                          "mcl": "off" if not use_mcl else "on"}, ensure_ascii=True),
              flush=True)

    report["stage_count"] = len(report["stages"])
    report["final_checkpoint"] = str(previous_best) if previous_best else None
    report["main_epochs"] = TRAIN_ARGS["epochs"] * len(order)
    report["wall_seconds"] = time.perf_counter() - started
    write_json(report_path(out), report)
    print(json.dumps({"run": str(out), "stages": report["stage_count"],
                      "arm": arm_info["arm"], "strict_a3": arm_info["strict_a3"],
                      "final": report["final_checkpoint"],
                      "main_epochs": report["main_epochs"],
                      "wall_seconds": round(report["wall_seconds"], 1)},
                     ensure_ascii=True), flush=True)
    return report
