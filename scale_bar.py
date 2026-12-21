"""Detect the red scale bar printed in a corner of a seed image.

The GL / FQ / HL / HG images carry a red bar labelled ``1000um`` in the
bottom-right corner. Its pixel length is the only thing that turns pixel
measurements into millimetres, so it has to be read per image: the same crop
can be shot or resized at different magnifications (e.g. HG files tagged
``_scale07`` carry a bar ~70% as long as the untagged ones).

Why a plain colour rule instead of OCR: the label text is small and the JPEG is
heavily compressed, but the *bar itself* is unmistakable -- a long, solid,
saturated red horizontal stroke. Seeds are brown/olive (R-G is only 20~40), so a
strict "R high, G and B low" test separates them cleanly without ever needing to
read the digits.

Corners: by default only the bottom-right is searched, which is where the
cameras put the bar. Callers that read images with a decoder that ignores EXIF
(OpenCV does) may find the bar in another corner after a rotation, so
`corners` accepts several anchors and the first hit wins.

Only numpy is imported so this module stays testable without OpenCV or
Ultralytics installed.
"""
from __future__ import annotations

import numpy as np

# Corner search window, as a fraction of image size. The bar never leaves it.
CORNER_TOP = 0.72
CORNER_LEFT = 0.55

# Every corner, in the order the cameras are most likely to have used one.
ALL_CORNERS = (
    ("bottom", "right"),
    ("bottom", "left"),
    ("top", "right"),
    ("top", "left"),
)
DEFAULT_CORNERS = (("bottom", "right"),)

# "Pure red" thresholds. Seeds sit far below these on G and B.
RED_MIN = 150
GREEN_MAX = 95
BLUE_MAX = 95

# A red blob smaller than this is noise, not a scale bar.
MIN_RED_PIXELS = 60

# The bar is a solid stroke: long and continuous. Text glyphs break it up.
MIN_SPAN_PX = 40
MIN_FILL = 0.85

# The bar is also *thin*. A colour-checker card contains large saturated red
# patches, and its top-left corner entry is a solid block hundreds of pixels
# tall -- long and continuous, so span+fill alone would accept it. Rejecting
# thick strokes is what separates a printed scale bar from a red swatch.
MAX_STROKE_THICKNESS_PX = 16
MAX_STROKE_THICKNESS_RATIO = 0.15

# The bar is *pure* red; red/orange seeds are not. Measured on real data, the
# median green of a true bar is 5~16 while reddish seeds and colour-card
# swatches sit at 52~92 -- a clean gap, so the stroke colour itself is checked
# rather than tightening the mask (that would shave edge pixels off the bar and
# shorten the span, which is exactly the number the calibration depends on).
MAX_STROKE_MEDIAN_GREEN = 35
MAX_STROKE_MEDIAN_BLUE = 45

# Printed value of the bar. Every current dataset uses 1000 um.
BAR_UM = 1000.0


def red_mask(image_bgr: np.ndarray) -> np.ndarray:
    """Boolean mask of saturated red pixels. Input is BGR (OpenCV order)."""
    blue = image_bgr[:, :, 0].astype(np.int16)
    green = image_bgr[:, :, 1].astype(np.int16)
    red = image_bgr[:, :, 2].astype(np.int16)
    return (red >= RED_MIN) & (green <= GREEN_MAX) & (blue <= BLUE_MAX)


def _corner_bounds(height: int, width: int, vertical: str, horizontal: str) -> tuple[slice, slice]:
    """Row/column slices covering one corner search window."""
    if vertical == "bottom":
        rows = slice(int(height * CORNER_TOP), height)
    elif vertical == "top":
        rows = slice(0, int(height * (1.0 - CORNER_TOP)))
    else:
        raise ValueError(f"vertical must be 'top' or 'bottom', got {vertical!r}")

    if horizontal == "right":
        columns = slice(int(width * CORNER_LEFT), width)
    elif horizontal == "left":
        columns = slice(0, int(width * (1.0 - CORNER_LEFT)))
    else:
        raise ValueError(f"horizontal must be 'left' or 'right', got {horizontal!r}")

    return rows, columns


def _stroke_thickness(mask: np.ndarray, y: int, x0: int, x1: int) -> int:
    """Vertical extent of the stroke that runs through row y across x0..x1."""
    height = mask.shape[0]

    def solid(row: int) -> bool:
        columns = np.flatnonzero(mask[row, x0:x1 + 1])
        return columns.size >= (x1 - x0 + 1) * MIN_FILL

    top = y
    while top - 1 >= 0 and solid(top - 1):
        top -= 1
    bottom = y
    while bottom + 1 < height and solid(bottom + 1):
        bottom += 1
    return bottom - top + 1


