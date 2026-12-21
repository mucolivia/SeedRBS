"""画 GWAS 曼哈顿图。

样式复刻 `new09080952/.opencode/plot_gl_manhattan_20261026.py`（已确认满意的那版）：

  · 蓝灰交替（#4F6D9A / #A0A0A0），点半径 0.45、透明度 0.30
  · 超过 Bonferroni 阈值的点用红色 #D62728 单独叠一层
  · 阈值线红色虚线
  · 标题「<性状> — all N analyzable SNPs」
  · Lead SNP 用白底圆角方框 + 箭头标注
  · 只留 y 向淡网格，去掉上右框线
  · 底部脚注写抽样策略与阈值
  · 13×4.8 英寸，存 300 dpi（约 3900×1440）

与原版的区别：原版硬编码了 9 条染色体的真实长度（MAXPOS）。这里改成从数据里
统计每条染色体的最大位置作为步长，所以任意物种 / 任意染色体数都能画。

为了让 1000 万 SNP 也能跑，默认仍然全量绘制（与原版一致），
但提供 --max-points 降级：显著点全留，背景按块抽稀。
"""

import argparse
import gzip
import json
import math
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")  # 无界面后端

import matplotlib.pyplot as plt
import numpy as np
import pandas as pd

# 与参考版本一致的配色
COLOR_A = "#4F6D9A"
COLOR_B = "#A0A0A0"
COLOR_HIT = "#D62728"
COLOR_TITLE_WARN = "#8B1A1A"


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="从 GEMMA assoc.txt 画曼哈顿图")
    parser.add_argument("--assoc", required=True, help="assoc.txt（支持 .gz）")
    parser.add_argument("--output", required=True, help="输出 PNG 路径")
    parser.add_argument("--title", default="", help="图标题（通常是性状名）")
    parser.add_argument("--threshold", type=float, default=None,
                        help="显著性阈值（原始 p）；不传则按 0.05/可分析 SNP 数 算 Bonferroni；显式传 0 表示不画阈值线")
    parser.add_argument("--validity", default="", help="标注用，如 diagnostic / invalid，会写进标题")
    parser.add_argument("--max-points", type=int, default=0, help="背景散点上限；0 表示不抽样（默认，与原版一致）")
    parser.add_argument("--chunk-size", type=int, default=2_000_000, help="分块读取行数")
    parser.add_argument("--footer", default="", help="底部脚注里的附加说明（如 n=98）")
    return parser.parse_args()


def chromosome_order(name: str) -> tuple[int, str]:
    """把 C1-V3 / C10 / chr1 之类排成自然序。"""
    digits = "".join(ch for ch in str(name) if ch.isdigit())
    return (int(digits) if digits else 9999, str(name))


def chrom_label(name: str) -> str:
    """C1-V3 -> C1；chr1 -> chr1；其它原样。"""
    text = str(name)
    if "-V3" in text:
        return text.replace("-V3", "")
    return text


