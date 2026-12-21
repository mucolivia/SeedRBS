"""阶段与输出头的权威定义（指导 §2 / §4.1 / §4.2 / §5）。

## 四个量的唯一来源（§2.2）

```python
head_nc       = max(19, i + 1)
head_names    = order[:head_nc]
seen_names    = order[:i + 1]
old_class_ids = tuple(range(i))
```

`stage_plan()` 是唯一产出它们的地方。训练器、结构 CNN、联合选图、IRPD、MCL 和
评价器都只准读这里，不能各自按目录字母序推算。

## §4.1：s00 从固定 COCO 建 19 槽

`build_initial_head()` 逐句复刻 `campaign.py::initialize()`：COCO 权重 →
`SegmentationModel(yaml, nc=19)` → `load(coco.model)`（按形状 intersect，
类别分支随机初始化）。记录里必须写 `data_training_before_this_checkpoint: False`。

`check_init_weight()` 只接受 §9 固定 SHA 的 COCO 权重。**禁止**用已训 19 类的
`paper:A4:s18` 起步；确实要别的权重必须显式 `--allow-nontrivial-init`。

## §4.2 / §5.3：扩头必须是**纯权重复制**，不能整文件导入历史模块

这是本轮修掉的一个事故级问题。历史 `inc29-a4v31-721-20261115/training.py`
开头就是 `from common import *` + `setup_imports()`，而那份 `common.py` 里

```python
PREFIX = (...20 个名字，含 Faba Bean...)
FOLDERS = ((1,'豇豆','Package1_Cowpea'), ...)      # 9 项
NAMES = PREFIX + tuple(v[2] for v in FOLDERS)      # 共 29 项
def setup_imports(names=NAMES):
    ...
    os.environ['H_CLASSES'] = ','.join(names)      # ← 把 H_CLASSES 从 26 改回 29！
```

所以「import inc29 的 training 再调它的 copy_old_class_rows」会**静默把训练进程的
类别空间从 26 类改回 29 类**，之后所有 `ROUTES.index(...)`、`seen` 推断、
评价集合全部错位。旧 `wiring.py::expand_head()` 有这个缺陷，本轮一并去掉。

现在 `expand_head()` 用本文件里的 `copy_old_class_rows()` —— 与被替换的历史函数
逻辑逐条相同，但没有任何 import 副作用：
  · 形状相同的参数/缓冲区精确复制
  · 六个 `.cv3.` 类别输出张量保留旧行、只初始化新增行
  · 其余形状变化直接失败，不靠 `strict=False` 掩盖
"""
from __future__ import annotations

import copy
import hashlib
import json
from dataclasses import dataclass
from pathlib import Path

from . import sources
from .config import ORDER, PREFIX19
from .identity import fit_only_names, val_names_for_stage

HEAD_PREFIX = PREFIX19


class StageError(RuntimeError):
    """阶段定义或建模失败。指导要求任何异常都阻断，不许降级。"""


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


# ── §2.2 阶段结构 ────────────────────────────────────────────────────
@dataclass(frozen=True)
class StagePlan:
    index: int
    name: str
    head_nc: int
    head_names: tuple[str, ...]
    seen_names: tuple[str, ...]
    old_class_ids: tuple[int, ...]
    val_names: tuple[str, ...]
    fit_names: tuple[str, ...]

    @property
    def old_names(self) -> tuple[str, ...]:
        return tuple(self.head_names[i] for i in self.old_class_ids)

    @property
    def is_base(self) -> bool:
        return self.index == 0

    @property
    def needs_expand(self) -> bool:
        return self.index >= HEAD_PREFIX

    def as_record(self) -> dict:
        return {
            "stage": f"s{self.index:02d}",
            "index": self.index,
            "class": self.name,
            "head_nc": self.head_nc,
            "head_names": list(self.head_names),
            "seen_names": list(self.seen_names),
            "seen_class_ids": list(range(len(self.seen_names))),
            "old_class_ids": list(self.old_class_ids),
            "old_names": list(self.old_names),
            # §4.3：独立验证面板只含「已见且有独立 val」的类别
            "val_names": list(self.val_names),
            # §4.1：蚕豆只做训练拟合，不进独立验证
            "fit_names": list(self.fit_names),
            "is_base": self.is_base,
            "needs_expand": self.needs_expand,
        }


