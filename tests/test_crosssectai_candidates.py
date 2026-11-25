"""Tests for labelled CrossSectAI geometry candidates."""

import json
import sys
from pathlib import Path

import cv2
import numpy as np
from shapely.geometry import Polygon

VENDOR_DIR = Path(__file__).parents[1] / "vendor" / "crosssectai"
TEMPLATE_MISMATCH_FIXTURE = (
    Path(__file__).parent / "fixtures" / "querschnitt-template-mismatch.json"
)
GROUND_TRUTH_VERTEX_COUNT = 8
MIN_CLOSED_RING_POINTS = 4
sys.path.insert(0, str(VENDOR_DIR))

from tools.detection_summary import build_detection_summary  # noqa: E402
from tools.line_extractor import LineExtractor  # noqa: E402
from tools.polygon_simplifier import PolygonSimplifier  # noqa: E402
from utils.general_utils import (  # noqa: E402
    polygon_to_geojson_feature,
    write_geojson_file,
)


def test_write_geojson_keeps_template_default_and_geometry_alternatives(
    tmp_path: Path,
) -> None:
    """Keep the IFC-ready collection while adding labelled alternative candidates."""
    template_feature = {"type": "Feature", "properties": {"candidate": "template"}}
    contour_feature = {"type": "Feature", "properties": {"candidate": "contour"}}
    smart_feature = {"type": "Feature", "properties": {"candidate": "template-aligned"}}
    raw_feature = {"type": "Feature", "properties": {"candidate": "raw"}}

    write_geojson_file(
        tmp_path,
        "cross-section",
        [template_feature],
        alternatives={
            "contour": [contour_feature],
            "template-aligned": [smart_feature],
            "raw": [raw_feature],
        },
        detection_summary={
            "recommended_candidate": "contour",
            "recommended_action": "accept-contour",
        },
    )

    result = json.loads((tmp_path / "cross-section.geojson").read_text())

    assert result["features"] == [template_feature]
    assert result["alternatives"]["contour"]["features"] == [contour_feature]
    assert result["alternatives"]["template-aligned"]["features"] == [smart_feature]
    assert result["alternatives"]["raw"]["features"] == [raw_feature]
    assert result["detection_summary"]["recommended_candidate"] == "contour"


def test_write_geojson_keeps_disconnected_contour_regions_as_separate_features(
    tmp_path: Path,
) -> None:
    """Multi-region detections must not be collapsed into a synthetic outer ring."""
    contour_features = [
        {
            "type": "Feature",
            "properties": {
                "candidate": "contour",
                "detection_mode": "multi-region",
                "region_index": 0,
            },
        },
        {
            "type": "Feature",
            "properties": {
                "candidate": "contour",
                "detection_mode": "multi-region",
                "region_index": 1,
            },
        },
    ]

    write_geojson_file(
        tmp_path,
        "multi-region",
        contour_features,
        alternatives={"contour": contour_features},
    )

    result = json.loads((tmp_path / "multi-region.geojson").read_text())

    assert result["features"] == contour_features
    assert result["alternatives"]["contour"]["features"] == contour_features


