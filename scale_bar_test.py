"""Tests for scale_bar.detect_scale_bar (numpy only, no OpenCV/Ultralytics).

Run: python -m unittest scale_bar_test
"""
from __future__ import annotations

import unittest

import numpy as np

from scale_bar import (
    ALL_CORNERS,
    MAX_STROKE_MEDIAN_BLUE,
    MAX_STROKE_MEDIAN_GREEN,
    detect_scale_bar,
    red_mask,
)

HEIGHT, WIDTH = 200, 300
BACKGROUND = (140, 150, 160)   # BGR; green 150 > GREEN_MAX so it is never "red"
RED = (30, 30, 230)            # BGR; R=230, G=30, B=30 -> saturated red


def canvas() -> np.ndarray:
    image = np.zeros((HEIGHT, WIDTH, 3), dtype=np.uint8)
    image[:, :] = BACKGROUND
    return image


def draw_bar(image, *, y=170, x0=190, x1=279, thickness=3, colour=RED):
    image[y:y + thickness, x0:x1 + 1] = colour
    return image


def draw_gapped_text(image, *, y=150, x0=190, x1=279, height=12):
    """Mimics the '1000um' glyphs: red but full of gaps, so fill stays ~0.5."""
    for row in range(y, y + height):
        image[row, x0:x1 + 1:2] = RED
    return image


class RedMaskTest(unittest.TestCase):
    def test_saturated_red_is_matched(self):
        image = canvas()
        image[10, 10] = RED
        self.assertTrue(red_mask(image)[10, 10])

    def test_brown_seed_is_not_matched(self):
        # Typical seed pixel: R noticeably above G/B but nowhere near saturated red.
        image = canvas()
        image[10, 10] = (120, 150, 180)   # BGR -> R=180, G=150, B=120
        self.assertFalse(red_mask(image)[10, 10])

    def test_background_is_not_matched(self):
        self.assertFalse(red_mask(canvas()).any())


class DetectScaleBarTest(unittest.TestCase):
    def test_detects_horizontal_bar_and_converts(self):
        hit = detect_scale_bar(draw_bar(canvas()))
        self.assertIsNotNone(hit)
        self.assertEqual(hit["bar_px"], 90)
        self.assertEqual(hit["bar_um"], 1000.0)
        self.assertAlmostEqual(hit["px_per_um"], 0.09, places=6)
        self.assertAlmostEqual(hit["px_per_mm"], 90.0, places=6)
        self.assertEqual(hit["x0"], 190)
        self.assertEqual(hit["x1"], 279)
        self.assertAlmostEqual(hit["fill"], 1.0, places=6)
        self.assertEqual(hit["corner"], "bottom-right")

    def test_span_drives_the_calibration(self):
        """Same physical bar, different magnification -> different px_per_mm."""
        long_bar = detect_scale_bar(draw_bar(canvas(), x1=269))     # 80 px
        self.assertAlmostEqual(long_bar["px_per_mm"], 80.0)
        # A 0.7x downscaled copy of the same photo (cf. HG *_scale07 files).
        short_bar = detect_scale_bar(draw_bar(canvas(), x1=252))    # 63 px
        self.assertAlmostEqual(short_bar["px_per_mm"], 63.0)
        self.assertAlmostEqual(short_bar["px_per_mm"] / long_bar["px_per_mm"], 0.7875, places=4)

    def test_custom_bar_value(self):
        hit = detect_scale_bar(draw_bar(canvas()), bar_um=500)
        self.assertEqual(hit["bar_um"], 500.0)
        self.assertAlmostEqual(hit["px_per_um"], 90 / 500, places=8)
        self.assertAlmostEqual(hit["px_per_mm"], 180.0, places=6)

    def test_gapped_text_alone_is_rejected(self):
        """The label text must never be mistaken for the bar."""
        self.assertIsNone(detect_scale_bar(draw_gapped_text(canvas())))

    def test_bar_wins_over_text(self):
        image = draw_gapped_text(canvas())
        draw_bar(image)
        hit = detect_scale_bar(image)
        self.assertIsNotNone(hit)
        self.assertEqual(hit["bar_px"], 90)
        self.assertEqual(hit["y"], 170)

    def test_red_outside_the_corner_is_ignored(self):
        # Solid red but in the top half / left side: plant debris, not a scale bar.
        self.assertIsNone(detect_scale_bar(draw_bar(canvas(), y=20)))
        self.assertIsNone(detect_scale_bar(draw_bar(canvas(), x0=20, x1=150)))

    def test_bar_too_short_is_rejected(self):
        self.assertIsNone(detect_scale_bar(draw_bar(canvas(), x0=190, x1=210)))  # 21 px

    def test_too_few_red_pixels_is_rejected(self):
        image = canvas()
        image[180, 200:210] = RED      # 10 px, below MIN_RED_PIXELS
        self.assertIsNone(detect_scale_bar(image))

    def test_blank_corner_returns_none(self):
        self.assertIsNone(detect_scale_bar(canvas()))

    def test_rejects_non_bgr_input(self):
        with self.assertRaises(ValueError):
            detect_scale_bar(np.zeros((50, 50), dtype=np.uint8))


