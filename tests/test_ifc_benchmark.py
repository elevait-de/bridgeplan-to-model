"""Tests for geometry-based IFC benchmarking."""

import json
import math
from unittest.mock import MagicMock, patch

import numpy as np
import pytest
from fastapi.testclient import TestClient

from plan_labeler.app import create_app
from plan_labeler.ifc_benchmark import _pca_frame, compare_ifc_models
from plan_labeler.ifc_generator import generate_bridge_ifc

HTTP_OK = 200
MIN_TRANSLATION_DISTANCE_M = 8.0
RIGHT_ANGLE_DEG = 90.0
STRAIGHT_ANGLE_DEG = 180.0
MIN_ALIGNED_OBB_IOU = 0.5


def _bridge(*, origin_z: float = 0.0) -> bytes:
    return generate_bridge_ifc(
        point1=(0.0, 0.0),
        point2=(0.0, 100.0),
        px_per_meter=10.0,
        bridge_name="Überbau_Test",
        origin_z=origin_z,
        road_axis_angle_rad=0.0,
        profile_width_m=4.0,
        profile_height_m=1.0,
    )


@pytest.mark.parametrize("samples", [500])
def test_identical_models_score_as_identical(samples):
    """Deterministic sampling gives an exact baseline for identical IFC files."""
    model = _bridge()
    report = compare_ifc_models(
        model,
        model,
        ref_name_contains="Überbau",
        n_samples=samples,
    )

    assert report.generated.product_count == 1
    assert report.reference.product_count == 1
    assert report.world.chamfer_median_m == pytest.approx(0.0, abs=1e-9)
    assert report.world.thresholds[-1].f_score == pytest.approx(1.0)
    assert report.aabb_iou == pytest.approx(1.0)
    assert report.obb_iou == pytest.approx(1.0)


def test_pca_alignment_separates_placement_from_shape():
    """PCA alignment recovers equal geometry translated in world coordinates."""
    report = compare_ifc_models(
        _bridge(origin_z=10.0),
        _bridge(),
        ref_name_contains="Überbau",
        n_samples=500,
        align="pca",
    )

    assert report.world.chamfer_median_m > MIN_TRANSLATION_DISTANCE_M
    assert report.aligned is not None
    assert report.aligned.chamfer_median_m == pytest.approx(0.0, abs=1e-8)
    assert report.aabb_iou == pytest.approx(0.0, abs=1e-6)
    assert report.aligned.aabb_iou == pytest.approx(1.0, abs=1e-3)
    assert report.aligned.obb_iou == pytest.approx(1.0, abs=1e-3)


def test_placement_metrics_report_a_pure_translation():
    """A known vertical offset shows up as placement error, not shape error."""
    report = compare_ifc_models(
        _bridge(origin_z=10.0),
        _bridge(),
        ref_name_contains="Überbau",
        n_samples=500,
    )

    assert report.placement.centroid_distance_m == pytest.approx(10.0, abs=1e-6)
    assert report.placement.elevation_delta_m == pytest.approx(10.0, abs=1e-6)
    assert report.placement.centroid_offset_m[0] == pytest.approx(0.0, abs=1e-6)
    assert report.placement.centroid_offset_m[1] == pytest.approx(0.0, abs=1e-6)
    assert report.placement.heading_delta_deg == pytest.approx(0.0, abs=1e-6)


def test_overlay_is_expressed_in_the_deck_local_frame():
    """The overlay reuses the preview frame and carries a rigid aligning transform."""
    report = compare_ifc_models(
        _bridge(origin_z=10.0),
        _bridge(),
        ref_name_contains="Überbau",
        n_samples=500,
        include_overlay=True,
    )

    overlay = report.overlay
    assert overlay is not None
    assert not overlay.truncated
    assert len(overlay.positions_m) == overlay.triangle_count * 9
    assert len(overlay.deviations_world_m) == overlay.triangle_count * 3
    assert len(overlay.deviations_aligned_m) == overlay.triangle_count * 3

    matrix = np.asarray(overlay.aligned_matrix).reshape(4, 4)
    rotation = matrix[:3, :3]
    assert rotation @ rotation.T == pytest.approx(np.eye(3), abs=1e-9)
    assert np.linalg.det(rotation) == pytest.approx(1.0, abs=1e-9)

    # The reference sits 10 m below the deck origin, so the untransformed overlay is
    # offset while the aligned one collapses onto the deck.
    vertices = np.asarray(overlay.positions_m).reshape(-1, 3)
    assert vertices[:, 2].max() == pytest.approx(-10.0, abs=0.51)
    aligned = vertices @ rotation.T + matrix[:3, 3]
    assert abs(aligned[:, 2]).max() == pytest.approx(0.5, abs=1e-6)
    assert overlay.render_positions_m is not None
    assert overlay.render_normals is None
    assert overlay.render_indices is not None
    assert len(overlay.render_indices) == overlay.triangle_count * 3


