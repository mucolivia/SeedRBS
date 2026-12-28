"""冻结配置（指导 §9.2）。

不是命令行参数集合，而是**实现前先冻结的约定**。指导原文：
「以下YAML是拟定实现的配置约定，不是当前程序已经支持的命令行或可直接运行的任务。」
本模块把它变成可校验的 Python 结构，并补上 §9.2 末尾要求的
「其余固定阈值、源码SHA、MobileSAM 和 COCO 权重SHA及输入清单SHA」。

与 run11 的差异逐项标注，方便审计。
"""
from __future__ import annotations

from dataclasses import dataclass, field

from seed_tools.algorithms.seedsam_config import A4
from . import sources

# ── 固定训练顺序（指导 §2.1）────────────────────────────────────────
# 前 15 类必须逐类训练；不能联合成 15 类基座；不能先训 FQ/HL/HG/GL。
ORDER: tuple[str, ...] = (
    "Bitter Gourd", "Bottle Gourd", "Corn", "Cucumber", "Hyacinth Bean",
    "Malabar Spinach", "Okra", "Papaya", "Pea", "Pumpkin",
    "Ribbed Gourd", "Snake Gourd", "Sponge Gourd", "String Bean", "Wax Gourd",
    "FQ", "HL", "HG", "GL",
    "Faba Bean", "Sunflower", "Soybean", "Watermelon", "Peanut",
    "Rice_MetriFuse", "Grape_Portuguese",
)

TOTAL_NC = 26
PREFIX19 = 19            # s00..s18 都是 19 槽
FEEDBACK_EPOCHS = (10, 20, 30)

# ── 旧占位类 → 新版类别（指导 §2.3）──────────────────────────────────
ALIAS_MERGE = {
    "Package1_Corn": "Corn",
    "Package1_Cowpea": "String Bean",
    "Package2_1": "Bitter Gourd",
    "Package2_2": "Pumpkin",
    "Package2_4": "Pea",
    "Package2_3": "Sunflower",
    "Package2_5": "Soybean",
    "Package2_8": "Watermelon",
    "Package2_hs": "Peanut",
}


@dataclass(frozen=True)
class HeadPolicy:
    """输出头策略（指导 §2.2）。

    原前 19 类由 `campaign.py::initialize()` 从 COCO 建立 19 个输出槽，随后逐类训练；
    原代码**没有**在每个前缀阶段做 1→2→3 扩头。所以：
      · s00..s18 的 head_nc 恒为 19
      · s19 起每阶段 +1
    不能因为 total_nc=26 就把所有阶段都写成 26 类头。
    """
    prefix19: int = PREFIX19

    def head_nc(self, stage_index: int) -> int:
        return self.prefix19 if stage_index < self.prefix19 else stage_index + 1

    def head_names(self, stage_index: int) -> tuple[str, ...]:
        return ORDER[: self.head_nc(stage_index)]

    def seen_names(self, stage_index: int) -> tuple[str, ...]:
        return ORDER[: stage_index + 1]

    def old_names(self, stage_index: int) -> tuple[str, ...]:
        return ORDER[:stage_index]

    def old_class_ids(self, stage_index: int) -> tuple[int, ...]:
        return tuple(range(stage_index))


@dataclass(frozen=True)
class ReplayBudget:
    """回放预算（指导 §5.2）。

    指导原文的公式：
        base_total = max(K_old, int(round(0.5 * N_new)))
        B_old = max(base_total, 70, K_old)

    run11 用的是 `3 × 旧类数`（固定 3 张/类），与本节完全不同。
    """
    initial_ratio: float = 0.5
    minimum_ratio: float = 0.5
    maximum_ratio: float = 0.5
    minimum_images: int = 70
    coverage_rotation: bool = False

    def base_total(self, new_count: int, old_class_count: int) -> int:
        # int(round(...)) 保留原 Python 取整语义（银行家舍入）
        return max(old_class_count, int(round(self.initial_ratio * new_count)))


