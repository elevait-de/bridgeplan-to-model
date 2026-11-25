"""Geometry-based comparison of generated and reference IFC models."""

from __future__ import annotations

import argparse
import dataclasses
import json
import math
import re
import tempfile
from pathlib import Path
from typing import Any, Literal, cast

import ifcopenshell
import ifcopenshell.geom
import ifcopenshell.util.placement
import numpy as np

DEFAULT_GENERATED_EXCLUDE = r"_Querschnitt_Mitte$|_Strassenachse$|_Brueckenachse$"
MIN_SAMPLE_COUNT = 3
MIN_TRIANGLE_AREA_M2 = 1e-12
OVERLAY_TRIANGLE_CAP = 40_000
_MIN_SIDE_NORMAL_XY = 0.5
_ANGLE_BIN_COUNT = 180
_INLIER_RAD = math.radians(6.0)
_MAX_DOMINANT_ANGLES = 3
_ALIGNMENT_SAMPLE_LIMIT = 2_000
_FACE_SCORE_TOLERANCE = 0.25
_FACE_SCORE_MARGIN_M = 0.02


@dataclasses.dataclass(frozen=True)
class ThresholdMetrics:
    """Distance-threshold metrics for one tolerance."""

    threshold_m: float
    precision: float
    coverage: float
    f_score: float


@dataclasses.dataclass(frozen=True)
class DistanceMetrics:
    """Bidirectional nearest-neighbour distance metrics."""

    chamfer_mean_m: float
    chamfer_median_m: float
    generated_to_reference_mean_m: float
    reference_to_generated_mean_m: float
    p95_m: float
    hausdorff_m: float
    thresholds: list[ThresholdMetrics]
    aabb_iou: float
    obb_iou: float


@dataclasses.dataclass(frozen=True)
class ModelSummary:
    """Summary of the IFC products included in a comparison."""

    schema: str
    product_count: int
    triangle_count: int
    sample_count: int
    names: list[str]
    extents_m: list[float]


@dataclasses.dataclass(frozen=True)
class PlacementMetrics:
    """Rigid-pose difference between the generated and reference geometry."""

    centroid_offset_m: list[float]
    centroid_distance_m: float
    heading_delta_deg: float
    elevation_delta_m: float


@dataclasses.dataclass(frozen=True)
class ReferenceOverlay:
    """Reference surface expressed in the generated deck's local preview frame.

    ``positions_m`` holds nine ordinates per triangle (non-indexed geometry) at the
    reference's true relative pose. ``aligned_matrix`` is a row-major 4x4 transform
    that snaps those triangles onto the generated deck for shape-only inspection.
    """

    positions_m: list[float]
    deviations_world_m: list[float]
    deviations_aligned_m: list[float]
    aligned_matrix: list[float]
    triangle_count: int
    truncated: bool
    max_deviation_m: float
    render_positions_m: list[float] | None = None
    render_normals: list[float] | None = None
    render_indices: list[int] | None = None
    render_deviations_world_m: list[float] | None = None
    render_deviations_aligned_m: list[float] | None = None


@dataclasses.dataclass(frozen=True)
class BenchmarkReport:
    """Complete IFC geometry benchmark report."""

    generated: ModelSummary
    reference: ModelSummary
    world: DistanceMetrics
    aligned: DistanceMetrics | None
    placement: PlacementMetrics
    aabb_iou: float
    obb_iou: float
    extent_delta_m: list[float]
    alignment: str
    overlay: ReferenceOverlay | None = None

    def to_dict(self) -> dict[str, object]:
        """Return a JSON-serialisable representation."""
        return dataclasses.asdict(self)


@dataclasses.dataclass(frozen=True)
class _SampledModel:
    schema: str
    points: np.ndarray
    triangles: np.ndarray
    product_count: int
    triangle_count: int
    names: list[str]
    frame_product: ifcopenshell.entity_instance


def _open_ifc(source: Path | str | bytes) -> ifcopenshell.file:
    if isinstance(source, bytes):
        try:
            return ifcopenshell.file.from_string(source.decode("utf-8"))
        except (AttributeError, UnicodeDecodeError):
            with tempfile.NamedTemporaryFile(suffix=".ifc") as handle:
                handle.write(source)
                handle.flush()
                return ifcopenshell.open(handle.name)
    return ifcopenshell.open(str(source))


def _select_products(
    model: ifcopenshell.file,
    *,
    name_contains: str | None,
    exclude_name_regex: str | None,
    include_global_ids: set[str] | None = None,
) -> list[ifcopenshell.entity_instance]:
    exclude = (
        re.compile(exclude_name_regex, re.IGNORECASE) if exclude_name_regex else None
    )
    needle = name_contains.casefold() if name_contains else None
    wanted = {gid for gid in (include_global_ids or set()) if gid}
    products = []
    for product in model.by_type("IfcProduct"):
        if product.Representation is None:
            continue
        global_id = str(getattr(product, "GlobalId", "") or "")
        name = str(product.Name or "")
        if wanted and global_id not in wanted:
            continue
        if not wanted and needle and needle not in name.casefold():
            continue
        if exclude and exclude.search(name):
            continue
        products.append(product)
    if not products:
        if wanted:
            msg = "No products with geometry matched the selected GlobalIds"
        else:
            selector = f" containing {name_contains!r}" if name_contains else ""
            msg = f"No products with geometry matched the IFC filter{selector}"
        raise ValueError(msg)
    return products


