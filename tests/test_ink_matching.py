"""Tests for direct template-boundary-to-ink fitting."""

import sys
from pathlib import Path

import cv2
import numpy as np
from shapely.geometry import Polygon

CROSSSECTAI_PATH = Path(__file__).parents[1] / "vendor" / "crosssectai"
sys.path.insert(0, str(CROSSSECTAI_PATH))

from tools.ink_matching import (  # noqa: E402
    ink_distance_transform,
    sample_polygon_boundary,
)
from tools.parameter_extractor import ParameterExtractor  # noqa: E402


class RectangleTemplate:
    """Minimal parametric rectangle for testing the optimizer objective."""

    @staticmethod
    def make_polygon_from_params(params: list[float]) -> Polygon:
        """Create a rectangle from origin, width, and height parameters."""
        x, y, width, height = params
        return Polygon([(x, y), (x + width, y), (x + width, y + height), (x, y)])

    @staticmethod
    def estimate_initial_parameters_simple(_reference: Polygon) -> list[float]:
        """Provide the aligned rectangle as a simple estimate."""
        return [20.0, 20.0, 60.0, 40.0]

    @staticmethod
    def create_bounds(_params: list[float]) -> list[tuple[float, float]]:
        """Return a bounded search region around the synthetic target."""
        return [(0, 40), (0, 40), (50, 70), (30, 50)]


def _rectangle_ink() -> np.ndarray:
    ink = np.zeros((100, 120), dtype=np.uint8)
    cv2.rectangle(ink, (20, 20), (80, 60), 255, 1)
    return ink


def _extractor() -> ParameterExtractor:
    return ParameterExtractor(
        weight_overlap=1.0,
        weight_distance=1.0,
        weight_aspect_ratio=1.0,
        boundary_samples=128,
    )


def test_samples_polygon_boundary_at_evenly_spaced_positions():
    """Boundary samples must traverse each polygon edge at uniform intervals."""
    samples = sample_polygon_boundary(
        Polygon([(0, 0), (10, 0), (10, 10), (0, 10)]),
        sample_count=8,
    )

    assert samples.shape == (8, 2)
    np.testing.assert_array_equal(samples[0], [0, 0])
    np.testing.assert_array_equal(samples[2], [10, 0])


def test_boundary_ink_loss_prefers_an_aligned_template():
    """A template traced over ink must beat an equally sized shifted template."""
    extractor = _extractor()
    extractor.ink_distance_map = ink_distance_transform(_rectangle_ink())
    template = RectangleTemplate()

    aligned_loss = extractor.boundary_to_ink_loss([20, 20, 60, 40], template)
    shifted_loss = extractor.boundary_to_ink_loss([32, 20, 60, 40], template)

    assert aligned_loss < shifted_loss


def test_optimizer_reduces_boundary_to_ink_loss():
    """Global optimization should improve a deliberately offset template."""
    reference = Polygon([(20, 20), (80, 20), (80, 60), (20, 60)])
    extractor = _extractor()
    template = RectangleTemplate()
    initial_params = [35, 35, 60, 40]
    extractor.ink_distance_map = ink_distance_transform(_rectangle_ink())
    initial_loss = extractor.boundary_to_ink_loss(initial_params, template)

    optimized_params = extractor.optimize(
        template,
        reference,
        ink_distance_map=extractor.ink_distance_map,
        maxiter=40,
        seed=7,
    )

    assert extractor.objective_loss(optimized_params, template) < initial_loss
