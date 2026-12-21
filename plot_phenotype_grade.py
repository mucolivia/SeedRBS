"""Draw an academic-style figure for phenotype grading (a manually chosen value band).

What it answers: "if I call seeds with metric in [min, max] the target grade,
what fraction of the batch falls in it, and where does that band sit on the
distribution?"

Figure layout (1x2):

  left   distribution of the metric with the selected band shaded; the band
         edges and the median are marked, so the reader can see *where* the
         cut sits rather than only the resulting percentage.
  right  proportion chart: in-band vs out-of-band as a single stacked bar with
         frequency (f) and percentage (%) both printed -- a percentage without
         its base is not reportable.

Reporting rules followed (descriptive statistics, APA-style):
    * sample size N is always printed
    * frequencies and percentages are given together, never percentage alone
    * centre and spread reported as mean +/- SD *and* median [IQR], because
      seed-size distributions are frequently skewed
    * axes carry units; no top/right spines; colourblind-safe palette
    * 300 dpi PNG

The script is self-contained: it reads `features.csv` and does its own band
statistics, so it can be re-run by hand on any measurement output, independent
of the web UI.

Usage:
    python plot_phenotype_grade.py --features features.csv \
        --metric equivalent_diameter_px --min 100 --max 300 --output grade.png
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import re
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")  # headless: this runs from the local web server

import matplotlib.pyplot as plt
import numpy as np
from matplotlib import font_manager
from matplotlib.patches import Patch
from matplotlib.ticker import MaxNLocator

# 字体：图上的标签直接来自 CSV 列名与预测的类别名，别人的表很可能写中文。
# matplotlib 默认的 DejaVu Sans 没有 CJK 字形，遇到中文只会给一条
# `UserWarning: Glyph 30452 missing from font(s) DejaVu Sans`，然后照样出图 ——
# 图上是**一排方框**，而退出码仍是 0。换到别人的数据上最容易踩这个。
# 这里按各平台常见路径探一遍中文字体，只在真的要画非 ASCII 文本时才切，
# 避免英文图（含已归档的那些）因为换字体而改变外观。
CJK_FONT_CANDIDATES = (
    "C:/Windows/Fonts/msyh.ttc",          # 微软雅黑
    "C:/Windows/Fonts/simhei.ttf",        # 黑体
    "C:/Windows/Fonts/simsun.ttc",        # 宋体
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
)

# CJK 标点、假名、汉字全覆盖；重音字母与希腊字母 DejaVu 本来就有，不该触发切换。
CJK_PATTERN = re.compile(r"[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]")

_font_state: dict[str, object] = {"name": None, "tried": False}


def needs_cjk(*texts: object) -> bool:
    """要画的文本里有没有 CJK，需要才换字体。"""
    for text in texts:
        if isinstance(text, str) and CJK_PATTERN.search(text):
            return True
    return False


def find_cjk_font() -> str | None:
    """返回第一个存在的中文字体族名；一个都没有则返回 None。"""
    for path in CJK_FONT_CANDIDATES:
        if not Path(path).is_file():
            continue
        try:
            font_manager.fontManager.addfont(path)
            return font_manager.FontProperties(fname=path).get_name()
        except (OSError, RuntimeError):
            continue
    return None


def ensure_font(*texts: object, override: str | None = None) -> str | None:
    """检测到 CJK 文本时切到中文字体（只切一次）。

    返回实际使用的字体族名，未切换则为 None。rcParams 是进程级的，但一个进程
    只画一张图，所以不需要复原 —— 复原反而会让「先英文后中文」出现两种字体。

    `override` 是命令行显式指定的字体（族名或字体文件路径），给了就无条件用它，
    这样换机后字体家族名不一时不必改代码。
    """
    if override:
        name = override
        if Path(override).is_file():
            font_manager.fontManager.addfont(override)
            name = font_manager.FontProperties(fname=override).get_name()
        _font_state["name"] = name
        plt.rcParams["font.sans-serif"] = [name, "DejaVu Sans"]
        plt.rcParams["font.family"] = "sans-serif"
        plt.rcParams["axes.unicode_minus"] = False
        return name
    if not needs_cjk(*texts):
        return _font_state["name"] if _font_state["name"] else None
    if _font_state["name"]:
        return str(_font_state["name"])
    if _font_state["tried"]:
        return None
    _font_state["tried"] = True
    name = find_cjk_font()
    if name:
        _font_state["name"] = name
        plt.rcParams["font.sans-serif"] = [name, "DejaVu Sans"]
        plt.rcParams["font.family"] = "sans-serif"
        # 中文字体里的 U+2212 未必和 DejaVu 一样窄，负数刻度用 ASCII 连字符更稳
        plt.rcParams["axes.unicode_minus"] = False
    return name

# Dark "instrument panel" theme, modelled on the ECharts animated line-chart
# demo: a near-black navy field, thin saturated strokes, no fills, no legend,
# and end-of-series labels on white chips at the right margin.
BG = "#0A1020"
PANEL_BG = "#0A1020"
COLOR_GRID = "#16233A"
COLOR_TEXT = "#C9D6E5"
COLOR_TEXT_DIM = "#6F819B"
COLOR_AXIS = "#1E3050"
# Amber is reserved for the *selected band*, so it is never used as a series colour.
COLOR_BAND = "#FFB020"
COLOR_INSIDE = "#FFB020"
COLOR_OUTSIDE = "#26364F"

# One colour per phenotype (class). The first six mirror the demo's palette
# (cyan, orange, green, yellow, pink, purple); the rest keep the same brightness
# so no series recedes into the background.
SERIES_COLORS = [
    "#00D8FF", "#FF7A45", "#73D13D", "#FFC53D", "#FF6B9D",
    "#B37FEB", "#4DD0E1", "#FFB74D", "#AED581", "#F06292",
    "#81C784", "#FFD54F", "#64B5F6", "#BA68C8", "#4DB6AC",
]

# Human-readable metric names; unknown columns fall back to the raw name.
METRIC_LABELS = {
    "equivalent_diameter_px": ("Equivalent diameter", "px"),
    "equivalent_diameter_mm": ("Equivalent diameter", "mm"),
    "feret_max_px": ("Feret max (length)", "px"),
    "feret_max_mm": ("Feret max (length)", "mm"),
    "feret_min_px": ("Feret min (width)", "px"),
    "feret_min_mm": ("Feret min (width)", "mm"),
    "area_px": ("Area", "px$^2$"),
    "area_mm2": ("Area", "mm$^2$"),
    "perimeter_px": ("Perimeter", "px"),
    "perimeter_mm": ("Perimeter", "mm"),
    "circularity": ("Circularity", ""),
    "solidity": ("Solidity", ""),
    "aspect_ratio": ("Aspect ratio", ""),
    "eccentricity": ("Eccentricity", ""),
    "wrinkle_index": ("Boundary complexity", ""),
    "maturity_proxy": ("Maturity proxy", ""),
    "confidence": ("Detection confidence", ""),
    "glcm_contrast": ("GLCM contrast", ""),
    "glcm_homogeneity": ("GLCM homogeneity", ""),
    "glcm_entropy": ("GLCM entropy", ""),
    "gradient_energy": ("Gradient energy", ""),
}


def metric_label(metric: str) -> tuple[str, str]:
    """Return (human name, unit) for the axis title."""
    if metric in METRIC_LABELS:
        return METRIC_LABELS[metric]
    return metric.replace("_", " "), ""


def read_rows(path: Path, metric: str,
              class_column: str = "class_id") -> tuple[np.ndarray, np.ndarray]:
    """Return (values, class_ids) for every row whose metric parses.

    Blank cells, NA and non-numbers are skipped rather than zero-filled: a
    missing measurement is not a measurement of zero, and imputing zero would
    flatten the distribution. Rows with an unreadable class id get -1 so they
    still contribute to the overall distribution instead of disappearing.
    """
    values: list[float] = []
    classes: list[int] = []
    with path.open(newline="", encoding="utf-8") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames is None or metric not in reader.fieldnames:
            available = ", ".join(reader.fieldnames or []) or "(no columns)"
            raise ValueError(f"column {metric!r} not in {path.name}; available: {available}")
        for row in reader:
            raw = (row.get(metric) or "").strip()
            if not raw or raw.upper() == "NA":
                continue
            try:
                value = float(raw)
            except ValueError:
                continue
            if not math.isfinite(value):
                continue
            values.append(value)
            raw_class = (row.get(class_column) or "").strip()
            try:
                classes.append(int(float(raw_class)))
            except (TypeError, ValueError):
                classes.append(-1)
    if not values:
        raise ValueError(f"column {metric!r} has no numeric values in {path.name}")
    return np.array(values, dtype=np.float64), np.array(classes, dtype=np.int64)


def read_metric(path: Path, metric: str) -> np.ndarray:
    """Read one numeric column (kept for callers that only need the values)."""
    return read_rows(path, metric)[0]


def names_for(features: Path) -> dict[int, str]:
    """Class names from the sibling `features.json`, when the run wrote one.

    The measurement report carries the checkpoint's own `names` table, so the
    figure can label series with real crop names instead of "class 7".
    """
    candidate = features.with_suffix(".json")
    if not candidate.is_file():
        return {}
    try:
        data = json.loads(candidate.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    raw = data.get("names")
    if isinstance(raw, dict):
        out: dict[int, str] = {}
        for key, value in raw.items():
            try:
                out[int(key)] = str(value)
            except (TypeError, ValueError):
                continue
        return out
    if isinstance(raw, list):
        return {index: str(value) for index, value in enumerate(raw)}
    return {}


def summarise(values: np.ndarray) -> dict[str, float]:
    return {
        "n": int(values.size),
        "mean": float(values.mean()),
        "sd": float(values.std(ddof=1)) if values.size > 1 else 0.0,
        "median": float(np.median(values)),
        "q1": float(np.percentile(values, 25)),
        "q3": float(np.percentile(values, 75)),
        "min": float(values.min()),
        "max": float(values.max()),
    }


def band_statistics(values: np.ndarray, lower: float | None, upper: float | None) -> dict[str, object]:
    """Count how many values fall inside the closed band [lower, upper]."""
    below = np.zeros(values.shape, dtype=bool)
    above = np.zeros(values.shape, dtype=bool)
    if lower is not None:
        below = values < lower
    if upper is not None:
        above = values > upper
    inside = ~(below | above)
    total = int(values.size)
    inside_count = int(inside.sum())
    return {
        "total": total,
        "inside": inside_count,
        "outside": total - inside_count,
        "ratio": (inside_count / total) if total else 0.0,
        "inside_values": values[inside],
        "outside_values": values[~inside],
    }


def style_axis(axis) -> None:
    """ECharts-like frame: no visible left spine, faint horizontal rules only.

    The demo shows values on the y axis with no vertical rule at all and no top
    or right frame, so the strokes are the only thing competing for attention.
    """
    axis.set_facecolor(PANEL_BG)
    for side in ("top", "right", "left"):
        axis.spines[side].set_visible(False)
    axis.spines["bottom"].set_color(COLOR_AXIS)
    axis.spines["bottom"].set_linewidth(0.9)
    axis.tick_params(colors=COLOR_TEXT_DIM, labelsize=9, length=0, pad=6)
    axis.yaxis.grid(True, color=COLOR_GRID, linewidth=0.7, zorder=0)
    axis.set_axisbelow(True)
    axis.margins(x=0)


def _catmull_rom(xs: np.ndarray, ys: np.ndarray, samples: int = 12) -> tuple[np.ndarray, np.ndarray]:
    """Smooth curve through the given points (Catmull-Rom, clamped ends).

    Why smooth at all: a histogram stepped at bin boundaries reads as data blocks,
    while the demo being imitated is a flowing line. Catmull-Rom passes through
    every bin centre exactly, so smoothing here is purely cosmetic and does not
    move any value.

    Implemented by hand to avoid a scipy dependency -- the measurement environment
    only guarantees numpy and matplotlib.
    """
    if xs.size < 3:
        return xs, ys
    # Duplicate the end points so the curve starts and ends at the data.
    px = np.concatenate([[xs[0]], xs, [xs[-1]]])
    py = np.concatenate([[ys[0]], ys, [ys[-1]]])
    out_x: list[float] = []
    out_y: list[float] = []
    for index in range(1, px.size - 2):
        p0, p1, p2, p3 = py[index - 1], py[index], py[index + 1], py[index + 2]
        x1, x2 = px[index], px[index + 1]
        for step in range(samples):
            t = step / samples
            t2, t3 = t * t, t * t * t
            # Catmull-Rom basis; keeps the curve inside the local data range so a
            # frequency count never dips below zero.
            value = 0.5 * (
                2 * p1
                + (-p0 + p2) * t
                + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2
                + (-p0 + 3 * p1 - 3 * p2 + p3) * t3
            )
            out_x.append(x1 + (x2 - x1) * t)
            out_y.append(max(0.0, value))
    out_x.append(float(xs[-1]))
    out_y.append(float(ys[-1]))
    return np.array(out_x), np.array(out_y)



def bin_edges(values: np.ndarray) -> np.ndarray:
    """Shared bin grid (Freedman–Diaconis where possible, clamped to 6..48 bins).

    Every series is binned on the *same* edges, otherwise two phenotypes would
    be drawn on different grids and their curves would not be comparable in the
    same interval -- which is the whole point of the figure.
    """
    low = float(values.min())
    high = float(values.max())
    if high <= low:
        return np.array([low - 0.5, low + 0.5])
    q1, q3 = np.percentile(values, [25, 75])
    spread = float(q3 - q1)
    if spread > 0:
        width = 2 * spread / max(1, values.size) ** (1 / 3)
        count = int(math.ceil((high - low) / width)) if width > 0 else 10
    else:
        count = 10
    count = max(6, min(48, count))
    return np.linspace(low, high, count + 1)


def class_series(values: np.ndarray, classes: np.ndarray | None,
                 names: dict[int, str]) -> list[tuple[str, np.ndarray]]:
    """Split values by phenotype, in ascending class order.

    Falls back to a single "All instances" series when the CSV has no usable
    class column, so the same figure works for single-class GL runs and for a
    mixed batch.
    """
    if classes is None or classes.size != values.size or not classes.size:
        return [("All instances", values)]
    usable = sorted({int(value) for value in classes.tolist() if value >= 0})
    if not usable:
        return [("All instances", values)]
    series: list[tuple[str, np.ndarray]] = []
    for class_id in usable:
        mask = classes == class_id
        if not mask.any():
            continue
        label = names.get(class_id) or f"class {class_id}"
        series.append((label, values[mask]))
    if len(series) == 1:
        # One phenotype: name it, but keep the wording honest about scope.
        label, group = series[0]
        if label.startswith("class "):
            return [(f"All instances ({label})", group)]
    return series


# Label chips sit just outside the axes, in the grid gap. The offset is also used
# by the width budget, so it lives here instead of being written twice.
CHIP_ANCHOR_X_GAP = 0.024
CHIP_TICK_X_GAP = 0.016


def _chip_budget_px(axis) -> float:
    """Pixels available to a chip, measured from where the chip actually starts.

    The chips are anchored at 1.024 in axes fraction, not at the axes edge, so
    the budget must be measured from that anchor. Using the raw gap overestimated
    it by 0.024 * axes width (~47px here) and the widest label ended up 1px from
    the neighbouring panel.
    """
    figure = axis.figure
    renderer = figure.canvas.get_renderer()
    box = axis.get_window_extent(renderer)
    canvas_width = figure.get_size_inches()[0] * figure.dpi

    right_limit = canvas_width
    for other in figure.axes:
        if other is axis:
            continue
        other_box = other.get_window_extent(renderer)
        if other_box.x0 >= box.x1 - 1 and other_box.x0 < right_limit:
            right_limit = other_box.x0

    anchor_x = box.x1 + CHIP_ANCHOR_X_GAP * box.width
    # 0.94 leaves a visible hairline so an anti-aliased edge never reads as touching.
    return max(box.width * 0.12, (right_limit - anchor_x) * 0.94)


def _fit_chip_font(figure, labels: list[str], budget_px: float,
                   preferred: float = 8.5, minimum: float = 5.5) -> float:
    """Pick the largest font size at which the widest chip still fits the budget.

    Measuring beats guessing: the previous version used a fixed 8.5pt and a fixed
    panel gap, so a long trait name such as `maturity_proxy: 48` ran 13px into the
    proportion panel's legend. Widths are measured on a throwaway text artist so
    the result matches what actually gets drawn.
    """
    if not labels:
        return preferred
    renderer = figure.canvas.get_renderer()
    pad_pts = 0.32 * 2 * 2          # boxstyle pad is in font units, both sides
    size = preferred
    while size >= minimum:
        widest = 0.0
        for label in labels:
            probe = figure.text(0, 0, label, fontsize=size, fontweight="bold")
            width = probe.get_window_extent(renderer).width
            probe.remove()
            widest = max(widest, width)
        # Padding scales with font size, so add it after measuring the glyphs.
        if widest + pad_pts * size * figure.dpi / 72 * 0.5 <= budget_px:
            return size
        size -= 0.3
    return minimum


def _place_end_labels(axis, entries, top: float, span: float) -> None:
    """Right-margin label chips for each series, pushed apart so they never overlap.

    `entries` is a list of (colour, label, y_value). This imitates the end-of-line
    chips in the ECharts demo: a white rounded box with dark text sitting just
    outside the plotting area, connected to the curve by a short colour tick.

    The chip is anchored at each series' **peak**, not its last point. A seed-size
    distribution tails off to one or two instances at the right end, so anchoring
    at the tail would stack every chip on the baseline.
    """
    if not entries:
        return
    items = sorted(entries, key=lambda item: item[2])
    gap = max(top * 0.075, 1e-9)
    placed: list[float] = []
    previous = -math.inf
    for _, _, y_value in items:
        y = max(y_value, previous + gap)
        placed.append(y)
        previous = y
    # If the stack overflowed the axes, slide the whole block down and re-clamp.
    overflow = placed[-1] - top * 0.96
    if overflow > 0:
        placed = [max(value - overflow, gap * 0.6) for value in placed]

    for (color, _, _), y in zip(items, placed):
        # Both endpoints must share one coordinate frame, otherwise the connector
        # is drawn from the right edge back to the left one and reads as a series.
        axis.annotate(
            "", xy=(1.0, y), xycoords=("axes fraction", "data"),
            xytext=(1.0 + CHIP_TICK_X_GAP, y), textcoords=("axes fraction", "data"),
            arrowprops=dict(arrowstyle="-", color=color, linewidth=1.0, alpha=0.9),
            annotation_clip=False, zorder=7,
        )

    # Size the chips to the free space, not to a hard-coded 8.5pt: the grid gap
    # belongs to the layout while the label length comes from the data, and the
    # two used to disagree (a 19-character trait name ran into the neighbouring
    # panel). Measuring is cheap here -- one probe per label.
    labels = [label for _, label, _ in items]
    budget = _chip_budget_px(axis)
    font_size = _fit_chip_font(axis.figure, labels, budget)

    for (color, label, _), y in zip(items, placed):
        axis.text(1.0 + CHIP_ANCHOR_X_GAP, y, label, transform=axis.get_yaxis_transform(),
                  color="#0A1020", fontsize=font_size, fontweight="bold",
                  ha="left", va="center", clip_on=False, zorder=8,
                  bbox=dict(boxstyle="round,pad=0.30,rounding_size=0.32",
                            facecolor="white", edgecolor="none", alpha=0.94))


def draw_distribution(axis, values, band, lower, upper, metric,
                      classes=None, names=None) -> None:
    names = names or {}
    name, unit = metric_label(metric)
    stats = summarise(values)
    edges = bin_edges(values)
    series = class_series(values, classes, names)

    low, high = float(edges[0]), float(edges[-1])
    span = high - low if high > low else 1.0

    # Series are drawn side by side, not stacked, so the y ceiling must come from
    # the tallest single curve -- summing them would leave the plot mostly empty.
    highest = 1
    peaks: list[tuple[str, str, float]] = []
    for index, (label, group) in enumerate(series):
        counts, _ = np.histogram(group, bins=edges)
        highest = max(highest, int(counts.max()))
        color = SERIES_COLORS[index % len(SERIES_COLORS)]
        # Plot at bin *centres* so the smoothed line spans the same data range as
        # the bins; using edges would push each curve half a bin wide.
        centres = (edges[:-1] + edges[1:]) / 2
        # Anchor both ends at zero: a frequency curve that stops mid-air at its
        # first/last bin centre looks like the data continues off-screen.
        anchor_x = np.concatenate([[low], centres, [high]])
        anchor_y = np.concatenate([[0.0], counts.astype(float), [0.0]])
        smooth_x, smooth_y = _catmull_rom(anchor_x, anchor_y)
        axis.plot(smooth_x, smooth_y, color=color, linewidth=2.0,
                  solid_capstyle="round", solid_joinstyle="round", zorder=4)
        peaks.append((color, f"{label}: {int(counts.sum())}", float(counts.max())))

    top = float(highest) * 1.16
    axis.set_ylim(0, top)
    # Right margin is reserved for the label chips; without it they overlap the
    # plot area or get clipped by the figure edge.
    axis.set_xlim(low - span * 0.02, high + span * 0.02)

    # Band edges: two dashed rules, each annotated with a white chip so the cut
    # points stay readable without shading the whole interval.
    stagger = (lower is not None and upper is not None
               and abs(upper - lower) / span < 0.45)
    for edge, tag, height in ((lower, "min", 1.0), (upper, "max", 0.88 if stagger else 1.0)):
        if edge is None:
            continue
        axis.axvline(edge, color=COLOR_BAND, linestyle=(0, (4, 4)),
                     linewidth=1.2, alpha=0.85, zorder=6)
        right_side = (edge - low) / span > 0.5
        axis.text(edge, top * height, f"{tag} {edge:g}",
                  color="#0A1020", fontsize=8.2, fontweight="bold",
                  ha="right" if right_side else "left", va="bottom",
                  rotation=0, zorder=7,
                  bbox=dict(boxstyle="round,pad=0.26,rounding_size=0.3",
                            facecolor=COLOR_BAND, edgecolor="none", alpha=0.92))

    # Median: a faint dotted rule; the number already appears in the footer, so it
    # only needs a small mark here to avoid competing with the series chips.
    axis.axvline(stats["median"], color=COLOR_TEXT_DIM, linestyle=(0, (1, 3)),
                 linewidth=1.0, alpha=0.7, zorder=5)

    _place_end_labels(axis, peaks, top, span)

    axis.set_xlabel(f"{name}" + (f" ({unit})" if unit else ""),
                    fontsize=10, color=COLOR_TEXT_DIM, labelpad=8)
    axis.set_ylabel("Instance count", fontsize=10, color=COLOR_TEXT_DIM, labelpad=8)
    axis.set_title(
        f"$N$ = {stats['n']}   ·   $f$ = {band['inside']} in band"
        + (f"   ·   {len(series)} phenotypes" if len(series) > 1 else ""),
        fontsize=10.5, color=COLOR_TEXT, loc="left", pad=12)
    # Sparse x ticks, like the demo: a handful of round values rather than every bin.
    axis.xaxis.set_major_locator(MaxNLocator(nbins=7, prune=None))
    axis.yaxis.set_major_locator(MaxNLocator(nbins=6, integer=True))
    style_axis(axis)


def read_multi(path: Path, metrics: list[str]) -> list[tuple[str, np.ndarray]]:
    """Read several metric columns in one pass, skipping blanks per column.

    Returned in the order requested. A metric with no numeric values at all is
    reported by the caller rather than silently dropped, because a typo in a
    column name would otherwise just make a curve disappear from the figure.
    """
    wanted = list(dict.fromkeys(metrics))          # de-duplicate, keep order
    buckets: dict[str, list[float]] = {name: [] for name in wanted}
    with path.open(newline="", encoding="utf-8") as handle:
        reader = csv.DictReader(handle)
        header = reader.fieldnames or []
        unknown = [name for name in wanted if name not in header]
        if unknown:
            available = ", ".join(header) or "(no columns)"
            raise ValueError(f"column(s) {unknown} not in {path.name}; available: {available}")
        for row in reader:
            for name in wanted:
                raw = (row.get(name) or "").strip()
                if not raw or raw.upper() == "NA":
                    continue
                try:
                    value = float(raw)
                except ValueError:
                    continue
                if math.isfinite(value):
                    buckets[name].append(value)
    empty = [name for name in wanted if not buckets[name]]
    if empty:
        raise ValueError(f"column(s) {empty} have no numeric values in {path.name}")
    return [(name, np.array(buckets[name], dtype=np.float64)) for name in wanted]


def units_of(metrics: list[str]) -> set[str]:
    """Distinct units across the metrics, so the caller can flag a mixed axis."""
    return {metric_label(name)[1] for name in metrics}


def _shared_edges(series, normalized: bool) -> np.ndarray:
    """One bin grid for every trait.

    Counts per bin are only comparable when the bins are identical. The bin
    *width* is the median of each trait's own Freedman–Diaconis width, so no
    single trait dictates the resolution for all of them.
    """
    widths = []
    low = math.inf
    high = -math.inf
    for _, values in series:
        data = values
        if normalized:
            span = float(data.max() - data.min())
            data = (data - data.min()) / span if span > 0 else np.zeros_like(data)
        low = min(low, float(data.min()))
        high = max(high, float(data.max()))
        q1, q3 = np.percentile(data, [25, 75])
        spread = float(q3 - q1)
        count = data.size
        if spread > 0 and count > 1:
            widths.append(2 * spread / count ** (1 / 3))
    if high <= low:
        return np.array([low - 0.5, low + 0.5])
    width = float(np.median(widths)) if widths else (high - low) / 12
    if not math.isfinite(width) or width <= 0:
        width = (high - low) / 12
    bins = int(math.ceil((high - low) / width))
    bins = max(8, min(40, bins))
    return np.linspace(low, high, bins + 1)


def effective_normalize(metrics: list[str] | None, normalize: bool) -> bool:
    """Whether normalisation actually applies.

    Normalisation only means something when several traits share one axis. With a
    single trait the figure keeps raw units (there is nothing to compare against),
    and the payload must agree — otherwise the PNG would be in millimetres while
    the interactive preview drew a 0–1 axis from the same numbers, and both would
    look plausible. So both paths ask this one function.
    """
    unique = list(dict.fromkeys(metrics or []))
    return bool(normalize) and len(unique) > 1


def draw_multi_trait(axis, series, lower, upper, primary, normalized: bool) -> None:
    """Overlay several traits, one colour each, on a shared axis.

    Two honest modes:
      * raw (default)  -- all traits drawn in their own units. Only meaningful
        when the traits share a unit (e.g. length vs width, both mm). Mixing mm
        with a 0..1 ratio on one axis is a shape comparison at best, so the
        caller is expected to warn about it.
      * normalized     -- each trait min-max scaled to 0..1 first. This makes
        shapes comparable across any units, at the cost of hiding absolute
        magnitudes (which the per-trait chip still reports as a range).
    """
    edges = _shared_edges(series, normalized)
    low, high = float(edges[0]), float(edges[-1])
    span = high - low if high > low else 1.0
    centres = (edges[:-1] + edges[1:]) / 2

    highest = 1
    peaks: list[tuple[str, str, float]] = []
    primary_scale = None
    for index, (label, values) in enumerate(series):
        data = values
        if normalized:
            lo, hi = float(values.min()), float(values.max())
            primary_scale = (lo, hi) if label == primary else primary_scale
            data = (values - lo) / (hi - lo) if hi > lo else np.zeros_like(values)
        counts, _ = np.histogram(data, bins=edges)
        highest = max(highest, int(counts.max()))
        color = SERIES_COLORS[index % len(SERIES_COLORS)]
        anchor_x = np.concatenate([[low], centres, [high]])
        anchor_y = np.concatenate([[0.0], counts.astype(float), [0.0]])
        smooth_x, smooth_y = _catmull_rom(anchor_x, anchor_y)
        axis.plot(smooth_x, smooth_y, color=color, linewidth=2.0,
                  solid_capstyle="round", solid_joinstyle="round", zorder=4)
        if normalized:
            tag = f"{label}: {int(counts.sum())}"
        else:
            tag = f"{label}: {int(counts.sum())}"
        peaks.append((color, tag, float(counts.max())))

    top = float(highest) * 1.16
    axis.set_ylim(0, top)
    axis.set_xlim(low - span * 0.02, high + span * 0.02)

    # The band is defined for one metric only. Mapping its edges through the
    # primary trait's own scale keeps it in the same coordinate as the curve it
    # belongs to; on the other curves it is just a reference line.
    if lower is not None or upper is not None:
        band_lo, band_hi = lower, upper
        if normalized and primary_scale is not None:
            lo, hi = primary_scale
            band_lo = None if lower is None else (lower - lo) / (hi - lo) if hi > lo else 0.0
            band_hi = None if upper is None else (upper - lo) / (hi - lo) if hi > lo else 1.0
        for edge, tag_value, height in ((band_lo, lower, 1.0), (band_hi, upper, 0.88)):
            if edge is None:
                continue
            axis.axvline(edge, color=COLOR_BAND, linestyle=(0, (4, 4)),
                         linewidth=1.2, alpha=0.85, zorder=6)
            right_side = (edge - low) / span > 0.5
            axis.text(edge, top * height, f"{tag_value:g}",
                      color="#0A1020", fontsize=8.2, fontweight="bold",
                      ha="right" if right_side else "left", va="bottom", zorder=7,
                      bbox=dict(boxstyle="round,pad=0.26,rounding_size=0.3",
                                facecolor=COLOR_BAND, edgecolor="none", alpha=0.92))

    _place_end_labels(axis, peaks, top, span)

    if normalized:
        xlabel = "Normalised value (each trait scaled to its own min–max)"
    else:
        units = units_of([label for label, _ in series])
        if len(units) == 1 and "" not in units:
            xlabel = f"Value ({next(iter(units))})"
        elif len(units) == 1:
            xlabel = "Value"
        else:
            xlabel = "Value (mixed units — compare shapes only, or use --normalize)"
    axis.set_xlabel(xlabel, fontsize=10, color=COLOR_TEXT_DIM, labelpad=8)
    axis.set_ylabel("Instance count", fontsize=10, color=COLOR_TEXT_DIM, labelpad=8)
    axis.set_title(f"$N$ = {series[0][1].size}   ·   {len(series)} traits",
                   fontsize=10.5, color=COLOR_TEXT, loc="left", pad=12)
    axis.xaxis.set_major_locator(MaxNLocator(nbins=7, prune=None))
    axis.yaxis.set_major_locator(MaxNLocator(nbins=6, integer=True))
    style_axis(axis)


def _smoothed_curve(values: np.ndarray, edges: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Histogram ``values`` on ``edges`` and smooth it through the bin centres.

    Returns ``(counts, smooth_x, smooth_y)``. Factored out because the payload now
    carries two curves per trait — the shared-grid one and a raw-unit one on that
    trait's own bins — and they must be smoothed identically or the two views
    would visibly disagree about the same data.
    """
    low, high = float(edges[0]), float(edges[-1])
    counts, _ = np.histogram(values, bins=edges)
    centres = (edges[:-1] + edges[1:]) / 2
    anchor_x = np.concatenate([[low], centres, [high]])
    anchor_y = np.concatenate([[0.0], counts.astype(float), [0.0]])
    smooth_x, smooth_y = _catmull_rom(anchor_x, anchor_y, samples=10)
    return counts, smooth_x, smooth_y


