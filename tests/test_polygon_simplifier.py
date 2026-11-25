"""Regression tests for safe conversion of SAM masks to polygons."""

import importlib.util
from pathlib import Path

import cv2
import numpy as np
from shapely.geometry import Point, Polygon

POLYGON_SIMPLIFIER_PATH = (
    Path(__file__).parents[1]
    / "vendor"
    / "crosssectai"
    / "tools"
    / "polygon_simplifier.py"
)
SPEC = importlib.util.spec_from_file_location(
    "polygon_simplifier", POLYGON_SIMPLIFIER_PATH
)
assert SPEC and SPEC.loader
polygon_simplifier = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(polygon_simplifier)

SCAN_SCALE_CONFIG = {
    "factor_bbox_min_dim": 0.003,
    "min_epsilon_px": 0.5,
    "max_factor_bbox_min_dim": 0.025,
    "max_epsilon_px": 2.0,
    "dedupe_px": 0.25,
    "collinear_px": 0.5,
    "max_long_edge_hook_span_px": 24.0,
    "max_long_edge_hook_depth_px": 12.0,
    "max_shallow_feature_span_px": 24.0,
    "max_shallow_feature_depth_px": 12.0,
    "max_corner_chamfer_px": 24.0,
    "min_corner_edge_px": 30.0,
    "target_export_vertices": 16,
    "max_export_vertices": 64,
    "min_area_ratio": 0.985,
    "epsilon_growth": 1.35,
    "collapse_guard_raw_min": 500,
    "collapse_guard_max_verts": 6,
    "collapse_shrink": 0.5,
    "max_iterations": 24,
}


def _densify_ring(vertices: list[tuple[int, int]], segments: int = 150) -> Polygon:
    points: list[tuple[float, float]] = []
    for start, end in zip(vertices, vertices[1:] + vertices[:1], strict=True):
        for fraction in np.linspace(0, 1, segments, endpoint=False):
            points.append(
                (
                    start[0] + (end[0] - start[0]) * fraction,
                    start[1] + (end[1] - start[1]) * fraction,
                )
            )
    return Polygon(points)


def test_simplifier_rejects_a_contour_that_collapses_below_three_vertices():
    """Do not let a degenerate SAM contour surface as a Shapely traceback."""
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=10.0)
    triangle = Polygon([(0, 0), (100, 0), (0, 100)])

    assert simplifier._simplify_polygon(triangle) is None


def test_simplify_polygon_reduces_a_dense_ring_without_a_fixed_vertex_target():
    """Use perimeter-relative RDP instead of imposing a vertex count."""
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    angles = np.linspace(0, 2 * np.pi, 160, endpoint=False)
    dense_ring = Polygon(
        [(100 * np.cos(angle), 60 * np.sin(angle)) for angle in angles]
    )

    simplified = simplifier.simplify_polygon(dense_ring, factor_arclength=0.012)

    assert simplified is not None
    assert 3 < len(simplified.exterior.coords) - 1 < 20


def test_simplify_polygon_keeps_sparse_concave_corners():
    """Retain the meaningful notch in a sparse drawing contour."""
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    l_shape = Polygon([(0, 0), (100, 0), (100, 40), (40, 40), (40, 100), (0, 100)])

    simplified = simplifier.simplify_polygon(l_shape, factor_arclength=0.012)

    assert simplified is not None
    assert len(simplified.exterior.coords) - 1 == 6
    assert not simplified.covers(Point(80, 80))


def test_cleanup_keeps_a_shallow_but_structurally_large_taper():
    """Do not confuse a long taper with sub-pixel collinear scan jitter."""
    points = [(0, 0), (100, 0), (100, 50), (300, 150), (1_000, 150), (1_000, 0)]

    cleaned = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)._clean_ring(
        points,
        dedupe_distance=0.25,
        collinear_distance=0.5,
    )

    assert (300.0, 150.0) in cleaned


