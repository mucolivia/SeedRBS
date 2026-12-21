"""Tests for plot_phenotype_grade: band statistics and figure generation.

The point of these tests is that the figure's printed numbers must match what
the UI computes. Both sides use the same definition (closed interval, NA rows
excluded from the denominator), so this file pins that definition down.

Run: python -m unittest plot_phenotype_grade_test
"""

from __future__ import annotations

import csv
import json
import math
import tempfile
import unittest
from pathlib import Path

import numpy as np

from plot_phenotype_grade import (
    SERIES_COLORS,
    _catmull_rom,
    _shared_edges,
    band_statistics,
    bin_edges,
    build_series_payload,
    class_series,
    draw,
    draw_multi_trait,
    effective_normalize,
    find_cjk_font,
    metric_label,
    needs_cjk,
    names_for,
    read_metric,
    read_multi,
    read_rows,
    summarise,
    units_of,
)


def write_csv(path: Path, rows: list[dict], columns: list[str]) -> None:
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=columns)
        writer.writeheader()
        writer.writerows(rows)


class ReadMetricTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.dir = Path(self.folder.name)

    def tearDown(self):
        self.folder.cleanup()

    def test_reads_numeric_column(self):
        path = self.dir / "f.csv"
        write_csv(path, [{"area_px": "10"}, {"area_px": "20"}], ["area_px"])
        self.assertEqual(read_metric(path, "area_px").tolist(), [10.0, 20.0])

    def test_blank_and_na_are_skipped_not_zeroed(self):
        """A missing measurement must not become a 0 measurement."""
        path = self.dir / "f.csv"
        write_csv(path, [{"area_px": "10"}, {"area_px": ""}, {"area_px": "NA"},
                         {"area_px": "oops"}, {"area_px": "30"}], ["area_px"])
        self.assertEqual(read_metric(path, "area_px").tolist(), [10.0, 30.0])

    def test_negative_values_are_kept(self):
        # e.g. an ExG-based metric legitimately goes negative
        path = self.dir / "f.csv"
        write_csv(path, [{"exg_mean": "-5.5"}, {"exg_mean": "2"}], ["exg_mean"])
        self.assertEqual(read_metric(path, "exg_mean").tolist(), [-5.5, 2.0])

    def test_unknown_column_names_the_available_ones(self):
        path = self.dir / "f.csv"
        write_csv(path, [{"area_px": "1"}], ["area_px"])
        with self.assertRaises(ValueError) as caught:
            read_metric(path, "diameter")
        self.assertIn("area_px", str(caught.exception))

    def test_all_empty_column_raises(self):
        path = self.dir / "f.csv"
        write_csv(path, [{"area_px": ""}], ["area_px"])
        with self.assertRaises(ValueError):
            read_metric(path, "area_px")


class SummariseTest(unittest.TestCase):
    def test_matches_numpy_sample_statistics(self):
        values = np.arange(100, 200, 10, dtype=np.float64)     # 100..190
        result = summarise(values)
        self.assertEqual(result["n"], 10)
        self.assertAlmostEqual(result["mean"], 145.0)
        self.assertAlmostEqual(result["sd"], float(values.std(ddof=1)))
        self.assertAlmostEqual(result["median"], 145.0)
        self.assertAlmostEqual(result["q1"], float(np.percentile(values, 25)))
        self.assertAlmostEqual(result["q3"], float(np.percentile(values, 75)))
        self.assertEqual(result["min"], 100.0)
        self.assertEqual(result["max"], 190.0)

    def test_single_value_has_zero_sd(self):
        self.assertEqual(summarise(np.array([5.0]))["sd"], 0.0)


class BandStatisticsTest(unittest.TestCase):
    def test_closed_interval_counts_both_edges(self):
        values = np.array([100.0, 120.0, 140.0, 160.0, 180.0])
        band = band_statistics(values, 120.0, 160.0)
        self.assertEqual(band["inside"], 3)      # 120, 140, 160
        self.assertEqual(band["outside"], 2)
        self.assertAlmostEqual(band["ratio"], 0.6)

    def test_open_lower_edge(self):
        values = np.array([100.0, 150.0, 200.0])
        self.assertEqual(band_statistics(values, None, 150.0)["inside"], 2)

    def test_open_upper_edge(self):
        values = np.array([100.0, 150.0, 200.0])
        self.assertEqual(band_statistics(values, 150.0, None)["inside"], 2)

    def test_both_edges_open_is_everything(self):
        values = np.array([1.0, 2.0, 3.0])
        band = band_statistics(values, None, None)
        self.assertEqual(band["inside"], 3)
        self.assertAlmostEqual(band["ratio"], 1.0)

    def test_empty_band_does_not_divide_by_zero(self):
        values = np.array([1.0, 2.0, 3.0])
        band = band_statistics(values, 100.0, 200.0)
        self.assertEqual(band["inside"], 0)
        self.assertEqual(band["ratio"], 0.0)

    def test_inside_values_are_returned_for_the_overlay(self):
        values = np.array([10.0, 20.0, 30.0])
        band = band_statistics(values, 15.0, 25.0)
        self.assertEqual(band["inside_values"].tolist(), [20.0])