def stage_plan(order, index: int) -> StagePlan:
    order = list(order)
    if not 0 <= index < len(order):
        raise StageError(f"阶段下标 {index} 超出顺序长度 {len(order)}")
    head_nc = max(HEAD_PREFIX, index + 1)
    if head_nc > len(order):
        # §2 的「前 19 类从 COCO 建 19 个输出槽」只在类别数 ≥19 时成立。
        # 少于 19 类时 19 槽前缀没有意义 —— 那不是 A3，是 D10 的顺序训练链。
        # 这里不静默降级成 head_nc=i+1，因为那会改变算法语义而报告还写着 A3。
        raise StageError(
            f"总类别数 {len(order)} 少于 19，A3 的「前 19 阶段 19 槽」结构不成立"
            f"（阶段 {index} 需要 head_nc={head_nc}）。\n"
            "  A3 的自定义顺序只允许**换顺序**，不改变链条结构；\n"
            "  类别数少于 19 的增量训练请走 D10 顺序训练链，不要用本入口。"
        )
    return StagePlan(
        index=index,
        name=order[index],
        head_nc=head_nc,
        head_names=tuple(order[:head_nc]),
        seen_names=tuple(order[:index + 1]),
        old_class_ids=tuple(range(index)),
        val_names=val_names_for_stage(order, index),
        fit_names=tuple(name for name in fit_only_names(order)
                        if name in set(order[:index + 1])),
    )


def stage_table(order) -> list[StagePlan]:
    return [stage_plan(order, index) for index in range(len(order))]


def verify_stage_table(order) -> list[str]:
    """槽位与面板一致性检查。

    注意：**只检查槽位不够**（指导 §3）。把 Bitter Gourd 和 GL 互换仍然满足
    「26 项、前 19 段 19 槽」这些条件，但语义已经错了。真正的顺序身份校验在
    `verify_order_identity()`。
    """
    plans = stage_table(order)
    problems = []
    for plan in plans[:HEAD_PREFIX]:
        if plan.head_nc != HEAD_PREFIX:
            problems.append(f"s{plan.index:02d} head_nc={plan.head_nc}，前 19 阶段应为 {HEAD_PREFIX}")
    for plan in plans[HEAD_PREFIX:]:
        if plan.head_nc != plan.index + 1:
            problems.append(f"s{plan.index:02d} head_nc={plan.head_nc}，应为 {plan.index + 1}")
    if plans and plans[-1].head_nc != len(order):
        problems.append(f"末阶段 head_nc={plans[-1].head_nc}，应为 {len(order)}")
    if plans and plans[-1].seen_names != tuple(order):
        problems.append("末阶段的 seen_names 不等于完整顺序")
    for plan in plans:
        extra = set(plan.val_names) - set(plan.seen_names)
        if extra:
            problems.append(f"s{plan.index:02d} val_names 含未学类别：{sorted(extra)}")
        missing = set(plan.seen_names) - set(plan.val_names) - set(plan.fit_names)
        if missing:
            problems.append(
                f"s{plan.index:02d} 这些已见类别既不在验证也不在拟合：{sorted(missing)}")
    return problems


def verify_order_identity(order) -> list[str]:
    """顺序身份校验（§3）：必须逐项等于 §2 的固定 26 类顺序。

    `verify_stage_table()` 只看槽位。把 Bitter Gourd 和 GL 互换后槽位仍然合法，
    但原 A3 的语义（前 15 类逐类、FQ→HL→HG→GL、再七个真实类别）被破坏，
    必须拒绝。这里做的是**逐项比对**，不是只看长度或集合。
    """
    order = list(order)
    problems = []
    if len(order) != len(ORDER):
        problems.append(f"训练顺序 {len(order)} 项，§2 要求 {len(ORDER)} 项")
    for index, expected in enumerate(ORDER):
        if index >= len(order):
            problems.append(f"缺少第 {index} 项：应为 {expected}")
            continue
        if order[index] != expected:
            problems.append(f"第 {index} 项应为 {expected}，实际 {order[index]}")
    if not problems:
        return []
    return problems + [
        "§2 的固定顺序（前 15 类逐类 → FQ → HL → HG → GL → 七个真实类别）：",
        "  " + " → ".join(ORDER),
        "实际传入：",
        "  " + " → ".join(order),
    ]