def test_scan_scale_simplifier_preserves_a_dense_concave_profile():
    """Do not flatten a 6925-class noisy outline into a quadrilateral."""
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    profile = _densify_ring(
        [(0, 0), (300, 0), (300, 80), (80, 80), (80, 220), (0, 220)]
    )

    simplified, diagnostics = simplifier.simplify_polygon_for_editor(
        profile,
        SCAN_SCALE_CONFIG,
    )

    assert simplified is not None
    assert diagnostics["raw_vertex_count"] > 500
    assert diagnostics["exported_vertex_count"] == 6
    assert not simplified.covers(Point(160, 150))


def test_scan_scale_simplifier_removes_a_narrow_shallow_boundary_detour():
    """Ignore a dimension-line crossing without flattening the surrounding profile."""
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    profile = Polygon(
        [
            (0, 0),
            (100, 0),
            (100, 50),
            (56, 50),
            (56, 43),
            (44, 43),
            (44, 50),
            (0, 50),
        ]
    )

    simplified, diagnostics = simplifier.simplify_polygon_for_editor(
        profile,
        SCAN_SCALE_CONFIG,
    )

    assert simplified is not None
    assert diagnostics["exported_vertex_count"] == 4


def test_scan_scale_simplifier_marks_a_clean_eight_vertex_outline_safe():
    """Keep a sparse structural outline eligible for local edge alignment."""
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    clean_profile = Polygon(
        [
            (0, 0),
            (240, 0),
            (240, 50),
            (180, 50),
            (180, 120),
            (60, 120),
            (60, 50),
            (0, 50),
        ]
    )

    simplified, diagnostics = simplifier.simplify_polygon_for_editor(
        clean_profile,
        SCAN_SCALE_CONFIG,
    )

    assert simplified is not None
    assert diagnostics["exported_vertex_count"] == 8
    assert diagnostics["local_alignment_safe"] is True
    assert diagnostics["local_alignment_reason"] == "ready"
    assert simplifier.is_safe_for_local_alignment(diagnostics) is True


def test_centerline_offset_expands_an_inner_stroke_boundary():
    """Move a free-space ring outward by the measured half-width of its ink stroke."""
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    ink = np.zeros((100, 140), dtype=np.uint8)
    cv2.rectangle(ink, (20, 20), (120, 80), 255, thickness=8)
    inner_ring = Polygon([(25, 25), (115, 25), (115, 75), (25, 75)])

    centered, diagnostics = simplifier.offset_polygon_to_ink_centerline(
        inner_ring,
        ink,
        {
            "enabled": True,
            "boundary_band_px": 10,
            "min_stroke_radius_px": 1.25,
            "max_stroke_radius_px": 12.0,
        },
    )

    assert centered is not None
    assert 3 <= diagnostics["centerline_offset_px"] <= 5
    assert centered.bounds[0] < inner_ring.bounds[0]
    assert centered.bounds[1] < inner_ring.bounds[1]


def test_centerline_offset_uses_the_local_width_of_a_thick_end_face():
    """Do not let thin edges pull a thick end face back toward its inner boundary."""
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    ink = np.zeros((170, 230), dtype=np.uint8)
    cv2.rectangle(ink, (20, 20), (190, 140), 255, thickness=8)
    cv2.line(ink, (190, 20), (190, 140), 255, thickness=20)
    inner_ring = Polygon([(25, 25), (180, 25), (180, 135), (25, 135)])

    centered, diagnostics = simplifier.offset_polygon_to_ink_centerline(
        inner_ring,
        ink,
        {
            "enabled": True,
            "boundary_band_px": 12,
            "min_stroke_radius_px": 1.25,
            "max_stroke_radius_px": 12.0,
            "edge_samples": 9,
            "min_edge_support": 3,
            "max_search_px": 24.0,
            "max_inner_gap_px": 2.0,
        },
    )

    assert centered is not None
    assert diagnostics["centerline_aligned_edges"] == 4
    assert np.isclose(centered.bounds[2], 190, atol=1)
    assert centered.bounds[2] - inner_ring.bounds[2] >= 9


