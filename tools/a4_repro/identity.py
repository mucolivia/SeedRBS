"""按历史清单恢复原图用途身份（指导 §4.1）。

**为什么不能用 D26 的划分**：指导 §4.1 明确写着

> `D26/dataset.json` 只作为正确的26类识别表和源标签编号依据。D26 当前的
> `2,872/720/73` 是 run11 的重划总数，不能作为「仅改 NC」的训练成员。

所以本轮从五份历史 `data_manifest.json` 按 `(domain, filename)` 求并集，恢复
「只纠正 NC、不动原划分」的成员表。

## 五份清单的分工（实测）

| 清单 | 类数 | split 分布 | 覆盖 |
|---|---:|---|---|
| `hb19-relabel-3seed-20261109` | 19 | train 2597 / val 732 | 原 A3 前 19 类 |
| `a4v31-faba20-train-20261114` | 20 | train 2675 | A3 19 类 + 蚕豆（全训练） |
| `inc29-a4v31-721-20261115` | 29 | train 2828 / val 47 / test 23 | 20 类 + 9 个新增文件夹 |
| `metrifuse30-s281-20261118` | 30 | train 2848 / val 8 | 再加水稻 |
| `grape31-a4v31-s281-20261118` | 31 | train 2868 / val 8 / test 67 | 再加葡萄 |

并集（优先级 `hb19 > faba20 > inc29 > mf30 > grape31`，先到先得）实测：
**train 2868 / val 795 / test 90，跨清单 split 冲突 0 条**，
与指导 §4.1 的参考计数 `2,868训/793验/90测` 一致 ——
差额正好是 `hb19` 自己记录的 `within_val_byte_duplicates` 那 2 对。

## 三条硬处理

1. **`within_val_byte_duplicates` 每对只留一张**。`hb19` 明确列了 2 对
   （都是 HL 的 val 图，内容字节相同），去掉各 1 张后 val 从 795 变 793，
   与指导一致。被剔除的那张不静默丢弃，写进 `excluded` 台账。
2. **合并 9 个占位类**（§2 的别名映射）。合并后实测文件名碰撞 0 条、
   同 (类, split, 文件名) 重复 0 条，所以不需要改名。
3. **跨用途同内容必须报错**。实测 train 与 val 之间同内容 0 组；
   如果将来出现，`verify_identity()` 会阻断，而不是静默保留。

## 蚕豆的例外

`Faba Bean` 在并集里只有 `train: 78`、没有任何 val。指导 §4.1 说
「蚕豆：78训、0独立验。训练拟合面板和独立验证分开保存及报告」，所以
`FIT_ONLY = ("Faba Bean",)`，它不进独立验证面板，单独走 `faba_training_fit`。
"""
from __future__ import annotations

import hashlib
import json
import os
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path

from .config import ALIAS_MERGE, ORDER

R = Path(os.environ.get("SEEDS_WORKSPACE_ROOT")
         or (Path(__file__).resolve().parents[2] / "workspace")).resolve()

# 五份历史清单，顺序即优先级（先到的记录赢）
MANIFESTS = {
    "hb19": R / ".opencode" / "hb19-relabel-3seed-20261109" / "data_manifest.json",
    "faba20": R / ".opencode" / "a4v31-faba20-train-20261114" / "data_manifest.json",
    "inc29": R / ".opencode" / "inc29-a4v31-721-20261115" / "data_manifest.json",
    "mf30": R / ".opencode" / "metrifuse30-s281-20261118" / "data_manifest.json",
    "grape31": R / ".opencode" / "grape31-a4v31-s281-20261118" / "data_manifest.json",
}
PRIORITY = ("hb19", "faba20", "inc29", "mf30", "grape31")

SPLITS = ("train", "val", "test")
# 只有训练图、没有独立验证的类别（§4.1）
FIT_ONLY = ("Faba Bean",)

# §4.1 的参考计数。不是用来「凑数」，而是用来核对并集是否真的按身份恢复成功。
EXPECTED_TOTALS = {"train": 2868, "val": 793, "test": 90}


class IdentityError(RuntimeError):
    """恢复原划分失败。指导要求阻断，不许随机重划或静默跳过。"""


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


