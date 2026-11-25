"""Build sparse drawing outlines by deforming a fitted template onto ink centers."""

from collections.abc import Mapping

import cv2
import numpy as np
from scipy.spatial import cKDTree
from shapely.geometry import Polygon

_MIN_RING_VERTICES = 3


class TemplateOutlineFitter:
    """Align a template ring to thick drawing strokes without tracing their edges."""

    def fit(
        self,
        template_polygon: Polygon,
        ink_mask: np.ndarray,
        config: Mapping[str, float | int],
    ) -> tuple[Polygon | None, dict[str, float | int | bool]]:
        """Return a centerline-aligned sparse ring and its fitting diagnostics."""
        if (
            ink_mask.ndim != 2
            or template_polygon.is_empty
            or not template_polygon.is_valid
        ):
            return None, {}

        ring = np.asarray(template_polygon.exterior.coords[:-1], dtype=np.float64)
        centerlines = self._centerline_points(
            ink_mask, float(config["min_stroke_radius_px"])
        )
        if len(centerlines) == 0:
            return None, {}
        tree = cKDTree(centerlines)
        reference_area = template_polygon.area
        max_displacement = float(config["max_vertex_displacement_px"])
        edge_fitted = self._fit_supported_edges(
            ring,
            tree,
            max_displacement,
            reference_area,
            float(config["min_area_similarity"]),
            int(config["edge_support_samples"]),
            int(config["min_edge_support"]),
            float(config["max_edge_fit_residual_px"]),
        )
        if config.get("allow_residual_splits", True):
            refined, split_count, cap_satisfied = self._split_residual_edges(
                edge_fitted,
                tree,
                max_displacement,
                reference_area,
                float(config["min_area_similarity"]),
                float(config["split_threshold_px"]),
                int(config["edge_samples"]),
                int(config["max_vertices"]),
            )
        else:
            refined = edge_fitted
            split_count = 0
            cap_satisfied = len(refined) <= int(config["max_vertices"])
        polygon = self._polygon_or_none(refined)
        if polygon is None:
            return None, {}
        distances, _ = tree.query(refined)
        return polygon, {
            "template_vertex_count": len(ring),
            "exported_vertex_count": len(refined),
            "split_count": split_count,
            "mean_centerline_distance_px": round(float(distances.mean()), 3),
            "max_centerline_distance_px": round(float(distances.max()), 3),
            "cap_satisfied": cap_satisfied,
        }

    @staticmethod
    def _centerline_points(ink_mask: np.ndarray, minimum_radius: float) -> np.ndarray:
        distance = cv2.distanceTransform(ink_mask.astype(np.uint8), cv2.DIST_L2, 5)
        dilated = cv2.dilate(distance, np.ones((3, 3), dtype=np.uint8))
        ys, xs = np.nonzero((distance >= minimum_radius) & (distance >= dilated))
        return np.column_stack((xs, ys)).astype(np.float64)

    def _fit_supported_edges(
        self,
        ring: np.ndarray,
        tree: cKDTree,
        max_displacement: float,
        reference_area: float,
        min_area_similarity: float,
        sample_count: int,
        min_support: int,
        max_fit_residual: float,
    ) -> np.ndarray:
        lines = [
            self._supported_line(
                start,
                ring[(index + 1) % len(ring)],
                tree,
                max_displacement,
                sample_count,
                min_support,
                max_fit_residual,
            )
            for index, start in enumerate(ring)
        ]
        candidate = ring.copy()
        for index, point in enumerate(ring):
            previous = lines[(index - 1) % len(lines)]
            following = lines[index]
            intersection = self._line_intersection(previous, following)
            if intersection is not None:
                candidate[index] = intersection
            else:
                candidate[index] = point
        return (
            candidate
            if self._is_safe(candidate, reference_area, min_area_similarity)
            else ring
        )

    @staticmethod
    def _supported_line(
        start: np.ndarray,
        end: np.ndarray,
        tree: cKDTree,
        max_displacement: float,
        sample_count: int,
        min_support: int,
        max_fit_residual: float,
    ) -> tuple[np.ndarray, np.ndarray] | None:
        fractions = np.linspace(0.1, 0.9, sample_count)
        samples = start + (end - start) * fractions[:, None]
        distances, nearest = tree.query(samples)
        support = tree.data[nearest[distances <= max_displacement]]
        if len(support) < min_support:
            return None
        center = support.mean(axis=0)
        _values, vectors = np.linalg.eigh(np.cov((support - center).T))
        direction = vectors[:, -1]
        residuals = np.abs((support - center) @ np.array([-direction[1], direction[0]]))
        if np.quantile(residuals, 0.8) > max_fit_residual:
            return None
        return center, direction / np.linalg.norm(direction)

    @staticmethod
    def _line_intersection(
        first: tuple[np.ndarray, np.ndarray] | None,
        second: tuple[np.ndarray, np.ndarray] | None,
    ) -> np.ndarray | None:
        if first is None or second is None:
            return None
        first_center, first_direction = first
        second_center, second_direction = second
        matrix = np.column_stack((first_direction, -second_direction))
        determinant = np.linalg.det(matrix)
        if abs(determinant) < 0.1:
            return None
        first_scale, _second_scale = np.linalg.solve(
            matrix, second_center - first_center
        )
        return first_center + first_scale * first_direction

    def _split_residual_edges(
        self,
        ring: np.ndarray,
        tree: cKDTree,
        max_displacement: float,
        reference_area: float,
        min_area_similarity: float,
        threshold: float,
        sample_count: int,
        max_vertices: int,
    ) -> tuple[np.ndarray, int, bool]:
        points = [point for point in ring]
        splits = 0
        index = 0
        while index < len(points) and len(points) < max_vertices:
            start = points[index]
            end = points[(index + 1) % len(points)]
            fractions = np.linspace(0.15, 0.85, sample_count)
            samples = start + (end - start) * fractions[:, None]
            distances, nearest = tree.query(samples)
            residual_index = int(np.argmax(distances))
            above_threshold = distances > threshold
            has_supported_residual = np.any(above_threshold[:-1] & above_threshold[1:])
            if not has_supported_residual:
                index += 1
                continue
            centerline_point = tree.data[nearest[residual_index]]
            if (
                np.linalg.norm(centerline_point - samples[residual_index])
                > max_displacement
            ):
                index += 1
                continue
            candidate = np.insert(
                np.asarray(points),
                index + 1,
                centerline_point,
                axis=0,
            )
            if not self._is_safe(candidate, reference_area, min_area_similarity):
                index += 1
                continue
            points.insert(index + 1, centerline_point)
            splits += 1
            index += 2
        return np.asarray(points), splits, len(points) < max_vertices

    @staticmethod
    def _polygon_or_none(points: np.ndarray) -> Polygon | None:
        if len(points) < _MIN_RING_VERTICES:
            return None
        polygon = Polygon(points)
        return polygon if polygon.is_valid and polygon.area > 0 else None

    def _is_safe(
        self,
        points: np.ndarray,
        reference_area: float,
        min_area_similarity: float,
    ) -> bool:
        polygon = self._polygon_or_none(points)
        if polygon is None:
            return False
        similarity = min(polygon.area, reference_area) / max(
            polygon.area, reference_area
        )
        return similarity >= min_area_similarity