def build_series_payload(trait_series: list[tuple[str, np.ndarray]], primary: str,
                         lower: float | None, upper: float | None,
                         normalize: bool) -> dict[str, object]:
    """Everything the interactive preview needs, in one JSON blob.

    Why pre-compute the curves here instead of in the browser: the smoothing is a
    Catmull-Rom fit that must pass exactly through each bin centre, and it already
    lives in this module. Re-implementing it in JavaScript would give the preview
    and the exported PNG slightly different shapes, which is exactly the kind of
    drift that makes people distrust a figure.

    Each trait carries **two** curves, because the preview offers both views:

    * ``points`` — the shared grid the overlaid figure uses (normalised to 0–1
      when ``normalize`` is on). Clicking between traits must not change the
      silhouette, so this is the one the "all traits" screen draws too.
    * ``raw`` — that trait's own histogram in its own units, on its own
      Freedman–Diaconis bins. Only meaningful for one trait at a time; two
      different units cannot share a raw axis.

    ``values`` are included so the band can be dragged without another Python
    round-trip: the browser recomputes "inside / total" as the handles move, and
    it has to use the same closed-interval definition as ``band_statistics``.
    """
    edges = _shared_edges(trait_series, normalize)
    low, high = float(edges[0]), float(edges[-1])

    traits: list[dict[str, object]] = []
    y_max = 1
    primary_scale: tuple[float, float] | None = None

    for index, (name, values) in enumerate(trait_series):
        data = values
        lo, hi = float(values.min()), float(values.max())
        if normalize:
            data = (values - lo) / (hi - lo) if hi > lo else np.zeros_like(values)
            if name == primary:
                primary_scale = (lo, hi)
        counts, smooth_x, smooth_y = _smoothed_curve(data, edges)
        y_max = max(y_max, int(counts.max()))

        # Raw-unit curve on this trait's own bins. Binning it on the shared grid
        # would put a 0.876–0.928 circularity range into two bins of a 1.4–2.3 mm
        # grid, i.e. an invisible spike.
        raw_edges = bin_edges(values)
        raw_counts, raw_x, raw_y = _smoothed_curve(values, raw_edges)

        stats = summarise(values)
        label, unit = metric_label(name)
        traits.append({
            "name": name,
            "label": label,
            "unit": unit,
            "color": SERIES_COLORS[index % len(SERIES_COLORS)],
            "count": int(counts.sum()),
            "points": [[round(float(x), 6), round(float(y), 4)]
                       for x, y in zip(smooth_x, smooth_y)],
            "raw": {
                "xMin": float(raw_edges[0]),
                "xMax": float(raw_edges[-1]),
                "yMax": float(raw_counts.max() or 1) * 1.12,
                "points": [[round(float(x), 6), round(float(y), 4)]
                           for x, y in zip(raw_x, raw_y)],
            },
            # 拖区间要实时重算比例，所以把原始值一起给出去（本例 48 个数，可忽略）
            "values": [round(float(value), 6) for value in values],
            "stats": {
                "n": stats["n"], "min": stats["min"], "max": stats["max"],
                "mean": stats["mean"], "sd": stats["sd"], "median": stats["median"],
                "q1": stats["q1"], "q3": stats["q3"],
            },
        })

    band_lo = lower
    band_hi = upper
    if normalize and primary_scale is not None:
        lo, hi = primary_scale
        if hi > lo:
            band_lo = None if lower is None else (lower - lo) / (hi - lo)
            band_hi = None if upper is None else (upper - lo) / (hi - lo)
    band_values = dict(trait_series)[primary]
    band = band_statistics(band_values, lower, upper)
    primary_stats = summarise(band_values)
    band_label, band_unit = metric_label(primary)

    return {
        "primary": primary,
        "normalize": normalize,
        "axis": {"xMin": low, "xMax": high, "yMax": float(y_max) * 1.12},
        "band": {
            "min": band_lo, "max": band_hi,          # in axis coordinates
            "rawMin": lower, "rawMax": upper,        # in the primary metric's units
            "inside": band["inside"], "total": band["total"], "ratio": band["ratio"],
            "metric": primary, "metricLabel": band_label, "unit": band_unit,
        },
        "traits": traits,
        "primaryStats": {
            "n": primary_stats["n"], "min": primary_stats["min"], "max": primary_stats["max"],
            "mean": primary_stats["mean"], "sd": primary_stats["sd"],
            "median": primary_stats["median"], "q1": primary_stats["q1"],
            "q3": primary_stats["q3"],
        },
    }