@dataclass(frozen=True)
class IdentityRow:
    """一条「原身份 → 派生记录」。"""

    domain: str                 # 新 26 类里的名字
    source_domain: str          # 清单里的原名（可能是占位类）
    split: str                  # train / val / test
    filename: str
    origin: str                 # 来自哪份清单
    source_class_id: int        # 该清单 ID 空间里声明的类号（class_id 字段）
    label_tokens: tuple[int, ...]  # 这份标签文件实际出现的首列（可能是另一套约定）
    train_class_id: int         # 新训练 ID（0..25）
    image: Path                 # 实际要复制的图（快照）
    label: Path                 # 实际要读的标签（快照）
    image_sha256: str
    label_sha256: str
    instances: int
    width: int
    height: int

    @property
    def identity(self) -> str:
        return f"{self.domain}/{self.split}/{self.filename}"

    @property
    def declared_everywhere_in_pool(self) -> tuple[str, ...]:
        """`tokens` 来自另一套编号时就值得记一笔（§3.2「保留差异记录」）。"""
        if not self.label_tokens:
            return ()
        return tuple(str(token) for token in self.label_tokens)


def scan_label_tokens(label: Path) -> tuple[int, ...]:
    """读出该标签文件出现过的首列（YOLO 每行第一列）。

    空标签（背景图）返回空元组 —— 这是合法的，不是错误。
    """
    tokens = set()
    for line in Path(label).read_text(encoding="utf-8-sig").splitlines():
        if not line.strip():
            continue
        head = line.split()[0]
        if not head.lstrip("-").isdigit():
            raise IdentityError(f"{label} 首列不是整数：{head}")
        tokens.add(int(head))
    return tuple(sorted(tokens))


def label_conventions(rows) -> dict:
    """按 (清单, 类别) 汇总「声明的 class_id」与「实际首列 token 集」。

    指导 §3.2 原文：「有些历史标签首列曾在训练完成后改写过，不能把当前首列直接
    当作冻结时编号。应对照原清单及类别语义建立派生转换，保留差异记录。」

    实测确实如此 —— `inc29` 里 7 个占位类同时存在两套首列约定（例如 `Package2_1`
    既有 `0` 也有 `22` 的文件），`mf30` 的 `Rice_MetriFuse` 也是（`26` 与 `29`）。
    所以实现不再假设「首列 == class_id」，而是：

      · 每个**文件**的首列必须唯一（单类文件夹）
      · 每个**文件**的首列必须落在该 (清单, 类别) 已观察到的 token 集里
      · 派生时统一改写成该类别的新训练 ID

    这样两套约定都能正确处理，同时任何陌生编号都会被拦下。
    """
    groups: dict[tuple[str, str], dict] = {}
    for row in rows:
        key = (row.origin, row.source_domain)
        bucket = groups.setdefault(key, {
            "declared_class_id": row.source_class_id,
            "observed_tokens": set(),
            "files": 0,
            "empty_label_files": 0,
            "train_id": row.train_class_id,
            "domain": row.domain,
        })
        bucket["files"] += 1
        if not row.label_tokens:
            bucket["empty_label_files"] += 1
        bucket["observed_tokens"] |= set(row.label_tokens)
    return {
        f"{origin}::{domain}": {
            "origin": origin,
            "source_domain": domain,
            "domain": bucket["domain"],
            "train_id": bucket["train_id"],
            "declared_class_id": bucket["declared_class_id"],
            "observed_tokens": sorted(bucket["observed_tokens"]),
            "files": bucket["files"],
            "empty_label_files": bucket["empty_label_files"],
            "declared_matches_observed": sorted(bucket["observed_tokens"])
            == [bucket["declared_class_id"]],
        }
        for (origin, domain), bucket in sorted(groups.items())
    }


def _read(path: Path) -> dict:
    if not Path(path).is_file():
        raise IdentityError(f"缺少历史清单：{path}")
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def _duplicate_pairs(document: dict) -> list[tuple[str, str]]:
    """`hb19` 的 `within_val_byte_duplicates` 是 [[路径, 路径], …]，转成 (domain, filename)。"""
    pairs = []
    for item in document.get("within_val_byte_duplicates") or []:
        if not isinstance(item, (list, tuple)) or len(item) != 2:
            continue
        row = []
        for entry in item:
            parts = Path(str(entry)).parts
            # 形态：`HL/images/val/<文件名>`
            if len(parts) >= 4:
                row.append((parts[0], parts[-1]))
            else:
                raise IdentityError(f"无法解析 within_val_byte_duplicates 条目：{entry}")
        pairs.append(tuple(row))
    return pairs


