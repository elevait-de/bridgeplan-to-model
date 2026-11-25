"""Prompt-seeded extraction of enclosed regions from scanned line drawings."""

from collections import OrderedDict, deque
from dataclasses import dataclass
from hashlib import sha256
from typing import ClassVar

import cv2
import numpy as np
from shapely.geometry import Point, Polygon
from shapely.ops import unary_union

from tools.ink_matching import create_ink_masks

_BGR_CHANNEL_COUNT = 3
_MIN_CONTOUR_POINTS = 3
_BACKGROUND_POINT_SEARCH_RADIUS = 8
_MAX_POINT_SEARCH_RADIUS = 24
_REFERENCE_IMAGE_LONG_EDGE = 1200.0
_STRONG_ADAPTIVE_C = 48
_MEDIUM_ADAPTIVE_C = 24
_RAW_INK_MAX_GRAY = 235
_SOBEL_DIAG_MIN_MAG = 18.0
_MIN_DIAG_HATCH_FRACTION = 0.08
_MIN_DIAG_DOMINANCE_RATIO = 2.0
_MIN_HATCHED_SUPER_MEMBERS = 2
_MIN_BARRIER_CLEARANCE_PX = 2.5
_MAX_CLUSTER_CLOSE_SIZE = 31
_MAX_TIP_COMPLETION_AREA_RATIO = 1.15
_SELECTED_STROKE_TIE_PX = 2.5
_UNSELECTED_STROKE_TIE_PX = 1.5
_GLYPH_HOLE_MAX_DIM = 18
_GLYPH_HOLE_RING_RADIUS = 6
_GLYPH_HOLE_MIN_PARENT_RATIO = 5
_MIN_INTERFACE_PIXELS = 6
_MIN_THIN_WALL_RATIO = 0.55
_MIN_NON_HORIZONTAL_STEP_RATIO = 0.25
_MIN_VERTICAL_WALL_STEP_RATIO = 0.75
_MIN_COLLINEAR_CELL_HEIGHT = 12
_PRIMARY_COMPONENT_RANK = "primary"
_SECONDARY_COMPONENT_RANK = "secondary"
_DIRECT_COMPONENT_PROVENANCE = "direct"
_INK_PROXIED_COMPONENT_PROVENANCE = "ink-proxied"


@dataclass(frozen=True)
class LineExtractionResult:
    """A drawing-derived reference polygon or an actionable failure reason."""

    polygon: Polygon | None
    reason: str | None = None
    ink_mask: np.ndarray | None = None
    contour_mask: np.ndarray | None = None
    polygons: tuple[Polygon, ...] = ()
    component_provenance: tuple[str, ...] = ()
    component_direct_seed_counts: tuple[int, ...] = ()
    component_ink_proxied_seed_counts: tuple[int, ...] = ()
    component_ranks: tuple[str, ...] = ()

    @property
    def direct_seed_count(self) -> int:
        """Return the number of foreground prompts placed directly in free space."""
        return sum(self.component_direct_seed_counts)

    @property
    def ink_proxied_seed_count(self) -> int:
        """Return the number of foreground prompts projected from drawing ink."""
        return sum(self.component_ink_proxied_seed_counts)