def test_overlay_is_omitted_unless_requested():
    """The default report stays small for CLI and API callers that do not render."""
    report = compare_ifc_models(
        _bridge(),
        _bridge(),
        ref_name_contains="Überbau",
        n_samples=200,
    )

    assert report.overlay is None


def test_reference_filter_must_match_geometry():
    """An explicit reference selector fails clearly when it matches nothing."""
    model = _bridge()
    with pytest.raises(ValueError, match="No products with geometry"):
        compare_ifc_models(
            model,
            model,
            ref_name_contains="Nicht vorhanden",
            n_samples=100,
        )


def test_benchmark_endpoint_returns_report():
    """The multipart endpoint generates a model and returns benchmark JSON."""
    report = MagicMock()
    report.to_dict.return_value = {"aabb_iou": 0.5, "obb_iou": 0.6}
    request = {
        "point1": [0, 0],
        "point2": [0, 10],
        "px_per_meter": 1,
    }
    with (
        patch("plan_labeler.app._generate_ifc_bytes", return_value=b"generated"),
        patch(
            "plan_labeler.ifc_benchmark.compare_ifc_models",
            return_value=report,
        ) as compare,
    ):
        response = TestClient(create_app()).post(
            "/api/ifc/benchmark",
            files={"reference": ("bestand.ifc", b"reference", "application/x-step")},
            data={
                "generation_request": json.dumps(request),
                "samples": "100",
                "align": "pca",
                "ref_metric_global_ids": json.dumps(["gid-1"]),
                "ref_render_global_ids": json.dumps(["gid-1", "gid-2"]),
            },
        )

    assert response.status_code == HTTP_OK
    assert response.json()["obb_iou"] == pytest.approx(0.6)
    assert compare.call_args.args == (b"generated", b"reference")
    assert compare.call_args.kwargs["ref_name_contains"] == "Überbau"
    assert compare.call_args.kwargs["ref_metric_global_ids"] == {"gid-1"}
    assert compare.call_args.kwargs["ref_render_global_ids"] == {"gid-1", "gid-2"}


def test_list_ifc_products_and_metric_guid_selection():
    """Inventory GlobalIds select the subset used for metrics and Best-Fit."""
    from plan_labeler.ifc_benchmark import list_ifc_products

    model = _bridge()
    inventory = list_ifc_products(model)
    assert inventory.product_count >= 1
    assert all(product.global_id for product in inventory.products)
    deck = next(product for product in inventory.products if "Überbau" in product.name)

    report = compare_ifc_models(
        model,
        model,
        ref_metric_global_ids={deck.global_id},
        n_samples=200,
    )
    assert report.reference.product_count == 1
    assert deck.name in report.reference.names


def test_preview_guid_selection_is_independent_from_metrics():
    """Overlay geometry can differ while metrics and Best-Fit retain their subset."""
    from plan_labeler.ifc_benchmark import list_ifc_products

    model = _bridge()
    deck = next(
        product
        for product in list_ifc_products(model).products
        if "Überbau" in product.name
    )
    preview_triangle = np.asarray(
        [[[20.0, 0.0, 0.0], [21.0, 0.0, 0.0], [20.0, 1.0, 0.0]]]
    )
    with patch(
        "plan_labeler.ifc_benchmark._triangles_for_selection",
        return_value=preview_triangle,
    ) as preview_selection:
        report = compare_ifc_models(
            model,
            model,
            ref_metric_global_ids={deck.global_id},
            ref_render_global_ids={"preview-guid"},
            n_samples=200,
            include_overlay=True,
        )

    assert report.reference.product_count == 1
    assert report.overlay is not None
    assert report.overlay.triangle_count == 1
    assert preview_selection.call_args.kwargs["include_global_ids"] == {"preview-guid"}


def test_reference_overlay_preserves_indexed_faces():
    """The preview preserves the complete original indexed face set."""
    report = compare_ifc_models(
        _bridge(),
        _bridge(),
        ref_name_contains="Überbau",
        n_samples=200,
        include_overlay=True,
    )

    assert report.overlay is not None
    assert report.overlay.render_positions_m is not None
    assert report.overlay.render_indices is not None
    assert report.overlay.render_normals is None
    assert len(report.overlay.render_indices) == report.overlay.triangle_count * 3