def load_identity(order=None) -> dict:
    """按历史清单恢复原划分，返回身份表与台账。

    不读写任何图片内容（只取 SHA 字符串），因此可以直接在 preflight 里跑。
    """
    order = list(order or ORDER)
    documents = {key: _read(path) for key, path in MANIFESTS.items()}

    # ── 1. 并集（先到先得）────────────────────────────────────────
    merged: dict[tuple[str, str], dict] = {}
    conflicts = []
    for key in PRIORITY:
        for row in documents[key]["records"]:
            ident = (row["domain"], row["filename"])
            if ident in merged:
                if merged[ident]["split"] != row["split"]:
                    conflicts.append({
                        "domain": row["domain"], "filename": row["filename"],
                        "kept": merged[ident]["split"], "kept_from": merged[ident]["origin"],
                        "conflict": row["split"], "conflict_from": key,
                    })
                continue
            merged[ident] = {**row, "origin": key}
    if conflicts:
        raise IdentityError(
            f"跨清单对同一张图给出了不同用途，§4.1 要求处理并留证后再继续：\n  "
            + "\n  ".join(json.dumps(item, ensure_ascii=False) for item in conflicts[:20])
        )

    # ── 2. 剔掉 val 内的字节重复（每对留先出现的那张）───────────────
    excluded = []
    for key in PRIORITY:
        for left, right in _duplicate_pairs(documents[key]):
            keep, drop = left, right
            if left not in merged and right in merged:
                keep, drop = right, left
            if drop in merged:
                dropped = merged.pop(drop)
                excluded.append({
                    "reason": "within_val_byte_duplicate",
                    "domain": dropped["domain"], "filename": dropped["filename"],
                    "split": dropped["split"], "origin": dropped["origin"],
                    "image_sha256": dropped.get("snapshot_image_sha256"),
                    "kept": f"{keep[0]}/{keep[1]}",
                })
            elif drop not in merged and keep not in merged:
                excluded.append({"reason": "within_val_byte_duplicate_both_missing",
                                 "domain": drop[0], "filename": drop[1]})

    # ── 3. 合并占位类 ────────────────────────────────────────────
    alias = {old: new for old, new in ALIAS_MERGE.items()}
    renamed: dict[tuple[str, str], dict] = {}
    collisions = []
    for (domain, filename), info in merged.items():
        target = alias.get(domain, domain)
        key = (target, filename)
        if key in renamed:
            # 同名同 split 才算真碰撞（不同 split 也不允许，会被下面 verify 抓到）
            collisions.append({"target": target, "filename": filename,
                               "kept_from": renamed[key]["origin"],
                               "collision_from": info["origin"]})
            continue
        renamed[key] = {**info, "source_domain": domain}
    if collisions:
        raise IdentityError(
            f"合并占位类后出现 {len(collisions)} 个文件名碰撞，§4.1 要求留证处理：\n  "
            + "\n  ".join(json.dumps(c, ensure_ascii=False) for c in collisions[:20])
        )

    # ── 4. 组装 IdentityRow ──────────────────────────────────────
    rows: list[IdentityRow] = []
    missing = []
    for (domain, filename), info in renamed.items():
        image = Path(info.get("snapshot_image") or "")
        label = Path(info.get("snapshot_label") or "")
        if not image.is_file():
            missing.append(f"缺图：{domain}/{info['split']}/{filename} -> {image}")
            continue
        if not label.is_file():
            missing.append(f"缺标签：{domain}/{info['split']}/{filename} -> {label}")
            continue
        rows.append(IdentityRow(
            domain=domain,
            source_domain=info.get("source_domain", domain),
            split=info["split"],
            filename=filename,
            origin=info["origin"],
            source_class_id=int(info.get("class_id", info.get("origin_class_id", -1))),
            label_tokens=scan_label_tokens(label),
            train_class_id=order.index(domain),
            image=image,
            label=label,
            image_sha256=info.get("snapshot_image_sha256") or sha256_file(image),
            label_sha256=info.get("snapshot_label_sha256") or sha256_file(label),
            instances=int(info.get("instances") or 0),
            width=int(info.get("width") or 0),
            height=int(info.get("height") or 0),
        ))
    if missing:
        raise IdentityError(
            f"历史原图/标签缺失 {len(missing)} 条，不能按身份恢复：\n  "
            + "\n  ".join(missing[:20])
        )

    rows.sort(key=lambda row: (row.train_class_id, SPLITS.index(row.split), row.filename))
    return {
        "order": order,
        "rows": rows,
        "excluded": excluded,
        "label_conventions": label_conventions(rows),
        "manifests": {key: {"path": str(path), "records": len(documents[key]["records"]),
                            "names": len(documents[key]["names"])}
                      for key, path in MANIFESTS.items()},
    }


