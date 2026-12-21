"""Tests for shape_metrics (numpy only --- no OpenCV or Ultralytics needed).

Run: python shape_metrics_test.py     (or python -m unittest shape_metrics_test)
"""
from __future__ import annotations

import math
import unittest

import numpy as np

from shape_metrics import convex_hull, feret_diameters

SQRT2 = math.sqrt(2.0)


def rectangle(width: float, height: float, rotation_deg: float = 0.0) -> np.ndarray:
    """Axis-aligned rectangle, optionally rotated about its centre."""
    corners = np.array([[0.0, 0.0], [width, 0.0], [width, height], [0.0, height]])
    if not rotation_deg:
        return corners
    centre = np.array([width / 2.0, height / 2.0])
    theta = math.radians(rotation_deg)
    rotation = np.array([[math.cos(theta), -math.sin(theta)],
                         [math.sin(theta), math.cos(theta)]])
    return (corners - centre) @ rotation.T + centre


def circle(radius: float, samples: int = 64) -> np.ndarray:
    angles = np.linspace(0.0, 2.0 * math.pi, samples, endpoint=False)
    return np.column_stack([radius * np.cos(angles), radius * np.sin(angles)])


class ConvexHullTest(unittest.TestCase):
    def test_square_hull_has_four_vertices(self):
        hull = convex_hull(rectangle(10, 10))
        self.assertEqual(hull.shape, (4, 2))

    def test_interior_points_are_dropped(self):
        points = np.vstack([rectangle(10, 10), [[5.0, 5.0], [2.0, 8.0]]])
        self.assertEqual(convex_hull(points).shape, (4, 2))

    def test_duplicate_points_do_not_create_zero_edges(self):
        points = np.array([[0.0, 0.0], [0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0], [10.0, 10.0]])
        self.assertEqual(convex_hull(points).shape, (4, 2))

    def test_collinear_points_collapse_to_two(self):
        hull = convex_hull(np.array([[0.0, 0.0], [1.0, 1.0], [2.0, 2.0], [3.0, 3.0]]))
        self.assertEqual(hull.shape, (2, 2))

    def test_hull_is_counter_clockwise(self):
        hull = convex_hull(rectangle(10, 6))
        # Shoelace area is positive only when the winding is counter-clockwise.
        x, y = hull[:, 0], hull[:, 1]
        area = 0.5 * np.sum(x * np.roll(y, -1) - np.roll(x, -1) * y)
        self.assertGreater(area, 0.0)

    def test_rejects_bad_shape(self):
        with self.assertRaises(ValueError):
            convex_hull(np.zeros((5, 3)))


class FeretDiametersTest(unittest.TestCase):
    def test_square(self):
        result = feret_diameters(rectangle(10, 10))
        self.assertAlmostEqual(result["feret_max_px"], 10 * SQRT2, places=6)
        self.assertAlmostEqual(result["feret_min_px"], 10.0, places=6)
        self.assertAlmostEqual(result["feret_ratio"], SQRT2, places=6)
        # The max-Feret axis of a square runs along a diagonal.
        self.assertIn(round(result["feret_angle_deg"], 3), (45.0, 135.0))

    def test_rectangle_max_is_the_diagonal_not_the_long_side(self):
        result = feret_diameters(rectangle(40, 10))
        self.assertAlmostEqual(result["feret_max_px"], math.hypot(40, 10), places=6)
        # ... while the width is the short side, exactly.
        self.assertAlmostEqual(result["feret_min_px"], 10.0, places=6)

    def test_rotation_invariance(self):
        """A tilted seed must measure the same as an upright one.

        This is the whole reason for using calipers instead of boundingRect.
        """
        upright = feret_diameters(rectangle(40, 10))
        for rotation in (15.0, 30.0, 45.0, 72.5):
            tilted = feret_diameters(rectangle(40, 10, rotation))
            self.assertAlmostEqual(tilted["feret_max_px"], upright["feret_max_px"], places=6)
            self.assertAlmostEqual(tilted["feret_min_px"], upright["feret_min_px"], places=6)

    def test_axis_aligned_box_would_have_been_wrong(self):
        """Guard the bug we set out to fix: boundingRect inflates a tilted seed."""
        tilted = rectangle(40, 10, 45.0)
        box = tilted.max(axis=0) - tilted.min(axis=0)
        feret = feret_diameters(tilted)
        self.assertGreater(float(min(box)), feret["feret_min_px"] * 2)

    def test_circle_is_round(self):
        result = feret_diameters(circle(5.0, samples=64))
        self.assertAlmostEqual(result["feret_max_px"], 10.0, places=2)
        self.assertAlmostEqual(result["feret_min_px"], 10.0, places=1)
        self.assertAlmostEqual(result["feret_ratio"], 1.0, places=2)

    def test_equilateral_triangle_width_is_the_altitude(self):
        side = 10.0
        triangle = np.array([[0.0, 0.0], [side, 0.0], [side / 2.0, side * math.sqrt(3) / 2.0]])
        result = feret_diameters(triangle)
        self.assertAlmostEqual(result["feret_max_px"], side, places=6)
        self.assertAlmostEqual(result["feret_min_px"], side * math.sqrt(3) / 2.0, places=6)

    def test_concave_dent_does_not_shrink_the_width(self):
        """Calipers work on the convex hull, so a notch must not narrow the seed."""
        notched = np.array([
            [0.0, 0.0], [10.0, 0.0], [10.0, 10.0],
            [7.0, 10.0], [7.0, 7.0], [3.0, 7.0], [3.0, 10.0],
            [0.0, 10.0],
        ])
        result = feret_diameters(notched)
        self.assertAlmostEqual(result["feret_min_px"], 10.0, places=6)
        self.assertAlmostEqual(result["feret_max_px"], 10 * SQRT2, places=6)

    def test_two_points(self):
        result = feret_diameters(np.array([[0.0, 0.0], [3.0, 4.0]]))
        self.assertAlmostEqual(result["feret_max_px"], 5.0, places=6)
        self.assertEqual(result["feret_min_px"], 0.0)
        self.assertEqual(result["feret_ratio"], 0.0)
        self.assertAlmostEqual(result["feret_angle_deg"], 53.130102, places=5)

    def test_single_point_and_empty_return_zeros(self):
        for points in (np.array([[5.0, 5.0]]), np.zeros((0, 2))):
            result = feret_diameters(points)
            self.assertEqual(set(result), {"feret_max_px", "feret_min_px",
                                           "feret_ratio", "feret_angle_deg"})
            self.assertEqual(result["feret_max_px"], 0.0)
            self.assertEqual(result["feret_min_px"], 0.0)
            self.assertEqual(result["feret_ratio"], 0.0)

    def test_accepts_opencv_contour_shape(self):
        """cv2 contours arrive as (N,1,2); the function must flatten them."""
        contour = rectangle(10, 10).reshape(-1, 1, 2)
        result = feret_diameters(contour)
        self.assertAlmostEqual(result["feret_max_px"], 10 * SQRT2, places=6)

    def test_min_never_exceeds_max(self):
        rng = np.random.default_rng(20261120)
        for _ in range(20):
            points = rng.normal(size=(30, 2)) * rng.uniform(1, 50)
            result = feret_diameters(points)
            self.assertLessEqual(result["feret_min_px"], result["feret_max_px"] + 1e-9)
            self.assertGreaterEqual(result["feret_ratio"], 0.0)
            self.assertGreaterEqual(result["feret_angle_deg"], 0.0)
            self.assertLess(result["feret_angle_deg"], 180.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
