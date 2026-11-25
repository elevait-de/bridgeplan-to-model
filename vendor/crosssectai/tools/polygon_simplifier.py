from collections.abc import Mapping

import cv2
import numpy as np
from shapely import BufferJoinStyle
from shapely.geometry import Polygon

_MIN_POLYGON_VERTICES = 3
_MAX_COLLINEAR_ANGLE_SIN = float(np.sin(np.deg2rad(5.0)))
_COLLINEAR_APEX_COS = 0.985
_COLLINEAR_DETOUR_COS = 0.965
_MAX_DETOUR_VERTICES = 4
_CORNER_PROTECT_COS = 0.5
_MIN_END_FACE_CHAMFER_EDGE_PX = 8.0


class PolygonSimplifier:
    """
    Initializes a polygon simplifier using contour approximation.

    Args:
        factor_arclength (float): Fraction of the polygon perimeter to use as the approximation tolerance.
        approx_method (int): OpenCV contour approximation method (default: cv2.CHAIN_APPROX_NONE).

    Attributes
    ----------
        factor_arclength (float): Tolerance factor for polygon simplification.
        approx_method (int): Method used by OpenCV's findContours function.
    """

    def __init__(
        self, factor_arclength: float, approx_method: int = cv2.CHAIN_APPROX_NONE
    ):
        self.factor_arclength = factor_arclength
        self.approx_method = approx_method

    def simplify(self, mask: np.ndarray):
        """
        Simplifies the primary contour found in the input mask and returns it as a polygon.

        Args:
            mask (np.ndarray): Binary mask where the target shape is represented by foreground pixels.

        Returns
        -------
            shapely.geometry.Polygon or None: A simplified and validated polygon representation of the detected contour,
            or None if no valid contour is found.
        """
        mask_uint8 = (mask.astype(np.uint8) > 0).astype(np.uint8)
        if not np.any(mask_uint8):
            return None
        height, width = mask_uint8.shape[:2]
        close_size = max(3, round(min(height, width) * 0.05) | 1)
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (close_size, close_size))
        closed_mask = cv2.morphologyEx(mask_uint8, cv2.MORPH_CLOSE, kernel)

        polygon = self._find_largest_valid_polygon(
            self._find_contours(closed_mask)
        ) or self._find_largest_valid_polygon(self._find_contours(mask_uint8))
        if polygon is None:
            return None

        min_x, min_y, max_x, max_y = polygon.bounds
        bbox_width = max_x - min_x
        bbox_height = max_y - min_y
        min_dim = max(1.0, min(bbox_width, bbox_height))
        max_dim = max(1.0, bbox_width, bbox_height)
        epsilon = min(
            min_dim * 0.08,
            max(1.5, max_dim / 256.0, min_dim * self.factor_arclength),
        )
        simplified_polygon = self._approximate_polygon(polygon, epsilon)
        if simplified_polygon is None or simplified_polygon.is_empty:
            return polygon

        return simplified_polygon

    def _find_largest_valid_polygon(self, contours: list[np.ndarray]) -> Polygon | None:
        """Convert external contours to valid polygons and return the largest area."""
        polygons = [
            validated
            for contour in contours
            if len(contour) >= _MIN_POLYGON_VERTICES
            and (validated := self._validated_polygon(contour.reshape(-1, 2)))
            is not None
        ]
        if not polygons:
            return None
        return max(polygons, key=lambda poly: poly.area)

    def _find_contours(self, mask: np.ndarray):
        """
        Finds contours in the provided binary mask image.

        Args:
            mask (np.ndarray): Binary mask where object pixels have value 1, and background pixels have value 0.

        Returns
        -------
            list: Detected contours, each represented as an array of contour points.
        """
        mask_uint8 = (mask.astype(np.uint8)) * 255
        contours, _ = cv2.findContours(
            mask_uint8, cv2.RETR_EXTERNAL, self.approx_method
        )

        return contours

    def _find_longest_polygon(self, contours: list[np.ndarray]):
        """
        Converts contours to polygons and returns the one with the longest perimeter.

        Args:
            contours (List[np.ndarray]): List of contour arrays, each representing a sequence of points.

        Returns
        -------
            shapely.geometry.Polygon or None: The polygon with the greatest boundary length, or None if no valid polygon is found.
        """
        polygons = []
        for c in contours:
            if len(c) > 2:
                # reshape to (n,2) and convert to list of [x,y]
                pts = c.reshape(-1, 2).tolist()
                polygons.append(Polygon(pts))

        if not polygons:
            return None

        # perimeter is length of polygon boundary
        return max(polygons, key=lambda p: p.length)

    def simplify_polygon(
        self,
        polygon: Polygon,
        *,
        factor_arclength: float | None = None,
    ) -> Polygon | None:
        """
        Simplifies a polygon using the Ramer–Douglas–Peucker algorithm.

        Args:
            polygon (shapely.geometry.Polygon): Input polygon to be simplified.

        Returns
        -------
            shapely.geometry.Polygon: Simplified polygon based on the arc length tolerance.
        """
        factor = self.factor_arclength if factor_arclength is None else factor_arclength
        coords = np.array(polygon.exterior.coords, dtype=np.int32).reshape(-1, 1, 2)
        peri = cv2.arcLength(coords, closed=True)

        epsilon = factor * peri
        approx = cv2.approxPolyDP(coords, epsilon, closed=True)

        simplified_pts = approx.reshape(-1, 2)
        if len(simplified_pts) < _MIN_POLYGON_VERTICES:
            return None

        simplified_polygon = self._validated_polygon(simplified_pts)
        if simplified_polygon is None:
            return None
        return simplified_polygon

    def _simplify_polygon(self, polygon: Polygon):
        """Backward-compatible alias for the configured polygon simplification."""
        return self.simplify_polygon(polygon)

    def simplify_polygon_for_editor(  # noqa: PLR0915
        self,
        polygon: Polygon,
        config: Mapping[str, float | int],
    ) -> tuple[Polygon | None, dict[str, float | int | bool | str]]:
        """Simplify a scan contour using image scale rather than noisy perimeter."""
        raw_vertex_count = len(polygon.exterior.coords) - 1
        min_x0, min_y0, max_x0, max_y0 = polygon.bounds
        dpi_scale = max(
            1.0,
            min(2.5, max(max_x0 - min_x0, max_y0 - min_y0) / 1200.0),
        )
        notch_span = float(config["max_shallow_feature_span_px"]) * dpi_scale
        notch_depth = float(config["max_shallow_feature_depth_px"]) * min(
            1.5, dpi_scale
        )
        cleaned = self._clean_ring(
            polygon.exterior.coords[:-1],
            dedupe_distance=float(config["dedupe_px"]),
            collinear_distance=float(config["collinear_px"]),
        )
        cleaned = self._remove_long_edge_scan_hooks(
            cleaned,
            max_span=float(config["max_long_edge_hook_span_px"]),
            max_depth=float(config["max_long_edge_hook_depth_px"]),
            min_structural_edge=float(config["min_corner_edge_px"]),
        )
        cleaned = self._remove_shallow_notches(
            cleaned,
            max_span=float(config["max_shallow_feature_span_px"]),
            max_depth=float(config["max_shallow_feature_depth_px"]),
        )
        clean_polygon = self._validated_polygon(cleaned)
        if clean_polygon is None:
            return None, {"raw_vertex_count": raw_vertex_count}

        min_x, min_y, max_x, max_y = clean_polygon.bounds
        scale_px = max(1.0, min(max_x - min_x, max_y - min_y))
        epsilon = max(
            float(config["min_epsilon_px"]),
            float(config["factor_bbox_min_dim"]) * scale_px,
        )
        max_epsilon = max(
            float(config["max_epsilon_px"]),
            float(config["max_factor_bbox_min_dim"]) * scale_px,
        )
        min_epsilon = float(config["min_epsilon_px"])
        max_vertices = int(config["max_export_vertices"])
        target_vertices = min(
            max_vertices,
            int(config.get("target_export_vertices", max_vertices)),
        )
        min_area_ratio = float(config["min_area_ratio"])
        collapse_raw_min = int(config["collapse_guard_raw_min"])
        collapse_max_vertices = int(config["collapse_guard_max_verts"])
        growth = float(config["epsilon_growth"])
        shrink = float(config["collapse_shrink"])
        max_iterations = int(config["max_iterations"])

        result: Polygon | None = None
        best_safe_result: Polygon | None = None
        best_safe_epsilon: float | None = None
        for _ in range(max_iterations):
            result = self._approximate_polygon(clean_polygon, epsilon)
            if result is None:
                return None, {
                    "raw_vertex_count": raw_vertex_count,
                    "scale_px": scale_px,
                }
            vertex_count = len(result.exterior.coords) - 1
            if (
                raw_vertex_count >= collapse_raw_min
                and vertex_count <= collapse_max_vertices
                and epsilon > min_epsilon
            ):
                epsilon = max(min_epsilon, epsilon * shrink)
                continue
            area_similarity = min(result.area, clean_polygon.area) / max(
                result.area,
                clean_polygon.area,
            )
            if area_similarity < min_area_ratio:
                if best_safe_result is not None:
                    result = best_safe_result
                    epsilon = best_safe_epsilon
                    break
                if epsilon <= min_epsilon:
                    return None, {
                        "raw_vertex_count": raw_vertex_count,
                        "scale_px": scale_px,
                    }
            else:
                best_safe_result = result
                best_safe_epsilon = epsilon
                if vertex_count <= target_vertices:
                    break
            if epsilon >= max_epsilon:
                result = best_safe_result
                epsilon = best_safe_epsilon
                break
            epsilon = min(max_epsilon, epsilon * growth)

        if result is None or epsilon is None:
            return None, {"raw_vertex_count": raw_vertex_count, "scale_px": scale_px}
        final_ring = self._clean_ring(
            result.exterior.coords[:-1],
            dedupe_distance=float(config["dedupe_px"]),
            collinear_distance=float(config["collinear_px"]),
        )
        final_ring = self._remove_long_edge_scan_hooks(
            final_ring,
            max_span=float(config["max_long_edge_hook_span_px"]) * min(1.5, dpi_scale),
            max_depth=float(config["max_long_edge_hook_depth_px"])
            * min(1.5, dpi_scale),
            min_structural_edge=float(config["min_corner_edge_px"]),
        )
        final_ring = self._remove_shallow_notches(
            final_ring,
            max_span=notch_span,
            max_depth=notch_depth,
            max_collinear_detour_span=max(notch_span, 80.0 * dpi_scale),
        )
        final_ring = self._clean_ring(
            final_ring,
            dedupe_distance=float(config["dedupe_px"]),
            collinear_distance=float(config["collinear_px"]),
        )
        final_ring = self._resolve_short_chamfers(
            final_ring,
            max_chamfer=float(config["max_corner_chamfer_px"]) * min(1.5, dpi_scale),
            min_structural_edge=float(config["min_corner_edge_px"]),
        )
        final_polygon = self._validated_polygon(final_ring)
        if final_polygon is None:
            return None, {"raw_vertex_count": raw_vertex_count, "scale_px": scale_px}
        final_area_similarity = min(final_polygon.area, clean_polygon.area) / max(
            final_polygon.area,
            clean_polygon.area,
        )
        cap_satisfied = len(final_polygon.exterior.coords) - 1 <= max_vertices
        local_alignment_safe = cap_satisfied and final_area_similarity >= min_area_ratio
        local_alignment_reason = (
            "ready"
            if local_alignment_safe
            else (
                "vertex-budget-exceeded"
                if not cap_satisfied
                else "area-preservation-failed"
            )
        )
        return final_polygon, {
            "raw_vertex_count": raw_vertex_count,
            "exported_vertex_count": len(final_polygon.exterior.coords) - 1,
            "epsilon_px": epsilon,
            "scale_px": scale_px,
            "area_similarity": round(float(final_area_similarity), 6),
            "cap_satisfied": cap_satisfied,
            "target_satisfied": len(final_polygon.exterior.coords) - 1
            <= target_vertices,
            "local_alignment_safe": local_alignment_safe,
            "local_alignment_reason": local_alignment_reason,
        }

    @staticmethod
    def is_safe_for_local_alignment(
        diagnostics: Mapping[str, object],
    ) -> bool:
        """Allow geometry-moving postprocessing only for a bounded safe result."""
        return diagnostics.get("local_alignment_safe") is True

    def offset_polygon_to_ink_centerline(
        self,
        polygon: Polygon,
        ink_mask: np.ndarray,
        config: Mapping[str, float | int | bool],
    ) -> tuple[Polygon | None, dict[str, float]]:
        """Align each free-space edge with the centerline of its nearby ink stroke."""
        if not config["enabled"] or ink_mask.ndim != 2:
            return polygon, {"centerline_offset_px": 0.0}
        if config.get("local_alignment", True):
            edge_centered, offsets = self._offset_edges_to_ink_centerlines(
                polygon,
                ink_mask,
                edge_samples=int(config.get("edge_samples", 9)),
                min_edge_support=int(config.get("min_edge_support", 3)),
                max_search_px=float(
                    config.get("max_search_px", config["max_stroke_radius_px"])
                ),
                max_inner_gap_px=float(config.get("max_inner_gap_px", 2.0)),
            )
            if edge_centered is not None and offsets:
                return edge_centered, {
                    "centerline_offset_px": round(float(np.median(offsets)), 3),
                    "centerline_aligned_edges": float(len(offsets)),
                }

        return self._offset_polygon_by_global_stroke_radius(polygon, ink_mask, config)

    def _offset_polygon_by_global_stroke_radius(
        self,
        polygon: Polygon,
        ink_mask: np.ndarray,
        config: Mapping[str, float | int | bool],
    ) -> tuple[Polygon | None, dict[str, float]]:
        """Fallback for drawings where no individual edge has enough ink support."""
        boundary = np.zeros_like(ink_mask, dtype=np.uint8)
        coordinates = np.rint(
            np.asarray(polygon.exterior.coords, dtype=np.float32)
        ).astype(np.int32)
        cv2.polylines(boundary, [coordinates], isClosed=True, color=1, thickness=1)
        band_size = 2 * int(config["boundary_band_px"]) + 1
        band = cv2.dilate(boundary, np.ones((band_size, band_size), dtype=np.uint8))
        radii = cv2.distanceTransform(ink_mask.astype(np.uint8), cv2.DIST_L2, 5)
        maxima = radii >= cv2.dilate(radii, np.ones((3, 3), dtype=np.uint8))
        valid = radii[
            (band > 0)
            & maxima
            & (radii >= float(config["min_stroke_radius_px"]))
            & (radii <= float(config["max_stroke_radius_px"]))
        ]
        if not len(valid):
            return polygon, {"centerline_offset_px": 0.0}
        offset = float(np.median(valid))
        centered = polygon.buffer(offset, join_style=BufferJoinStyle.mitre)
        if (
            centered.is_empty
            or centered.geom_type != "Polygon"
            or not centered.is_valid
        ):
            return polygon, {"centerline_offset_px": 0.0}
        return centered, {"centerline_offset_px": round(offset, 3)}

    @staticmethod
    def _offset_edges_to_ink_centerlines(
        polygon: Polygon,
        ink_mask: np.ndarray,
        *,
        edge_samples: int,
        min_edge_support: int,
        max_search_px: float,
        max_inner_gap_px: float,
    ) -> tuple[Polygon | None, list[float]]:
        """Offset supported edge lines independently and resolve their intersections."""
        points = np.asarray(polygon.exterior.coords[:-1], dtype=np.float64)
        if len(points) < _MIN_POLYGON_VERTICES:
            return None, []
        orientation = np.sign(
            np.sum(
                points[:, 0] * np.roll(points[:, 1], -1)
                - np.roll(points[:, 0], -1) * points[:, 1]
            )
        )
        if orientation == 0:
            return None, []

        edge_lines: list[tuple[np.ndarray, np.ndarray]] = []
        offsets: list[float] = []
        for start, end in zip(points, np.roll(points, -1, axis=0), strict=True):
            vector = end - start
            length = float(np.linalg.norm(vector))
            if length == 0:
                return None, []
            outward = (
                np.array([vector[1], -vector[0]]) / length
                if orientation > 0
                else np.array([-vector[1], vector[0]]) / length
            )
            samples = [
                PolygonSimplifier._edge_sample_centerline_offset(
                    start + vector * fraction,
                    outward,
                    ink_mask,
                    max_search_px=max_search_px,
                    max_inner_gap_px=max_inner_gap_px,
                )
                for fraction in np.linspace(0.15, 0.85, max(2, edge_samples))
            ]
            supported = [offset for offset in samples if offset is not None]
            has_support = len(supported) >= min_edge_support
            offset = float(np.median(supported)) if has_support else 0.0
            edge_lines.append((start + outward * offset, vector))
            if has_support:
                offsets.append(offset)

        if not offsets:
            return None, []
        intersections = points.copy()
        for index in range(len(points)):
            previous_start, previous_vector = edge_lines[(index - 1) % len(points)]
            current_start, current_vector = edge_lines[index]
            matrix = np.column_stack((previous_vector, -current_vector))
            if abs(float(np.linalg.det(matrix))) < 1e-6:
                continue
            previous_scale, _current_scale = np.linalg.solve(
                matrix,
                current_start - previous_start,
            )
            intersections[index] = previous_start + previous_scale * previous_vector
        return PolygonSimplifier._validated_polygon(intersections), offsets

    @staticmethod
    def _edge_sample_centerline_offset(
        point: np.ndarray,
        outward: np.ndarray,
        ink_mask: np.ndarray,
        *,
        max_search_px: float,
        max_inner_gap_px: float,
    ) -> float | None:
        """Return the midpoint of the first outward ink run near one edge sample."""
        height, width = ink_mask.shape
        offsets: list[float] = []
        previous_ink = False
        gap_before_ink = 0.0
        for distance in np.arange(0.0, max_search_px + 0.5, 0.5):
            sample = point + outward * distance
            x, y = np.rint(sample).astype(int)
            if not (0 <= x < width and 0 <= y < height):
                return None
            is_ink = ink_mask[y, x] > 0
            if is_ink:
                if not offsets and distance > max_inner_gap_px:
                    return None
                offsets.append(float(distance))
                previous_ink = True
                continue
            if previous_ink:
                break
            gap_before_ink = float(distance)
        if not offsets or gap_before_ink > max_inner_gap_px:
            return None
        return (offsets[0] + offsets[-1]) / 2

    def prioritize_orthogonal_edges(
        self,
        polygon: Polygon,
        config: Mapping[str, float | bool],
    ) -> tuple[Polygon, dict[str, int]]:
        """Align engineering edge runs and intersect them as exact corners."""
        if not config["enabled"]:
            return polygon, {"orthogonalized_edges": 0}
        points = np.asarray(polygon.exterior.coords[:-1], dtype=np.float64)
        next_points = np.roll(points, -1, axis=0)
        vectors = next_points - points
        lengths = np.linalg.norm(vectors, axis=1)
        tolerance = np.sin(np.deg2rad(float(config["angle_tolerance_degrees"])))
        short_edge_max = float(config.get("short_edge_max_px", 0.0))
        short_tolerance = np.sin(
            np.deg2rad(
                float(
                    config.get(
                        "short_edge_angle_tolerance_degrees",
                        config["angle_tolerance_degrees"],
                    )
                )
            )
        )
        normals: list[np.ndarray] = []
        constants: list[float] = []
        directions: list[str | None] = []
        constrained = 0
        for start, vector, length in zip(points, vectors, lengths, strict=True):
            if length == 0:
                return polygon, {"orthogonalized_edges": 0}
            horizontal_ratio = abs(vector[1]) / length
            vertical_ratio = abs(vector[0]) / length
            is_short_fragment = length <= short_edge_max
            # Do not snap a short fragment to horizontal/vertical if its step height/width
            # exceeds short_hook_deviation_px (e.g. an 8px vertical curb step).
            max_step_drift = max(3.0, float(config.get("short_hook_deviation_px", 6.0)))
            if horizontal_ratio <= tolerance or (
                is_short_fragment
                and horizontal_ratio <= short_tolerance
                and abs(vector[1]) <= max_step_drift
            ):
                normal = np.array([0.0, 1.0])
                constant = float(start[1] + vector[1] / 2)
                directions.append("horizontal")
                constrained += 1
            elif vertical_ratio <= tolerance or (
                is_short_fragment
                and vertical_ratio <= short_tolerance
                and abs(vector[0]) <= max_step_drift
            ):
                normal = np.array([1.0, 0.0])
                constant = float(start[0] + vector[0] / 2)
                directions.append("vertical")
                constrained += 1
            else:
                normal = np.array([-vector[1], vector[0]]) / length
                constant = float(np.dot(normal, start))
                directions.append(None)
            normals.append(normal)
            constants.append(constant)

        visited: set[int] = set()
        for index, direction in enumerate(directions):
            if direction is None or index in visited:
                continue
            run = [index]
            next_index = index + 1
            while next_index < len(directions) and directions[next_index] == direction:
                run.append(next_index)
                next_index += 1
            visited.update(run)
            centerline = float(np.median([constants[edge_index] for edge_index in run]))
            for edge_index in run:
                constants[edge_index] = centerline

        max_intersection_shift = max(24.0, short_edge_max * 1.25)
        intersections = points.copy()
        for index in range(len(points)):
            previous = (index - 1) % len(points)
            matrix = np.vstack((normals[previous], normals[index]))
            if abs(float(np.linalg.det(matrix))) < 1e-6:
                continue
            candidate_pt = np.linalg.solve(
                matrix,
                np.array([constants[previous], constants[index]]),
            )
            if (
                float(np.linalg.norm(candidate_pt - points[index]))
                <= max_intersection_shift
            ):
                intersections[index] = candidate_pt
        hook_free = self._remove_short_hooks(
            intersections.tolist(),
            max_edge=short_edge_max * 1.25 if short_edge_max > 0 else 0.0,
            max_deviation=float(config.get("short_hook_deviation_px", 0.0)),
        )
        cleaned_ortho = self._clean_ring(
            hook_free,
            dedupe_distance=0.25,
            collinear_distance=0.5,
        )
        chamfer_free = self._resolve_short_chamfers(
            cleaned_ortho,
            max_chamfer=short_edge_max * 1.25 if short_edge_max > 0 else 24.0,
            min_structural_edge=max(30.0, short_edge_max * 1.25),
        )
        corrected = self._validated_polygon(
            self._clean_ring(
                chamfer_free,
                dedupe_distance=0.25,
                collinear_distance=0.5,
            )
        )
        if corrected is None:
            return polygon, {"orthogonalized_edges": 0}
        return corrected, {"orthogonalized_edges": constrained}

    def _approximate_polygon(self, polygon: Polygon, epsilon: float) -> Polygon | None:
        coords = np.asarray(polygon.exterior.coords, dtype=np.float32).reshape(-1, 1, 2)
        approx = cv2.approxPolyDP(coords, epsilon, closed=True).reshape(-1, 2)
        return self._validated_polygon(approx)

    def _clean_ring(
        self,
        coordinates: object,
        *,
        dedupe_distance: float,
        collinear_distance: float,
    ) -> list[tuple[float, float]]:
        points = [(float(x), float(y)) for x, y in coordinates]
        deduped: list[tuple[float, float]] = []
        for point in points:
            if (
                not deduped
                or np.hypot(point[0] - deduped[-1][0], point[1] - deduped[-1][1])
                > dedupe_distance
            ):
                deduped.append(point)

        cleaned: list[tuple[float, float]] = []
        for index, point in enumerate(deduped):
            previous = np.asarray(deduped[(index - 1) % len(deduped)])
            current = np.asarray(point)
            following = np.asarray(deduped[(index + 1) % len(deduped)])
            incoming = current - previous
            outgoing = following - current
            turn = abs(incoming[0] * outgoing[1] - incoming[1] * outgoing[0])
            chord_length = float(np.linalg.norm(following - previous))
            deviation = turn / chord_length if chord_length > 0 else float("inf")
            segment_product = float(np.linalg.norm(incoming) * np.linalg.norm(outgoing))
            turn_sine = turn / segment_product if segment_product > 0 else float("inf")
            is_nearly_collinear = (
                deviation <= collinear_distance
                and turn_sine <= _MAX_COLLINEAR_ANGLE_SIN
            )
            if not is_nearly_collinear:
                cleaned.append(point)
        return cleaned if len(cleaned) >= _MIN_POLYGON_VERTICES else deduped

    @staticmethod
    def _remove_shallow_notches(  # noqa: PLR0912, PLR0915
        points: list[tuple[float, float]],
        *,
        max_span: float,
        max_depth: float,
        max_collinear_detour_span: float | None = None,
    ) -> list[tuple[float, float]]:
        """Drop narrow 1..4-corner detours caused by boundary annotations."""
        detour_span_limit = (
            max_span
            if max_collinear_detour_span is None
            else max(max_span, max_collinear_detour_span)
        )
        result = points.copy()
        changed = True
        while changed and len(result) >= _MIN_POLYGON_VERTICES + 1:
            changed = False
            for index in range(len(result)):
                start = np.asarray(result[index])
                first = np.asarray(result[(index + 1) % len(result)])
                second = np.asarray(result[(index + 2) % len(result)])
                if len(result) >= _MIN_POLYGON_VERTICES + 2:
                    end = np.asarray(result[(index + 3) % len(result)])
                    baseline = end - start
                    length = float(np.linalg.norm(baseline))
                    if 0 < length <= max_span:
                        depths = (
                            abs(
                                baseline[0] * (first - start)[1]
                                - baseline[1] * (first - start)[0]
                            )
                            / length,
                            abs(
                                baseline[0] * (second - start)[1]
                                - baseline[1] * (second - start)[0]
                            )
                            / length,
                        )
                        prev_pt2 = np.asarray(result[(index - 1) % len(result)])
                        next_pt2 = np.asarray(result[(index + 4) % len(result)])
                        in2 = start - prev_pt2
                        out2 = next_pt2 - end
                        in2_len = float(np.linalg.norm(in2))
                        out2_len = float(np.linalg.norm(out2))
                        unit_b2 = baseline / length
                        is_edge_detour = (
                            in2_len > 0
                            and out2_len > 0
                            and float(np.dot(in2 / in2_len, unit_b2)) >= 0.85
                            and float(np.dot(out2 / out2_len, unit_b2)) >= 0.85
                        )
                        if max(depths) <= max_depth and is_edge_detour:
                            remove_indexes = sorted(
                                ((index + 1) % len(result), (index + 2) % len(result)),
                                reverse=True,
                            )
                            for remove_index in remove_indexes:
                                del result[remove_index]
                            changed = True
                            break

                # Drop 1..4-vertex text/symbol detours interrupting a collinear edge
                # (e.g. '2%' touching a sloped cantilever soffit or elevation triangle).
                prev_pt = np.asarray(result[(index - 1) % len(result)])
                incoming = start - prev_pt
                in_len = float(np.linalg.norm(incoming))
                if in_len < max_span * 0.75:
                    continue
                in_unit = incoming / in_len
                removed_detour = False
                max_k = min(_MAX_DETOUR_VERTICES, len(result) - _MIN_POLYGON_VERTICES)
                for k in range(1, max_k + 1):
                    end_pt = np.asarray(result[(index + k + 1) % len(result)])
                    after_end = np.asarray(result[(index + k + 2) % len(result)])
                    chord = end_pt - start
                    chord_len = float(np.linalg.norm(chord))
                    if chord_len == 0 or chord_len > detour_span_limit:
                        continue
                    outgoing = after_end - end_pt
                    out_len = float(np.linalg.norm(outgoing))
                    if out_len < max_span * 0.75:
                        continue
                    chord_unit = chord / chord_len
                    out_unit = outgoing / out_len
                    min_cos = _COLLINEAR_APEX_COS if k == 1 else _COLLINEAR_DETOUR_COS
                    if (
                        float(np.dot(in_unit, chord_unit)) < min_cos
                        or float(np.dot(out_unit, chord_unit)) < min_cos
                        or float(np.dot(in_unit, out_unit)) < min_cos
                    ):
                        continue
                    detour_depths = [
                        abs(
                            chord[0]
                            * (
                                np.asarray(result[(index + step) % len(result)])[1]
                                - start[1]
                            )
                            - chord[1]
                            * (
                                np.asarray(result[(index + step) % len(result)])[0]
                                - start[0]
                            )
                        )
                        / chord_len
                        for step in range(1, k + 1)
                    ]
                    if max(detour_depths) <= max_depth:
                        remove_idxs = sorted(
                            ((index + step) % len(result) for step in range(1, k + 1)),
                            reverse=True,
                        )
                        for r_idx in remove_idxs:
                            del result[r_idx]
                        changed = True
                        removed_detour = True
                        break
                if removed_detour:
                    break
        return result

    @staticmethod
    def _remove_long_edge_scan_hooks(
        points: list[tuple[float, float]],
        *,
        max_span: float,
        max_depth: float,
        min_structural_edge: float,
    ) -> list[tuple[float, float]]:
        """Remove small two-point hooks at a long edge endpoint before RDP."""
        if max_span <= 0 or max_depth <= 0 or min_structural_edge <= 0:
            return points
        result = points.copy()
        changed = True
        while changed and len(result) >= _MIN_POLYGON_VERTICES + 2:
            changed = False
            for index in range(len(result)):
                start = np.asarray(result[index])
                first = np.asarray(result[(index + 1) % len(result)])
                second = np.asarray(result[(index + 2) % len(result)])
                end = np.asarray(result[(index + 3) % len(result)])
                baseline = end - start
                baseline_length = float(np.linalg.norm(baseline))
                if baseline_length < min_structural_edge:
                    continue
                unit_baseline = baseline / baseline_length
                offsets = (first - start, second - start)
                progress = [float(np.dot(offset, unit_baseline)) for offset in offsets]
                depths = [
                    abs(float(baseline[0] * offset[1] - baseline[1] * offset[0]))
                    / baseline_length
                    for offset in offsets
                ]
                is_endpoint_hook = (
                    min(progress) >= 0 and max(progress) <= max_span
                ) or (
                    max(progress) <= baseline_length
                    and min(progress) >= baseline_length - max_span
                )
                if (
                    is_endpoint_hook
                    and max(progress) - min(progress) <= max_span
                    and max(depths) <= max_depth
                    and max(depths) - min(depths) >= max_depth / 2
                ):
                    for remove_index in sorted(
                        ((index + 1) % len(result), (index + 2) % len(result)),
                        reverse=True,
                    ):
                        del result[remove_index]
                    changed = True
                    break
        return result

    @staticmethod
    def _remove_short_hooks(
        points: list[tuple[float, float]],
        *,
        max_edge: float,
        max_deviation: float,
    ) -> list[tuple[float, float]]:
        """Remove short scan hooks that sit close to their neighboring edge."""
        if max_edge <= 0 or max_deviation <= 0:
            return points
        result = points.copy()
        changed = True
        while changed and len(result) > _MIN_POLYGON_VERTICES:
            changed = False
            for index, point in enumerate(result):
                previous = np.asarray(result[(index - 1) % len(result)])
                current = np.asarray(point)
                following = np.asarray(result[(index + 1) % len(result)])
                incoming_vec = current - previous
                outgoing_vec = following - current
                incoming_length = float(np.linalg.norm(incoming_vec))
                outgoing_length = float(np.linalg.norm(outgoing_vec))
                baseline = following - previous
                baseline_length = float(np.linalg.norm(baseline))
                if (
                    min(incoming_length, outgoing_length) > max_edge
                    or incoming_length == 0
                    or outgoing_length == 0
                    or baseline_length == 0
                ):
                    continue
                # Never delete a genuine ~90° structural corner vertex (such as a short
                # vertical cantilever end face meeting a tiny corner chamfer); let
                # _resolve_short_chamfers intersect the edges cleanly instead.
                turn_cos = float(
                    np.dot(
                        incoming_vec / incoming_length, outgoing_vec / outgoing_length
                    )
                )
                if (
                    max(incoming_length, outgoing_length)
                    >= _MIN_END_FACE_CHAMFER_EDGE_PX
                    and abs(turn_cos) <= _CORNER_PROTECT_COS
                ):
                    continue
                if incoming_length > max_edge or outgoing_length > max_edge:
                    if min(incoming_length, outgoing_length) > max_deviation * 2.0:
                        continue
                    long_len = max(incoming_length, outgoing_length)
                    if long_len < max_edge * 1.5:
                        continue
                deviation = (
                    abs(
                        baseline[0] * (current - previous)[1]
                        - baseline[1] * (current - previous)[0]
                    )
                    / baseline_length
                )
                if deviation <= max_deviation:
                    del result[index]
                    changed = True
                    break
        return result

    @staticmethod
    def _resolve_short_chamfers(
        points: list[tuple[float, float]],
        *,
        max_chamfer: float,
        min_structural_edge: float,
    ) -> list[tuple[float, float]]:
        """Replace a tiny diagonal between long corner edges with their intersection."""
        result = points.copy()
        index = 0
        while len(result) >= _MIN_POLYGON_VERTICES + 1 and index < len(result):
            previous = np.asarray(result[(index - 1) % len(result)])
            first = np.asarray(result[index])
            second = np.asarray(result[(index + 1) % len(result)])
            following = np.asarray(result[(index + 2) % len(result)])
            incoming = first - previous
            chamfer = second - first
            outgoing = following - second
            incoming_length = float(np.linalg.norm(incoming))
            chamfer_length = float(np.linalg.norm(chamfer))
            outgoing_length = float(np.linalg.norm(outgoing))
            is_short_end_face_corner = (
                max(incoming_length, outgoing_length) >= min_structural_edge * 0.70
                and min(incoming_length, outgoing_length)
                >= _MIN_END_FACE_CHAMFER_EDGE_PX
                and chamfer_length <= min(incoming_length, outgoing_length) * 0.6
            )
            if chamfer_length > max_chamfer or (
                not is_short_end_face_corner
                and (
                    incoming_length < min_structural_edge
                    or outgoing_length < min_structural_edge
                )
            ):
                index += 1
                continue
            incoming_unit = incoming / incoming_length
            outgoing_unit = outgoing / outgoing_length
            if abs(float(np.dot(incoming_unit, outgoing_unit))) > 0.65:
                index += 1
                continue
            matrix = np.column_stack((incoming, -outgoing))
            if abs(float(np.linalg.det(matrix))) < 1e-6:
                index += 1
                continue
            first_scale, _second_scale = np.linalg.solve(matrix, second - previous)
            intersection = previous + first_scale * incoming
            if (
                np.linalg.norm(intersection - first) > max_chamfer
                or np.linalg.norm(intersection - second) > max_chamfer
            ):
                index += 1
                continue
            result[index] = tuple(intersection)
            del result[(index + 1) % len(result)]
        return result

    @staticmethod
    def _validated_polygon(points: object) -> Polygon | None:
        if len(points) < _MIN_POLYGON_VERTICES:
            return None
        result = Polygon(points)
        if not result.is_valid:
            result = result.buffer(0)
        if result.is_empty:
            return None
        if result.geom_type in ("MultiPolygon", "GeometryCollection"):
            polygons = [
                geom
                for geom in result.geoms
                if geom.geom_type == "Polygon" and not geom.is_empty
            ]
            if not polygons:
                return None
            result = max(polygons, key=lambda poly: poly.area)
        if result.geom_type != "Polygon":
            return None
        return result