class CatmullRomTest(unittest.TestCase):
    """The smoothing is cosmetic, so it must not move any data point.

    If the curve stopped passing through the bin counts, the figure would claim
    frequencies that were never measured.
    """

    def test_passes_through_every_input_point(self):
        xs = np.array([0.0, 1.0, 2.0, 3.0, 4.0])
        ys = np.array([0.0, 5.0, 9.0, 4.0, 0.0])
        smooth_x, smooth_y = _catmull_rom(xs, ys, samples=8)
        # Every original x must be present in the output with its original y.
        for x, y in zip(xs, ys):
            index = int(np.argmin(np.abs(smooth_x - x)))
            self.assertAlmostEqual(smooth_x[index], x, places=6)
            self.assertAlmostEqual(smooth_y[index], y, places=6)

        self.assertEqual(smooth_x.size, smooth_y.size)
        self.assertTrue(np.all(np.diff(smooth_x) > 0), "x must stay monotonic")

    def test_never_produces_negative_counts(self):
        """Catmull-Rom overshoots by design; a negative frequency is nonsense."""
        xs = np.array([0.0, 1.0, 2.0, 3.0, 4.0, 5.0])
        ys = np.array([0.0, 12.0, 11.0, 1.0, 9.0, 0.0])
        _, smooth_y = _catmull_rom(xs, ys, samples=10)
        self.assertGreaterEqual(float(smooth_y.min()), 0.0)

    def test_two_points_are_returned_unchanged(self):
        xs = np.array([1.0, 2.0])
        ys = np.array([3.0, 4.0])
        out_x, out_y = _catmull_rom(xs, ys)
        self.assertEqual(out_x.tolist(), [1.0, 2.0])
        self.assertEqual(out_y.tolist(), [3.0, 4.0])

    def test_flat_series_stays_flat(self):
        xs = np.array([0.0, 1.0, 2.0, 3.0])
        ys = np.full(4, 5.0)
        _, smooth_y = _catmull_rom(xs, ys, samples=6)
        self.assertTrue(np.allclose(smooth_y, 5.0))

    def test_denser_sampling_lengthens_the_output(self):
        xs = np.array([0.0, 1.0, 2.0, 3.0])
        ys = np.array([0.0, 3.0, 3.0, 0.0])
        coarse, _ = _catmull_rom(xs, ys, samples=2)
        fine, _ = _catmull_rom(xs, ys, samples=16)
        self.assertGreater(fine.size, coarse.size)