def read_points(path: Path, max_points: int, chunk_size: int):
    """读 assoc，返回 (chr 数组, ps 数组, p 数组, 总行数, 各染色体最大位置)。

    分块读取避免整文件进内存。max_points > 0 时对背景点抽稀，显著点（p < 1e-4）全留。
    """
    # 先看表头，确定 p 值列名。.gz 必须用 gzip.open 读，否则拿到的是压缩字节。
    reads_gz = path.suffix.lower() == ".gz"
    opener = gzip.open if reads_gz else open
    with opener(path, "rt", encoding="utf-8", errors="replace") as handle:
        header = handle.readline().strip().split()
    pcol = next((name for name in ("p_wald", "p_score", "p_lrt") if name in header), None)
    if pcol is None:
        raise SystemExit(f"assoc 缺少 p 值列，表头：{' '.join(header[:12])}")

    usecols = [name for name in ("chr", "ps", pcol) if name in header]

    chroms: list[np.ndarray] = []
    positions: list[np.ndarray] = []
    pvalues: list[np.ndarray] = []
    total_rows = 0
    reader = pd.read_csv(
        path,
        sep=r"\s+",
        usecols=usecols,
        chunksize=chunk_size,
        compression="gzip" if reads_gz else None,
        dtype={"chr": "string", "ps": "int64", pcol: "float64"},
        engine="c",
    )
    for chunk in reader:
        total_rows += len(chunk)
        ps = chunk["ps"].to_numpy(np.int64)
        pv = chunk[pcol].to_numpy(np.float64)
        good = np.isfinite(pv) & (pv > 0) & (pv <= 1)
        if not good.any():
            continue
        ps, pv = ps[good], pv[good]
        ch = chunk["chr"].to_numpy()[good]

        if max_points > 0:
            # 显著尾部全留，其余抽稀
            tail = pv < 1e-4
            if tail.any():
                keep = np.flatnonzero(tail)
                body = np.flatnonzero(~tail)
                budget = max(1000, max_points // max(1, total_rows // chunk_size + 1) - keep.size)
                if body.size > budget:
                    body = np.random.default_rng(42).choice(body, budget, replace=False)
                idx = np.union1d(keep, body)
                ps, pv, ch = ps[idx], pv[idx], ch[idx]
            elif pv.size > max_points // 2:
                idx = np.random.default_rng(42).choice(pv.size, max_points // 2, replace=False)
                ps, pv, ch = ps[idx], pv[idx], ch[idx]

        chroms.append(ch)
        positions.append(ps)
        pvalues.append(pv)

    if not pvalues:
        raise SystemExit("assoc 里没有读到有效的 p 值")

    ch_all = np.concatenate(chroms)
    ps_all = np.concatenate(positions)
    pv_all = np.concatenate(pvalues)

    # 每条染色体的实际最大位置，用作 x 轴步长
    max_pos: dict[str, int] = {}
    for name in np.unique(ch_all):
        max_pos[str(name)] = int(ps_all[ch_all == name].max())
    return ch_all, ps_all, pv_all, total_rows, max_pos


def build_x(ch_all, ps_all, max_pos):
    """按染色体排列成一条连续的 x 轴。"""
    order = sorted(max_pos.keys(), key=chromosome_order)
    offsets: dict[str, int] = {}
    cursor = 0
    for name in order:
        offsets[name] = cursor
        cursor += max_pos[name] + 1
    x = np.empty(len(ps_all), dtype=np.float64)
    codes = np.empty(len(ps_all), dtype=np.int16)
    for code, name in enumerate(order):
        mask = ch_all == name
        x[mask] = ps_all[mask] + offsets[name]
        codes[mask] = code
    return x, codes, order, offsets, cursor


def main() -> None:
    args = parse_args()
    assoc = Path(args.assoc)
    if not assoc.is_file():
        raise SystemExit(f"assoc 文件不存在：{assoc}")
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)

    ch_all, ps_all, pv_all, total_rows, max_pos = read_points(assoc, args.max_points, args.chunk_size)
    x, codes, order, offsets, span = build_x(ch_all, ps_all, max_pos)
    y = -np.log10(np.clip(pv_all, 1e-300, 1.0))

    # 阈值：**不传就按 Bonferroni 自动算**（0.05 / 可分析 SNP 数），并画出红色虚线。
    # 为什么默认要画：这是已确认满意的那版样式（蓝灰点 + 红点 + 红虚线 + Lead 标注）。
    # 以前默认 0 表示「不画」，于是默认出图脚注写 "no threshold"、图上也没有参考线，
    # 和技能文档不一致。要真的不要线，显式传 --threshold 0。
    if args.threshold is None:
        threshold = (0.05 / len(pv_all)) if len(pv_all) else 0.0
    else:
        threshold = float(args.threshold)
    significant = pv_all <= threshold if threshold > 0 else np.zeros(len(pv_all), dtype=bool)
    lead = int(np.argmin(pv_all))

    fig, ax = plt.subplots(figsize=(13, 4.8), dpi=160)
    fig.subplots_adjust(left=0.055, right=0.995, bottom=0.18, top=0.86)

    # 主体散点：蓝灰交替
    for code, name in enumerate(order):
        mask = codes == code
        ax.scatter(
            x[mask], y[mask],
            s=0.45, c=COLOR_A if code % 2 == 0 else COLOR_B,
            alpha=0.30, linewidths=0, rasterized=True,
        )
    # 显著点红色叠一层
    if significant.any():
        ax.scatter(
            x[significant], y[significant],
            s=1.8, c=COLOR_HIT, alpha=0.78, linewidths=0, rasterized=True,
        )

    # 阈值线
    if threshold > 0:
        threshold_y = -math.log10(threshold)
        ax.axhline(threshold_y, color=COLOR_HIT, lw=0.9, ls="--")
        top = max(threshold_y + 0.5, float(y.max()) + 1.0)
    else:
        top = max(8.7, float(y.max()) + 1.0)

    ax.set_xlim(0, span + 1)
    ax.set_ylim(0, top)
    centers = [offsets[name] + max_pos[name] / 2 for name in order]
    ax.set_xticks(centers)
    ax.set_xticklabels([chrom_label(name) for name in order], fontsize=9)
    ax.set_ylabel(r"$-\log_{10}(p_{\mathrm{wald}})$", fontsize=10)
    ax.set_xlabel("Chromosome", fontsize=10)

    # 标题：有效性存疑的性状用暗红字
    title = args.title or assoc.name.replace(".assoc.txt", "")
    if args.validity and args.validity not in ("valid", ""):
        title = f"{title} [{args.validity}]"
    title_color = COLOR_TITLE_WARN if args.validity in ("diagnostic", "invalid", "mask-sensitive") else "#222222"
    ax.set_title(f"{title} — all {len(pv_all):,} analyzable SNPs", fontsize=13, color=title_color)

    # Lead SNP 标注：白底圆角框 + 箭头
    # 标注里保留完整染色体名（C3-V3），刻度上才用简写（C3），与原版一致
    lead_chrom_full = str(ch_all[lead])
    ann_x, ann_y = float(x[lead]), float(y[lead])
    text_x = offsets[str(ch_all[lead])] + span * 0.08 if x[lead] < span * 0.65 else offsets[str(ch_all[lead])] - span * 0.05
    ax.annotate(
        f"{lead_chrom_full}:{int(ps_all[lead])}\n$p={pv_all[lead]:.2e}$",
        xy=(ann_x, ann_y),
        xytext=(text_x, ann_y * 0.88),
        fontsize=8, ha="left", va="bottom",
        arrowprops=dict(arrowstyle="->", color="#333333", lw=0.8),
        bbox=dict(boxstyle="round,pad=.22", fc="white", ec="#BBBBBB", alpha=0.9),
    )

    ax.grid(axis="y", color="#E2E2E2", lw=0.45)
    ax.set_axisbelow(True)
    ax.spines[["top", "right"]].set_visible(False)

    # 底部脚注
    sampling = "no binning/downsampling" if args.max_points <= 0 else f"background downsampled to {args.max_points:,}"
    threshold_text = f"Bonferroni α={threshold:.3e}" if threshold > 0 else "no threshold"
    hits_text = f"hits={int(significant.sum()):,}"
    tail = f"; {args.footer}" if args.footer else ""
    fig.text(
        0.5, 0.035,
        f"All analyzed SNPs plotted; {sampling}. {threshold_text}; {hits_text}{tail}.",
        ha="center", fontsize=8.4, color="#444444",
    )

    fig.savefig(output, dpi=300, facecolor="white")
    plt.close(fig)

    summary = {
        "output": str(output),
        "title": args.title or assoc.stem,
        "totalRows": int(total_rows),
        "plottedPoints": int(len(pv_all)),
        "chromosomes": len(order),
        "chromosomeNames": order,
        "threshold": threshold or None,
        "thresholdSource": "explicit" if args.threshold is not None else "bonferroni-auto",
        "maxNegLog10P": float(y.max()),
        "minP": float(pv_all[lead]),
        "significantPoints": int(significant.sum()),
        "leadSnp": f"{lead_chrom_full}:{int(ps_all[lead])}",
    }
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:
        sys.exit(0)