def test_repro_ground_truth_keeps_the_sparse_straight_top_edge(
    tmp_path: Path,
) -> None:
    """Anchor a clean eight-vertex T-slab contour with a straight top edge."""
    import yaml

    image = np.full((260, 620, 3), 255, dtype=np.uint8)
    outline = np.array(
        [
            [60, 50],
            [560, 50],
            [560, 90],
            [440, 90],
            [440, 210],
            [180, 210],
            [180, 90],
            [60, 90],
        ],
        dtype=np.int32,
    )
    cv2.polylines(image, [outline], isClosed=True, color=(0, 0, 0), thickness=4)
    # Add a thin dimension tick touching the top edge and a negative point above it
    cv2.line(image, (310, 30), (310, 50), (0, 0, 0), 2)

    config = yaml.safe_load((VENDOR_DIR / "default.yaml").read_text(encoding="utf-8"))
    extractor = LineExtractor()
    extraction = extractor.extract(
        image,
        point_coords=np.array([[310.0, 120.0], [310.0, 24.0]], dtype=np.float32),
        point_labels=np.array([1, 0], dtype=np.int32),
    )
    assert extraction.polygon is not None
    assert extraction.ink_mask is not None

    simplifier = PolygonSimplifier(factor_arclength=0.01)
    simplified, diagnostics = simplifier.simplify_polygon_for_editor(
        extraction.polygon,
        config["ContourSimplifier"],
    )
    assert simplified is not None
    centered, _ = simplifier.offset_polygon_to_ink_centerline(
        simplified,
        extraction.ink_mask,
        config["ContourCenterlineOffset"],
    )
    assert centered is not None
    orthogonal, _ = simplifier.prioritize_orthogonal_edges(
        centered,
        config["ContourOrthogonalizer"],
    )

    contour_feature = polygon_to_geojson_feature(
        orthogonal,
        template_type=-1,
        color="#2563eb",
        feature_index=1,
    )
    contour_feature["properties"]["fit_diagnostics"] = diagnostics
    write_geojson_file(
        tmp_path,
        "synthetic-slab",
        [contour_feature],
        alternatives={"contour": [contour_feature]},
    )

    result = json.loads((tmp_path / "synthetic-slab.geojson").read_text())
    contour = result["alternatives"]["contour"]["features"][0]
    ring = contour["geometry"]["coordinates"][0][:-1]

    assert len(ring) == GROUND_TRUTH_VERTEX_COUNT
    top_y = min(point[1] for point in ring)
    assert sum(point[1] == top_y for point in ring) == 2  # noqa: PLR2004
    assert contour["properties"]["fit_diagnostics"]["cap_satisfied"] is True


def test_credible_sam_detection_recommends_the_strict_template() -> None:
    """SAM defaults to the fitted template when that fit stays within the threshold."""
    summary = build_detection_summary(
        extraction_method="sam",
        line_extraction_reason=None,
        contour_diagnostics={"cap_satisfied": True, "local_alignment_safe": True},
        template_objective_loss=0.007,
        template_loss_threshold=0.04,
    )

    assert summary["recommended_candidate"] == "template"
    assert summary["recommended_action"] == "accept-template"
    assert summary["template_fit"] == "credible"


def test_template_mismatch_fixture_recommends_a_safe_contour() -> None:
    """Keep the supplied stepped section out of an unsuitable template export."""
    fixture = json.loads(TEMPLATE_MISMATCH_FIXTURE.read_text())
    expected = fixture["expected"]
    ring = expected["contour_ring"]

    summary = build_detection_summary(
        extraction_method=expected["extraction_method"],
        line_extraction_reason="The profile boundary is open or reaches the crop edge.",
        contour_diagnostics={"cap_satisfied": True, "local_alignment_safe": True},
        template_objective_loss=expected["objective_loss"],
        template_loss_threshold=expected["minimum_objective_loss"],
    )

    assert fixture["prompt_counts"] == {"foreground": 3, "background": 2}
    assert ring[0] == ring[-1]
    assert len(ring) >= MIN_CLOSED_RING_POINTS
    assert Polygon(ring).is_valid
    assert summary["recommended_candidate"] == expected["recommended_candidate"]
    assert summary["recommended_action"] == expected["recommended_action"]
    assert summary["template_fit"] == "mismatch"


def test_low_iou_template_recommends_safe_contour() -> None:
    """Flag mismatched templates on wide high-DPI crops when polygon overlap is low."""
    summary = build_detection_summary(
        extraction_method="sam",
        line_extraction_reason=None,
        contour_diagnostics={"cap_satisfied": True, "local_alignment_safe": True},
        template_objective_loss=0.008,
        template_loss_threshold=0.04,
        template_iou=0.62,
    )

    assert summary["template_fit"] == "mismatch"
    assert summary["recommended_candidate"] == "contour"
    assert summary["recommended_action"] == "accept-contour"