@dataclass(frozen=True)
class BalanceConfig:
    initial_lambda: float = 30.0
    # λ 规则（指导 §5.3）
    raise_drop: float = 0.015     # 旧类 AP95 较前次下降 > 1.5pp
    raise_new_map: float = 0.6    # 且新类 mAP > 0.6
    raise_factor: float = 2.0
    lambda_floor: float = 30.0
    lambda_ceiling: float = 100.0
    lower_new_map: float = 0.5    # 新类 mAP < 0.5
    lower_worst_drop: float = 0.005
    zero_below: float = 3.0
    hg_boost: float = 1.2         # 当前阶段 HG、旧类为 HL 时评分 ×1.2


@dataclass(frozen=True)
class MCLConfig:
    """MCL v3.1（指导 §6）。"""
    implementation: str = "mcl_v31_dynamic_edges_guard_recovery_boundary_v1"
    edge_cap: int = 21           # 全局硬上限，不是 round(0.3*B_old)
    refresh_epochs: tuple[int, ...] = (10, 20)
    boundary_band: tuple[float, float] = (0.5, 0.75)
    collapse_floor: float = 0.50
    collapse_drop: float = 0.20
    recover_level: float = 0.70
    recovery_windows: int = 1
    mining_imgsz: int = 640
    mining_conf: float = 0.25    # 注意：与 SeedSAM 基础推理的 0.01 不是同一个参数
    mining_batch: int = 8
    entry_margin: float = 0.15   # 图像均分 ≥0.15 进困难候选


@dataclass(frozen=True)
class SeedSAMConfig:
    """SeedSAM 主实验的整图、局部推理与边界修正参数。"""
    base_imgsz: int = A4.base_imgsz
    conf_low: float = 0.01
    conf_final: float = 0.25
    nms_iou: float = 0.7
    max_det: int = 300
    retina_masks: bool = True
    augment: bool = False
    roi_imgsz: int = 384
    roi_margin: float = 0.40
    field_shares: tuple[float, float] = (0.5, 0.5)
    sam_imgsz: int = 1024
    association_iou: float = 0.5
    region_margin_px: int = A4.region_margin_px
    sam_fallback_iou: float = A4.sam_fallback_iou
    band_px: int = A4.band_px
    t_keep: float = A4.t_keep
    t_add: float = A4.t_add
    soft_threshold: float = A4.soft_threshold
    gf_radius: int = 4
    gf_eps: float = 0.0001
    max_modify_ratio: float = A4.max_modify_ratio
    adaptive_band: bool = False
    q_gate: bool = False
    sam_gate: bool = False


@dataclass(frozen=True)
class TrainConfig:
    """主模型固定参数（指导 §4.3）。

    这些是**原 30 版实际训练设置**，不是 run11 入口的默认值。
    run11 的差异：patience=15（应 999）、close_mosaic=0（应 5）、
    cache=False（应 ram）、workers=0（应 2）。
    """
    model: str = "YOLO11n-seg"
    seed: int = 202608281
    epochs: int = 30
    patience: int = 999          # 禁用早停；run11 是 15
    batch: int = 16
    nbs: int = 16
    imgsz: int = 640
    freeze: int = 10
    optimizer: str = "SGD"
    lr0: float = 0.003
    lrf: float = 0.05
    cos_lr: bool = False
    momentum: float = 0.937
    weight_decay: float = 0.0005
    warmup_epochs: float = 0
    amp: bool = False
    workers: int = 2             # run11 是 0
    cache: str = "ram"           # run11 是 False
    deterministic: bool = True
    multi_scale: bool = False
    overlap_mask: bool = True
    mask_ratio: int = 4
    box: float = 7.5
    cls: float = 0.5
    dfl: float = 1.5
    # 数据增强
    mosaic: float = 1.0
    close_mosaic: int = 5        # run11 是 0
    fliplr: float = 0.5
    flipud: float = 0.0
    translate: float = 0.1
    scale: float = 0.5
    degrees: float = 0.0
    shear: float = 0.0
    perspective: float = 0.0
    mixup: float = 0.0
    copy_paste: float = 0.0
    cutmix: float = 0.0
    hsv_h: float = 0.015
    hsv_s: float = 0.7
    hsv_v: float = 0.4