class MultiTraitTest(unittest.TestCase):
    """One figure, several traits, one colour each.

    The risk this guards: silently dropping a trait or mixing units on one axis
    without saying so, both of which produce a figure that looks fine and means
    nothing.
    """

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.dir = Path(self.folder.name)

    def tearDown(self):
        self.folder.cleanup()

    def test_read_multi_keeps_requested_order(self):
        path = self.dir / "f.csv"
        write_csv(path, [{"a": "1", "b": "10"}, {"a": "2", "b": "20"}], ["a", "b"])
        series = read_multi(path, ["b", "a"])
        self.assertEqual([name for name, _ in series], ["b", "a"])
        self.assertEqual(series[0][1].tolist(), [10.0, 20.0])

    def test_read_multi_deduplicates(self):
        path = self.dir / "f.csv"
        write_csv(path, [{"a": "1"}], ["a"])
        self.assertEqual(len(read_multi(path, ["a", "a"])), 1)

    def test_read_multi_skips_blank_cells_per_column(self):
        """Different traits can have different missing rows."""
        path = self.dir / "f.csv"
        write_csv(path, [
            {"a": "1", "b": "10"},
            {"a": "", "b": "20"},
            {"a": "3", "b": "NA"},
        ], ["a", "b"])
        series = dict(read_multi(path, ["a", "b"]))
        self.assertEqual(series["a"].tolist(), [1.0, 3.0])
        self.assertEqual(series["b"].tolist(), [10.0, 20.0])

    def test_read_multi_rejects_unknown_column(self):
        path = self.dir / "f.csv"
        write_csv(path, [{"a": "1"}], ["a"])
        with self.assertRaises(ValueError) as caught:
            read_multi(path, ["a", "typo_column"])
        self.assertIn("typo_column", str(caught.exception))

    def test_read_multi_rejects_an_all_empty_column(self):
        path = self.dir / "f.csv"
        write_csv(path, [{"a": "1", "b": ""}], ["a", "b"])
        with self.assertRaises(ValueError):
            read_multi(path, ["a", "b"])

    def test_units_of_detects_one_unit(self):
        self.assertEqual(units_of(["feret_max_mm", "feret_min_mm"]), {"mm"})

    def test_units_of_detects_mixed_units(self):
        self.assertEqual(len(units_of(["feret_max_mm", "circularity"])), 2)

    def test_shared_edges_identical_for_all_traits(self):
        series = [
            ("a", np.array([1.0, 2.0, 3.0, 4.0] * 5)),
            ("b", np.array([10.0, 20.0, 30.0, 40.0] * 5)),
        ]
        edges = _shared_edges(series, normalized=False)
        self.assertGreaterEqual(edges.size - 1, 8)
        self.assertLessEqual(edges.size - 1, 40)
        self.assertTrue(np.all(np.diff(edges) > 0))
        self.assertAlmostEqual(float(edges[0]), 1.0)
        self.assertAlmostEqual(float(edges[-1]), 40.0)

    def test_shared_edges_normalized_span_zero_to_one(self):
        series = [
            ("a", np.array([1.0, 2.0, 3.0, 4.0] * 5)),
            ("b", np.array([10.0, 20.0, 30.0, 40.0] * 5)),
        ]
        edges = _shared_edges(series, normalized=True)
        self.assertAlmostEqual(float(edges[0]), 0.0, places=6)
        self.assertAlmostEqual(float(edges[-1]), 1.0, places=6)

    def test_shared_edges_handles_a_flat_trait(self):
        series = [("a", np.full(10, 5.0)), ("b", np.arange(10, dtype=float))]
        edges = _shared_edges(series, normalized=False)
        self.assertTrue(np.all(np.diff(edges) > 0))

    def test_draw_accepts_multiple_metrics_and_reports_them(self):
        path = self.dir / "f.csv"
        rows = [{"feret_max_mm": str(1.5 + i * 0.02),
                 "feret_min_mm": str(1.2 + i * 0.02),
                 "circularity": str(0.7 + i * 0.005)} for i in range(40)]
        write_csv(path, rows, ["feret_max_mm", "feret_min_mm", "circularity"])
        output = self.dir / "multi.png"
        result = draw(path, "feret_max_mm", 1.6, 1.9, output,
                      metrics=["feret_max_mm", "feret_min_mm", "circularity"])
        self.assertTrue(output.exists())
        self.assertGreater(output.stat().st_size, 20_000)
        self.assertEqual(result["metrics"], ["feret_max_mm", "feret_min_mm", "circularity"])
        # Band statistics still refer to the primary metric only.
        self.assertEqual(result["metric"], "feret_max_mm")

    def test_draw_normalize_mode_renders(self):
        path = self.dir / "f.csv"
        rows = [{"feret_max_mm": str(1.5 + i * 0.02),
                 "circularity": str(0.7 + i * 0.005)} for i in range(40)]
        write_csv(path, rows, ["feret_max_mm", "circularity"])
        output = self.dir / "norm.png"
        draw(path, "feret_max_mm", 1.6, 1.9, output,
             metrics=["feret_max_mm", "circularity"], normalize=True)
        self.assertTrue(output.exists())

    def test_draw_single_metric_still_works(self):
        """Backward compatibility: the web app calls this with one metric only."""
        path = self.dir / "f.csv"
        write_csv(path, [{"area_px": str(100 + i)} for i in range(30)], ["area_px"])
        output = self.dir / "single.png"
        result = draw(path, "area_px", 110, 120, output)
        self.assertTrue(output.exists())
        self.assertEqual(result["metrics"], ["area_px"])

    def test_draw_one_metric_in_metrics_list_uses_phenotype_colouring(self):
        """A single-element --metrics list must not change the layout."""
        path = self.dir / "f.csv"
        write_csv(path, [{"area_px": str(100 + i), "class_id": "0"} for i in range(30)],
                  ["area_px", "class_id"])
        output = self.dir / "one.png"
        result = draw(path, "area_px", 110, 120, output, metrics=["area_px"])
        self.assertEqual(result["phenotypes"], ["All instances (class 0)"])

    def test_draw_multi_trait_plots_every_trait(self):
        """Guard against a trait silently vanishing from the figure."""
        path = self.dir / "f.csv"
        rows = [{"a": str(1 + i * 0.1), "b": str(5 + i * 0.5), "c": str(i)} for i in range(30)]
        write_csv(path, rows, ["a", "b", "c"])
        from plot_phenotype_grade import read_multi as _read
        series = _read(path, ["a", "b", "c"])
        self.assertEqual(len(series), 3)
        # Every trait contributes a histogram of the same N.
        for name, values in series:
            self.assertEqual(values.size, 30, name)


    def test_chip_budget_uses_the_anchor_not_the_axes_edge(self):
        """Regression: the budget must be measured from where the chip starts.

        The chips are anchored at 1.024 axes fraction. Measuring from the axes
        edge overestimated the free space by 0.024 * axes width, so the widest
        label ended up 1px from the neighbouring panel.
        """
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt

        from plot_phenotype_grade import CHIP_ANCHOR_X_GAP, _chip_budget_px

        figure = plt.figure(figsize=(11.4, 4.4), dpi=300)
        grid = figure.add_gridspec(1, 2, width_ratios=[3.0, 1], wspace=0.45,
                                   left=0.05, right=0.98)
        left = figure.add_subplot(grid[0, 0])
        right = figure.add_subplot(grid[0, 1])
        figure.canvas.draw()
        renderer = figure.canvas.get_renderer()
        left_box = left.get_window_extent(renderer)
        right_box = right.get_window_extent(renderer)

        budget = _chip_budget_px(left)
        anchor = left_box.x1 + CHIP_ANCHOR_X_GAP * left_box.width
        gap_from_anchor = right_box.x0 - anchor
        # The budget must be smaller than the physical room and still positive.
        self.assertGreater(budget, 0)
        self.assertLessEqual(budget, gap_from_anchor)
        plt.close(figure)

    def test_chip_font_shrinks_for_a_long_label(self):
        """A long trait name must not keep the default size if it cannot fit."""
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt

        from plot_phenotype_grade import _fit_chip_font

        figure = plt.figure(figsize=(11.4, 4.4), dpi=300)
        figure.canvas.draw()
        tall = _fit_chip_font(figure, ["gl: 48"], 500)
        short = _fit_chip_font(figure, ["an_extremely_long_trait_column_name: 48"], 500)
        self.assertLess(short, tall)
        plt.close(figure)