# ── §4.1 起点权重 ────────────────────────────────────────────────────
def check_init_weight(path: Path, *, allow_nontrivial: bool = False) -> dict:
    path = Path(path).resolve()
    if not path.is_file():
        raise StageError(f"起点权重不存在：{path}")
    actual = sha256_file(path)
    expected = sources.EXPECTED_SHA["yolo11n-seg.pt"]
    if actual == expected:
        return {"path": str(path), "sha256": actual, "role": "coco_baseline",
                "nontrivial": False,
                "note": "§4.1 固定 COCO 权重；训练前未接受本轮数据"}
    if not allow_nontrivial:
        raise StageError(
            "§4.1 禁止用已训练过的权重作为本轮首类起点。\n"
            f"  给的权重: {path}\n"
            f"  SHA256  : {actual}\n"
            f"  应为    : {expected}（yolo11n-seg.pt）\n"
            "  确实要用别的权重，请显式加 --allow-nontrivial-init，该事实会写进报告。"
        )
    return {"path": str(path), "sha256": actual, "role": "nontrivial_init",
            "nontrivial": True, "expected_sha256": expected,
            "note": "用户显式放行的非 COCO 起点；不满足 §4.1 原始复现条件"}


def build_initial_head(coco_weight: Path, head_names, dest: Path, seed: int) -> dict:
    """复刻 `campaign.py::initialize()`：COCO → head_nc 槽初始模型。"""
    import torch
    from ultralytics import YOLO
    from ultralytics.nn.tasks import SegmentationModel
    from ultralytics.utils.torch_utils import init_seeds

    dest = Path(dest)
    head_names = list(head_names)
    head_nc = len(head_names)
    if dest.is_file():
        sidecar = dest.with_suffix(".json")
        if sidecar.is_file():
            record = json.loads(sidecar.read_text(encoding="utf-8"))
            if record.get("sha256") == sha256_file(dest) and record.get("head_nc") == head_nc:
                return record
        raise StageError(f"已存在不同来源的初始模型：{dest}")

    init_seeds(int(seed), deterministic=True)
    coco = YOLO(str(coco_weight))
    model = SegmentationModel(copy.deepcopy(coco.model.yaml), ch=3, nc=head_nc, verbose=False)
    model.load(coco.model, verbose=False)
    model.names = {index: name for index, name in enumerate(head_names)}
    model.args = copy.deepcopy(coco.model.args)
    dest.parent.mkdir(parents=True, exist_ok=True)
    torch.save({"model": model.half(), "ema": None, "train_args": model.args, "epoch": -1,
                "head_names": head_names, "head_nc": head_nc}, dest)

    record = {
        "path": str(dest),
        "sha256": sha256_file(dest),
        "coco_weight": str(Path(coco_weight).resolve()),
        "coco_sha256": sha256_file(Path(coco_weight)),
        "seed": int(seed),
        "head_nc": head_nc,
        "head_names": head_names,
        "data_training_before_this_checkpoint": False,
        "note": "COCO 为 80 类，与 19 槽形状不符，类别分支按 intersect 被过滤后随机初始化",
    }
    dest.with_suffix(".json").write_text(
        json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8", newline="\n")
    del model, coco
    return record


# ── §4.2 / §5.3 扩头：纯权重复制，零 import 副作用 ──────────────────────
def copy_old_class_rows(old_model, new_model) -> dict:
    """与历史 `inc29/training.py::copy_old_class_rows()` 逐条等价，但无副作用。

    历史版本会在 import 时执行 `setup_imports()`，把 `H_CLASSES` 改回 29 类；
    这里只做权重张量复制，不 import 任何历史模块。
    """
    import torch

    old_nc = int(old_model.model[-1].nc)
    new_nc = int(new_model.model[-1].nc)
    if new_nc != old_nc + 1:
        raise StageError(f"§4.2 每次扩头只允许 +1 槽：{old_nc} -> {new_nc}")
    old_state = old_model.state_dict()
    new_state = new_model.state_dict()
    expanded: list[str] = []
    with torch.no_grad():
        for key, value in new_state.items():
            if key not in old_state:
                raise StageError(f"新模型出现父模型没有的张量：{key}")
            source = old_state[key].to(device=value.device, dtype=value.dtype)
            if source.shape == value.shape:
                value.copy_(source)
            elif (".cv3." in key and source.ndim in (1, 4)
                  and source.shape[0] == old_nc and value.shape[0] == new_nc
                  and source.shape[1:] == value.shape[1:]):
                value[:old_nc].copy_(source)
                expanded.append(key)
            else:
                raise StageError(
                    f"未登记的架构变化：{key}: {tuple(source.shape)} -> {tuple(value.shape)}"
                )
        if len(expanded) != 6:
            raise StageError(
                f"§4.2 应恰好有 6 个类别输出张量被扩展，实际 {len(expanded)}：{expanded}")
        # 逐项回读核对：旧行必须与父模型逐位相同
        for key, value in new_state.items():
            source = old_state[key].to(device=value.device, dtype=value.dtype)
            actual = value[:old_nc] if key in expanded else value
            if not torch.equal(actual, source):
                raise StageError(f"扩头后旧行与父模型不一致：{key}")
    return {"old_nc": old_nc, "new_nc": new_nc,
            "old_rows_copied_exactly": True,
            "expanded_tensors": expanded,
            "expanded_tensor_count": len(expanded),
            "all_other_state_copied_exactly": True}


def expand_head(old_checkpoint: Path, new_nc: int, head_names, dest: Path, seed: int) -> dict:
    """把父权重扩一槽；返回记录。

    §5.2：教师仍然是**未扩头的父权重**，只有学生初始化用这份扩出的副本。
    记录里把 `parent` / `parent_sha256` 与 `path` / `sha256` 分开写，
    调用方不许用一个变量同时表示两者。
    """
    import torch
    from ultralytics import YOLO
    from ultralytics.nn.tasks import SegmentationModel
    from ultralytics.utils.torch_utils import init_seeds

    old_checkpoint = Path(old_checkpoint).resolve()
    dest = Path(dest)
    head_names = list(head_names)
    if dest.is_file():
        sidecar = dest.with_suffix(".json")
        if sidecar.is_file():
            record = json.loads(sidecar.read_text(encoding="utf-8"))
            if record.get("sha256") == sha256_file(dest):
                return record

    init_seeds(int(seed), deterministic=True)
    parent = YOLO(str(old_checkpoint))
    old_nc = int(parent.model.model[-1].nc)
    if new_nc != old_nc + 1:
        raise StageError(f"§4.2 每次扩头只允许 +1 槽：父 nc={old_nc}，目标 nc={new_nc}")

    config = copy.deepcopy(parent.model.yaml)
    config["nc"] = int(new_nc)
    expanded_model = SegmentationModel(config, ch=3, nc=int(new_nc), verbose=False)
    row_report = copy_old_class_rows(parent.model, expanded_model)

    expanded_model.names = {index: name for index, name in enumerate(head_names)}
    expanded_model.args = copy.deepcopy(parent.model.args)
    dest.parent.mkdir(parents=True, exist_ok=True)
    torch.save({"model": expanded_model.half(), "ema": None,
                "train_args": expanded_model.args, "epoch": -1,
                "head_names": head_names, "head_nc": int(new_nc)}, dest)

    record = {
        "path": str(dest),
        "sha256": sha256_file(dest),
        "parent": str(old_checkpoint),
        "parent_sha256": sha256_file(old_checkpoint),
        "old_nc": int(old_nc),
        "new_nc": int(new_nc),
        "head_names": head_names,
        "expanded_tensors": row_report["expanded_tensors"],
        "expanded_tensor_count": row_report["expanded_tensor_count"],
        "old_rows_copied_exactly": row_report["old_rows_copied_exactly"],
        "all_other_state_copied_exactly": row_report["all_other_state_copied_exactly"],
        "seed": int(seed),
        "teacher_remains": "未扩头的父权重（parent/parent_sha256）",
        "student_init": "本文件（扩头副本）",
    }
    dest.with_suffix(".json").write_text(
        json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8", newline="\n")
    del parent, expanded_model
    return record


def checkpoint_head_nc(checkpoint: Path) -> int:
    import torch

    checkpoint = Path(checkpoint).resolve()
    if not checkpoint.is_file():
        raise StageError(f"checkpoint 不存在：{checkpoint}")
    payload = torch.load(str(checkpoint), map_location="cpu", weights_only=False)
    model = payload["model"] if isinstance(payload, dict) and "model" in payload else payload
    try:
        return int(model.model[-1].nc)
    except AttributeError as error:
        raise StageError(f"无法从 {checkpoint} 读出 nc：{error}") from error


def checkpoint_head_names(checkpoint: Path) -> dict:
    import torch

    checkpoint = Path(checkpoint).resolve()
    payload = torch.load(str(checkpoint), map_location="cpu", weights_only=False)
    if isinstance(payload, dict) and "head_names" in payload:
        return {index: name for index, name in enumerate(payload["head_names"])}
    model = payload["model"] if isinstance(payload, dict) and "model" in payload else payload
    names = getattr(model, "names", None)
    if isinstance(names, dict):
        return {int(key): value for key, value in names.items()}
    if isinstance(names, (list, tuple)):
        return dict(enumerate(names))
    raise StageError(f"{checkpoint} 里没有可读的 names")


# ── §5.4 教师未被改动 ────────────────────────────────────────────────
def snapshot_tensors(model) -> dict:
    return {name: tensor.detach().cpu().clone() for name, tensor in model.state_dict().items()}


def verify_teacher_unchanged(before: dict, after: dict) -> list[str]:
    """教师 `state_dict` 的参数与缓冲区逐项核对（P0-2）。

    **曾经的 bug**：这里写的是 `after[key].equals(value)` —— `torch.Tensor` 没有
    `.equals()`（那是 pandas 的方法），所以即使张量完全相同也会抛
    `AttributeError: 'Tensor' object has no attribute 'equals'`，s00 收尾必然崩。

    正确做法（本函数）：
      1. 键集合必须完全相同（多了/少了都报）
      2. 形状与 dtype 必须相同（形状变了说明结构被改）
      3. 数值用 `torch.equal()` 精确比较 —— **不用 allclose**，教师不允许任何变动
    """
    import torch

    problems = []
    before_keys = set(before)
    after_keys = set(after)
    for key in sorted(before_keys - after_keys):
        problems.append(f"教师少了张量：{key}")
    for key in sorted(after_keys - before_keys):
        problems.append(f"教师多了张量：{key}")

    for key in sorted(before_keys & after_keys):
        left, right = before[key], after[key]
        if tuple(left.shape) != tuple(right.shape):
            problems.append(
                f"教师张量形状变化：{key}: {tuple(left.shape)} -> {tuple(right.shape)}")
            continue
        if left.dtype != right.dtype:
            problems.append(f"教师张量 dtype 变化：{key}: {left.dtype} -> {right.dtype}")
            continue
        # 统一搬到 CPU 后精确比较（snapshot_tensors 已经是 CPU 克隆）
        a = left.detach().to("cpu")
        b = right.detach().to("cpu")
        if not torch.equal(a, b):
            # 指出差异规模，便于定位是哪一项被改了
            try:
                delta = (a.float() - b.float()).abs().max().item()
            except (RuntimeError, TypeError):
                delta = None
            problems.append(
                f"教师张量被改动：{key}"
                + (f"（最大绝对差 {delta:.6g}）" if delta is not None else "")
            )
    return problems