@dataclasses.dataclass(frozen=True)
class IfcProductSummary:
    """One geometric product from an IFC inventory listing."""

    global_id: str
    name: str
    ifc_class: str


@dataclasses.dataclass(frozen=True)
class IfcInventory:
    """Lightweight listing of geometric products in an IFC file."""

    schema: str
    product_count: int
    products: list[IfcProductSummary]

    def to_dict(self) -> dict[str, object]:
        """Return a JSON-serialisable representation."""
        return dataclasses.asdict(self)


def _apply_matrix(matrix: np.ndarray, points: np.ndarray) -> np.ndarray:
    """Apply a 4x4 transform to an array of points of any leading shape."""
    flat = points.reshape(-1, 3)
    moved = flat @ matrix[:3, :3].T + matrix[:3, 3]
    result: np.ndarray = moved.reshape(points.shape)
    return result


def _mesh_triangles_local(
    settings: ifcopenshell.geom.settings,
    entity: ifcopenshell.entity_instance,
) -> np.ndarray | None:
    """Tessellate an entity without forcing world coordinates."""
    mesh = _mesh_vertices_faces(settings, entity)
    if mesh is None:
        return None
    vertices, faces = mesh
    triangles: np.ndarray = vertices[faces]
    return triangles


def _mesh_vertices_faces(
    settings: ifcopenshell.geom.settings,
    entity: ifcopenshell.entity_instance,
) -> tuple[np.ndarray, np.ndarray] | None:
    """Return a tessellated mesh while retaining its shared vertex indices."""
    try:
        result = cast("Any", ifcopenshell.geom.create_shape(settings, entity))
    except RuntimeError:
        return None
    geometry = getattr(result, "geometry", result)
    vertices = np.asarray(geometry.verts, dtype=np.float64).reshape(-1, 3).copy()
    faces = np.asarray(geometry.faces, dtype=np.int64).reshape(-1, 3).copy()
    if not vertices.size or not faces.size:
        return None
    return vertices, faces


def _solid_meshes_for_product(
    product: ifcopenshell.entity_instance,
) -> list[np.ndarray]:
    """Tessellate the complete product representation in world coordinates."""
    world_settings = ifcopenshell.geom.settings()
    world_settings.set(world_settings.USE_WORLD_COORDS, True)
    whole = _mesh_triangles_local(world_settings, product)
    return [whole] if whole is not None else []


def list_ifc_products(source: Path | str | bytes) -> IfcInventory:
    """List IfcProduct entities that have a representation."""
    model = _open_ifc(source)
    products: list[IfcProductSummary] = []
    for product in model.by_type("IfcProduct"):
        if product.Representation is None:
            continue
        products.append(
            IfcProductSummary(
                global_id=str(getattr(product, "GlobalId", "") or ""),
                name=str(product.Name or ""),
                ifc_class=product.is_a(),
            )
        )
    products.sort(
        key=lambda item: (item.ifc_class, item.name.casefold(), item.global_id)
    )
    return IfcInventory(
        schema=model.schema,
        product_count=len(products),
        products=products,
    )


def _triangles_for_products(
    products: list[ifcopenshell.entity_instance],
) -> list[tuple[ifcopenshell.entity_instance, np.ndarray]]:
    tessellated: list[tuple[ifcopenshell.entity_instance, np.ndarray]] = []
    for product in products:
        meshes = _solid_meshes_for_product(product)
        if not meshes:
            continue
        tessellated.extend((product, mesh) for mesh in meshes)
    if not tessellated:
        msg = "IfcOpenShell could not tessellate any matched products"
        raise ValueError(msg)
    return tessellated


def _sample_triangles(triangles: np.ndarray, n_samples: int) -> np.ndarray:
    if n_samples < MIN_SAMPLE_COUNT:
        msg = "n_samples must be at least 3"
        raise ValueError(msg)
    cross = np.cross(
        triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0]
    )
    areas = np.linalg.norm(cross, axis=1) / 2
    valid = areas > MIN_TRIANGLE_AREA_M2
    triangles = triangles[valid]
    areas = areas[valid]
    if not len(triangles):
        msg = "Matched IFC geometry contains no non-degenerate triangles"
        raise ValueError(msg)

    rng = np.random.default_rng(20260824)
    indices = rng.choice(len(triangles), size=n_samples, p=areas / areas.sum())
    selected = triangles[indices]
    u = rng.random(n_samples)
    v = rng.random(n_samples)
    reflected = u + v > 1
    u[reflected] = 1 - u[reflected]
    v[reflected] = 1 - v[reflected]
    sampled: np.ndarray = (
        selected[:, 0]
        + u[:, None] * (selected[:, 1] - selected[:, 0])
        + v[:, None] * (selected[:, 2] - selected[:, 0])
    )
    return sampled