class MultiCornerTest(unittest.TestCase):
    """Decoders that ignore EXIF (OpenCV) can leave the bar in another corner.

    The masks and the bar are both measured in the *same* raw pixel space, so
    px/mm stays valid; only *finding* the bar needs the other corners.
    """

    def test_default_searches_bottom_right_only(self):
        image = draw_bar(canvas(), y=20, x0=20, x1=109)   # top-left corner
        self.assertIsNone(detect_scale_bar(image))

    def test_all_corners_finds_top_left(self):
        image = draw_bar(canvas(), y=20, x0=20, x1=109)
        hit = detect_scale_bar(image, corners=ALL_CORNERS)
        self.assertIsNotNone(hit)
        self.assertEqual(hit["corner"], "top-left")
        self.assertEqual(hit["bar_px"], 90)

    def test_all_corners_finds_bottom_left_and_top_right(self):
        bottom_left = draw_bar(canvas(), y=170, x0=20, x1=109)
        self.assertEqual(detect_scale_bar(bottom_left, corners=ALL_CORNERS)["corner"], "bottom-left")
        top_right = draw_bar(canvas(), y=20, x0=190, x1=279)
        self.assertEqual(detect_scale_bar(top_right, corners=ALL_CORNERS)["corner"], "top-right")

    def test_corner_order_decides_which_wins(self):
        """Two bars of different lengths: the earlier anchor takes precedence."""
        image = draw_bar(canvas(), y=20, x0=20, x1=109)          # top-left, 90 px
        draw_bar(image, y=170, x0=190, x1=252)                   # bottom-right, 63 px
        self.assertEqual(detect_scale_bar(image, corners=ALL_CORNERS)["bar_px"], 63)
        reversed_order = (("top", "left"), ("bottom", "right"))
        self.assertEqual(detect_scale_bar(image, corners=reversed_order)["bar_px"], 90)

    def test_all_corners_still_ignores_debris_in_the_middle(self):
        image = canvas()
        image[100, 120:210] = RED      # long red stroke across the middle
        self.assertIsNone(detect_scale_bar(image, corners=ALL_CORNERS))

    def test_unknown_anchor_raises(self):
        with self.assertRaises(ValueError):
            detect_scale_bar(draw_bar(canvas()), corners=(("middle", "right"),))


class PurityAndThicknessTest(unittest.TestCase):
    """Red seeds and colour-checker swatches are red and long -- but not bar-shaped.

    These guards exist because a 24ColorCard's top-left red patch (a solid block)
    and reddish corn/cowpea kernels used to be accepted.
    """

    def test_thick_red_block_is_rejected(self):
        """A colour-card swatch: continuous and long, but hundreds of px tall."""
        image = canvas()
        image[120:200, 180:300] = RED          # 80 rows tall, 120 wide
        self.assertIsNone(detect_scale_bar(image, corners=ALL_CORNERS))

    def test_thin_stroke_inside_a_block_is_rejected(self):
        """A row inside a block must not be mistaken for a bar."""
        image = canvas()
        image[150:190, 180:300] = RED
        self.assertIsNone(detect_scale_bar(image))

    def test_orange_red_seed_stroke_is_rejected(self):
        """Real seed pixels are red but not pure: green stays high (52~92)."""
        image = canvas()
        # BGR (70, 80, 200): passes the coarse red mask, median green 80.
        image[170:173, 190:280] = (70, 80, 200)
        self.assertIsNone(detect_scale_bar(image))

    def test_maroon_swatch_is_rejected(self):
        """The Faba Bean colour card patch: BGR (84, 52, 164) -> blue is high."""
        image = canvas()
        image[170:173, 190:280] = (84, 52, 164)
        self.assertIsNone(detect_scale_bar(image))

    def test_pure_red_bar_still_accepted_through_the_guards(self):
        hit = detect_scale_bar(draw_bar(canvas()))
        self.assertIsNotNone(hit)
        self.assertEqual(hit["bar_px"], 90)
        self.assertLessEqual(hit["median_green"], MAX_STROKE_MEDIAN_GREEN)
        self.assertLessEqual(hit["median_blue"], MAX_STROKE_MEDIAN_BLUE)

    def test_thickness_is_reported(self):
        hit = detect_scale_bar(draw_bar(canvas(), thickness=3))
        self.assertEqual(hit["thickness"], 3)

    def test_slightly_tapered_bar_is_still_accepted(self):
        """JPEG edge softness leaves lighter pixels; the median must stay pure."""
        image = draw_bar(canvas(), thickness=3)
        image[170, 190:280] = (90, 90, 210)    # one lighter anti-aliasing row
        hit = detect_scale_bar(image)
        self.assertIsNotNone(hit)
        self.assertEqual(hit["bar_px"], 90)


if __name__ == "__main__":
    unittest.main(verbosity=2)
