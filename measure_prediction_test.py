"""Tests for the scale-bar integration in measure_prediction.

The contract these tests pin down:

    * mm columns are filled only when a scale bar was actually found
    * uncalibrated rows carry an EMPTY string, never 0.0 -- "not measured" and
      "measured as zero" are different claims and averaging them together would
      silently corrupt the phenotypes table
    * the arithmetic is area / (px_per_mm)^2 and diameter / px_per_mm

Requires OpenCV (the measurement pipeline uses it). Skipped otherwise:

    python -m unittest measure_prediction_test
"""

from __future__ import annotations

import unittest

import numpy as np

try:
    import cv2  # noqa: F401
    HAS_CV2 = True
except ImportError:  # pragma: no cover - depends on the interpreter
    HAS_CV2 = False

MM_COLUMNS_EXPECTED = (
    "scale_bar_px", "px_per_mm",
    "equivalent_diameter_mm", "area_mm2", "perimeter_mm",
    "bbox_width_mm", "bbox_height_mm",
    "feret_max_mm", "feret_min_mm",
)

FERET_COLUMNS_EXPECTED = (
    "feret_max_px", "feret_min_px", "feret_ratio", "feret_angle_deg",
)

# A synthetic "photo": dark seeds on a mid-grey background, plus a red 1000um
# bar in the bottom-right corner exactly 80 px long -> 80 px/mm.
WIDTH, HEIGHT = 400, 300
BAR_LENGTH = 80


def make_image(*, with_bar: bool = True) -> np.ndarray:
    image = np.full((HEIGHT, WIDTH, 3), 140, dtype=np.uint8)
    # One bright blob so the shape metrics have something to chew on.
    cv2.circle(image, (120, 140), 40, (60, 200, 220), -1)
    if with_bar:
        y = HEIGHT - 20
        x0 = WIDTH - 30 - BAR_LENGTH
        # Exactly BAR_LENGTH pixels wide; slices are half-open so neither end
        # may be inclusive.
        image[y:y + 3, x0:x0 + BAR_LENGTH] = (30, 30, 230)   # BGR saturated red
    return image


def square_polygon() -> np.ndarray:
    """A 60x60 square centred in the image, as (N,2) int32."""
    return np.array([[100, 110], [160, 110], [160, 170], [100, 170]], dtype=np.int32)


@unittest.skipUnless(HAS_CV2, "OpenCV is required by the measurement pipeline")
class MeasureWithScaleTest(unittest.TestCase):
    def setUp(self):
        # Import here so the module-level `import cv2` only happens when present.
        from measure_prediction import measure

        self.measure = measure
        self.scale = {"bar_px": BAR_LENGTH, "bar_um": 1000.0,
                      "px_per_um": BAR_LENGTH / 1000.0, "px_per_mm": float(BAR_LENGTH),
                      "corner": "bottom-right"}

    def test_mm_columns_are_filled_and_consistent(self):
        row = self.measure(make_image(), square_polygon(), 0, 0, "a.jpg", self.scale)
        for column in MM_COLUMNS_EXPECTED:
            self.assertIn(column, row, f"missing column {column}")
            self.assertNotEqual(row[column], "", f"{column} should be calibrated")
        self.assertEqual(row["scale_bar_px"], BAR_LENGTH)
        self.assertAlmostEqual(row["px_per_mm"], 80.0)

        # area_mm2 = area_px / px_per_mm^2
        self.assertAlmostEqual(row["area_mm2"], row["area_px"] / 80.0 ** 2, places=9)
        # diameter_mm = diameter_px / px_per_mm
        self.assertAlmostEqual(row["equivalent_diameter_mm"],
                               row["equivalent_diameter_px"] / 80.0, places=9)
        self.assertAlmostEqual(row["perimeter_mm"], row["perimeter_px"] / 80.0, places=9)
        self.assertAlmostEqual(row["bbox_width_mm"], row["bbox_width_px"] / 80.0, places=9)
        self.assertAlmostEqual(row["bbox_height_mm"], row["bbox_height_px"] / 80.0, places=9)
        self.assertEqual(row["scale_unit"], "px+mm")

    def test_mm_uses_the_images_own_calibration(self):
        """Doubling px/mm must halve the physical sizes, not the pixel ones."""
        coarse = self.measure(make_image(), square_polygon(), 0, 0, "a.jpg", self.scale)
        fine_scale = dict(self.scale, px_per_mm=160.0, bar_px=160)
        fine = self.measure(make_image(), square_polygon(), 0, 0, "a.jpg", fine_scale)
        self.assertEqual(coarse["area_px"], fine["area_px"])
        self.assertAlmostEqual(fine["area_mm2"], coarse["area_mm2"] / 4, places=9)
        self.assertAlmostEqual(fine["equivalent_diameter_mm"],
                               coarse["equivalent_diameter_mm"] / 2, places=9)

    def test_header_colours_are_unaffected(self):
        row = self.measure(make_image(), square_polygon(), 0, 0, "a.jpg", self.scale)
        for column in ("red_mean", "green_mean", "blue_mean", "lab_l_mean", "hsv_h_mean"):
            self.assertIsInstance(row[column], float)
            self.assertGreater(row[column], 0.0)