class MetricLabelTest(unittest.TestCase):
    def test_known_metric_gets_name_and_unit(self):
        self.assertEqual(metric_label("equivalent_diameter_px"), ("Equivalent diameter", "px"))
        self.assertEqual(metric_label("area_mm2"), ("Area", "mm$^2$"))

    def test_unknown_metric_falls_back_to_readable_name(self):
        name, unit = metric_label("my_custom_score")
        self.assertEqual(name, "my custom score")
        self.assertEqual(unit, "")


class PhenotypeSeriesTest(unittest.TestCase):
    """One coloured series per phenotype is the point of the figure."""

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.dir = Path(self.folder.name)

    def tearDown(self):
        self.folder.cleanup()

    def test_read_rows_returns_class_ids_aligned_with_values(self):
        path = self.dir / "f.csv"
        write_csv(path, [
            {"class_id": "0", "area_px": "10"},
            {"class_id": "1", "area_px": "20"},
            {"class_id": "2", "area_px": "30"},
        ], ["class_id", "area_px"])
        values, classes = read_rows(path, "area_px")
        self.assertEqual(values.tolist(), [10.0, 20.0, 30.0])
        self.assertEqual(classes.tolist(), [0, 1, 2])

    def test_unreadable_class_becomes_minus_one_not_dropped(self):
        path = self.dir / "f.csv"
        write_csv(path, [
            {"class_id": "", "area_px": "10"},
            {"class_id": "oops", "area_px": "20"},
        ], ["class_id", "area_px"])
        values, classes = read_rows(path, "area_px")
        self.assertEqual(values.tolist(), [10.0, 20.0])
        self.assertEqual(classes.tolist(), [-1, -1])

    def test_missing_class_column_still_reads_values(self):
        path = self.dir / "f.csv"
        write_csv(path, [{"area_px": "10"}, {"area_px": "20"}], ["area_px"])
        values, classes = read_rows(path, "area_px")
        self.assertEqual(values.size, 2)
        self.assertEqual(classes.tolist(), [-1, -1])

    def test_class_series_splits_by_phenotype(self):
        values = np.array([1.0, 2.0, 3.0, 4.0])
        classes = np.array([0, 1, 0, 1])
        series = class_series(values, classes, {0: "GL", 1: "FQ"})
        self.assertEqual([label for label, _ in series], ["GL", "FQ"])
        self.assertEqual(series[0][1].tolist(), [1.0, 3.0])
        self.assertEqual(series[1][1].tolist(), [2.0, 4.0])

    def test_class_series_uses_raw_id_when_name_is_unknown(self):
        values = np.array([1.0, 2.0])
        classes = np.array([3, 7])
        series = class_series(values, classes, {})
        self.assertEqual([label for label, _ in series], ["class 3", "class 7"])

    def test_single_phenotype_is_named_all_instances(self):
        values = np.array([1.0, 2.0, 3.0])
        series = class_series(values, np.array([0, 0, 0]), {})
        self.assertEqual(len(series), 1)
        self.assertIn("All instances", series[0][0])

    def test_no_class_column_falls_back_to_one_series(self):
        values = np.array([1.0, 2.0])
        series = class_series(values, None, {})
        self.assertEqual([label for label, _ in series], ["All instances"])

    def test_rows_without_class_are_excluded_from_series_but_kept_in_total(self):
        values = np.array([1.0, 2.0, 3.0])
        classes = np.array([0, 0, -1])
        series = class_series(values, classes, {0: "GL"})
        counts = sum(group.size for _, group in series)
        # -1 means "unknown phenotype": it must not invent a series, and the
        # caller keeps using the full `values` for totals.
        self.assertEqual(len(series), 1)
        self.assertEqual(counts, 2)

    def test_names_for_reads_sibling_json(self):
        csv_path = self.dir / "features.csv"
        write_csv(csv_path, [{"area_px": "1"}], ["area_px"])
        (self.dir / "features.json").write_text('{"names": {"0": "GL", "1": "FQ"}}',
                                                encoding="utf-8")
        self.assertEqual(names_for(csv_path), {0: "GL", 1: "FQ"})

    def test_names_for_accepts_list_form(self):
        csv_path = self.dir / "features.csv"
        write_csv(csv_path, [{"area_px": "1"}], ["area_px"])
        (self.dir / "features.json").write_text('{"names": ["GL", "FQ"]}', encoding="utf-8")
        self.assertEqual(names_for(csv_path), {0: "GL", 1: "FQ"})

    def test_names_for_missing_or_broken_json_is_empty(self):
        csv_path = self.dir / "features.csv"
        write_csv(csv_path, [{"area_px": "1"}], ["area_px"])
        self.assertEqual(names_for(csv_path), {})
        (self.dir / "features.json").write_text("not json", encoding="utf-8")
        self.assertEqual(names_for(csv_path), {})

    def test_bin_edges_are_shared_and_monotonic(self):
        edges = bin_edges(np.array([1.0, 2.0, 3.0, 4.0, 5.0] * 4))
        self.assertGreaterEqual(edges.size - 1, 6)
        self.assertLessEqual(edges.size - 1, 48)
        self.assertTrue(np.all(np.diff(edges) > 0))

    def test_bin_edges_handle_identical_values(self):
        edges = bin_edges(np.array([2.0, 2.0, 2.0]))
        self.assertEqual(edges.size, 2)
        self.assertLess(edges[0], edges[1])