def test_inventory_endpoint_lists_products():
    """The inventory endpoint returns schema and product summaries."""
    model = _bridge()
    response = TestClient(create_app()).post(
        "/api/ifc/inventory",
        files={"reference": ("bestand.ifc", model, "application/x-step")},
    )
    assert response.status_code == HTTP_OK
    body = response.json()
    assert body["product_count"] >= 1
    assert any("Überbau" in product["name"] for product in body["products"])
    assert all(
        set(product) == {"global_id", "name", "ifc_class"}
        for product in body["products"]
    )


def _angled_bridge(angle_deg: float, *, width: float) -> bytes:
    angle = math.radians(angle_deg)
    length_px = 200.0
    return generate_bridge_ifc(
        point1=(0.0, 0.0),
        point2=(length_px * math.cos(angle), -length_px * math.sin(angle)),
        px_per_meter=10.0,
        bridge_name="Überbau_Test",
        origin_z=0.0,
        road_axis_angle_rad=0.0,
        profile_width_m=width,
        profile_height_m=1.0,
    )


def _folded_yaw_deg(matrix: list[float]) -> float:
    applied = np.array(matrix, dtype=float).reshape(4, 4)[:3, :3].T
    yaw = (
        abs(math.degrees(math.atan2(float(applied[1, 0]), float(applied[0, 0]))))
        % STRAIGHT_ANGLE_DEG
    )
    return STRAIGHT_ANGLE_DEG - yaw if yaw > RIGHT_ANGLE_DEG else yaw


def test_best_fit_keeps_parallel_abutments_when_widths_differ():
    """Same axis and different widths must not invent a heading from PCA."""
    narrow = _angled_bridge(20.0, width=4.0)
    wide = _angled_bridge(20.0, width=8.0)
    report = compare_ifc_models(
        narrow,
        wide,
        ref_name_contains="Überbau",
        n_samples=400,
        align="pca",
        include_overlay=True,
    )

    assert report.placement.heading_delta_deg == pytest.approx(0.0, abs=0.5)
    assert report.overlay is not None
    assert _folded_yaw_deg(report.overlay.aligned_matrix) == pytest.approx(
        0.0, abs=0.75
    )
    assert report.aligned is not None
    assert report.aligned.obb_iou > MIN_ALIGNED_OBB_IOU


def test_heading_follows_a_real_axis_rotation():
    """A genuine axis rotation is still reported after the face-normal fix."""
    report = compare_ifc_models(
        _angled_bridge(20.0, width=4.0),
        _angled_bridge(35.0, width=4.0),
        ref_name_contains="Überbau",
        n_samples=400,
    )

    assert report.placement.heading_delta_deg == pytest.approx(15.0, abs=1.5)


def test_best_fit_keeps_parallel_abutments_when_lengths_differ():
    """A longer deck must not swap PCA axes into a large Best-Fit twist."""
    short = _angled_bridge(20.0, width=4.0)
    long = generate_bridge_ifc(
        point1=(0.0, 0.0),
        point2=(
            400.0 * math.cos(math.radians(20.0)),
            -400.0 * math.sin(math.radians(20.0)),
        ),
        px_per_meter=10.0,
        bridge_name="Überbau_Test",
        origin_z=0.0,
        road_axis_angle_rad=0.0,
        profile_width_m=4.0,
        profile_height_m=1.0,
    )
    report = compare_ifc_models(
        short,
        long,
        ref_name_contains="Überbau",
        n_samples=400,
        align="pca",
        include_overlay=True,
    )

    assert report.placement.heading_delta_deg == pytest.approx(0.0, abs=0.5)
    assert report.overlay is not None
    assert _folded_yaw_deg(report.overlay.aligned_matrix) == pytest.approx(
        0.0, abs=0.75
    )


def test_pca_frame_stays_right_handed_after_extent_sort():
    """Extent sorting must not turn the PCA basis into a reflection."""
    rng = np.random.default_rng(20261111)
    for _ in range(24):
        scales = rng.uniform(0.2, 12.0, size=3)
        points = rng.normal(size=(48, 3)) * scales
        _, frame, _extents = _pca_frame(points)
        assert np.linalg.det(frame) == pytest.approx(1.0, abs=1e-8)
