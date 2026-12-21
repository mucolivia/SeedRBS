"""Feret (caliper) diameters --- the proper way to measure seed length and width.

Why not the bounding box: `cv2.boundingRect` returns an **axis-aligned** box,
so a seed lying at 45 degrees measures ~1.41x too large on both sides. Seed
morphology needs the caliper diameters instead:

    max Feret (length) = largest distance between two parallel supporting lines
    min Feret (width)  = smallest such distance

For a convex polygon the maximum is simply the longest vertex-to-vertex
distance, and the minimum is attained with one supporting line collinear with
a hull edge (the classic rotating-calipers result). Both are computed here with
numpy only, so this module is testable without OpenCV.
"""
from __future__ import annotations

import math

import numpy as np

# Hulls bigger than this are decimated before the O(n^2) max-Feret step.
# A seed contour never needs more, and the random sub-sampling is seeded.
MAX_HULL_POINTS = 512


def convex_hull(points: np.ndarray) -> np.ndarray:
    """Andrew's monotone chain. points: (N,2) -> hull vertices in counter-clockwise order.

    The closing vertex is *not* repeated, so a triangle returns 3 rows.
    """
    array = np.asarray(points, dtype=np.float64)
    if array.ndim != 2 or array.shape[1] != 2:
        raise ValueError("expected an Nx2 array of points")
    if array.shape[0] <= 2:
        return array.copy()

    ordered = array[np.lexsort((array[:, 1], array[:, 0]))]
    # Drop exact duplicates: they would create zero-length edges.
    # np.diff yields N-1 rows, so the first point is always kept explicitly.
    if ordered.shape[0] > 1:
        keep = np.ones(ordered.shape[0], dtype=bool)
        keep[1:] = np.any(np.diff(ordered, axis=0) != 0, axis=1)
        ordered = ordered[keep]
    if ordered.shape[0] <= 2:
        return ordered

    def half(sequence: np.ndarray) -> list[np.ndarray]:
        stack: list[np.ndarray] = []
        for point in sequence:
            while len(stack) >= 2:
                origin = stack[-2]
                a = stack[-1] - origin
                b = point - origin
                if a[0] * b[1] - a[1] * b[0] <= 0:   # not a left turn
                    stack.pop()
                    continue
                break
            stack.append(point)
        return stack

    lower = half(ordered)
    upper = half(ordered[::-1])
    hull = lower[:-1] + upper[:-1]
    return np.array(hull, dtype=np.float64)


def feret_diameters(points: np.ndarray) -> dict[str, float]:
    """Max/min caliper diameters of a point set (usually a region contour).

    Returns:
        feret_max_px     longest caliper diameter (seed length)
        feret_min_px     shortest caliper diameter (seed width)
        feret_ratio      max / min, 1.0 = as round as possible
        feret_angle_deg  orientation of the max-Feret axis, degrees in [0, 180)

    Degenerate inputs return zeros rather than raising: a 1-2 pixel mask is a
    detection problem to report, not a reason to fail the whole batch.
    """
    empty = {"feret_max_px": 0.0, "feret_min_px": 0.0,
             "feret_ratio": 0.0, "feret_angle_deg": 0.0}

    array = np.asarray(points, dtype=np.float64)
    if array.size == 0:
        return empty
    array = array.reshape(-1, 2)

    hull = convex_hull(array)
    if hull.shape[0] < 2:
        return empty
    if hull.shape[0] == 2:
        length = float(np.linalg.norm(hull[1] - hull[0]))
        return {
            "feret_max_px": length,
            "feret_min_px": 0.0,
            "feret_ratio": 0.0,
            "feret_angle_deg": _angle_deg(hull[0], hull[1]),
        }

    if hull.shape[0] > MAX_HULL_POINTS:
        step = int(math.ceil(hull.shape[0] / MAX_HULL_POINTS))
        hull = hull[::step]

    # --- max Feret: longest vertex pair --------------------------------
    deltas = hull[:, None, :] - hull[None, :, :]
    distances = np.hypot(deltas[:, :, 0], deltas[:, :, 1])
    flat = int(np.argmax(distances))
    i, j = np.unravel_index(flat, distances.shape)
    feret_max = float(distances[i, j])
    angle = _angle_deg(hull[i], hull[j])

    # --- min Feret: thinnest supporting strip, one side on a hull edge --
    feret_min = feret_max
    count = hull.shape[0]
    for index in range(count):
        start = hull[index]
        edge = hull[(index + 1) % count] - start
        norm = float(np.hypot(edge[0], edge[1]))
        if norm < 1e-12:
            continue
        # Unit normal of this edge; the strip width is the spread of the
        # projections of every other vertex onto it.
        normal = np.array([-edge[1], edge[0]]) / norm
        projections = (hull - start) @ normal
        width = float(projections.max() - projections.min())
        if 0.0 < width < feret_min:
            feret_min = width

    if feret_min <= 0.0 or feret_min > feret_max:
        feret_min = feret_max

    return {
        "feret_max_px": feret_max,
        "feret_min_px": feret_min,
        "feret_ratio": float(feret_max / feret_min) if feret_min else 0.0,
        "feret_angle_deg": angle,
    }


def _angle_deg(start: np.ndarray, end: np.ndarray) -> float:
    """Axis orientation in degrees, folded into [0, 180) since an axis has no head."""
    angle = math.degrees(math.atan2(end[1] - start[1], end[0] - start[0]))
    angle %= 180.0
    return float(angle)