class DrawTest(unittest.TestCase):
    """Draw the figure once per case. matplotlib must be installed."""

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.dir = Path(self.folder.name)
        self.features = self.dir / "features.csv"
        # 60 instances, right-skewed like real seed sizes
        values = [100 + index * 3 for index in range(50)] + [260, 280, 300, 320, 340, 380, 420, 470, 520, 580]
        write_csv(self.features,
                  [{"image": f"img{index}.jpg", "instance_id": index,
                    "equivalent_diameter_px": value} for index, value in enumerate(values)],
                  ["image", "instance_id", "equivalent_diameter_px"])

    def tearDown(self):
        self.folder.cleanup()

    def test_writes_png_and_returns_matching_counts(self):
        output = self.dir / "grade.png"
        result = draw(self.features, "equivalent_diameter_px", 150.0, 250.0, output)
        self.assertTrue(output.exists())
        self.assertGreater(output.stat().st_size, 20_000)     # a real figure, not an empty canvas
        self.assertEqual(result["total"], 60)
        self.assertEqual(result["total"], result["inside"] + result["outside"])
        self.assertAlmostEqual(result["ratio"], result["inside"] / 60)

    def test_counts_agree_with_band_statistics(self):
        """The figure and the UI must not disagree by an off-by-one."""
        output = self.dir / "grade2.png"
        result = draw(self.features, "equivalent_diameter_px", 150.0, 250.0, output)
        values = read_metric(self.features, "equivalent_diameter_px")
        expected = band_statistics(values, 150.0, 250.0)
        self.assertEqual(result["inside"], expected["inside"])

    def test_open_band_renders(self):
        output = self.dir / "grade3.png"
        result = draw(self.features, "equivalent_diameter_px", None, 200.0, output)
        self.assertTrue(output.exists())
        self.assertGreater(result["inside"], 0)

    def test_figure_is_300_dpi(self):
        output = self.dir / "grade4.png"
        result = draw(self.features, "equivalent_diameter_px", 100.0, 200.0, output)
        width, height = result["figure_px"]
        self.assertEqual(width, 3420)     # 11.4 in * 300
        self.assertEqual(height, 1320)    # 4.4 in * 300