def test_centerline_offset_keeps_a_sloped_structural_edge():
    """Local centering must translate a taper, not orthogonalize it."""
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    centerline_ring = np.array(
        [(30, 30), (160, 55), (145, 135), (45, 115)], dtype=np.int32
    )
    ink = np.zeros((180, 210), dtype=np.uint8)
    cv2.polylines(ink, [centerline_ring], isClosed=True, color=255, thickness=8)
    inner_ring = Polygon(centerline_ring).buffer(-5, join_style="mitre")

    centered, _diagnostics = simplifier.offset_polygon_to_ink_centerline(
        inner_ring,
        ink,
        {
            "enabled": True,
            "boundary_band_px": 12,
            "min_stroke_radius_px": 1.25,
            "max_stroke_radius_px": 12.0,
            "edge_samples": 9,
            "min_edge_support": 3,
            "max_search_px": 12.0,
            "max_inner_gap_px": 2.0,
        },
    )

    assert centered is not None
    coordinates = np.asarray(centered.exterior.coords[:-1])
    slopes = np.diff(
        np.vstack((coordinates, coordinates[0])),
        axis=0,
    )
    assert any(abs(vector[1] / vector[0]) > 0.1 for vector in slopes if vector[0] != 0)


def test_corner_chamfer_cleanup_intersects_structural_edges():
    """Turn a small scan chamfer into one crisp orthogonal engineering corner."""
    points = [(-100, 0), (0, 0), (10, 10), (10, 100), (-100, 100)]

    resolved = polygon_simplifier.PolygonSimplifier._resolve_short_chamfers(
        points,
        max_chamfer=24,
        min_structural_edge=30,
    )

    assert resolved[0] == (-100, 0)
    assert resolved[2:] == [(10, 100), (-100, 100)]
    assert np.allclose(resolved[1], (10.0, 0.0))


def test_short_hook_cleanup_removes_a_scan_bump_at_an_endpoint():
    """Remove a tiny scan bump without removing the structural corner."""
    points = [(0, 0), (100, 0), (102, 4), (100, 8), (100, 100), (0, 100)]

    cleaned = polygon_simplifier.PolygonSimplifier._remove_short_hooks(
        points,
        max_edge=24,
        max_deviation=6,
    )

    assert (102, 4) not in cleaned
    assert (100, 100) in cleaned


def test_long_edge_hook_cleanup_runs_before_rdp_without_removing_a_taper():
    """Remove a scan spur on a long edge but retain a substantial sloped transition."""
    hooked = [(0, 0), (200, 0), (212, 4), (204, 8), (200, 160), (0, 160)]
    cleaned = polygon_simplifier.PolygonSimplifier._remove_long_edge_scan_hooks(
        hooked,
        max_span=24,
        max_depth=12,
        min_structural_edge=30,
    )

    assert (212, 4) not in cleaned
    assert (204, 8) not in cleaned
    assert (200, 160) in cleaned

    taper = [(0, 0), (300, 0), (240, 90), (60, 90), (0, 160)]
    preserved = polygon_simplifier.PolygonSimplifier._remove_long_edge_scan_hooks(
        taper,
        max_span=24,
        max_depth=12,
        min_structural_edge=30,
    )

    assert preserved == taper


def test_orthogonalizer_straightens_near_axis_aligned_edges():
    """Prefer exact structural right angles without changing a genuinely sloped edge."""
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    polygon = Polygon([(0, 0), (100, 2), (98, 60), (0, 58)])

    corrected, diagnostics = simplifier.prioritize_orthogonal_edges(
        polygon,
        {"enabled": True, "angle_tolerance_degrees": 12.0},
    )

    coordinates = np.asarray(corrected.exterior.coords[:-1])
    assert diagnostics["orthogonalized_edges"] == 4
    assert np.isclose(coordinates[0][1], coordinates[1][1])
    assert np.isclose(coordinates[1][0], coordinates[2][0])