def _is_thin_enough(thickness: int, span: int) -> bool:
    return thickness <= max(MAX_STROKE_THICKNESS_PX, span * MAX_STROKE_THICKNESS_RATIO)


def _stroke_colour(crop_bgr: np.ndarray, y: int, x0: int, x1: int,
                   thickness: int) -> tuple[float, float] | None:
    """Median green/blue of the pixels that actually fired the red mask."""
    band = crop_bgr[y:y + max(1, thickness), x0:x1 + 1]
    if band.size == 0:
        return None
    blue = band[:, :, 0].astype(np.int16).ravel()
    green = band[:, :, 1].astype(np.int16).ravel()
    red = band[:, :, 2].astype(np.int16).ravel()
    keep = (red >= RED_MIN) & (green <= GREEN_MAX) & (blue <= BLUE_MAX)
    if not keep.any():
        return None
    return float(np.median(green[keep])), float(np.median(blue[keep]))


def _is_pure_red(green: float, blue: float) -> bool:
    return green <= MAX_STROKE_MEDIAN_GREEN and blue <= MAX_STROKE_MEDIAN_BLUE


def _solid_strokes(mask: np.ndarray) -> list[dict]:
    """Every horizontal run that could be a bar, longest first."""
    candidates = []
    for y in range(mask.shape[0]):
        columns = np.flatnonzero(mask[y])
        if columns.size < MIN_SPAN_PX:
            continue
        span = int(columns[-1] - columns[0] + 1)
        if span < MIN_SPAN_PX:
            continue
        fill = float(columns.size) / span
        if fill < MIN_FILL:
            continue
        candidates.append({
            "bar_px": span,
            "x0": int(columns[0]),
            "x1": int(columns[-1]),
            "y": int(y),
            "fill": round(fill, 4),
        })
    # Longest first, then pick the first thin one: a colour swatch may be longer
    # than a real bar, so "longest" alone is not a safe tie-break.
    candidates.sort(key=lambda item: (-item["bar_px"], item["y"]))
    return candidates


def detect_scale_bar(image_bgr: np.ndarray, bar_um: float = BAR_UM,
                     corners=DEFAULT_CORNERS) -> dict | None:
    """Return the scale bar geometry, or None when one cannot be found.

    Args:
        image_bgr: HxWx3 BGR array (OpenCV order).
        bar_um:    printed length of the bar, in micrometres.
        corners:   iterable of (vertical, horizontal) anchors to search, e.g.
                   ``ALL_CORNERS``. The first corner holding a valid stroke wins.

    Result keys:
        bar_px        pixel length of the bar
        bar_um        physical length printed next to it (1000)
        px_per_um     bar_px / bar_um
        px_per_mm     px_per_um * 1000
        x0, x1, y     bar endpoints in full-image coordinates
        fill          continuity ratio (1.0 = unbroken stroke)
        corner        which anchor matched, as "bottom-right" etc.
    """
    if image_bgr.ndim != 3 or image_bgr.shape[2] < 3:
        raise ValueError("expected an HxWx3 BGR image")

    height, width = image_bgr.shape[:2]
    # Slice first, then threshold: a full-frame int16 conversion of a 4000x6000
    # photo costs ~140 MB, while the corner window alone is a few MB.
    for vertical, horizontal in corners:
        rows, columns = _corner_bounds(height, width, vertical, horizontal)
        crop = image_bgr[rows, columns]
        mask = red_mask(crop)
        best = None
        for candidate in _solid_strokes(mask):
            thickness = _stroke_thickness(mask, candidate["y"], candidate["x0"], candidate["x1"])
            if not _is_thin_enough(thickness, candidate["bar_px"]):
                continue
            colour = _stroke_colour(crop, candidate["y"], candidate["x0"],
                                    candidate["x1"], thickness)
            if colour is None or not _is_pure_red(*colour):
                continue
            best = dict(candidate, thickness=thickness, median_green=colour[0],
                        median_blue=colour[1])
            break
        if best is None:
            continue
        # Shift back to full-image coordinates so callers can draw on the photo.
        best["x0"] += columns.start
        best["x1"] += columns.start
        best["y"] += rows.start
        best["bar_um"] = float(bar_um)
        best["px_per_um"] = best["bar_px"] / float(bar_um)
        best["px_per_mm"] = best["px_per_um"] * 1000.0
        best["corner"] = f"{vertical}-{horizontal}"
        return best

    return None