@unittest.skipUnless(HAS_CV2, "OpenCV is required by the measurement pipeline")
class FeretTest(unittest.TestCase):
    """Caliper diameters must be present, rotation invariant, and unit-correct."""

    def setUp(self):
        from measure_prediction import measure

        self.measure = measure
        self.scale = {"bar_px": BAR_LENGTH, "bar_um": 1000.0,
                      "px_per_um": BAR_LENGTH / 1000.0, "px_per_mm": float(BAR_LENGTH),
                      "corner": "bottom-right"}

    def test_feret_columns_present_in_pixels_and_millimetres(self):
        row = self.measure(make_image(), square_polygon(), 0, 0, "a.jpg", self.scale)
        for column in FERET_COLUMNS_EXPECTED:
            self.assertIn(column, row, f"missing column {column}")
            self.assertIsInstance(row[column], float)
        for column in ("feret_max_mm", "feret_min_mm"):
            self.assertIn(column, row)
            self.assertNotEqual(row[column], "")

    def test_feret_max_is_at_least_feret_min(self):
        row = self.measure(make_image(), square_polygon(), 0, 0, "a.jpg", self.scale)
        self.assertGreaterEqual(row["feret_max_px"], row["feret_min_px"])
        self.assertGreater(row["feret_min_px"], 0.0)

    def test_feret_ratio_matches_the_two_diameters(self):
        row = self.measure(make_image(), square_polygon(), 0, 0, "a.jpg", self.scale)
        self.assertAlmostEqual(row["feret_ratio"],
                               row["feret_max_px"] / row["feret_min_px"], places=9)

    def test_feret_mm_uses_the_images_own_calibration(self):
        row = self.measure(make_image(), square_polygon(), 0, 0, "a.jpg", self.scale)
        self.assertAlmostEqual(row["feret_max_mm"], row["feret_max_px"] / 80.0, places=9)
        self.assertAlmostEqual(row["feret_min_mm"], row["feret_min_px"] / 80.0, places=9)

    def test_feret_mm_empty_without_a_scale_bar(self):
        row = self.measure(make_image(with_bar=False), square_polygon(), 0, 0, "a.jpg", None)
        self.assertEqual(row["feret_max_mm"], "")
        self.assertEqual(row["feret_min_mm"], "")
        # The pixel caliper diameters must still be there.
        self.assertGreater(row["feret_max_px"], 0.0)

    def test_feret_is_rotation_invariant(self):
        """A tilted square measures the same as an upright one.

        This is the whole reason for calipers: bbox would inflate on the diagonal.
        """
        from measure_prediction import measure

        def rotated(angle_deg: float) -> np.ndarray:
            centre = np.array([130.0, 140.0])
            half = 30.0
            corners = np.array([[-half, -half], [half, -half], [half, half], [-half, half]])
            theta = np.radians(angle_deg)
            rotation = np.array([[np.cos(theta), -np.sin(theta)],
                                 [np.sin(theta), np.cos(theta)]])
            return np.rint(corners @ rotation.T + centre).astype(np.int32)

        upright = measure(make_image(), rotated(0.0), 0, 0, "a.jpg", self.scale)
        tilted = measure(make_image(), rotated(20.0), 0, 0, "a.jpg", self.scale)
        # Within a couple of pixels: rasterisation of a rotated square is rounded
        # to the integer grid, so exact equality is not achievable.
        self.assertAlmostEqual(tilted["feret_max_px"], upright["feret_max_px"], delta=3.0)
        self.assertAlmostEqual(tilted["feret_min_px"], upright["feret_min_px"], delta=3.0)

    def test_bbox_short_side_can_exceed_feret_min(self):
        """Guard the bug being fixed: a tilted seed's bbox is wider than its width."""
        from measure_prediction import measure

        centre = np.array([130.0, 140.0])
        half = 40.0
        corners = np.array([[-half, -half], [half, -half], [half, half], [-half, half]])
        theta = np.radians(45.0)
        rotation = np.array([[np.cos(theta), -np.sin(theta)],
                             [np.sin(theta), np.cos(theta)]])
        polygon = np.rint(corners @ rotation.T + centre).astype(np.int32)
        row = measure(make_image(), polygon, 0, 0, "a.jpg", self.scale)
        bbox_short = min(row["bbox_width_px"], row["bbox_height_px"])
        self.assertGreater(bbox_short, row["feret_min_px"] * 1.2)

    def test_annotation_reports_feret(self):
        from measure_prediction import format_annotation

        row = self.measure(make_image(), square_polygon(), 0, 0, "a.jpg", self.scale)
        lines = format_annotation(row)
        self.assertTrue(any(line.startswith("Feret ") for line in lines), lines)
        # The millimetre summary must carry the caliper pair too.
        mm_line = next(line for line in lines if line.startswith("MM "))
        self.assertIn("feret=", mm_line)


