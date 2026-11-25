"""Utilities for fitting parametric template boundaries to drawing ink."""

import cv2
import numpy as np
from shapely.geometry import Polygon

_DISTANCE_MASK_SIZE = 5


def create_ink_masks(
    image: np.ndarray,
    *,
    close_kernel_size: int,
    adaptive_block_size: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Return Otsu and adaptive binary masks whose nonzero pixels are drawing ink."""
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    _, otsu = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)
    adaptive = cv2.adaptiveThreshold(
        gray,
        255,
        cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
        cv2.THRESH_BINARY_INV,
        adaptive_block_size,
        8,
    )
    kernel = np.ones((close_kernel_size, close_kernel_size), dtype=np.uint8)
    return (
        cv2.morphologyEx(otsu, cv2.MORPH_CLOSE, kernel),
        cv2.morphologyEx(adaptive, cv2.MORPH_CLOSE, kernel),
    )


def ink_distance_transform(ink_mask: np.ndarray) -> np.ndarray:
    """Return each pixel's Euclidean distance to the nearest drawing-ink pixel."""
    if ink_mask.ndim != 2:
        raise ValueError("Ink mask must be a two-dimensional image.")
    free_space = (ink_mask == 0).astype(np.uint8)
    return cv2.distanceTransform(free_space, cv2.DIST_L2, _DISTANCE_MASK_SIZE)


def sample_polygon_boundary(polygon: Polygon, sample_count: int) -> np.ndarray:
    """Return evenly spaced XY samples along a polygon's exterior boundary."""
    if sample_count < 3:
        raise ValueError("Boundary sampling requires at least three points.")
    if polygon.is_empty or not polygon.is_valid or polygon.length == 0:
        raise ValueError("Cannot sample an empty or degenerate polygon.")
    coordinates = np.asarray(polygon.exterior.coords[:-1], dtype=np.float64)
    next_coordinates = np.roll(coordinates, -1, axis=0)
    segments = next_coordinates - coordinates
    lengths = np.linalg.norm(segments, axis=1)
    cumulative_lengths = np.concatenate(([0.0], np.cumsum(lengths)))
    distances = np.linspace(0, cumulative_lengths[-1], sample_count, endpoint=False)
    segment_indexes = np.searchsorted(cumulative_lengths[1:], distances, side="right")
    segment_offsets = distances - cumulative_lengths[segment_indexes]
    fractions = segment_offsets / lengths[segment_indexes]
    return coordinates[segment_indexes] + segments[segment_indexes] * fractions[:, None]


def sample_contour_points(contour_mask: np.ndarray, sample_count: int) -> np.ndarray:
    """Return evenly spaced XY samples from nonzero contour-mask pixels."""
    y_coords, x_coords = np.nonzero(contour_mask)
    if len(x_coords) < sample_count:
        return np.column_stack((x_coords, y_coords)).astype(np.float64)
    indexes = np.linspace(0, len(x_coords) - 1, sample_count, dtype=int)
    return np.column_stack((x_coords[indexes], y_coords[indexes])).astype(np.float64)


def select_ink_mask_for_polygon(
    reference_polygon: Polygon,
    candidates: tuple[np.ndarray, ...],
    *,
    sample_count: int = 128,
) -> np.ndarray:
    """Return the threshold mask closest to a reference polygon boundary."""
    samples = sample_polygon_boundary(reference_polygon, sample_count)

    def mean_boundary_distance(candidate: np.ndarray) -> float:
        distance_map = ink_distance_transform(candidate)
        height, width = distance_map.shape
        x_coords, y_coords = samples[:, 0], samples[:, 1]
        inside = (
            (x_coords >= 0) & (x_coords < width) & (y_coords >= 0) & (y_coords < height)
        )
        if not inside.all():
            return float("inf")
        return float(
            distance_map[
                np.rint(y_coords).astype(int),
                np.rint(x_coords).astype(int),
            ].mean()
        )

    return min(candidates, key=mean_boundary_distance)