@dataclass(frozen=True)
class CNConfig:
    """结构 CNN（指导 §5.1）。

    CNN 允许按原内部验证提前结束（patience=8），不能把主模型的
    「30 轮无早停」套到 CNN 上。
    """
    input_size: int = 96
    embed_dim: int = 16
    optimizer: str = "Adam"
    lr: float = 0.001
    weight_decay: float = 0.0001
    batch: int = 32
    max_epochs: int = 20
    patience: int = 8


@dataclass(frozen=True)
class ModuleSwitches:
    selector: bool = True
    balance: bool = True
    irpd: bool = True
    seed_sam: bool = True
    mcl: bool = True

    def dependency_error(self) -> str:
        """模块依赖（指导 §5.4 末段）。"""
        if self.balance and not self.selector:
            return "Balance 依赖选图回放：selector 必须开启"
        if self.mcl and not (self.selector and self.balance and self.seed_sam):
            return "MCL 依赖选图回放 + Balance + SeedSAM 全部开启"
        if self.irpd and not self.balance:
            return "IRPD 跟随 Balance：balance 关闭时 λ 必须为 0、教师前向必须为 0"
        return ""


@dataclass(frozen=True)
class ReproConfig:
    total_nc: int = TOTAL_NC
    order: tuple[str, ...] = ORDER
    head_policy: HeadPolicy = field(default_factory=HeadPolicy)
    train: TrainConfig = field(default_factory=TrainConfig)
    cnn: CNConfig = field(default_factory=CNConfig)
    replay: ReplayBudget = field(default_factory=ReplayBudget)
    balance: BalanceConfig = field(default_factory=BalanceConfig)
    mcl: MCLConfig = field(default_factory=MCLConfig)
    seedsam: SeedSAMConfig = field(default_factory=SeedSAMConfig)
    modules: ModuleSwitches = field(default_factory=ModuleSwitches)
    next_stage_parent: str = "best_final"
    feedback_epochs: tuple[int, ...] = FEEDBACK_EPOCHS

    # ── 校验（指导 §9.2 末段）──────────────────────────────────────
    def validate(self) -> list[str]:
        problems = []
        if len(self.order) != self.total_nc:
            problems.append(f"order 长度 {len(self.order)} ≠ total_nc {self.total_nc}")
        if len(set(self.order)) != len(self.order):
            duplicated = [n for n in set(self.order) if self.order.count(n) > 1]
            problems.append(f"order 有重复类别：{duplicated}")
        # 前 19 类顺序必须与指导 §2.1 表一致
        expected_prefix = (
            "Bitter Gourd", "Bottle Gourd", "Corn", "Cucumber", "Hyacinth Bean",
            "Malabar Spinach", "Okra", "Papaya", "Pea", "Pumpkin",
            "Ribbed Gourd", "Snake Gourd", "Sponge Gourd", "String Bean", "Wax Gourd",
            "FQ", "HL", "HG", "GL",
        )
        if self.order[:19] != expected_prefix:
            for index, (got, want) in enumerate(zip(self.order[:19], expected_prefix)):
                if got != want:
                    problems.append(f"order[{index}] = {got}，应为 {want}")
                    break
        dependency = self.modules.dependency_error()
        if dependency:
            problems.append(dependency)
        return problems

    def stage_table(self) -> list[dict]:
        """按 §2.1 生成 26 阶段的 head/seen/old 视图。"""
        rows = []
        for index, name in enumerate(self.order):
            rows.append({
                "stage": f"s{index:02d}",
                "index": index,
                "class": name,
                "train_id": index,
                "head_nc": self.head_policy.head_nc(index),
                "head_names": list(self.head_policy.head_names(index)),
                "seen_names": list(self.head_policy.seen_names(index)),
                "old_names": list(self.head_policy.old_names(index)),
                "old_class_ids": list(self.head_policy.old_class_ids(index)),
            })
        return rows


def default() -> ReproConfig:
    return ReproConfig()


def provenance() -> dict:
    """源码与权重的 SHA 台账（指导 §9.2 末段要求登记）。"""
    return {
        "sources": [
            {"name": row.name, "path": str(row.path), "exists": row.exists, "sha256": row.sha256}
            for row in sources.inventory()
        ],
        "weights": sources.verify_weights(),
        "seedsam_configs": sources.seedsam_provenance(),
        "frozen_config": str(sources.frozen_config_path() or ""),
        "dataset": str(sources.D26),
    }