@unittest.skipUnless(HAS_CV2, "OpenCV is required by the measurement pipeline")
class MeasureWithoutScaleTest(unittest.TestCase):
    def setUp(self):
        from measure_prediction import measure

        self.measure = measure

    def test_mm_columns_are_empty_strings_not_zero(self):
        row = self.measure(make_image(with_bar=False), square_polygon(), 0, 0, "a.jpg", None)
        for column in MM_COLUMNS_EXPECTED:
            self.assertIn(column, row)
            self.assertEqual(row[column], "", f"{column} must be blank, not 0")
        self.assertEqual(row["scale_unit"], "px")

    def test_pixel_metrics_still_present(self):
        row = self.measure(make_image(with_bar=False), square_polygon(), 0, 0, "a.jpg", None)
        self.assertGreater(row["area_px"], 0)
        self.assertGreater(row["equivalent_diameter_px"], 0)


@unittest.skipUnless(HAS_CV2, "OpenCV is required by the measurement pipeline")
class AnnotationTextTest(unittest.TestCase):
    def setUp(self):
        from measure_prediction import measure

        self.measure = measure
        self.scale = {"bar_px": BAR_LENGTH, "bar_um": 1000.0,
                      "px_per_um": BAR_LENGTH / 1000.0, "px_per_mm": float(BAR_LENGTH),
                      "corner": "bottom-right"}

    def test_mm_line_appears_when_calibrated(self):
        from measure_prediction import format_annotation

        row = self.measure(make_image(), square_polygon(), 0, 0, "a.jpg", self.scale)
        lines = format_annotation(row)
        self.assertTrue(any(line.startswith("MM ") for line in lines), lines)
        self.assertTrue(any("80.0px/mm" in line for line in lines), lines)

    def test_no_mm_line_when_uncalibrated(self):
        from measure_prediction import format_annotation

        row = self.measure(make_image(with_bar=False), square_polygon(), 0, 0, "a.jpg", None)
        lines = format_annotation(row)
        self.assertFalse(any(line.startswith("MM ") for line in lines), lines)

    def test_preview_keeps_the_image_size(self):
        """测量结果图**不能改变原图尺寸**（2026-12-06 改）。

        旧实现会在图下方拼一整块逐实例指标面板，GL 十几粒的图面板比图还高，
        缩略图里几乎全是黑字 —— 被当成「测量时把图改了」。
        数字已挪到同名 .txt，图上只留轮廓/编号/比例尺。
        """
        from measure_prediction import draw_preview, preview_annotations

        calibrated_row = self.measure(make_image(), square_polygon(), 0, 0, "a.jpg", self.scale)
        plain_row = self.measure(make_image(with_bar=False), square_polygon(), 0, 0, "a.jpg", None)
        polygon = square_polygon()

        for row, calibration in ((calibrated_row, self.scale), (plain_row, None)):
            preview = draw_preview(make_image(), [(0, polygon)], [row], calibration)
            self.assertEqual(preview.shape[0], HEIGHT, "预览高度必须等于原图")
            self.assertEqual(preview.shape[1], WIDTH, "预览宽度必须等于原图")

        # 图上不再画字，但逐实例数字必须仍然可读 —— 在伴生文本里。
        text = preview_annotations([calibrated_row])
        self.assertIn("MM d=", text, "定标后伴生文本必须含毫米行")
        self.assertIn("#0", text, "伴生文本必须含实例编号")

    def test_preview_marks_the_scale_on_the_image(self):
        """比例尺/汇总仍要画在图上，否则无法核对定标是否生效。"""
        from measure_prediction import draw_preview

        row = self.measure(make_image(), square_polygon(), 0, 0, "a.jpg", self.scale)
        polygon = square_polygon()
        base = make_image()
        preview = draw_preview(base, [(0, polygon)], [row], self.scale)
        # 图被画过 ⇒ 与原图不是逐像素相同
        self.assertFalse(np.array_equal(preview, base), "预览应画上轮廓/比例尺")

    def test_preview_renders_without_calibration(self):
        from measure_prediction import draw_preview

        image = make_image(with_bar=False)
        polygon = square_polygon()
        row = self.measure(image, polygon, 0, 0, "a.jpg", None)
        preview = draw_preview(image, [(0, polygon)], [row], None)
        self.assertEqual(preview.shape[:2], (HEIGHT, WIDTH))
        self.assertFalse(np.array_equal(preview, image))


@unittest.skipUnless(HAS_CV2, "OpenCV is required by the measurement pipeline")
class ScaleDetectionOnSyntheticPhotoTest(unittest.TestCase):
    def test_detects_the_painted_bar(self):
        from scale_bar import detect_scale_bar

        hit = detect_scale_bar(make_image())
        self.assertIsNotNone(hit)
        self.assertEqual(hit["bar_px"], BAR_LENGTH)
        self.assertAlmostEqual(hit["px_per_mm"], 80.0)
        self.assertEqual(hit["corner"], "bottom-right")

    def test_no_bar_yields_none(self):
        from scale_bar import detect_scale_bar

        self.assertIsNone(detect_scale_bar(make_image(with_bar=False)))


if __name__ == "__main__":
    unittest.main(verbosity=2)