def test_orthogonalizer_keeps_a_clear_shallow_engineering_slope():
    """Do not flatten a real bevel merely because it is nearly horizontal."""
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    polygon = Polygon([(0, 0), (120, 15), (120, 60), (0, 60)])

    corrected, diagnostics = simplifier.prioritize_orthogonal_edges(
        polygon,
        {
            "enabled": True,
            "angle_tolerance_degrees": 3.0,
            "short_edge_max_px": 24.0,
            "short_edge_angle_tolerance_degrees": 25.0,
            "short_hook_deviation_px": 6.0,
        },
    )

    coordinates = np.asarray(corrected.exterior.coords[:-1])
    assert diagnostics["orthogonalized_edges"] == 3
    assert abs(coordinates[1][1] - coordinates[0][1]) > 10


def test_scan_scale_simplifier_keeps_a_concavity_when_the_vertex_cap_is_unreachable():
    """Return the last area-preserving outline instead of filling a structural notch."""
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    profile = _densify_ring(
        [(0, 0), (300, 0), (300, 80), (80, 80), (80, 220), (0, 220)]
    )
    strict_config = {
        **SCAN_SCALE_CONFIG,
        "max_export_vertices": 4,
        "max_factor_bbox_min_dim": 0.5,
    }

    simplified, diagnostics = simplifier.simplify_polygon_for_editor(
        profile,
        strict_config,
    )

    assert simplified is not None
    assert diagnostics["exported_vertex_count"] > strict_config["max_export_vertices"]
    assert diagnostics["cap_satisfied"] is False
    assert diagnostics["local_alignment_safe"] is False
    assert diagnostics["local_alignment_reason"] == "vertex-budget-exceeded"
    assert simplifier.is_safe_for_local_alignment(diagnostics) is False
    assert not simplified.covers(Point(160, 150))


def test_scan_scale_simplifier_caps_dense_round_profiles_without_a_target_count():
    """Use a vertex ceiling as a safety limit, not a desired complexity."""
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    angles = np.linspace(0, 2 * np.pi, 2_000, endpoint=False)
    dense_ring = Polygon(
        [
            (
                200 * np.cos(angle),
                120 * np.sin(angle) + 0.8 * np.sin(24 * angle),
            )
            for angle in angles
        ]
    )

    simplified, diagnostics = simplifier.simplify_polygon_for_editor(
        dense_ring,
        SCAN_SCALE_CONFIG,
    )

    assert simplified is not None
    assert (
        3
        < diagnostics["exported_vertex_count"]
        <= SCAN_SCALE_CONFIG["max_export_vertices"]
    )
    assert diagnostics["cap_satisfied"] is True
    assert diagnostics["epsilon_px"] > 0.5


def test_scan_scale_simplifier_preserves_a_sloped_engineering_edge():
    """Keep a tapered profile's slope instead of approximating it as a rectangle."""
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    tapered_profile = _densify_ring([(0, 0), (300, 0), (240, 90), (60, 90)])

    simplified, diagnostics = simplifier.simplify_polygon_for_editor(
        tapered_profile,
        SCAN_SCALE_CONFIG,
    )

    assert simplified is not None
    assert diagnostics["exported_vertex_count"] == 4
    assert simplified.covers(Point(150, 45))


def test_scan_scale_simplifier_reports_a_best_effort_cap_miss():
    """Keep meaningful high-frequency geometry instead of silently flattening it."""
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    angles = np.linspace(0, 2 * np.pi, 1_000, endpoint=False)
    oscillating_ring = Polygon(
        [
            (
                (100 + 12 * np.sin(48 * angle)) * np.cos(angle),
                (100 + 12 * np.sin(48 * angle)) * np.sin(angle),
            )
            for angle in angles
        ]
    )
    strict_config = {
        **SCAN_SCALE_CONFIG,
        "max_export_vertices": 4,
        "max_epsilon_px": 2.0,
        "max_factor_bbox_min_dim": 0.01,
    }

    simplified, diagnostics = simplifier.simplify_polygon_for_editor(
        oscillating_ring,
        strict_config,
    )

    assert simplified is not None
    assert diagnostics["exported_vertex_count"] > strict_config["max_export_vertices"]
    assert diagnostics["cap_satisfied"] is False
    assert diagnostics["local_alignment_safe"] is False