def _sample_model(
    source: Path | str | bytes,
    *,
    name_contains: str | None,
    exclude_name_regex: str | None,
    n_samples: int,
    include_global_ids: set[str] | None = None,
) -> _SampledModel:
    model = _open_ifc(source)
    products = _select_products(
        model,
        name_contains=name_contains,
        exclude_name_regex=exclude_name_regex,
        include_global_ids=include_global_ids,
    )
    tessellated = _triangles_for_products(products)
    triangles = np.concatenate([faces for _, faces in tessellated])
    # The largest solid defines the local frame; helper solids are already excluded.
    frame_product = max(tessellated, key=lambda item: len(item[1]))[0]
    return _SampledModel(
        schema=model.schema,
        points=_sample_triangles(triangles, n_samples),
        triangles=triangles,
        product_count=len(products),
        triangle_count=len(triangles),
        names=sorted({str(product.Name or product.is_a()) for product in products}),
        frame_product=frame_product,
    )


def _triangles_for_selection(
    source: Path | str | bytes,
    *,
    name_contains: str | None,
    include_global_ids: set[str] | None,
) -> np.ndarray:
    """Tessellate selected products for a reference-only overlay."""
    model = _open_ifc(source)
    products = _select_products(
        model,
        name_contains=name_contains,
        exclude_name_regex=DEFAULT_GENERATED_EXCLUDE,
        include_global_ids=include_global_ids,
    )
    tessellated = _triangles_for_products(products)
    return np.concatenate([faces for _, faces in tessellated])


def _nearest_distances(source: np.ndarray, target: np.ndarray) -> np.ndarray:
    try:
        from scipy.spatial import cKDTree  # type: ignore[import-untyped]
    except ImportError as exc:
        msg = (
            "IFC benchmarking requires SciPy. "
            'Install it with `pip install -e ".[benchmark]"`.'
        )
        raise RuntimeError(msg) from exc
    distances, _ = cKDTree(target).query(source, workers=-1)
    result: np.ndarray = np.asarray(distances)
    return result


def _distance_metrics(
    generated: np.ndarray,
    reference: np.ndarray,
    tau_m: tuple[float, ...],
    aabb_iou: float,
    obb_iou: float,
) -> DistanceMetrics:
    gen_to_ref = _nearest_distances(generated, reference)
    ref_to_gen = _nearest_distances(reference, generated)
    combined = np.concatenate((gen_to_ref, ref_to_gen))
    thresholds = []
    for threshold in tau_m:
        precision = float(np.mean(gen_to_ref <= threshold))
        coverage = float(np.mean(ref_to_gen <= threshold))
        denominator = precision + coverage
        thresholds.append(
            ThresholdMetrics(
                threshold_m=threshold,
                precision=precision,
                coverage=coverage,
                f_score=(
                    2 * precision * coverage / denominator if denominator else 0.0
                ),
            )
        )
    return DistanceMetrics(
        chamfer_mean_m=float((gen_to_ref.mean() + ref_to_gen.mean()) / 2),
        chamfer_median_m=float(np.median(combined)),
        generated_to_reference_mean_m=float(gen_to_ref.mean()),
        reference_to_generated_mean_m=float(ref_to_gen.mean()),
        p95_m=float(np.percentile(combined, 95)),
        hausdorff_m=float(combined.max()),
        thresholds=thresholds,
        aabb_iou=aabb_iou,
        obb_iou=obb_iou,
    )


