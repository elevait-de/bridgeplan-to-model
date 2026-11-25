"""Tests for sparse template outlines aligned to scanned stroke centers."""

import importlib.util
from pathlib import Path

import cv2
import numpy as np
from shapely.geometry import Polygon

FITTER_PATH = (
    Path(__file__).parents[1]
    / "vendor"
    / "crosssectai"
    / "tools"
    / "template_outline_fitter.py"
)
SPEC = importlib.util.spec_from_file_location("template_outline_fitter", FITTER_PATH)
assert SPEC and SPEC.loader
template_outline_fitter = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(template_outline_fitter)

CONFIG = {
    "min_stroke_radius_px": 1.25,
    "max_vertex_displacement_px": 16.0,
    "min_area_similarity": 0.80,
    "edge_support_samples": 16,
    "min_edge_support": 5,
    "max_edge_fit_residual_px": 3.0,
    "split_threshold_px": 8.0,
    "edge_samples": 12,
    "max_vertices": 16,
}


def _outlined_polygon(points: list[tuple[int, int]], thickness: int = 5) -> np.ndarray:
    """Return a binary thick-stroke drawing of a closed polygon."""
    image = np.zeros((160, 220), dtype=np.uint8)
    cv2.polylines(image, [np.asarray(points, dtype=np.int32)], True, 255, thickness)
    return image


def test_outline_fitter_moves_template_vertices_to_stroke_centers():
    """Correct the inner-edge bias by fitting the medial stroke ridge."""
    ink = _outlined_polygon([(30, 30), (190, 30), (190, 130), (30, 130)])
    template = Polygon([(35, 35), (185, 35), (185, 125), (35, 125)])

    fitted, diagnostics = template_outline_fitter.TemplateOutlineFitter().fit(
        template,
        ink,
        CONFIG,
    )

    assert fitted is not None
    assert diagnostics["split_count"] == 0
    assert np.allclose(np.asarray(fitted.exterior.coords[:-1])[0], (30, 30), atol=1)


def test_outline_fitter_adds_a_vertex_for_a_structural_notch():
    """Add complexity only where a template edge cannot represent the drawing."""
    ink = _outlined_polygon(
        [(30, 30), (190, 30), (190, 130), (110, 130), (110, 90), (30, 90)]
    )
    template = Polygon([(30, 30), (190, 30), (190, 130), (30, 130)])

    fitted, diagnostics = template_outline_fitter.TemplateOutlineFitter().fit(
        template,
        ink,
        {**CONFIG, "max_vertex_displacement_px": 64.0},
    )

    assert fitted is not None
    assert diagnostics["split_count"] >= 1
    assert diagnostics["exported_vertex_count"] > 4


def test_outline_fitter_retains_turns_discovered_by_the_traced_contour():
    """Keep a taper junction that a four-corner template cannot represent."""
    traced_ring = [(30, 30), (190, 30), (190, 130), (100, 130), (100, 90), (30, 90)]
    ink = _outlined_polygon(traced_ring)

    fitted, diagnostics = template_outline_fitter.TemplateOutlineFitter().fit(
        Polygon(traced_ring),
        ink,
        CONFIG,
    )

    assert fitted is not None
    assert diagnostics["template_vertex_count"] == 6
    assert diagnostics["exported_vertex_count"] >= 6