def test_validated_polygon_keeps_largest_component_from_self_touching_pinch():
    """Do not drop a large contour when buffer(0) splits off a tiny pinch spur."""
    min_expected_area = 19_000
    pinched = [
        (0, 0),
        (200, 0),
        (200, 100),
        (100, 100),
        (102, 102),
        (98, 102),
        (100, 100),
        (0, 100),
    ]

    validated = polygon_simplifier.PolygonSimplifier._validated_polygon(pinched)

    assert validated is not None
    assert validated.geom_type == "Polygon"
    assert validated.area >= min_expected_area


def test_simplify_mask_closes_drafting_split_and_preserves_slender_slab():
    """Keep a wide slender SAM mask intact instead of collapsing it with 1% RDP."""
    max_left_x = 35
    min_right_x = 1965
    min_height = 160
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    mask = np.zeros((220, 2000), dtype=bool)
    mask[20:190, 30:1970] = True
    # Simulate a thin vertical centerline splitting the mask in two
    mask[:, 1000:1003] = False

    simplified = simplifier.simplify(mask)

    assert simplified is not None
    min_x, min_y, max_x, max_y = simplified.bounds
    assert min_x <= max_left_x
    assert max_x >= min_right_x
    assert max_y - min_y >= min_height
    assert simplified.area >= 0.9 * (170 * 1940)


def test_scan_scale_simplifier_removes_triangular_elevation_marker_on_high_dpi_edge():
    """Remove a single-apex elevation marker notch on a wide soffit edge."""
    expected_vertices = 8
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    profile = Polygon(
        [
            (120, 75),
            (2120, 75),
            (2120, 90),
            (1825, 110),
            (1825, 154),
            (966, 154),
            (950, 142),
            (934, 154),
            (413, 154),
            (413, 110),
            (120, 90),
        ]
    )

    simplified, diagnostics = simplifier.simplify_polygon_for_editor(
        profile,
        SCAN_SCALE_CONFIG,
    )

    assert simplified is not None
    assert diagnostics["exported_vertex_count"] == expected_vertices


def test_scan_scale_simplifier_preserves_vertical_cantilever_tip_on_wide_scan():
    """Keep a 54px vertical tip face intact despite adjacent pixel-staircase jitter."""
    max_left_x = 405
    min_tip_bottom_y = 1170
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    # Build a 3340px-wide cantilevered profile with 1px staircase jitter along the
    # sloped soffit and vertical end face.
    mask = np.zeros((300, 3900), dtype=np.uint8)
    outline = np.array(
        [
            [403, 120],
            [670, 147],
            [3490, 145],
            [3744, 118],
            [3744, 172],
            [3494, 269],
            [3490, 290],
            [667, 290],
            [661, 264],
            [403, 174],
        ],
        dtype=np.int32,
    )
    cv2.fillPoly(mask, [outline], 1)
    # Add a 1-pixel scan nick at y=133..135 on the left vertical tip face
    mask[133:136, 402] = 1
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    raw_polygon = Polygon(contours[0].reshape(-1, 2))

    simplified, _diagnostics = simplifier.simplify_polygon_for_editor(
        raw_polygon,
        SCAN_SCALE_CONFIG,
    )

    assert simplified is not None
    coords = np.asarray(simplified.exterior.coords[:-1])
    tip_vertices = coords[(coords[:, 0] <= max_left_x) & (coords[:, 1] >= 170)]
    assert len(tip_vertices) >= 1
    assert float(tip_vertices[:, 1].max()) + 1000 >= min_tip_bottom_y