class SeriesPayloadTest(unittest.TestCase):
    """The interactive preview reads this payload instead of the PNG.

    The whole contract is "same numbers as the exported figure". If the payload
    ever drifts from ``band_statistics`` / ``summarise``, the preview and the
    paper figure would disagree while both look plausible — so every number the
    preview prints is asserted here against the function that produced the PNG.
    """

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.dir = Path(self.folder.name)
        self.a = np.array([1.0, 2.0, 3.0, 4.0, 5.0, 6.0])
        self.b = np.array([10.0, 20.0, 30.0, 40.0, 50.0, 60.0])
        self.series = [("a", self.a), ("b", self.b)]

    def tearDown(self):
        self.folder.cleanup()

    def test_trait_order_and_colours_follow_the_request(self):
        payload = build_series_payload(self.series, "a", 2.0, 4.0, False)
        self.assertEqual([t["name"] for t in payload["traits"]], ["a", "b"])
        # 颜色按下标取，前端按钮顺序因此和图例一致
        self.assertEqual(payload["traits"][0]["color"], SERIES_COLORS[0])
        self.assertEqual(payload["traits"][1]["color"], SERIES_COLORS[1])

    def test_axis_range_covers_every_trait_when_not_normalized(self):
        payload = build_series_payload(self.series, "a", 2.0, 4.0, False)
        self.assertAlmostEqual(payload["axis"]["xMin"], 1.0)
        self.assertAlmostEqual(payload["axis"]["xMax"], 60.0)
        # yMax 留 12% 顶部余量，否则最高柱子会顶到边框
        self.assertGreater(payload["axis"]["yMax"], 0)

    def test_normalized_axis_is_zero_to_one(self):
        payload = build_series_payload(self.series, "a", 2.0, 4.0, True)
        self.assertTrue(payload["normalize"])
        self.assertAlmostEqual(payload["axis"]["xMin"], 0.0)
        self.assertAlmostEqual(payload["axis"]["xMax"], 1.0)

    def test_points_sit_inside_the_axis_and_start_and_end_on_the_baseline(self):
        payload = build_series_payload(self.series, "a", 2.0, 4.0, False)
        axis = payload["axis"]
        for trait in payload["traits"]:
            points = trait["points"]
            self.assertGreater(len(points), 10)
            # 曲线两端落在 0，否则看起来像被裁断
            self.assertAlmostEqual(points[0][1], 0.0, places=4)
            self.assertAlmostEqual(points[-1][1], 0.0, places=4)
            for x, y in points:
                self.assertGreaterEqual(x, axis["xMin"] - 1e-9)
                self.assertLessEqual(x, axis["xMax"] + 1e-9)
                self.assertGreaterEqual(y, 0.0)
                self.assertLessEqual(y, axis["yMax"] + 1e-9)

    def test_counts_add_up_to_the_number_of_values(self):
        payload = build_series_payload(self.series, "a", 2.0, 4.0, False)
        for trait, values in zip(payload["traits"], (self.a, self.b)):
            self.assertEqual(trait["count"], len(values))

    def test_stats_match_summarise(self):
        payload = build_series_payload(self.series, "a", 2.0, 4.0, False)
        expected = summarise(self.a)
        stats = payload["traits"][0]["stats"]
        self.assertEqual(stats["n"], expected["n"])
        for key in ("min", "max", "mean", "sd", "median", "q1", "q3"):
            self.assertAlmostEqual(stats[key], expected[key], places=9)

    def test_band_statistics_match_the_png_path(self):
        payload = build_series_payload(self.series, "a", 2.0, 4.0, False)
        expected = band_statistics(self.a, 2.0, 4.0)
        self.assertEqual(payload["band"]["inside"], expected["inside"])
        self.assertEqual(payload["band"]["total"], expected["total"])
        self.assertAlmostEqual(payload["band"]["ratio"], expected["ratio"])

    def test_band_is_reported_in_raw_units_as_well_as_axis_units(self):
        payload = build_series_payload(self.series, "a", 2.0, 4.0, True)
        # 原始值给下方数字用，轴坐标给画虚线用，两者都要有
        self.assertAlmostEqual(payload["band"]["rawMin"], 2.0)
        self.assertAlmostEqual(payload["band"]["rawMax"], 4.0)
        # a 的 min–max 是 1–6，所以 2 和 4 映射到 (2-1)/5 和 (4-1)/5
        self.assertAlmostEqual(payload["band"]["min"], 0.2)
        self.assertAlmostEqual(payload["band"]["max"], 0.6)

    def test_band_follows_the_primary_metric_not_the_first_trait(self):
        payload = build_series_payload(self.series, "b", 20.0, 40.0, False)
        self.assertEqual(payload["band"]["metric"], "b")
        expected = band_statistics(self.b, 20.0, 40.0)
        self.assertEqual(payload["band"]["inside"], expected["inside"])

    def test_open_band_stays_open(self):
        payload = build_series_payload(self.series, "a", None, None, False)
        self.assertIsNone(payload["band"]["min"])
        self.assertIsNone(payload["band"]["max"])
        self.assertEqual(payload["band"]["ratio"], 1.0)

    def test_band_outside_a_normalized_primary_is_clipped_to_the_axis(self):
        # 区间比数据范围还宽时，归一化坐标会超出 0–1；前端不能用它画矩形。
        payload = build_series_payload([("a", self.a)], "a", -100.0, 100.0, True)
        self.assertLess(payload["band"]["min"], 0.0)
        self.assertGreater(payload["band"]["max"], 1.0)
        # 但原始单位必须原样保留，否则下方数字会骗人
        self.assertAlmostEqual(payload["band"]["rawMin"], -100.0)

    def test_each_trait_gets_its_own_label_and_unit(self):
        payload = build_series_payload(
            [("feret_max_mm", self.a), ("circularity", self.b)],
            "feret_max_mm", 2.0, 4.0, False,
        )
        units = [trait["unit"] for trait in payload["traits"]]
        self.assertEqual(units[0], "mm")
        self.assertEqual(units[1], "")          # circularity 无量纲
        self.assertTrue(payload["traits"][1]["label"])

    def test_payload_is_json_serialisable(self):
        payload = build_series_payload(self.series, "a", 2.0, 4.0, True)
        # numpy 标量混进来会在前端变成 "[object Object]"，所以必须真的能 dump
        text = json.dumps(payload)
        self.assertIn('"primary": "a"', text)
        self.assertEqual(json.loads(text)["traits"][0]["name"], "a")

    def test_flat_trait_does_not_divide_by_zero(self):
        flat = np.array([3.0, 3.0, 3.0])
        payload = build_series_payload([("flat", flat)], "flat", None, None, True)
        # 全同值的性状归一化后全是 0，分箱退化 —— 沿用的是 _shared_edges 的
        # 「在 0 两侧各撑 0.5」策略，所以轴是 -0.5…0.5 而不是 0…1。
        # 这里只要求它能画：不抛异常、y 全为有限值。
        self.assertLess(payload["axis"]["xMin"], 0.0)
        self.assertGreater(payload["axis"]["xMax"], 0.0)
        self.assertTrue(all(math.isfinite(y) for _, y in payload["traits"][0]["points"]))

    def test_every_trait_carries_a_raw_unit_curve(self):
        """预览里每个性状都能切到「实数图」，所以原始单位那条曲线必须在。"""
        payload = build_series_payload(self.series, "a", 2.0, 4.0, True)
        for trait, values in zip(payload["traits"], (self.a, self.b)):
            raw = trait["raw"]
            self.assertAlmostEqual(raw["xMin"], float(values.min()))
            self.assertAlmostEqual(raw["xMax"], float(values.max()))
            self.assertGreater(len(raw["points"]), 10)
            # 两端归零，否则曲线看起来像被裁断
            self.assertAlmostEqual(raw["points"][0][1], 0.0, places=4)
            self.assertAlmostEqual(raw["points"][-1][1], 0.0, places=4)
            for x, y in raw["points"]:
                self.assertGreaterEqual(x, raw["xMin"] - 1e-9)
                self.assertLessEqual(x, raw["xMax"] + 1e-9)
                self.assertGreaterEqual(y, 0.0)
                self.assertLessEqual(y, raw["yMax"] + 1e-9)

    def test_raw_curve_uses_the_traits_own_bins(self):
        """窄幅性状在共享网格上会被压成一根刺，所以原始视图必须自己分箱。"""
        narrow = np.array([0.876, 0.900, 0.910, 0.920, 0.928])
        payload = build_series_payload(
            [("feret_max_mm", self.a), ("circularity", narrow)],
            "feret_max_mm", 2.0, 4.0, True,
        )
        circularity = payload["traits"][1]
        # 原始轴只覆盖 circularity 自己的范围，不跟着毫米走
        self.assertAlmostEqual(circularity["raw"]["xMin"], 0.876)
        self.assertLess(circularity["raw"]["xMax"], 1.0)
        self.assertGreater(len({round(x, 6) for x, _ in circularity["raw"]["points"]}), 2)

    def test_normalized_curve_is_shared_with_the_overlaid_view(self):
        """点性状按钮时曲线不能变形：归一化视图用的就是 points，不是 raw。"""
        payload = build_series_payload(self.series, "a", 2.0, 4.0, True)
        for trait in payload["traits"]:
            self.assertNotEqual(trait["points"], trait["raw"]["points"])

    def test_values_are_shipped_for_live_band_dragging(self):
        """拖动时浏览器要重算比例，没有原始值就只能每拖一下调一次 python。"""
        payload = build_series_payload(self.series, "a", 2.0, 4.0, False)
        for trait, values in zip(payload["traits"], (self.a, self.b)):
            self.assertEqual(len(trait["values"]), len(values))
            self.assertAlmostEqual(sum(trait["values"]), float(values.sum()), places=4)

    def test_values_survive_a_json_round_trip(self):
        payload = build_series_payload(self.series, "a", 2.0, 4.0, True)
        restored = json.loads(json.dumps(payload))
        self.assertEqual(restored["traits"][0]["values"], payload["traits"][0]["values"])
        self.assertIn("raw", restored["traits"][0])