def _pca_frame(points: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    center = points.mean(axis=0)
    _, values, vectors = np.linalg.svd(points - center, full_matrices=False)
    del values
    frame = vectors.T
    if np.linalg.det(frame) < 0:
        frame[:, -1] *= -1
    local = (points - center) @ frame
    extents = local.max(axis=0) - local.min(axis=0)
    order = np.argsort(extents)[::-1]
    frame = frame[:, order]
    if np.linalg.det(frame) < 0:
        frame[:, -1] *= -1
    local = (points - center) @ frame
    extents = local.max(axis=0) - local.min(axis=0)
    return center, frame, extents


def _box_iou(
    min_a: np.ndarray, max_a: np.ndarray, min_b: np.ndarray, max_b: np.ndarray
) -> float:
    intersection = np.prod(
        np.maximum(0, np.minimum(max_a, max_b) - np.maximum(min_a, min_b))
    )
    volume_a = np.prod(np.maximum(0, max_a - min_a))
    volume_b = np.prod(np.maximum(0, max_b - min_b))
    union = volume_a + volume_b - intersection
    return float(intersection / union) if union else 0.0


def _local_from_world(product: ifcopenshell.entity_instance) -> np.ndarray:
    """Return the transform from world coordinates into a product's local frame."""
    placement = np.asarray(
        ifcopenshell.util.placement.get_local_placement(product.ObjectPlacement),
        dtype=np.float64,
    )
    inverse: np.ndarray = np.linalg.inv(placement)
    return inverse


def _undirected_delta(first: float, second: float) -> float:
    """Smallest undirected heading difference, in radians within ``[0, pi/2]``."""
    delta = abs(first - second) % math.pi
    return min(delta, math.pi - delta)


def _circular_mean(angles: np.ndarray, weights: np.ndarray) -> float:
    """Area-weighted mean of undirected angles, returned in ``[0, pi)``."""
    doubled = angles * 2.0
    mean = math.atan2(
        float(np.sum(np.sin(doubled) * weights)),
        float(np.sum(np.cos(doubled) * weights)),
    )
    return (mean / 2.0) % math.pi


def _triangle_areas_and_normals(triangles: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Return triangle areas and unit normals."""
    if len(triangles) == 0:
        return np.zeros(0), np.zeros((0, 3))
    edges_u = triangles[:, 1] - triangles[:, 0]
    edges_v = triangles[:, 2] - triangles[:, 0]
    crosses = np.cross(edges_u, edges_v)
    lengths = np.linalg.norm(crosses, axis=1)
    areas = 0.5 * lengths
    normals = np.zeros_like(crosses)
    valid = lengths > MIN_TRIANGLE_AREA_M2
    normals[valid] = crosses[valid] / lengths[valid, None]
    return areas, normals


def _dominant_xy_peaks(
    triangles: np.ndarray | None,
) -> list[tuple[float, float]]:
    """Dominant horizontal normals as ``(angle, area)`` pairs, heaviest first.

    Steep faces are weighted by area. Each angle is the circular mean of inliers
    within 6 degrees, and clusters are ranked by that inlier area so a broad wall
    beats a narrow spike in a single histogram bin.
    """
    if triangles is None or len(triangles) == 0:
        return []
    areas, normals = _triangle_areas_and_normals(triangles)
    horizontal = np.hypot(normals[:, 0], normals[:, 1])
    mask = (horizontal > _MIN_SIDE_NORMAL_XY) & (areas > MIN_TRIANGLE_AREA_M2)
    if not np.any(mask):
        return []
    angles = np.arctan2(normals[mask, 1], normals[mask, 0]) % np.pi
    weights = areas[mask]
    bins = np.linspace(0.0, np.pi, _ANGLE_BIN_COUNT + 1)
    histogram = np.zeros(_ANGLE_BIN_COUNT)
    indexes = np.clip(np.digitize(angles, bins) - 1, 0, _ANGLE_BIN_COUNT - 1)
    for index, weight in zip(indexes, weights, strict=True):
        histogram[int(index)] += float(weight)
    selected: list[tuple[float, float]] = []
    for index in np.argsort(histogram)[::-1]:
        if histogram[int(index)] <= 0:
            break
        center = (float(index) + 0.5) * (math.pi / _ANGLE_BIN_COUNT)
        if any(
            _undirected_delta(center, angle) < _INLIER_RAD for angle, _mass in selected
        ):
            continue
        offset = (angles - center + math.pi / 2) % math.pi - math.pi / 2
        inliers = np.abs(offset) <= _INLIER_RAD
        if not np.any(inliers):
            continue
        selected.append(
            (
                _circular_mean(angles[inliers], weights[inliers]),
                float(weights[inliers].sum()),
            )
        )
        if len(selected) >= _MAX_DOMINANT_ANGLES:
            break
    if not selected:
        return [(_circular_mean(angles, weights), float(weights.sum()))]
    selected.sort(key=lambda item: item[1], reverse=True)
    return selected


def _dominant_xy_angles(triangles: np.ndarray | None) -> list[float]:
    """Return the dominant horizontal face-normal angles in ``[0, pi)``."""
    return [angle for angle, _area in _dominant_xy_peaks(triangles)]


def _normal_set_delta_rad(
    source_peaks: list[tuple[float, float]],
    target_peaks: list[tuple[float, float]],
) -> float:
    """Yaw that lines the heavy source faces up with the target faces.

    A shared minor face, such as both abutments following the same road, must not
    hide a rotation of the heavier side walls. The yaw is chosen by area-weighted
    residual, then folded into ``[0, pi/2]``.
    """
    target_angles = [angle for angle, _area in target_peaks]
    best_yaw = 0.0
    best_cost = float("inf")
    for source_angle, _source_area in source_peaks:
        for target_angle in target_angles:
            yaw = (target_angle - source_angle) % math.pi
            cost = 0.0
            for angle, area in source_peaks:
                rotated = (angle + yaw) % math.pi
                cost += area * min(
                    _undirected_delta(rotated, other) for other in target_angles
                )
            if cost < best_cost:
                best_cost = cost
                best_yaw = yaw
    return _undirected_delta(best_yaw, 0.0)


def _undirected_bisector(first: float, second: float) -> float:
    """Bisector of two undirected angles, in ``[0, pi)``."""
    delta = (second - first + math.pi / 2) % math.pi - math.pi / 2
    return (first + delta / 2) % math.pi


def _split_alignment_angles(
    triangles: np.ndarray | None,
) -> tuple[list[float], list[float]]:
    """Split dominant normals into face angles and one lower-priority bisector."""
    angles = _dominant_xy_angles(triangles)
    if len(angles) < 2:  # noqa: PLR2004
        return angles, []
    return angles, [_undirected_bisector(angles[0], angles[1])]


def _structural_frame(points: np.ndarray, triangles: np.ndarray | None) -> np.ndarray:
    """Orthonormal frame whose first axis follows the dominant side-face normal."""
    angles = _dominant_xy_angles(triangles)
    if not angles:
        _, frame, _ = _pca_frame(points)
        return frame
    yaw = angles[0]
    normal = np.array([math.cos(yaw), math.sin(yaw), 0.0])
    tangent = np.array([-math.sin(yaw), math.cos(yaw), 0.0])
    vertical = np.array([0.0, 0.0, 1.0])
    frame = np.column_stack((normal, tangent, vertical))
    local = points @ frame
    extents = local.max(axis=0) - local.min(axis=0)
    frame = frame[:, np.argsort(extents)[::-1]]
    if np.linalg.det(frame) < 0:
        frame[:, -1] *= -1
    return frame


def _alignment_sample(points: np.ndarray) -> np.ndarray:
    """Deterministic subsample used only to score alignment candidates."""
    count = len(points)
    if count <= _ALIGNMENT_SAMPLE_LIMIT:
        return points
    indexes = np.linspace(0, count - 1, _ALIGNMENT_SAMPLE_LIMIT, dtype=np.int64)
    return points[indexes]


def _bidirectional_mean(source: np.ndarray, target: np.ndarray) -> float:
    """Mean of both nearest-surface directions."""
    forward = float(_nearest_distances(source, target).mean())
    backward = float(_nearest_distances(target, source).mean())
    return (forward + backward) / 2.0


@dataclasses.dataclass(frozen=True)
class _FitCandidate:
    matrix: np.ndarray
    score: float
    kind: str


@dataclasses.dataclass(frozen=True)
class _AlignmentClouds:
    source: np.ndarray
    target: np.ndarray
    source_sample: np.ndarray
    target_sample: np.ndarray


def _yaw_rotation(yaw: float) -> np.ndarray:
    """Rotation about +Z by ``yaw`` radians."""
    cosine = math.cos(yaw)
    sine = math.sin(yaw)
    return np.array(
        [[cosine, -sine, 0.0], [sine, cosine, 0.0], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )


def _score_applied_rotation(
    applied: np.ndarray,
    clouds: _AlignmentClouds,
    kind: str,
) -> list[_FitCandidate]:
    """Score centroid and bounding-box translations of one applied rotation."""
    matrix = np.eye(4)
    matrix[:3, :3] = applied.T
    rotated = clouds.source @ applied
    translations = (
        clouds.target.mean(axis=0) - clouds.source.mean(axis=0) @ applied,
        0.5 * (clouds.target.min(axis=0) + clouds.target.max(axis=0))
        - 0.5 * (rotated.min(axis=0) + rotated.max(axis=0)),
    )
    candidates: list[_FitCandidate] = []
    for translation in translations:
        candidate = matrix.copy()
        candidate[:3, 3] = translation
        moved = _apply_matrix(candidate, clouds.source_sample)
        candidates.append(
            _FitCandidate(
                candidate, _bidirectional_mean(moved, clouds.target_sample), kind
            )
        )
    return candidates


def _pca_alignment_candidates(clouds: _AlignmentClouds) -> list[_FitCandidate]:
    """PCA sign-flip rotations, kept as a fallback when faces disagree."""
    _, source_frame, _ = _pca_frame(clouds.source)
    _, target_frame, _ = _pca_frame(clouds.target)
    candidates: list[_FitCandidate] = []
    signs = ((1.0, 1.0, 1.0), (1.0, -1.0, -1.0), (-1.0, 1.0, -1.0), (-1.0, -1.0, 1.0))
    for sign in signs:
        applied = source_frame @ np.diag(sign) @ target_frame.T
        candidates.extend(_score_applied_rotation(applied, clouds, "pca"))
    return candidates


def _face_alignment_candidates(
    source_angles: list[float],
    target_angles: list[float],
    clouds: _AlignmentClouds,
    kind: str,
) -> list[_FitCandidate]:
    """Yaw-only rotations that line one horizontal normal up with another."""
    candidates: list[_FitCandidate] = []
    for source_angle in source_angles:
        for target_angle in target_angles:
            for flip in (0.0, math.pi):
                applied = _yaw_rotation(target_angle - source_angle + flip).T
                candidates.extend(_score_applied_rotation(applied, clouds, kind))
    return candidates


def _select_alignment(candidates: list[_FitCandidate]) -> np.ndarray:
    """Prefer a face alignment when its surface distance stays close to the best."""
    best_score = min(item.score for item in candidates)
    limit = best_score * (1.0 + _FACE_SCORE_TOLERANCE) + _FACE_SCORE_MARGIN_M
    for kind in ("face", "bisector", "pca"):
        pool = [
            item for item in candidates if item.kind == kind and item.score <= limit
        ]
        if pool:
            return min(pool, key=lambda item: item.score).matrix
    return min(candidates, key=lambda item: item.score).matrix


def _best_fit_matrix(
    source: np.ndarray,
    target: np.ndarray,
    source_triangles: np.ndarray | None = None,
    target_triangles: np.ndarray | None = None,
) -> np.ndarray:
    """Return the rigid 4x4 transform placing ``source`` onto ``target``.

    Horizontal face normals supply yaw candidates that keep parallel walls parallel.
    PCA rotations remain when no side faces exist, or when a face alignment is much
    farther in bidirectional surface distance. Angular bisectors are scored too, but
    a real face pair wins whenever the distances are close.
    """
    clouds = _AlignmentClouds(
        source,
        target,
        _alignment_sample(source),
        _alignment_sample(target),
    )
    source_faces, source_bisectors = _split_alignment_angles(source_triangles)
    target_faces, target_bisectors = _split_alignment_angles(target_triangles)
    candidates = _face_alignment_candidates(source_faces, target_faces, clouds, "face")
    if source_bisectors and target_bisectors:
        candidates.extend(
            _face_alignment_candidates(
                source_bisectors, target_bisectors, clouds, "bisector"
            )
        )
    candidates.extend(_pca_alignment_candidates(clouds))
    return _select_alignment(candidates)


def _heading_delta_deg(
    generated: np.ndarray,
    reference: np.ndarray,
    generated_triangles: np.ndarray | None,
    reference_triangles: np.ndarray | None,
) -> float:
    """Undirected heading difference in degrees, folded into ``[0, 90]``."""
    generated_peaks = _dominant_xy_peaks(generated_triangles)
    reference_peaks = _dominant_xy_peaks(reference_triangles)
    if generated_peaks and reference_peaks:
        return math.degrees(_normal_set_delta_rad(generated_peaks, reference_peaks))
    _, generated_frame, _ = _pca_frame(generated)
    _, reference_frame, _ = _pca_frame(reference)
    generated_heading = math.atan2(
        float(generated_frame[1, 0]), float(generated_frame[0, 0])
    )
    reference_heading = math.atan2(
        float(reference_frame[1, 0]), float(reference_frame[0, 0])
    )
    return math.degrees(_undirected_delta(generated_heading, reference_heading))


def _placement_metrics(
    generated: np.ndarray,
    reference: np.ndarray,
    generated_triangles: np.ndarray | None = None,
    reference_triangles: np.ndarray | None = None,
) -> PlacementMetrics:
    """Placement error, with heading taken from the dominant side-face normals."""
    offset = generated.mean(axis=0) - reference.mean(axis=0)
    return PlacementMetrics(
        centroid_offset_m=[float(value) for value in offset],
        centroid_distance_m=float(np.linalg.norm(offset)),
        heading_delta_deg=_heading_delta_deg(
            generated, reference, generated_triangles, reference_triangles
        ),
        elevation_delta_m=float(offset[2]),
    )


def _iou_pair(
    generated: np.ndarray,
    reference: np.ndarray,
    reference_triangles: np.ndarray | None,
) -> tuple[float, float]:
    """Axis-aligned IoU and IoU inside the reference structural frame."""
    aabb_iou = _box_iou(
        generated.min(axis=0),
        generated.max(axis=0),
        reference.min(axis=0),
        reference.max(axis=0),
    )
    frame = _structural_frame(reference, reference_triangles)
    generated_local = generated @ frame
    reference_local = reference @ frame
    obb_iou = _box_iou(
        generated_local.min(axis=0),
        generated_local.max(axis=0),
        reference_local.min(axis=0),
        reference_local.max(axis=0),
    )
    return aabb_iou, obb_iou


def _reference_overlay(
    rendered_triangles: np.ndarray,
    fit_reference_points: np.ndarray,
    generated_points: np.ndarray,
    local_from_world: np.ndarray,
    fit_triangles: tuple[np.ndarray, np.ndarray],
) -> ReferenceOverlay:
    """Render selected surfaces using a Best-Fit transform from metric surfaces."""
    truncated = len(rendered_triangles) > OVERLAY_TRIANGLE_CAP
    if truncated:
        rng = np.random.default_rng(20260824)
        keep = rng.choice(
            len(rendered_triangles), size=OVERLAY_TRIANGLE_CAP, replace=False
        )
        rendered_triangles = rendered_triangles[np.sort(keep)]

    generated_local = _apply_matrix(local_from_world, generated_points)
    fit_reference_local = _apply_matrix(local_from_world, fit_reference_points)
    triangles_local = _apply_matrix(local_from_world, rendered_triangles)
    fit_reference_triangles, generated_triangles = fit_triangles
    aligned_matrix = _best_fit_matrix(
        fit_reference_local,
        generated_local,
        _apply_matrix(local_from_world, fit_reference_triangles),
        _apply_matrix(local_from_world, generated_triangles),
    )

    vertices = triangles_local.reshape(-1, 3)
    deviations_world = _nearest_distances(vertices, generated_local)
    deviations_aligned = _nearest_distances(
        _apply_matrix(aligned_matrix, vertices), generated_local
    )
    render_positions_m = None
    render_normals = None
    render_indices = None
    render_deviations_world_m = None
    render_deviations_aligned_m = None
    render_positions, inverse = np.unique(
        triangles_local.reshape(-1, 3),
        axis=0,
        return_inverse=True,
    )
    render_positions_m = np.round(render_positions, 4).ravel().tolist()
    render_indices = inverse.astype(np.int64).tolist()
    render_deviations_world_m = np.round(
        _nearest_distances(render_positions, generated_local),
        4,
    ).tolist()
    render_deviations_aligned_m = np.round(
        _nearest_distances(
            _apply_matrix(aligned_matrix, render_positions),
            generated_local,
        ),
        4,
    ).tolist()
    return ReferenceOverlay(
        positions_m=np.round(vertices, 4).ravel().tolist(),
        deviations_world_m=np.round(deviations_world, 4).tolist(),
        deviations_aligned_m=np.round(deviations_aligned, 4).tolist(),
        aligned_matrix=aligned_matrix.ravel().tolist(),
        triangle_count=len(triangles_local),
        truncated=truncated,
        max_deviation_m=float(deviations_aligned.max()),
        render_positions_m=render_positions_m,
        render_normals=render_normals,
        render_indices=render_indices,
        render_deviations_world_m=render_deviations_world_m,
        render_deviations_aligned_m=render_deviations_aligned_m,
    )


def compare_ifc_models(  # noqa: PLR0913
    generated: Path | str | bytes,
    reference: Path | str | bytes,
    *,
    ref_name_contains: str | None = "Überbau",
    ref_metric_global_ids: set[str] | None = None,
    ref_render_global_ids: set[str] | None = None,
    gen_exclude_name_regex: str | None = DEFAULT_GENERATED_EXCLUDE,
    n_samples: int = 20_000,
    tau_m: tuple[float, ...] = (0.05, 0.10),
    align: Literal["none", "pca"] = "none",
    include_overlay: bool = False,
) -> BenchmarkReport:
    """Compare generated and reference IFC surface geometry."""
    if align not in {"none", "pca"}:
        msg = f"Unsupported alignment mode: {align}"
        raise ValueError(msg)
    if not tau_m or any(threshold <= 0 for threshold in tau_m):
        msg = "All distance thresholds must be positive"
        raise ValueError(msg)

    metric_ids = {gid for gid in (ref_metric_global_ids or set()) if gid} or None
    render_ids = {gid for gid in (ref_render_global_ids or set()) if gid} or metric_ids
    generated_model = _sample_model(
        generated,
        name_contains=None,
        exclude_name_regex=gen_exclude_name_regex,
        n_samples=n_samples,
    )
    reference_model = _sample_model(
        reference,
        name_contains=None if metric_ids else ref_name_contains,
        exclude_name_regex=DEFAULT_GENERATED_EXCLUDE,
        n_samples=n_samples,
        include_global_ids=metric_ids,
    )
    gen_points = generated_model.points
    ref_points = reference_model.points
    _, _, gen_extents = _pca_frame(gen_points)
    _, _, ref_extents = _pca_frame(ref_points)
    aabb_iou, obb_iou = _iou_pair(gen_points, ref_points, reference_model.triangles)

    def summary(model: _SampledModel, extents: np.ndarray) -> ModelSummary:
        return ModelSummary(
            schema=model.schema,
            product_count=model.product_count,
            triangle_count=model.triangle_count,
            sample_count=len(model.points),
            names=model.names,
            extents_m=[float(value) for value in extents],
        )

    aligned = None
    if align == "pca":
        aligned_points = _apply_matrix(
            _best_fit_matrix(
                gen_points,
                ref_points,
                generated_model.triangles,
                reference_model.triangles,
            ),
            gen_points,
        )
        aligned_aabb_iou, aligned_obb_iou = _iou_pair(
            aligned_points, ref_points, reference_model.triangles
        )
        aligned = _distance_metrics(
            aligned_points, ref_points, tau_m, aligned_aabb_iou, aligned_obb_iou
        )

    overlay = None
    if include_overlay:
        rendered_triangles = (
            reference_model.triangles
            if render_ids == metric_ids
            else _triangles_for_selection(
                reference,
                name_contains=None,
                include_global_ids=render_ids,
            )
        )
        overlay = _reference_overlay(
            rendered_triangles,
            ref_points,
            gen_points,
            _local_from_world(generated_model.frame_product),
            (reference_model.triangles, generated_model.triangles),
        )

    return BenchmarkReport(
        generated=summary(generated_model, gen_extents),
        reference=summary(reference_model, ref_extents),
        world=_distance_metrics(gen_points, ref_points, tau_m, aabb_iou, obb_iou),
        aligned=aligned,
        placement=_placement_metrics(
            gen_points,
            ref_points,
            generated_model.triangles,
            reference_model.triangles,
        ),
        aabb_iou=aabb_iou,
        obb_iou=obb_iou,
        extent_delta_m=[
            float(generated_extent - reference_extent)
            for generated_extent, reference_extent in zip(
                gen_extents, ref_extents, strict=True
            )
        ],
        alignment=align,
        overlay=overlay,
    )


def _format_report(report: BenchmarkReport) -> str:
    threshold_lines = "\n".join(
        (
            f"  F@{metric.threshold_m:.2f}m: {metric.f_score:.3f} "
            f"(precision {metric.precision:.3f}, coverage {metric.coverage:.3f})"
        )
        for metric in report.world.thresholds
    )
    generated_line = (
        f"  Generated: {report.generated.product_count} products, "
        f"{report.generated.schema}"
    )
    reference_line = (
        f"  Reference: {report.reference.product_count} products, "
        f"{report.reference.schema}"
    )
    distance_tail_line = (
        f"  P95 / Hausdorff: {report.world.p95_m:.4f} / "
        f"{report.world.hausdorff_m:.4f} m"
    )
    placement_line = (
        f"  Placement offset: {report.placement.centroid_distance_m:.3f} m "
        f"(heading {report.placement.heading_delta_deg:.2f}°, "
        f"elevation {report.placement.elevation_delta_m:+.3f} m)"
    )
    lines = [
        "IFC geometry benchmark",
        generated_line,
        reference_line,
        placement_line,
        f"  Median Chamfer: {report.world.chamfer_median_m:.4f} m",
        f"  Mean Chamfer: {report.world.chamfer_mean_m:.4f} m",
        distance_tail_line,
        threshold_lines,
        f"  AABB / OBB IoU: {report.aabb_iou:.3f} / {report.obb_iou:.3f}",
        "  Extent delta (L/W/H): "
        + " / ".join(f"{value:+.3f} m" for value in report.extent_delta_m),
    ]
    if report.aligned:
        lines.append(
            f"  PCA-aligned median Chamfer: {report.aligned.chamfer_median_m:.4f} m"
        )
        lines.append(
            "  Best-Fit AABB / OBB IoU: "
            f"{report.aligned.aabb_iou:.3f} / {report.aligned.obb_iou:.3f}"
        )
    return "\n".join(lines)


def main() -> None:
    """Run the IFC geometry benchmark CLI."""
    parser = argparse.ArgumentParser(
        description="Compare generated IFC geometry with a reference IFC model."
    )
    parser.add_argument("generated", type=Path)
    parser.add_argument("reference", type=Path)
    parser.add_argument("--ref-name-contains", default="Überbau")
    parser.add_argument(
        "--ref-metric-global-id",
        action="append",
        default=[],
        help="Select a reference product for metrics and Best-Fit (repeatable).",
    )
    parser.add_argument(
        "--ref-render-global-id",
        action="append",
        default=[],
        help="Select a reference product for the overlay (repeatable).",
    )
    parser.add_argument("--gen-exclude-name-regex", default=DEFAULT_GENERATED_EXCLUDE)
    parser.add_argument("--samples", type=int, default=20_000)
    parser.add_argument("--tau-m", type=float, nargs="+", default=[0.05, 0.10])
    parser.add_argument("--align", choices=("none", "pca"), default="none")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    report = compare_ifc_models(
        args.generated,
        args.reference,
        ref_name_contains=args.ref_name_contains or None,
        ref_metric_global_ids=set(args.ref_metric_global_id) or None,
        ref_render_global_ids=set(args.ref_render_global_id) or None,
        gen_exclude_name_regex=args.gen_exclude_name_regex or None,
        n_samples=args.samples,
        tau_m=tuple(args.tau_m),
        align=args.align,
    )
    print(
        json.dumps(report.to_dict(), indent=2) if args.json else _format_report(report)
    )


if __name__ == "__main__":
    main()