def summarize(rows) -> dict:
    per_class: dict[str, dict[str, int]] = {}
    for row in rows:
        per_class.setdefault(row.domain, {split: 0 for split in SPLITS})[row.split] += 1
    totals = {split: sum(bucket[split] for bucket in per_class.values()) for split in SPLITS}
    return {"per_class": per_class, "totals": totals, "classes": len(per_class)}


def verify_identity(rows, order=None, *, required_totals=None) -> dict:
    """§4.1 / §9.3 的身份校验。返回问题列表，空表示通过。"""
    order = list(order or ORDER)
    problems = []
    summary = summarize(rows)

    # 类别齐全
    missing = [name for name in order if name not in summary["per_class"]]
    if missing:
        problems.append(f"这些类别在原清单里没有任何图：{missing}")
    extra = [name for name in summary["per_class"] if name not in order]
    if extra:
        problems.append(f"原清单里出现了不在 26 类表里的类别：{extra}")

    # 每个类必须有训练图（§4.1）
    for name in order:
        bucket = summary["per_class"].get(name)
        if not bucket:
            continue
        if not bucket["train"]:
            problems.append(f"{name} 没有训练图")

    # 除 fit_only 外必须有独立 val（§4.1 / §4.3）
    for name in order:
        bucket = summary["per_class"].get(name) or {}
        if name in FIT_ONLY:
            if bucket.get("val"):
                problems.append(
                    f"{name} 是 fit_only，不应有独立 val，实际 {bucket['val']} 张")
            continue
        if not bucket.get("val"):
            problems.append(f"{name} 缺独立 val（非 fit_only 类别必须有）")

    # 同 (类, split, 文件名) 不得重复
    seen = Counter(f"{row.domain}/{row.split}/{row.filename}" for row in rows)
    dups = [key for key, count in seen.items() if count > 1]
    if dups:
        problems.append(f"同 (类/split/文件名) 重复 {len(dups)} 条：{dups[:5]}")

    # 跨用途同内容必须阻断（§4.1「相同内容跨用途…须处理并留证」）
    by_sha = defaultdict(set)
    for row in rows:
        by_sha[row.image_sha256].add(row.split)
    cross = {sha: sorted(splits) for sha, splits in by_sha.items() if len(splits) > 1}
    if cross:
        problems.append(
            f"有 {len(cross)} 组同内容跨用途（train/val/test 混用），§4.1 要求阻断并留证")

    # 参考计数（仅在请求时核对，避免把「和参考一致」当成「已建成」）
    if required_totals is not None:
        for split, expected in required_totals.items():
            actual = summary["totals"].get(split, 0)
            if actual != expected:
                problems.append(f"{split} 计数 {actual}，与 §4.1 参考 {expected} 不符")

    return {"problems": problems, "summary": summary}


def fit_only_names(order=None) -> tuple[str, ...]:
    order = list(order or ORDER)
    return tuple(name for name in FIT_ONLY if name in order)


def val_names_for_stage(order, index: int) -> tuple[str, ...]:
    """本阶段独立验证面板的类别：已见 且 有独立 val（§4.1 / §4.3）。

    s00-s18 时蚕豆还没学到，所以不受影响；s19 起蚕豆进入已见集合，
    但它没有独立 val，必须从面板里排除，只走拟合通道。
    """
    seen = list(order[:index + 1])
    excluded = set(fit_only_names(order))
    return tuple(name for name in seen if name not in excluded)


def train_fit_names(order, index: int) -> tuple[str, ...]:
    """本阶段需要单开「训练拟合」面板的类别（目前只有蚕豆）。"""
    seen = set(order[:index + 1])
    return tuple(name for name in fit_only_names(order) if name in seen)