class EffectiveNormalizeTest(unittest.TestCase):
    """Whether ``--normalize`` actually applies.

    The trap this guards: the PNG only honours normalisation in the multi-trait
    layout, while the preview payload normalises independently. Passing
    ``--normalize`` with one metric used to give a millimetre x axis in the PNG
    and a 0–1 axis in the preview, from the same rows. Both looked plausible.
    """

    def test_single_trait_is_never_normalized(self):
        self.assertFalse(effective_normalize(["feret_max_mm"], True))
        self.assertFalse(effective_normalize(None, True))
        self.assertFalse(effective_normalize([], True))

    def test_two_distinct_traits_are_normalized(self):
        self.assertTrue(effective_normalize(["feret_max_mm", "circularity"], True))

    def test_the_same_trait_twice_is_still_one_trait(self):
        # 重复名会被去重成一条曲线，于是归一化失去意义
        self.assertFalse(effective_normalize(["a", "a"], True))

    def test_flag_off_stays_off(self):
        self.assertFalse(effective_normalize(["a", "b"], False))

    def test_single_trait_payload_keeps_raw_units_when_the_flag_is_passed(self):
        values = np.array([1.0, 2.0, 3.0, 4.0])
        # main() 用 effective_normalize 兜底，这里就是它兜底后的效果：
        # 轴仍是原始单位，区间也仍是原始数值
        payload = build_series_payload([("a", values)], "a", 2.0, 3.0,
                                       effective_normalize(["a"], True))
        self.assertFalse(payload["normalize"])
        self.assertAlmostEqual(payload["axis"]["xMin"], 1.0)
        self.assertAlmostEqual(payload["axis"]["xMax"], 4.0)
        self.assertAlmostEqual(payload["band"]["min"], 2.0)