def draw_proportion(axis, band) -> None:
    total = band["total"]
    inside = band["inside"]
    outside = band["outside"]
    inside_share = band["ratio"] * 100
    outside_share = 100 - inside_share if total else 0.0

    if inside:
        axis.barh([0], [inside_share], height=0.42, color=COLOR_INSIDE,
                  edgecolor="none", zorder=3)
    if outside:
        axis.barh([0], [outside_share], left=[inside_share], height=0.42,
                  color=COLOR_OUTSIDE, edgecolor="none", zorder=3)

    # Print f and % inside the segments when there is room; above the bar otherwise.
    if inside_share >= 12:
        axis.text(inside_share / 2, 0, f"{inside_share:.1f}%\n$f$ = {inside}",
                  ha="center", va="center", fontsize=10, color="#231A05",
                  fontweight="bold", zorder=4)
    else:
        axis.annotate(f"{inside_share:.1f}% ($f$ = {inside})",
                      xy=(inside_share / 2, 0.21), xytext=(0, 8),
                      textcoords="offset points", ha="center", fontsize=9.5,
                      color=COLOR_BAND, fontweight="bold", zorder=4)
    if outside_share >= 12:
        axis.text(inside_share + outside_share / 2, 0,
                  f"{outside_share:.1f}%\n$f$ = {outside}",
                  ha="center", va="center", fontsize=9.5, color=COLOR_TEXT,
                  zorder=4)

    axis.set_facecolor(PANEL_BG)
    axis.set_xlim(0, 100)
    axis.set_ylim(-0.75, 0.95)
    axis.set_yticks([])
    axis.set_xlabel("Share of detected instances (%)", fontsize=10.5,
                    color=COLOR_TEXT)
    axis.set_title("Proportion inside the band", fontsize=11.5,
                   color=COLOR_TEXT, loc="left", pad=8)
    axis.spines["top"].set_visible(False)
    axis.spines["right"].set_visible(False)
    axis.spines["left"].set_visible(False)
    axis.spines["bottom"].set_color(COLOR_AXIS)
    axis.tick_params(colors=COLOR_TEXT_DIM, labelsize=9, length=3)
    axis.set_yticklabels([])

    legend = axis.legend(handles=[
        Patch(facecolor=COLOR_INSIDE, label="Inside band"),
        Patch(facecolor=COLOR_OUTSIDE, label="Outside band"),
    ], frameon=False, fontsize=8.5, loc="upper center", ncol=2,
        labelcolor=COLOR_TEXT)
    legend.set_zorder(10)