class LineExtractor:
    """Select regions enclosed by dark drawing ink using foreground point prompts."""

    _CACHE_CAPACITY = 8
    _ink_mask_cache: ClassVar[OrderedDict[str, tuple[np.ndarray, ...]]] = OrderedDict()
    _component_cache: ClassVar[OrderedDict[str, tuple[np.ndarray, np.ndarray]]] = (
        OrderedDict()
    )

    def __init__(
        self,
        *,
        close_kernel_size: int = 3,
        component_join_kernel_size: int = 11,
        min_area_fraction: float = 0.0005,
        min_ink_proxy_area_fraction: float = 0.002,
        adaptive_block_size: int = 31,
    ) -> None:
        self.close_kernel_size = close_kernel_size
        self.component_join_kernel_size = component_join_kernel_size
        self.min_area_fraction = min_area_fraction
        self.min_ink_proxy_area_fraction = min_ink_proxy_area_fraction
        self.adaptive_block_size = adaptive_block_size

    def extract(
        self,
        image: np.ndarray,
        *,
        point_coords: np.ndarray,
        point_labels: np.ndarray,
    ) -> LineExtractionResult:
        """Return the enclosed free-space union selected by foreground prompts."""
        if image.ndim != _BGR_CHANNEL_COUNT or image.shape[2] != _BGR_CHANNEL_COUNT:
            return LineExtractionResult(None, "Crop image must be a BGR image.")
        if len(point_coords) != len(point_labels) or not len(point_coords):
            return LineExtractionResult(None, "At least one prompt point is required.")

        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        candidates = self._ink_masks(image)
        results = [
            self._select_components(ink, point_coords, point_labels, gray)
            for ink in candidates
        ]
        valid = [
            result
            for result in results
            if result.polygon is not None or result.polygons
        ]
        if not valid:
            return results[0]
        fg_points = [
            Point(float(x), float(y))
            for (x, y), lbl in zip(point_coords, point_labels, strict=True)
            if int(lbl) == 1
        ]

        def covered_fg_count(res: LineExtractionResult) -> int:
            polys = (res.polygon,) if res.polygon is not None else res.polygons
            return sum(
                any(poly.buffer(1.5).covers(pt) for poly in polys) for pt in fg_points
            )

        def region_count(res: LineExtractionResult) -> int:
            return 1 if res.polygon is not None else len(res.polygons)

        if np.any(point_labels == 0):
            best_cov = max(covered_fg_count(res) for res in valid)
            top_valid = [res for res in valid if covered_fg_count(res) == best_cov]
            best_regions = min(region_count(res) for res in top_valid)
            cohesive = [res for res in top_valid if region_count(res) == best_regions]
            strict_adaptive = results[-1] if len(results) >= 3 else None  # noqa: PLR2004
            if strict_adaptive is not None and any(
                res is strict_adaptive for res in cohesive
            ):
                tight_area = self._result_area(strict_adaptive)
                consistent = [
                    res
                    for res in cohesive
                    if tight_area * 0.85
                    <= self._result_area(res)
                    <= tight_area * _MAX_TIP_COMPLETION_AREA_RATIO
                ]
                if consistent:
                    chosen = max(consistent, key=self._result_area)
                else:
                    min_area = min(self._result_area(res) for res in cohesive)
                    non_leaking = [
                        res
                        for res in cohesive
                        if self._result_area(res)
                        <= min_area * _MAX_TIP_COMPLETION_AREA_RATIO
                    ]
                    chosen = max(non_leaking or cohesive, key=self._result_area)
            else:
                min_area = min(self._result_area(res) for res in cohesive)
                non_leaking = [
                    res
                    for res in cohesive
                    if self._result_area(res)
                    <= min_area * _MAX_TIP_COMPLETION_AREA_RATIO
                ]
                chosen = max(non_leaking or cohesive, key=self._result_area)
        else:
            chosen = results[0]
            if chosen not in valid:
                chosen = max(
                    valid,
                    key=lambda res: (
                        covered_fg_count(res),
                        -region_count(res),
                        self._result_area(res),
                    ),
                )
            else:
                rescued_primary = self._rescue_uncovered_foreground_compartments(
                    chosen,
                    valid,
                    fg_points=fg_points,
                    point_coords=point_coords,
                    point_labels=point_labels,
                )
                best_alt = max(
                    valid,
                    key=lambda res: (
                        covered_fg_count(res),
                        -region_count(res),
                        self._result_area(res),
                    ),
                )
                if covered_fg_count(rescued_primary) >= covered_fg_count(best_alt):
                    return rescued_primary
                chosen = best_alt
        return self._rescue_uncovered_foreground_compartments(
            chosen,
            valid,
            fg_points=fg_points,
            point_coords=point_coords,
            point_labels=point_labels,
        )

    def _ink_masks(self, image: np.ndarray) -> tuple[np.ndarray, ...]:
        key = sha256(
            image.tobytes()
            + repr((self.close_kernel_size, self.adaptive_block_size)).encode()
        ).hexdigest()
        cached = self._ink_mask_cache.get(key)
        if cached is not None:
            self._ink_mask_cache.move_to_end(key)
            return cached
        otsu, adaptive = create_ink_masks(
            image,
            close_kernel_size=self.close_kernel_size,
            adaptive_block_size=self.adaptive_block_size,
        )
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        strong_block = max(
            self.adaptive_block_size,
            round(max(gray.shape[:2]) / 28.0) | 1,
        )
        strong_adaptive = cv2.adaptiveThreshold(
            gray,
            255,
            cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
            cv2.THRESH_BINARY_INV,
            strong_block,
            _STRONG_ADAPTIVE_C,
        )
        medium_adaptive = cv2.adaptiveThreshold(
            gray,
            255,
            cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
            cv2.THRESH_BINARY_INV,
            strong_block,
            _MEDIUM_ADAPTIVE_C,
        )
        kernel = np.ones(
            (self.close_kernel_size, self.close_kernel_size), dtype=np.uint8
        )
        strong_ink = cv2.morphologyEx(strong_adaptive, cv2.MORPH_CLOSE, kernel)
        medium_ink = cv2.morphologyEx(medium_adaptive, cv2.MORPH_CLOSE, kernel)
        masks: tuple[np.ndarray, ...] = (strong_ink, medium_ink, otsu, adaptive)
        self._ink_mask_cache[key] = masks
        if len(self._ink_mask_cache) > self._CACHE_CAPACITY:
            self._ink_mask_cache.popitem(last=False)
        return masks

    @classmethod
    def _components(cls, ink: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        key = sha256(ink.tobytes()).hexdigest()
        cached = cls._component_cache.get(key)
        if cached is not None:
            cls._component_cache.move_to_end(key)
            return cached
        free_space = (ink == 0).astype(np.uint8)
        _, labels, stats, _ = cv2.connectedComponentsWithStats(
            free_space,
            connectivity=4,
        )
        cls._component_cache[key] = (labels, stats)
        if len(cls._component_cache) > cls._CACHE_CAPACITY * 2:
            cls._component_cache.popitem(last=False)
        return labels, stats

    @staticmethod
    def _point_search_radius(width: int, height: int) -> int:
        """Scale ink-to-free-space prompt lookup radius with crop resolution."""
        scaled = round(min(width, height) * 0.05)
        return max(
            _BACKGROUND_POINT_SEARCH_RADIUS,
            min(_MAX_POINT_SEARCH_RADIUS, scaled),
        )

    @staticmethod
    def _safe_morph_close(mask: np.ndarray, kernel: np.ndarray) -> np.ndarray:
        """Run MORPH_CLOSE with zero-padded borders to avoid border bridging."""
        pad_y = kernel.shape[0] // 2 + 2
        pad_x = kernel.shape[1] // 2 + 2
        padded = cv2.copyMakeBorder(
            mask, pad_y, pad_y, pad_x, pad_x, cv2.BORDER_CONSTANT, value=0
        )
        closed = cv2.morphologyEx(padded, cv2.MORPH_CLOSE, kernel)
        return closed[pad_y : pad_y + mask.shape[0], pad_x : pad_x + mask.shape[1]]

    @staticmethod
    def _border_components(labels: np.ndarray) -> set[int]:
        """Return free-space labels touching the crop border plus the ink label 0."""
        return set(
            np.concatenate(
                (labels[0], labels[-1], labels[:, 0], labels[:, -1])
            ).tolist()
        ) | {0}

    def _select_components(  # noqa: PLR0911, PLR0912, PLR0915
        self,
        ink: np.ndarray,
        point_coords: np.ndarray,
        point_labels: np.ndarray,
        gray: np.ndarray | None = None,
    ) -> LineExtractionResult:
        labels, stats = self._components(ink)
        height, width = labels.shape
        border_components = self._border_components(labels)
        search_radius = self._point_search_radius(width, height)
        selected: set[int] = set()
        component_seed_counts: dict[int, list[int]] = {}
        excluded: set[int] = set()
        background_points: list[Point] = []

        ink_fg_coords: list[tuple[int, int]] = []
        for (x, y), label in zip(point_coords, point_labels, strict=True):
            x_int, y_int = round(float(x)), round(float(y))
            if not (0 <= x_int < width and 0 <= y_int < height):
                return LineExtractionResult(
                    None, "Prompt points must lie inside the crop."
                )
            if label == 0:
                continue
            component = int(labels[y_int, x_int])
            if component == 0:
                ink_fg_coords.append((x_int, y_int))
                continue
            if component not in border_components:
                component = self._promote_enclosed_glyph_hole(
                    labels,
                    stats,
                    component,
                    border_components=border_components,
                )
            selected.add(component)
            component_seed_counts.setdefault(component, [0, 0])[0] += 1

        for x_int, y_int in ink_fg_coords:
            component = self._nearest_enclosed_component(
                labels,
                stats,
                x_int,
                y_int,
                selected,
                border_components=border_components,
                search_radius=search_radius,
            )
            if component is None:
                continue
            component = self._promote_enclosed_glyph_hole(
                labels,
                stats,
                component,
                border_components=border_components,
            )
            selected.add(component)
            component_seed_counts.setdefault(component, [0, 0])[1] += 1
        if not selected:
            return LineExtractionResult(
                None, "At least one foreground point is required."
            )

        for (x, y), label in zip(point_coords, point_labels, strict=True):
            if label != 0:
                continue
            x_int, y_int = round(float(x)), round(float(y))
            component = int(labels[y_int, x_int])
            point_x, point_y = float(x), float(y)
            if component == 0:
                nearest = self._nearest_unselected_component(
                    labels,
                    x_int,
                    y_int,
                    selected,
                    search_radius=search_radius,
                )
                if nearest is None:
                    return LineExtractionResult(
                        None, "A background point lies on an isolated drawing line."
                    )
                component, point_x, point_y = nearest
            if component in selected:
                return LineExtractionResult(
                    None, "A background point lies in the selected region."
                )
            excluded.add(component)
            background_points.append(Point(point_x, point_y))

        # Isolate any stray seed that leaked to the exterior when enclosed seeds exist.
        enclosed_selected = selected - border_components
        if not enclosed_selected:
            return LineExtractionResult(
                None,
                "The profile boundary is open or reaches the crop edge. "
                "Add margin or repair the crop.",
            )
        if enclosed_selected != selected:
            selected = enclosed_selected
            component_seed_counts = {
                comp: counts
                for comp, counts in component_seed_counts.items()
                if comp in selected
            }

        selected = self._filter_weak_ink_proxies(
            selected,
            component_seed_counts,
            stats,
            image_area=width * height,
        )

        clusters, cluster_seed_counts, cluster_masks = self._build_selected_clusters(
            labels=labels,
            stats=stats,
            ink=ink,
            gray=gray,
            selected=selected,
            component_seed_counts=component_seed_counts,
            border_components=border_components,
            excluded=excluded,
            point_coords=point_coords,
            point_labels=point_labels,
            background_points=background_points,
        )

        total_mask = np.zeros((height, width), dtype=np.uint8)
        for cmask in cluster_masks:
            total_mask |= cmask
        if (
            total_mask[0].any()
            or total_mask[-1].any()
            or total_mask[:, 0].any()
            or total_mask[:, -1].any()
        ):
            return LineExtractionResult(
                None,
                "The profile boundary is open or reaches the crop edge. "
                "Add margin or repair the crop.",
            )
        if total_mask.sum() < width * height * self.min_area_fraction:
            return LineExtractionResult(None, "The selected region is too small.")

        cluster_areas = [int(cmask.sum()) for cmask in cluster_masks]
        ranked_indices = self._rank_cluster_indices(
            len(clusters),
            cluster_seed_counts,
            cluster_areas,
            clusters,
        )
        component_provenance = tuple(
            (
                _DIRECT_COMPONENT_PROVENANCE
                if cluster_seed_counts[idx][0]
                else _INK_PROXIED_COMPONENT_PROVENANCE
            )
            for idx in ranked_indices
        )
        component_direct_seed_counts = tuple(
            cluster_seed_counts[idx][0] for idx in ranked_indices
        )
        component_ink_proxied_seed_counts = tuple(
            cluster_seed_counts[idx][1] for idx in ranked_indices
        )
        component_ranks = tuple(
            _PRIMARY_COMPONENT_RANK if pos == 0 else _SECONDARY_COMPONENT_RANK
            for pos, _idx in enumerate(ranked_indices)
        )

        if len(ranked_indices) > 1:
            polygons_list_multi: list[Polygon] = []
            prov_list: list[str] = []
            direct_list: list[int] = []
            proxied_list: list[int] = []
            for idx in ranked_indices:
                parts = self._component_polygons(cluster_masks[idx])
                if not parts:
                    return LineExtractionResult(
                        None, "One of the selected profile regions is degenerate."
                    )
                prov = (
                    _DIRECT_COMPONENT_PROVENANCE
                    if cluster_seed_counts[idx][0]
                    else _INK_PROXIED_COMPONENT_PROVENANCE
                )
                for part_idx, part in enumerate(parts):
                    polygons_list_multi.append(part)
                    prov_list.append(prov)
                    direct_list.append(
                        cluster_seed_counts[idx][0] if part_idx == 0 else 0
                    )
                    proxied_list.append(
                        cluster_seed_counts[idx][1] if part_idx == 0 else 0
                    )
            polygons = tuple(polygons_list_multi)
            if any(
                polygon.covers(point)
                for polygon in polygons
                for point in background_points
            ):
                return LineExtractionResult(
                    None, "A selected profile region includes a background point."
                )
            return LineExtractionResult(
                None,
                ink_mask=ink,
                contour_mask=total_mask,
                polygons=polygons,
                component_provenance=tuple(prov_list),
                component_direct_seed_counts=tuple(direct_list),
                component_ink_proxied_seed_counts=tuple(proxied_list),
                component_ranks=tuple(
                    _PRIMARY_COMPONENT_RANK if pos == 0 else _SECONDARY_COMPONENT_RANK
                    for pos in range(len(polygons))
                ),
            )

        single_mask = cluster_masks[ranked_indices[0]]
        contour_mask = self._structural_contour(single_mask)
        contours, _ = cv2.findContours(
            contour_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE
        )
        if not contours:
            return LineExtractionResult(None, "No enclosed profile region was found.")
        polygons_list = [
            validated
            for contour in contours
            if len(contour) >= _MIN_CONTOUR_POINTS
            and cv2.contourArea(contour) > 0
            and (validated := self._validated_polygon(Polygon(contour.reshape(-1, 2))))
            is not None
        ]
        if not polygons_list:
            return LineExtractionResult(
                None, "The selected profile boundary is degenerate."
            )
        polygon = self._validated_polygon(unary_union(polygons_list))
        if polygon is None:
            return LineExtractionResult(
                None, "The selected profile boundary is invalid."
            )
        if any(polygon.covers(point) for point in background_points):
            return LineExtractionResult(
                None, "The profile boundary includes a background point."
            )
        return LineExtractionResult(
            polygon,
            ink_mask=ink,
            contour_mask=contour_mask,
            component_provenance=component_provenance,
            component_direct_seed_counts=component_direct_seed_counts,
            component_ink_proxied_seed_counts=component_ink_proxied_seed_counts,
            component_ranks=component_ranks,
        )

    def _build_selected_clusters(  # noqa: PLR0913
        self,
        *,
        labels: np.ndarray,
        stats: np.ndarray,
        ink: np.ndarray,
        gray: np.ndarray | None,
        selected: set[int],
        component_seed_counts: dict[int, list[int]],
        border_components: set[int],
        excluded: set[int],
        point_coords: np.ndarray,
        point_labels: np.ndarray,
        background_points: list[Point],
    ) -> tuple[list[set[int]], list[list[int]], list[np.ndarray]]:
        """Grow seeds across thin internal hatch/drafting lines when present."""
        raw_clusters = [{comp} for comp in sorted(selected)]
        raw_counts = [list(component_seed_counts[comp]) for comp in sorted(selected)]
        raw_masks = [(labels == comp).astype(np.uint8) for comp in sorted(selected)]
        if gray is None or gray.shape != labels.shape:
            return raw_clusters, raw_counts, raw_masks

        grown_result = self._grow_across_thin_dividers(
            labels=labels,
            stats=stats,
            ink=ink,
            gray=gray,
            selected=selected,
            component_seed_counts=component_seed_counts,
            border_components=border_components,
            excluded=excluded,
            point_coords=point_coords,
            point_labels=point_labels,
        )
        if grown_result is None:
            return raw_clusters, raw_counts, raw_masks

        clusters, counts, masks = grown_result
        if background_points:
            for cmask in masks:
                poly = self._component_polygon(cmask)
                if poly is None or any(poly.covers(pt) for pt in background_points):
                    return raw_clusters, raw_counts, raw_masks
        return clusters, counts, masks

    def _grow_across_thin_dividers(  # noqa: PLR0912, PLR0913, PLR0915
        self,
        *,
        labels: np.ndarray,
        stats: np.ndarray,
        ink: np.ndarray,
        gray: np.ndarray,
        selected: set[int],
        component_seed_counts: dict[int, list[int]],
        border_components: set[int],
        excluded: set[int],
        point_coords: np.ndarray,
        point_labels: np.ndarray,
    ) -> tuple[list[set[int]], list[list[int]], list[np.ndarray]] | None:
        """Expand enclosed seeds across thinner internal hatch and drafting lines."""
        height, width = labels.shape
        num_labels = int(stats.shape[0])
        forbidden = border_components | excluded

        raw_bin = ((gray < _RAW_INK_MAX_GRAY) & (ink > 0)).astype(np.uint8)
        if not np.any(raw_bin):
            return None
        dt = cv2.distanceTransform(raw_bin, cv2.DIST_L2, 5)
        density = np.clip((255.0 - gray.astype(np.float32)) / 255.0, 0.05, 1.0) ** 1.5
        stroke_strength = cv2.dilate(dt * density, np.ones((3, 3), np.uint8))

        exterior_free = np.isin(labels, tuple(border_components - {0})).astype(np.uint8)
        if not np.any(exterior_free):
            return None
        ext_adj_ink = (
            cv2.dilate(exterior_free, np.ones((5, 5), dtype=np.uint8)) > 0
        ) & (raw_bin > 0)
        fg_ys = [
            float(y)
            for (_x, y), lbl in zip(point_coords, point_labels, strict=True)
            if int(lbl) == 1
        ]
        sy_med = int(np.median(fg_ys)) if fg_ys else height // 2
        band_half = max(16, height // 3)
        y0 = max(0, sy_med - band_half)
        y1 = min(height, sy_med + band_half)
        band_strengths = stroke_strength[y0:y1, :][ext_adj_ink[y0:y1, :]]
        if not len(band_strengths):
            band_strengths = stroke_strength[ext_adj_ink]
        if not len(band_strengths):
            return None
        w_struct = float(np.percentile(band_strengths, 80))

        thick_core = ((ink > 0) & (stroke_strength >= 0.52 * w_struct)).astype(np.uint8)
        thick_ink = (
            cv2.dilate(thick_core, np.ones((3, 3), dtype=np.uint8)) & (ink > 0)
        ).astype(np.uint8)
        thick_ink = cv2.morphologyEx(
            thick_ink, cv2.MORPH_CLOSE, np.ones((5, 5), dtype=np.uint8)
        )
        thin_ink = (ink > 0) & (thick_ink == 0)

        gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
        gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
        grad_mag_sq = gx * gx + gy * gy
        min_mag_sq = _SOBEL_DIAG_MIN_MAG * _SOBEL_DIAG_MIN_MAG
        diag_pos = (grad_mag_sq > min_mag_sq) & (gx * gy > 0.25 * grad_mag_sq)
        diag_neg = (grad_mag_sq > min_mag_sq) & (gx * gy < -0.25 * grad_mag_sq)
        pos_counts = np.bincount(
            labels.ravel(), weights=diag_pos.ravel(), minlength=num_labels
        )
        neg_counts = np.bincount(
            labels.ravel(), weights=diag_neg.ravel(), minlength=num_labels
        )
        areas = np.maximum(1, stats[:, cv2.CC_STAT_AREA]).astype(np.float64)
        pos_frac = pos_counts / areas
        neg_frac = neg_counts / areas
        min_hatch_area = 36
        cell_hatch_dir = np.zeros(num_labels, dtype=np.int8)
        cell_hatch_dir[
            (stats[:, cv2.CC_STAT_AREA] >= min_hatch_area)
            & (pos_frac >= _MIN_DIAG_HATCH_FRACTION)
            & (pos_frac >= neg_frac * _MIN_DIAG_DOMINANCE_RATIO)
        ] = 1
        cell_hatch_dir[
            (stats[:, cv2.CC_STAT_AREA] >= min_hatch_area)
            & (neg_frac >= _MIN_DIAG_HATCH_FRACTION)
            & (neg_frac >= pos_frac * _MIN_DIAG_DOMINANCE_RATIO)
        ] = -1

        max_thin_px = max(5, round(w_struct * 3.5))
        inv_enclosed = ((labels == 0) | np.isin(labels, tuple(forbidden))).astype(
            np.uint8
        )
        if np.all(inv_enclosed):
            return None
        dist_to_cell, nearest_idx = cv2.distanceTransformWithLabels(
            inv_enclosed,
            cv2.DIST_L2,
            5,
            labelType=cv2.DIST_LABEL_PIXEL,
        )
        voronoi_to_comp = np.zeros(int(nearest_idx.max()) + 2, dtype=np.int32)
        encl_ys, encl_xs = np.nonzero(inv_enclosed == 0)
        voronoi_to_comp[nearest_idx[encl_ys, encl_xs]] = labels[encl_ys, encl_xs]
        nearest_comp = voronoi_to_comp[nearest_idx]

        valid_bridge = (ink > 0) & (dist_to_cell <= max_thin_px)
        edges_thin: dict[int, int] = {}
        edges_tot: dict[int, int] = {}
        edges_horiz: dict[int, int] = {}
        for is_horiz_step, (s0, s1) in (
            (True, ((slice(None), slice(None, -1)), (slice(None), slice(1, None)))),
            (False, ((slice(None, -1), slice(None)), (slice(1, None), slice(None)))),
        ):
            a, b = nearest_comp[s0], nearest_comp[s1]
            vb = valid_bridge[s0] | valid_bridge[s1]
            # Require non-thick ink on both sides of the Voronoi step.
            th = ((ink[s0] == 0) | thin_ink[s0]) & ((ink[s1] == 0) | thin_ink[s1])
            diff = (a != b) & vb & (a > 0) & (b > 0)
            if not np.any(diff):
                continue
            u_arr = np.minimum(a[diff], b[diff])
            v_arr = np.maximum(a[diff], b[diff])
            pairs = u_arr.astype(np.int64) * num_labels + v_arr.astype(np.int64)
            for pair_id, count in zip(
                *np.unique(pairs, return_counts=True), strict=False
            ):
                pid = int(pair_id)
                edges_tot[pid] = edges_tot.get(pid, 0) + int(count)
                if is_horiz_step:
                    edges_horiz[pid] = edges_horiz.get(pid, 0) + int(count)
            for pair_id, count in zip(
                *np.unique(pairs[th[diff]], return_counts=True), strict=False
            ):
                pid = int(pair_id)
                edges_thin[pid] = edges_thin.get(pid, 0) + int(count)

        min_cell_area = max(12, round(height * width * 0.00002))
        thin_adj: dict[int, list[int]] = {}
        vertical_pairs: list[tuple[int, int]] = []
        for pid, tot in edges_tot.items():
            if tot < _MIN_INTERFACE_PIXELS:
                continue
            u, v = int(pid // num_labels), int(pid % num_labels)
            if u in forbidden or v in forbidden:
                continue
            if (
                stats[u, cv2.CC_STAT_AREA] < min_cell_area
                or stats[v, cv2.CC_STAT_AREA] < min_cell_area
            ):
                continue
            th_ratio = edges_thin.get(pid, 0) / tot
            h_ratio = edges_horiz.get(pid, 0) / tot
            hu, hv = int(cell_hatch_dir[u]), int(cell_hatch_dir[v])
            same_hatch = hu != 0 and hu == hv
            opposite_hatch = hu != 0 and hv not in (0, hu)
            if opposite_hatch:
                continue
            if h_ratio >= _MIN_NON_HORIZONTAL_STEP_RATIO and (
                same_hatch or th_ratio >= _MIN_THIN_WALL_RATIO
            ):
                thin_adj.setdefault(u, []).append(v)
                thin_adj.setdefault(v, []).append(u)
            elif h_ratio >= _MIN_VERTICAL_WALL_STEP_RATIO:
                vertical_pairs.append((u, v))

        # Build thin-connected super-cells across all reachable enclosed cells.
        comp_to_super: dict[int, int] = {}
        super_cells: list[set[int]] = []
        candidate_nodes = set(selected) | set(thin_adj.keys())
        for u, v in vertical_pairs:
            candidate_nodes.add(u)
            candidate_nodes.add(v)
        for node in sorted(candidate_nodes):
            if node in comp_to_super or node in forbidden:
                continue
            group = {node}
            queue = deque([node])
            while queue:
                curr = queue.popleft()
                for nxt in thin_adj.get(curr, ()):
                    if nxt not in group and nxt not in forbidden:
                        group.add(nxt)
                        queue.append(nxt)
            super_id = len(super_cells)
            super_cells.append(group)
            for member in group:
                comp_to_super[member] = super_id

        # Bridge collinear vertical internal dimension/axis lines between hatched
        # super-cells (len >= 2) or explicitly prompted super-cells.
        comp_ymin = stats[:, cv2.CC_STAT_TOP]
        comp_ymax = comp_ymin + stats[:, cv2.CC_STAT_HEIGHT]
        super_parent = list(range(len(super_cells)))

        def find_super(idx: int) -> int:
            while super_parent[idx] != idx:
                super_parent[idx] = super_parent[super_parent[idx]]
                idx = super_parent[idx]
            return idx

        def super_y_bounds(root: int) -> tuple[int, int]:
            members = [
                comp
                for sid, group in enumerate(super_cells)
                if find_super(sid) == root
                for comp in group
            ]
            return (
                min(int(comp_ymin[m]) for m in members),
                max(int(comp_ymax[m]) for m in members),
            )

        def super_is_hatched(root: int) -> bool:
            members = [
                comp
                for sid, group in enumerate(super_cells)
                if find_super(sid) == root
                for comp in group
            ]
            return len(members) >= _MIN_HATCHED_SUPER_MEMBERS or any(
                int(cell_hatch_dir[m]) != 0 for m in members
            )

        def super_is_seeded(root: int) -> bool:
            return any(
                bool(group & selected)
                for sid, group in enumerate(super_cells)
                if find_super(sid) == root
            )

        def super_x_bounds(root: int) -> tuple[int, int]:
            members = [
                comp
                for sid, group in enumerate(super_cells)
                if find_super(sid) == root
                for comp in group
            ]
            return (
                min(int(stats[m, cv2.CC_STAT_LEFT]) for m in members),
                max(
                    int(stats[m, cv2.CC_STAT_LEFT] + stats[m, cv2.CC_STAT_WIDTH])
                    for m in members
                ),
            )

        changed = True
        while changed and vertical_pairs:
            changed = False
            for u, v in vertical_pairs:
                ru, rv = find_super(comp_to_super[u]), find_super(comp_to_super[v])
                if ru == rv:
                    continue
                both_hatched = super_is_hatched(ru) and super_is_hatched(rv)
                both_seeded = super_is_seeded(ru) and super_is_seeded(rv)
                if not (both_hatched or both_seeded):
                    continue
                ymin_u, ymax_u = super_y_bounds(ru)
                ymin_v, ymax_v = super_y_bounds(rv)
                h_u, h_v = ymax_u - ymin_u, ymax_v - ymin_v
                if min(h_u, h_v) < _MIN_COLLINEAR_CELL_HEIGHT:
                    continue
                xmin_u, xmax_u = super_x_bounds(ru)
                xmin_v, xmax_v = super_x_bounds(rv)
                x_gap = max(0, xmin_u - xmax_v, xmin_v - xmax_u)
                if x_gap > max_thin_px * 3:
                    continue
                tol = max(6, round(min(h_u, h_v) * 0.14))
                if abs(ymin_u - ymin_v) <= tol and abs(ymax_u - ymax_v) <= tol:
                    super_parent[rv] = ru
                    changed = True

        seeded_roots: list[int] = []
        for comp in sorted(selected):
            root = find_super(comp_to_super[comp])
            if root not in seeded_roots:
                seeded_roots.append(root)

        if len(seeded_roots) > 1:
            seeded_members = {
                comp
                for sid, group in enumerate(super_cells)
                if find_super(sid) in seeded_roots
                for comp in group
            }
            seed_union = np.isin(labels, tuple(seeded_members)).astype(np.uint8)
            excluded_free = (
                np.isin(labels, tuple(excluded)).astype(np.uint8)
                if excluded
                else np.zeros_like(exterior_free)
            )
            bridge_x = max(11, min(95, round(width * 0.04) | 1))
            bridge_y = self._scaled_join_kernel_size(labels)
            bridge_kernel = np.ones((bridge_y, bridge_x), dtype=np.uint8)
            bridged = (
                self._safe_morph_close(seed_union, bridge_kernel)
                & (1 - exterior_free)
                & (1 - excluded_free)
            ).astype(np.uint8)
            _, bridged_labels = cv2.connectedComponents(bridged, connectivity=8)
            root_bridge_id: dict[int, int] = {}
            root_hatch_dirs: dict[int, set[int]] = {}
            root_y_spans: dict[int, tuple[int, int]] = {}
            for root in seeded_roots:
                r_dirs = {
                    int(cell_hatch_dir[comp])
                    for sid, group in enumerate(super_cells)
                    if find_super(sid) == root
                    for comp in group
                    if int(cell_hatch_dir[comp]) != 0
                }
                r_span = super_y_bounds(root)
                root_hatch_dirs[root] = r_dirs
                root_y_spans[root] = r_span
                rep_comp = next(
                    comp
                    for sid, group in enumerate(super_cells)
                    if find_super(sid) == root
                    for comp in group
                )
                ry, rx = np.nonzero(labels == rep_comp)
                if len(ry):
                    b_id = int(bridged_labels[int(ry[0]), int(rx[0])])
                    if b_id > 0:
                        if b_id in root_bridge_id:
                            prev_root = root_bridge_id[b_id]
                            prev_dirs = root_hatch_dirs[prev_root]
                            py0, py1 = root_y_spans[prev_root]
                            cy0, cy1 = r_span
                            y_disjoint = cy0 >= py1 - 2 or py0 >= cy1 - 2
                            opposite_hatch = (
                                bool(r_dirs)
                                and bool(prev_dirs)
                                and r_dirs.isdisjoint(prev_dirs)
                            )
                            vertical_layer_mismatch = y_disjoint and (
                                bool(r_dirs) != bool(prev_dirs)
                            )
                            if not (opposite_hatch or vertical_layer_mismatch):
                                super_parent[root] = prev_root
                                root_hatch_dirs[prev_root] |= r_dirs
                                root_y_spans[prev_root] = (
                                    min(py0, cy0),
                                    max(py1, cy1),
                                )
                        else:
                            root_bridge_id[b_id] = root
            seeded_roots = []
            for comp in sorted(selected):
                root = find_super(comp_to_super[comp])
                if root not in seeded_roots:
                    seeded_roots.append(root)

        clusters: list[set[int]] = []
        cluster_counts: list[list[int]] = []
        cluster_masks: list[np.ndarray] = []
        for root in seeded_roots:
            members: set[int] = set()
            for sid, group in enumerate(super_cells):
                if find_super(sid) == root:
                    members |= group
            counts = [0, 0]
            for seed_comp in members & selected:
                counts[0] += component_seed_counts[seed_comp][0]
                counts[1] += component_seed_counts[seed_comp][1]
            cmask = self._reconstruct_cluster_mask(
                labels=labels,
                stats=stats,
                ink=ink,
                exterior_free=exterior_free,
                dist_to_cell=dist_to_cell,
                members=members,
                max_thin_px=max_thin_px,
                excluded=excluded,
            )
            clusters.append(members)
            cluster_counts.append(counts)
            cluster_masks.append(cmask)

        if all(len(cluster) == 1 for cluster in clusters) and len(clusters) == len(
            selected
        ):
            return None
        return clusters, cluster_counts, cluster_masks

    @staticmethod
    def _reconstruct_cluster_mask(  # noqa: PLR0913
        *,
        labels: np.ndarray,
        stats: np.ndarray,
        ink: np.ndarray,
        exterior_free: np.ndarray,
        dist_to_cell: np.ndarray,
        members: set[int],
        max_thin_px: int,
        excluded: set[int] | frozenset[int] = frozenset(),
    ) -> np.ndarray:
        """Merge grown cells and dissolve internal hatch/text ink without leaking."""
        cell_mask = np.isin(labels, tuple(members)).astype(np.uint8)
        if len(members) <= 1:
            return cell_mask
        height, width = labels.shape
        min_barrier_area = max(48, round(height * width * 0.0004))
        substantial_other = [
            comp
            for comp in range(1, int(stats.shape[0]))
            if comp not in members
            and (
                comp in excluded
                or int(stats[comp, cv2.CC_STAT_AREA]) >= min_barrier_area
            )
        ]
        barrier_free = (
            (exterior_free > 0) | np.isin(labels, tuple(substantial_other))
        ).astype(np.uint8)
        barrier_free[0, :] = 1
        barrier_free[-1, :] = 1
        barrier_free[:, 0] = 1
        barrier_free[:, -1] = 1
        dist_barrier = cv2.distanceTransform(
            (1 - barrier_free).astype(np.uint8), cv2.DIST_L2, 5
        )
        # Absorb enclosed glyph counters (e.g. '2%', '0', '9') adjacent to the cluster.
        cluster_reach = cv2.dilate(
            cell_mask,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)),
        )
        glyph_pockets = [
            comp
            for comp in range(1, int(stats.shape[0]))
            if comp not in members
            and comp not in excluded
            and int(stats[comp, cv2.CC_STAT_AREA]) < min_barrier_area
            and np.any(cluster_reach[labels == comp] > 0)
            and float(dist_barrier[labels == comp].min()) > _MIN_BARRIER_CLEARANCE_PX
        ]
        if glyph_pockets:
            cell_mask = (
                (cell_mask > 0) | np.isin(labels, tuple(glyph_pockets))
            ).astype(np.uint8)
        absorbed = (
            (cell_mask > 0)
            | (
                (ink > 0)
                & (dist_to_cell <= max_thin_px * 2)
                & (dist_barrier > max_thin_px + _MIN_BARRIER_CLEARANCE_PX)
            )
        ).astype(np.uint8)
        ys, xs = np.nonzero(cell_mask)
        if not len(xs):
            return cell_mask
        xmin, xmax = int(xs.min()), int(xs.max())
        ymin, ymax = int(ys.min()), int(ys.max())
        min_dim = min(xmax - xmin, ymax - ymin)
        close_size = max(
            11,
            min(_MAX_CLUSTER_CLOSE_SIZE, round(min_dim * 0.16) | 1),
        )
        close_kernel = cv2.getStructuringElement(
            cv2.MORPH_ELLIPSE, (close_size, close_size)
        )
        # Pad before MORPH_CLOSE so border replication never bridges to crop edges.
        pad = close_size // 2 + 2
        padded = cv2.copyMakeBorder(
            absorbed, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=0
        )
        closed_padded = cv2.morphologyEx(padded, cv2.MORPH_CLOSE, close_kernel)
        closed = closed_padded[pad : pad + height, pad : pad + width]
        bbox_gate = np.zeros_like(cell_mask)
        bbox_gate[ymin : ymax + 1, xmin : xmax + 1] = 1
        # Never intrude into exterior, external strokes, or unselected compartments.
        safe = (
            (closed > 0) & (bbox_gate > 0) & (dist_barrier >= _MIN_BARRIER_CLEARANCE_PX)
        )
        return ((cell_mask > 0) | safe).astype(np.uint8)

    def _filter_weak_ink_proxies(
        self,
        selected: set[int],
        component_seed_counts: dict[int, list[int]],
        stats: np.ndarray,
        *,
        image_area: int,
    ) -> set[int]:
        """Drop only tiny, singly prompted ink proxies when direct seeds exist."""
        if not any(component_seed_counts[component][0] for component in selected):
            return selected
        minimum_proxy_area = min(100.0, image_area * self.min_ink_proxy_area_fraction)
        return {
            component
            for component in selected
            if (
                component_seed_counts[component][0]
                or component_seed_counts[component][1] > 1
                or stats[component, cv2.CC_STAT_AREA] >= minimum_proxy_area
            )
        }

    @staticmethod
    def _rank_cluster_indices(
        cluster_count: int,
        cluster_seed_counts: list[list[int]],
        cluster_areas: list[int],
        clusters: list[set[int]],
    ) -> tuple[int, ...]:
        """Order direct, better-supported clusters before ink-proxied ones."""
        return tuple(
            sorted(
                range(cluster_count),
                key=lambda idx: (
                    -int(bool(cluster_seed_counts[idx][0])),
                    -cluster_seed_counts[idx][0],
                    -cluster_seed_counts[idx][1],
                    -cluster_areas[idx],
                    min(clusters[idx]),
                ),
            )
        )

    @staticmethod
    def _result_area(result: LineExtractionResult) -> float:
        """Compare alternate ink thresholds by the total selected region area."""
        if result.polygon is not None:
            return float(result.polygon.area)
        return float(sum(polygon.area for polygon in result.polygons))

    @staticmethod
    def _validated_polygon(geometry: object) -> Polygon | None:
        """Return a valid single Polygon, keeping the largest part on pinch splits."""
        if not isinstance(geometry, Polygon):
            polygons = [
                part
                for part in getattr(geometry, "geoms", ())
                if isinstance(part, Polygon) and not part.is_empty and part.area > 0
            ]
            if not polygons:
                return None
            geometry = max(polygons, key=lambda poly: poly.area)
        if not geometry.is_valid:
            repaired = geometry.buffer(0)
            return LineExtractor._validated_polygon(repaired)
        return geometry if not geometry.is_empty and geometry.area > 0 else None

    @classmethod
    def _component_polygons(cls, mask: np.ndarray) -> list[Polygon]:
        """Trace all disconnected outer polygons inside one cluster mask."""
        contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
        polygons = [
            validated
            for contour in contours
            if len(contour) >= _MIN_CONTOUR_POINTS
            and cv2.contourArea(contour) > 0
            and (validated := cls._validated_polygon(Polygon(contour.reshape(-1, 2))))
            is not None
        ]
        polygons.sort(key=lambda poly: -poly.area)
        return polygons

    @classmethod
    def _component_polygon(cls, mask: np.ndarray) -> Polygon | None:
        """Trace one selected component or grown cluster into its outer polygon."""
        polygons = cls._component_polygons(mask)
        return polygons[0] if polygons else None

    def _rescue_uncovered_foreground_compartments(
        self,
        chosen: LineExtractionResult,
        valid_results: list[LineExtractionResult],
        *,
        fg_points: list[Point],
        point_coords: np.ndarray,
        point_labels: np.ndarray,
    ) -> LineExtractionResult:
        """Rescue thin-bordered compartments enclosed only in tighter masks."""
        chosen_polys = (
            [chosen.polygon] if chosen.polygon is not None else list(chosen.polygons)
        )
        uncovered = [
            pt
            for pt in fg_points
            if not any(poly.buffer(1.5).covers(pt) for poly in chosen_polys)
        ]
        if not uncovered or chosen.ink_mask is None or chosen.contour_mask is None:
            return chosen

        bg_points = [
            Point(float(x), float(y))
            for (x, y), lbl in zip(point_coords, point_labels, strict=True)
            if int(lbl) == 0
        ]
        rescued_polys: list[Polygon] = []
        rescued_ink: np.ndarray = chosen.ink_mask
        rescued_mask = (chosen.contour_mask > 0).astype(np.uint8)
        if chosen.polygon is not None:
            rescued_mask = np.zeros_like(chosen.ink_mask, dtype=np.uint8)
            ring = np.rint(np.asarray(chosen.polygon.exterior.coords[:-1])).astype(
                np.int32
            )
            cv2.fillPoly(rescued_mask, [ring], 1)

        for alt in valid_results:
            if alt is chosen or alt.ink_mask is None:
                continue
            alt_polys = [alt.polygon] if alt.polygon is not None else list(alt.polygons)
            for poly in alt_polys:
                hits_uncovered = any(poly.buffer(1.5).covers(pt) for pt in uncovered)
                if not hits_uncovered:
                    continue
                if any(poly.covers(bg) for bg in bg_points):
                    continue
                # Skip entire full-deck duplicates; only rescue distinct compartments.
                overlap = max(
                    (
                        poly.intersection(existing).area / max(1.0, poly.area)
                        for existing in chosen_polys + rescued_polys
                    ),
                    default=0.0,
                )
                if overlap >= 0.5:  # noqa: PLR2004
                    continue
                rescued_polys.append(poly)
                ring = np.rint(np.asarray(poly.exterior.coords[:-1])).astype(np.int32)
                cv2.fillPoly(rescued_mask, [ring], 1)
                rescued_ink = np.maximum(rescued_ink, alt.ink_mask)
                uncovered = [pt for pt in uncovered if not poly.buffer(1.5).covers(pt)]
            if not uncovered:
                break

        if not rescued_polys:
            return chosen
        combined_polys = tuple(chosen_polys + rescued_polys)
        return LineExtractionResult(
            None,
            ink_mask=rescued_ink,
            contour_mask=rescued_mask,
            polygons=combined_polys,
            component_provenance=tuple(
                [_DIRECT_COMPONENT_PROVENANCE] * len(combined_polys)
            ),
            component_direct_seed_counts=tuple([1] * len(combined_polys)),
            component_ink_proxied_seed_counts=tuple([0] * len(combined_polys)),
            component_ranks=tuple(
                _PRIMARY_COMPONENT_RANK if idx == 0 else _SECONDARY_COMPONENT_RANK
                for idx in range(len(combined_polys))
            ),
        )

    def _scaled_join_kernel_size(self, mask: np.ndarray) -> int:
        """Scale drafting-line join kernel proportionally on high-DPI crops."""
        height, width = mask.shape[:2]
        scale = max(1.0, max(width, height) / _REFERENCE_IMAGE_LONG_EDGE)
        scaled = round(self.component_join_kernel_size * scale) | 1
        return max(self.component_join_kernel_size, min(45, scaled))

    def reconstruct_shared_outline(
        self,
        selected_mask: np.ndarray,
        *,
        ink_mask: np.ndarray | None = None,
    ) -> Polygon | None:
        """Recover one outer outline for regions split by drafting lines.

        A single external contour after the small structural closing operation is
        evidence of one physical profile. Separate profiles remain multiple
        contours and deliberately return ``None``.
        """
        join_size = self._scaled_join_kernel_size(selected_mask)
        exterior_free: np.ndarray | None = None
        if ink_mask is not None and ink_mask.shape == selected_mask.shape:
            labels, _stats = self._components(ink_mask)
            border = self._border_components(labels) - {0}
            if border:
                exterior_free = np.isin(labels, tuple(border)).astype(np.uint8)
        kernel = np.ones((join_size, join_size), dtype=np.uint8)
        merged = self._safe_morph_close(selected_mask, kernel)
        if exterior_free is not None:
            merged = (merged & (1 - exterior_free)).astype(np.uint8)
        contours, _ = cv2.findContours(merged, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
        polygons = [
            validated
            for contour in contours
            if len(contour) >= _MIN_CONTOUR_POINTS
            and cv2.contourArea(contour) > 0
            and (validated := self._validated_polygon(Polygon(contour.reshape(-1, 2))))
            is not None
        ]
        if len(polygons) != 1:
            return None
        polygon = polygons[0]
        selected_area = float(np.count_nonzero(selected_mask))
        return polygon if polygon.area <= selected_area * 1.8 else None

    @staticmethod
    def _promote_enclosed_glyph_hole(
        labels: np.ndarray,
        stats: np.ndarray,
        component: int,
        *,
        border_components: set[int],
    ) -> int:
        """Remap a seed inside a tiny digit loop ('0', '9', '4') to its parent cell."""
        height, width = labels.shape
        max_hole_area = max(48, round(height * width * 0.0005))
        area = int(stats[component, cv2.CC_STAT_AREA])
        bw = int(stats[component, cv2.CC_STAT_WIDTH])
        bh = int(stats[component, cv2.CC_STAT_HEIGHT])
        if area >= max_hole_area or max(bw, bh) > _GLYPH_HOLE_MAX_DIM:
            return component
        r = _GLYPH_HOLE_RING_RADIUS
        x0 = max(0, int(stats[component, cv2.CC_STAT_LEFT]) - r)
        y0 = max(0, int(stats[component, cv2.CC_STAT_TOP]) - r)
        x1 = min(width, int(stats[component, cv2.CC_STAT_LEFT]) + bw + r)
        y1 = min(height, int(stats[component, cv2.CC_STAT_TOP]) + bh + r)
        patch = labels[y0:y1, x0:x1].ravel()
        neighbors = [
            int(lbl) for lbl in patch if int(lbl) != 0 and int(lbl) != component
        ]
        if not neighbors or any(lbl in border_components for lbl in neighbors):
            return component
        uniq, counts = np.unique(neighbors, return_counts=True)
        dom_idx = int(np.argmax(counts))
        parent = int(uniq[dom_idx])
        parent_area = int(stats[parent, cv2.CC_STAT_AREA])
        if parent_area >= area * _GLYPH_HOLE_MIN_PARENT_RATIO:
            return parent
        return component

    @staticmethod
    def _nearest_enclosed_component(  # noqa: PLR0913
        labels: np.ndarray,
        stats: np.ndarray,
        x: int,
        y: int,
        selected: set[int],
        *,
        border_components: set[int] | None = None,
        search_radius: int = _BACKGROUND_POINT_SEARCH_RADIUS,
    ) -> int | None:
        """Resolve an ink-placed foreground prompt to adjacent enclosed free space."""
        height, width = labels.shape
        if border_components is None:
            border_components = LineExtractor._border_components(labels)
        candidates: dict[int, int] = {}
        for dy in range(-search_radius, search_radius + 1):
            for dx in range(-search_radius, search_radius + 1):
                candidate_x, candidate_y = x + dx, y + dy
                if not (0 <= candidate_x < width and 0 <= candidate_y < height):
                    continue
                component = int(labels[candidate_y, candidate_x])
                if component == 0 or component in border_components:
                    continue
                distance_squared = dx * dx + dy * dy
                candidates[component] = min(
                    candidates.get(component, distance_squared),
                    distance_squared,
                )
        if not candidates:
            return None
        min_substantial_area = max(36, round(height * width * 0.0003))
        substantial = {
            comp: dist_sq
            for comp, dist_sq in candidates.items()
            if int(stats[comp, cv2.CC_STAT_AREA]) >= min_substantial_area
        }
        pool = substantial or candidates
        best_dist = float(np.sqrt(min(pool.values())))
        near_selected = [
            comp
            for comp, dist_sq in pool.items()
            if comp in selected
            and float(np.sqrt(dist_sq)) <= best_dist + _SELECTED_STROKE_TIE_PX
        ]
        if near_selected:
            return min(
                near_selected,
                key=lambda comp: (
                    pool[comp],
                    -int(stats[comp, cv2.CC_STAT_AREA]),
                    comp,
                ),
            )
        near_closest = [
            comp
            for comp, dist_sq in pool.items()
            if float(np.sqrt(dist_sq)) <= best_dist + _UNSELECTED_STROKE_TIE_PX
        ]
        return min(
            near_closest,
            key=lambda comp: (
                -int(stats[comp, cv2.CC_STAT_AREA]),
                pool[comp],
                comp,
            ),
        )

    @staticmethod
    def _nearest_unselected_component(
        labels: np.ndarray,
        x: int,
        y: int,
        selected: set[int],
        *,
        search_radius: int = _BACKGROUND_POINT_SEARCH_RADIUS,
    ) -> tuple[int, float, float] | None:
        """Project an ink-placed negative prompt to nearby unselected free space."""
        height, width = labels.shape
        candidates: list[tuple[int, int, int]] = []
        for dy in range(-search_radius, search_radius + 1):
            for dx in range(-search_radius, search_radius + 1):
                candidate_x, candidate_y = x + dx, y + dy
                if not (0 <= candidate_x < width and 0 <= candidate_y < height):
                    continue
                component = int(labels[candidate_y, candidate_x])
                if component == 0 or component in selected:
                    continue
                candidates.append((dx * dx + dy * dy, candidate_x, candidate_y))
        if not candidates:
            return None
        _, candidate_x, candidate_y = min(candidates)
        return (
            int(labels[candidate_y, candidate_x]),
            float(candidate_x),
            float(candidate_y),
        )

    def _structural_contour(self, selected_mask: np.ndarray) -> np.ndarray:
        """Return outer selected-region contours after joining drafting-line splits."""
        join_size = self._scaled_join_kernel_size(selected_mask)
        kernel = np.ones((join_size, join_size), dtype=np.uint8)
        merged = self._safe_morph_close(selected_mask, kernel)
        contours, _ = cv2.findContours(merged, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
        contour_mask = np.zeros_like(selected_mask)
        cv2.drawContours(contour_mask, contours, -1, 1, 1)
        return contour_mask