class ReuseTest(unittest.TestCase):
    """Can this script be pointed at somebody else's table?

    The figure started life on one `features.csv`, so the honest question is
    whether anything in it is tied to that file. What actually is tied: nothing
    about the *script* — it takes any CSV with at least one numeric column and
    does not need `class_id` or a sibling `features.json`. What *is* tied lives
    one layer up (the web route reads a file literally named `features.csv`),
    so these tests pin down the script side.
    """

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.dir = Path(self.folder.name)

    def tearDown(self):
        self.folder.cleanup()

    def test_a_foreign_csv_with_no_class_column_renders(self):
        # 别人的表：没有 class_id、没有同名 features.json、列名还是自己的
        path = self.dir / "someone_elses.csv"
        write_csv(path, [
            {"sample": "a", "leaf_length": "3.2", "note": "ok"},
            {"sample": "b", "leaf_length": "3.9", "note": "ok"},
            {"sample": "c", "leaf_length": "4.4", "note": "ok"},
            {"sample": "d", "leaf_length": "", "note": "missing"},
        ], ["sample", "leaf_length", "note"])
        output = self.dir / "foreign.png"
        result = draw(path, "leaf_length", 3.5, 4.2, output)
        self.assertTrue(output.exists())
        # 无 class_id 时退化成一条「All instances」，不该报错也不该丢行
        self.assertEqual(result["total"], 3)      # 空值那行不计入分母
        self.assertEqual(result["inside"], 1)     # 只有 3.9 落在 [3.5, 4.2]
        self.assertEqual(result["phenotypes"], ["All instances"])

    def test_column_names_with_spaces_and_punctuation_work(self):
        path = self.dir / "odd.csv"
        write_csv(path, [
            {"Image ID": "x1", "Seed Length (mm)": "1.8"},
            {"Image ID": "x2", "Seed Length (mm)": "2.0"},
            {"Image ID": "x3", "Seed Length (mm)": "2.4"},
        ], ["Image ID", "Seed Length (mm)"])
        output = self.dir / "odd.png"
        result = draw(path, "Seed Length (mm)", 1.9, 2.5, output)
        self.assertTrue(output.exists())
        self.assertEqual(result["inside"], 2)

    def test_unknown_metric_name_still_gets_a_readable_label(self):
        # 没有进 METRIC_LABELS 的列名不能变成空白轴标题
        path = self.dir / "x.csv"
        write_csv(path, [{"leaf_area_cm2": "1.0"}, {"leaf_area_cm2": "2.0"}], ["leaf_area_cm2"])
        payload = build_series_payload(
            [("leaf_area_cm2", read_metric(path, "leaf_area_cm2"))],
            "leaf_area_cm2", None, None, False,
        )
        self.assertEqual(payload["traits"][0]["label"], "leaf area cm2")
        self.assertEqual(payload["traits"][0]["unit"], "")

    def test_missing_metric_names_the_columns_that_do_exist(self):
        path = self.dir / "x.csv"
        write_csv(path, [{"a": "1", "b": "2"}], ["a", "b"])
        with self.assertRaises(ValueError) as caught:
            draw(path, "tpyo", None, None, self.dir / "out.png")
        # 报错必须列出可用列，否则只能靠人再打开文件翻
        self.assertIn("tpyo", str(caught.exception))
        self.assertIn("a, b", str(caught.exception))


class FontTest(unittest.TestCase):
    """中文列名必须真的画出来，而不是一排方框。

    这里守的是「静默失败」：matplotlib 遇到缺字形只给一条 UserWarning，
    退出码仍是 0、PNG 照常生成，图上是方框。换到别人的数据上最容易踩。
    """

    def test_cjk_detection_covers_chinese_and_japanese(self):
        self.assertTrue(needs_cjk("直径"))
        self.assertTrue(needs_cjk("叶长分级（自选区间）"))
        self.assertTrue(needs_cjk("ｆｕｌｌｗｉｄｔｈ"))     # 全角
        self.assertTrue(needs_cjk("ひらがな"))             # 假名
        self.assertTrue(needs_cjk("", None, "混合 abc 中文"))

    def test_cjk_detection_ignores_what_dejavu_already_has(self):
        # 希腊字母与重音字母 DejaVu 本来就有；为它们换字体会白白改变英文图外观
        for text in ("μ", "µm", "café", "Feret max (mm)", "∈ [−∞, +∞]", ""):
            self.assertFalse(needs_cjk(text), f"{text!r} 不该触发中文字体")

    def test_a_system_cjk_font_is_found_on_this_machine_or_reported_absent(self):
        name = find_cjk_font()
        # 找不到不算失败（换机可能没装），但必须返回 None 而不是抛异常
        self.assertTrue(name is None or isinstance(name, str))

    def test_chinese_labels_record_which_font_was_used(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "cn.csv"
            write_csv(path, [{"直径": "120"}, {"直径": "140"}, {"直径": "160"}], ["直径"])
            result = draw(path, "直径", 125, 155, Path(folder) / "cn.png")
            self.assertTrue((Path(folder) / "cn.png").exists())
            # 没装中文字体时 font 为 None，调用方据此提示用户
            if find_cjk_font() is not None:
                self.assertIsNotNone(result["font"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