def draw(features: Path, metric: str, lower: float | None, upper: float | None,
         output: Path, title: str = "", metrics: list[str] | None = None,
         normalize: bool = False, font: str | None = None) -> dict[str, object]:
    """Render the grading figure.

    Two layouts, chosen by `metrics`:
      * one metric  -> histogram split by phenotype (each class its own colour)
      * several     -> overlaid trait distributions (each trait its own colour),
        which is what "one figure, several traits" means. Phenotype colouring is
        dropped in that mode: colouring by both trait and class at once would
        need 15 x 15 colours and read as noise.
    """
    multi = bool(metrics) and len(dict.fromkeys(metrics)) > 1
    # 单个性状时归一化没有对象可比，硬开会让 PNG 与预览 payload 各说各话
    normalize = effective_normalize(metrics, normalize)
    trait_series: list[tuple[str, np.ndarray]] = []
    if multi:
        trait_series = read_multi(features, list(dict.fromkeys(metrics)))
        primary = metric if metric in {name for name, _ in trait_series} else trait_series[0][0]
        values = dict(trait_series)[primary]
        classes: np.ndarray | None = None
        names = names_for(features)
    else:
        primary = metric
        values, classes = read_rows(features, metric)
        names = names_for(features)
    band = band_statistics(values, lower, upper)
    stats = summarise(values)
    series = class_series(values, classes, names)

    # 列名与类别名会原样画到图上。含中文就先换字体，否则是一排方框。
    chosen_font = ensure_font(metric_label(primary)[0], title, *names.values(),
                              *[name for name, _ in series], override=font)

    figure = plt.figure(figsize=(11.4, 4.4), dpi=300, facecolor=BG)
    # Three constraints at once: the left panel needs room for four or five
    # crossing curves, the gap between panels is where the label chips live, and
    # the canvas has no business holding an empty 450 px margin on the right.
    grid = figure.add_gridspec(1, 2, width_ratios=[3.0, 1], wspace=0.45,
                               left=0.05, right=0.98, top=0.84, bottom=0.22)

    name, unit = metric_label(primary)
    edge_low = "−∞" if lower is None else f"{lower:g}"
    edge_high = "+∞" if upper is None else f"{upper:g}"
    band_text = f"{name} ∈ [{edge_low}, {edge_high}]" + (f" {unit}" if unit else "")

    figure.suptitle(title or f"Grade: {band_text}", x=0.055, y=0.955,
                    ha="left", fontsize=12.5, color="#FFFFFF", fontweight="bold")

    # Both axes must exist before anything is drawn: the chip width budget is
    # derived from the neighbouring axes' position, and creating the proportion
    # panel afterwards made the budget fall back to the canvas edge (the chips
    # then kept the full font size and ran to within 1px of the panel).
    distribution_axis = figure.add_subplot(grid[0, 0])
    proportion_axis = figure.add_subplot(grid[0, 1])

    if multi:
        draw_multi_trait(distribution_axis, trait_series, lower, upper, primary, normalize)
    else:
        draw_distribution(distribution_axis, values, band, lower, upper, primary,
                          classes=classes, names=names)
    draw_proportion(proportion_axis, band)

    # Footer: everything a reader needs to recompute the percentage.
    summary = (
        f"$N$ = {stats['n']} instances   ·   "
        f"$M$ = {stats['mean']:.4g}, $SD$ = {stats['sd']:.4g}   ·   "
        f"$Mdn$ = {stats['median']:.4g} [IQR {stats['q1']:.4g}–{stats['q3']:.4g}]   ·   "
        f"range {stats['min']:.4g}–{stats['max']:.4g}   ·   "
        f"inside band $f$ = {band['inside']}/{band['total']} ({band['ratio'] * 100:.1f}%)"
    )
    figure.text(0.055, 0.052, summary, fontsize=8.5, color=COLOR_TEXT,
                ha="left", va="center")
    if multi:
        units = units_of([label for label, _ in trait_series])
        mixed = len(units) > 1
        note = (f"Each colour is one trait ({len(trait_series)} shown).  "
                f"Band and footer statistics apply to {primary} only.")
        if mixed and not normalize:
            note += ("  Traits carry different units, so the x axis mixes them: "
                     "compare shapes, or pass --normalize for a 0–1 axis.")
        elif mixed and normalize:
            note += "  Each trait is scaled to its own min–max so shapes are comparable."
        footer_note = note
    else:
        phenotype_note = (
            f"Each colour is one phenotype ({len(series)} in this batch)."
            if len(series) > 1 else
            "Single phenotype in this batch."
        )
        footer_note = (f"Metric: {primary}.  {phenotype_note}  Band chosen manually; instances "
                       f"outside the band are not failures, they are the remainder of the batch.")
    figure.text(0.055, 0.020, footer_note,
                fontsize=7.8, color=COLOR_TEXT_DIM, ha="left", va="center")

    output.parent.mkdir(parents=True, exist_ok=True)
    figure.savefig(output, dpi=300, facecolor=BG)
    plt.close(figure)

    return {
        "metric": primary,
        "metrics": [label for label, _ in trait_series] if multi else [primary],
        "min": lower,
        "max": upper,
        "output": str(output),
        # 实际用到的字体：中文标签时会是系统里的中文字体族名，否则 None（DejaVu Sans）。
        # 带出去是为了让调用方能在字缺失（换机没装中文字体）时给出提示而不是静默出方框。
        "font": chosen_font,
        "figure_px": [int(figure.get_size_inches()[0] * 300), int(figure.get_size_inches()[1] * 300)],
        "total": band["total"],
        "inside": band["inside"],
        "outside": band["outside"],
        "ratio": band["ratio"],
        "phenotypes": [label for label, _ in series],
        "stats": {"n": stats["n"], "mean": stats["mean"], "sd": stats["sd"],
                  "median": stats["median"], "q1": stats["q1"], "q3": stats["q3"],
                  "min": stats["min"], "max": stats["max"]},
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--features", type=Path, required=True, help="features.csv")
    parser.add_argument("--metric", required=True,
                        help="column to grade on (also the band's metric in multi-trait mode)")
    parser.add_argument("--metrics", default="",
                        help="comma-separated traits to overlay, e.g. "
                             "feret_max_mm,feret_min_mm,equivalent_diameter_mm")
    parser.add_argument("--normalize", action="store_true",
                        help="min-max scale each trait to 0..1 so different units "
                             "can be compared by shape")
    parser.add_argument("--min", dest="lower", type=float, default=None, help="band lower edge (inclusive)")
    parser.add_argument("--max", dest="upper", type=float, default=None, help="band upper edge (inclusive)")
    parser.add_argument("--output", type=Path, required=True, help="output PNG")
    parser.add_argument("--title", default="", help="optional figure title")
    parser.add_argument("--json-out", type=Path, default=None,
                        help="also write the interactive preview payload here")
    parser.add_argument("--font", default=None,
                        help="font family name or .ttf/.ttc path; by default a system CJK "
                             "font is used automatically when labels contain Chinese")
    args = parser.parse_args()

    if args.lower is not None and args.upper is not None and args.lower > args.upper:
        raise SystemExit(f"--min ({args.lower}) must not exceed --max ({args.upper})")

    metrics = [name.strip() for name in args.metrics.split(",") if name.strip()]
    result = draw(args.features, args.metric, args.lower, args.upper, args.output,
                  args.title, metrics=metrics or None, normalize=args.normalize,
                  font=args.font)
    print(f"figure saved: {result['output']}")
    print(f"traits      : {', '.join(result['metrics'])}")
    print(f"inside band: {result['inside']}/{result['total']} = {result['ratio'] * 100:.2f}%")
    # 中文标签但没找到中文字体时，图上是方框而不是字。不提示的话没人会发现。
    if needs_cjk(result["metric"], args.title) and not result["font"]:
        print("warning     : 标签含中文但系统里没找到中文字体，图上会显示为方框；"
              "请安装字体或用 --font 指定", file=sys.stderr)
    elif result["font"]:
        print(f"font        : {result['font']}")

    if args.json_out is not None:
        # Build the same series the figure used, so the interactive view and the
        # PNG cannot disagree about binning or smoothing.
        chosen = metrics or [args.metric]
        if len(dict.fromkeys(chosen)) > 1:
            traits = read_multi(args.features, list(dict.fromkeys(chosen)))
        else:
            traits = [(args.metric, read_metric(args.features, args.metric))]
        payload = build_series_payload(traits, args.metric, args.lower, args.upper,
                                      effective_normalize(chosen, args.normalize))
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        print(f"preview json: {args.json_out}")


if __name__ == "__main__":
    main()