def test_removes_three_vertex_text_detour_and_preserves_short_vertical_tip_corner():
    """Bridge a '2%' text detour on a sloped soffit without slanting the 12px tip face."""
    expected_vertices = 8
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    # Cantilevered deck with a 3-vertex '2%' text detour on the right sloped soffit
    # and a 4px corner chamfer next to an 11px vertical tip face.
    profile = Polygon(
        [
            (170, 249),
            (170, 262),
            (278, 276),
            (278, 309),
            (800, 309),
            (800, 276),
            (843, 269.6),
            (867, 259.0),
            (878, 259.0),
            (881, 264.0),
            (909, 260.0),
            (909, 249.5),
            (905, 249.0),
        ]
    )

    simplified, _diag = simplifier.simplify_polygon_for_editor(
        profile,
        SCAN_SCALE_CONFIG,
    )
    assert simplified is not None
    ortho, _ortho_diag = simplifier.prioritize_orthogonal_edges(
        simplified,
        {
            "enabled": True,
            "angle_tolerance_degrees": 3.0,
            "short_edge_max_px": 24.0,
            "short_edge_angle_tolerance_degrees": 25.0,
            "short_hook_deviation_px": 6.0,
        },
    )

    coords = np.asarray(ortho.exterior.coords[:-1])
    assert len(coords) == expected_vertices
    right_tip = coords[coords[:, 0] > 900]
    assert len(right_tip) == 2  # noqa: PLR2004
    assert np.isclose(right_tip[0][0], right_tip[1][0], atol=0.5)


def test_orthogonalizer_preserves_short_sloped_curb_step_without_grazing_shootout():
    """Do not flatten an 8px vertical curb step into a horizontal grazing shoot-out."""
    max_step_x = 150.0
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    polygon = Polygon(
        [
            (30.0, 64.0),
            (30.0, 92.0),
            (158.0, 104.0),
            (158.0, 136.0),
            (682.0, 136.0),
            (682.0, 73.0),
            (412.0, 73.0),
            (142.4, 77.0),
            (123.5, 69.0),
        ]
    )

    corrected, _diag = simplifier.prioritize_orthogonal_edges(
        polygon,
        {
            "enabled": True,
            "angle_tolerance_degrees": 3.0,
            "short_edge_max_px": 24.0,
            "short_edge_angle_tolerance_degrees": 25.0,
            "short_hook_deviation_px": 6.0,
        },
    )

    assert corrected.is_valid
    coords = np.asarray(corrected.exterior.coords[:-1])
    step_pts = coords[
        (coords[:, 0] > 110) & (coords[:, 0] < max_step_x) & (coords[:, 1] < 85)
    ]
    assert len(step_pts) == 2  # noqa: PLR2004


def test_orthogonalizer_preserves_short_sloped_curb_step_without_grazing_shootout():
    """Do not flatten an 8px vertical curb step into a horizontal grazing shoot-out."""
    max_step_x = 150.0
    simplifier = polygon_simplifier.PolygonSimplifier(factor_arclength=0.01)
    polygon = Polygon(
        [
            (30.0, 64.0),
            (30.0, 92.0),
            (158.0, 104.0),
            (158.0, 136.0),
            (682.0, 136.0),
            (682.0, 73.0),
            (412.0, 73.0),
            (142.4, 77.0),
            (123.5, 69.0),
        ]
    )

    corrected, _diag = simplifier.prioritize_orthogonal_edges(
        polygon,
        {
            "enabled": True,
            "angle_tolerance_degrees": 3.0,
            "short_edge_max_px": 24.0,
            "short_edge_angle_tolerance_degrees": 25.0,
            "short_hook_deviation_px": 6.0,
        },
    )

    assert corrected.is_valid
    coords = np.asarray(corrected.exterior.coords[:-1])
    step_pts = coords[
        (coords[:, 0] > 110) & (coords[:, 0] < max_step_x) & (coords[:, 1] < 85)
    ]
    assert len(step_pts) == 2  # noqa: PLR2004
