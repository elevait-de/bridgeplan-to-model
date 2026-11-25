"""Tests for detector-free CrossSectAI helpers."""

import importlib.util
from pathlib import Path

import numpy as np
import pytest

MANUAL_CROP_PATH = (
    Path(__file__).parents[1] / "vendor" / "crosssectai" / "tools" / "manual_crop.py"
)
SPEC = importlib.util.spec_from_file_location("manual_crop", MANUAL_CROP_PATH)
assert SPEC and SPEC.loader
manual_crop = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(manual_crop)


def test_inset_crop_box_prompts_the_crop_interior():
    """Keep the SAM box two percent of crop width from each edge."""
    image = np.zeros((100, 200, 3), dtype=np.uint8)

    np.testing.assert_array_equal(
        manual_crop.inset_crop_box(image),
        np.array([4, 2, 196, 98]),
    )


def test_inset_crop_box_rejects_a_crop_without_an_interior():
    """Do not generate an invalid inverted prompt box."""
    with pytest.raises(ValueError, match="too small"):
        manual_crop.inset_crop_box(np.zeros((2, 2, 3), dtype=np.uint8))


def test_touches_multiple_crop_edges_rejects_page_sized_masks():
    """Reject a background mask extending to several crop boundaries."""
    mask = np.zeros((6, 8), dtype=bool)
    mask[0, 1:7] = True
    mask[:, 0] = True

    assert manual_crop.touches_multiple_crop_edges(mask)


def test_touches_multiple_crop_edges_keeps_isolated_profiles():
    """Keep a mask that does not merge with the crop border."""
    mask = np.zeros((6, 8), dtype=bool)
    mask[2:4, 2:6] = True

    assert not manual_crop.touches_multiple_crop_edges(mask)


def test_touches_multiple_crop_edges_allows_minor_border_contact_on_tight_crops():
    """Do not reject a tight cross-section mask that grazes two borders."""
    mask = np.zeros((20, 40), dtype=bool)
    mask[2:18, 2:38] = True
    mask[0, 5:10] = True
    mask[6:10, 0] = True

    assert not manual_crop.touches_multiple_crop_edges(mask)


def test_select_best_sam_mask_ignores_tiny_high_scoring_ink_fragments():
    """Keep the cross-section body over a tiny hatch stroke with a higher score."""
    full_profile = np.zeros((20, 40), dtype=bool)
    full_profile[2:18, 2:38] = True
    hatch_sliver = np.zeros((20, 40), dtype=bool)
    hatch_sliver[10:12, 4:7] = True
    masks = np.stack([full_profile, hatch_sliver])
    scores = np.array([0.35, 0.72])

    assert manual_crop.select_best_sam_mask(masks, scores) == 0


def test_select_best_sam_mask_respects_prompt_points():
    """Prefer the candidate mask that satisfies foreground and background prompts."""
    left = np.zeros((20, 40), dtype=bool)
    left[2:18, 2:18] = True
    right = np.zeros((20, 40), dtype=bool)
    right[2:18, 22:38] = True
    masks = np.stack([left, right])
    scores = np.array([0.8, 0.6])
    point_coords = np.array([[30.0, 10.0], [10.0, 10.0]], dtype=np.float32)
    point_labels = np.array([1, 0], dtype=np.int32)

    assert (
        manual_crop.select_best_sam_mask(
            masks,
            scores,
            point_coords=point_coords,
            point_labels=point_labels,
        )
        == 1
    )


def test_select_best_template_uses_the_lowest_ciou_loss():
    """Select the template whose optimized parameters minimize the existing loss."""

    class Template:
        def __init__(self, loss: float) -> None:
            self.loss = loss

    class Extractor:
        def optimize(self, template, reference_polygon, **_kwargs):
            return [template.loss]

        def ciou_loss(self, parameters, template):
            assert parameters == [template.loss]
            return template.loss

        def objective_loss(self, parameters, template):
            return self.ciou_loss(parameters, template)

    templates = ((0, Template(0.4)), (1, Template(0.1)), (2, Template(0.2)))

    template_id, template, parameters = manual_crop.select_best_template(
        object(),
        Extractor(),
        templates,
        optimizer_options={"maxiter": 1, "initial_temp": 1.0},
    )

    assert template_id == 1
    assert template is templates[1][1]
    assert parameters == [0.1]


class _Box:
    def __init__(self, xyxy: list[float], confidence: float, class_id: int) -> None:
        self.xyxy = np.array([xyxy], dtype=np.float32)
        self.conf = np.array([confidence], dtype=np.float32)
        self.cls = np.array([class_id], dtype=np.int32)


class _Result:
    def __init__(self, boxes: list[_Box]) -> None:
        self.boxes = boxes
        self.names = {0: "Slab", 1: "T Girder"}


class _Detector:
    def __init__(self, boxes_by_confidence: dict[float, list[_Box]]) -> None:
        self.boxes_by_confidence = boxes_by_confidence
        self.confidences: list[float] = []

    def predict(self, source, conf, **_kwargs):
        self.confidences.append(float(conf))
        return [_Result(self.boxes_by_confidence.get(float(conf), []))]


DETECTOR_CONFIG = {
    "CrossSectionDetector": {
        "conf": 0.25,
        "fallback_conf": 0.05,
        "iou": 0.7,
        "imgsz": 1024,
        "device": "cpu",
    }
}


def test_propose_sam_box_uses_an_interior_yolo_box():
    """Keep the editable-box helper, separate from the detection prompt.

    Detection prompts SAM with ``inset_crop_box`` of the visible crop. This
    helper only proposes a tighter box the user can still edit.
    """
    image = np.zeros((100, 200, 3), dtype=np.uint8)
    interior = [40.0, 30.0, 150.0, 70.0]
    detector = _Detector({0.25: [_Box(interior, 0.8, 0)]})

    np.testing.assert_allclose(
        manual_crop.propose_sam_box(image, detector, DETECTOR_CONFIG),
        np.array(interior),
    )
    assert detector.confidences == [0.25]


def test_propose_sam_box_prefers_the_box_containing_foreground_points():
    """A lower-scoring box wins when it contains the foreground prompt."""
    image = np.zeros((100, 200, 3), dtype=np.uint8)
    left = [10.0, 10.0, 80.0, 90.0]
    right = [100.0, 10.0, 180.0, 90.0]
    detector = _Detector({0.25: [_Box(left, 0.9, 0), _Box(right, 0.4, 1)]})
    point_coords = np.array([[140.0, 50.0]], dtype=np.float32)
    point_labels = np.array([1], dtype=np.int32)

    chosen = manual_crop.select_cross_section_box(
        manual_crop.collect_cross_section_boxes(image, detector, DETECTOR_CONFIG),
        point_coords=point_coords,
        point_labels=point_labels,
    )

    assert chosen is not None
    assert chosen["class_name"] == "T Girder"
    np.testing.assert_allclose(chosen["xyxy"], right)


def test_propose_sam_box_retries_at_the_fallback_confidence():
    """Drop to the fallback threshold when the primary pass finds nothing."""
    image = np.zeros((100, 200, 3), dtype=np.uint8)
    interior = [40.0, 30.0, 150.0, 70.0]
    detector = _Detector({0.05: [_Box(interior, 0.1, 0)]})

    np.testing.assert_allclose(
        manual_crop.propose_sam_box(image, detector, DETECTOR_CONFIG),
        np.array(interior),
    )
    assert detector.confidences == [0.25, 0.05]


def test_propose_sam_box_insets_when_the_crop_is_already_tight():
    """Keep the inset prompt when YOLO only restates the full crop."""
    image = np.zeros((100, 200, 3), dtype=np.uint8)
    detector = _Detector({0.25: [_Box([1.0, 1.0, 199.0, 99.0], 0.8, 0)]})

    np.testing.assert_array_equal(
        manual_crop.propose_sam_box(image, detector, DETECTOR_CONFIG),
        manual_crop.inset_crop_box(image),
    )


def test_propose_sam_box_insets_when_yolo_finds_nothing():
    """Fall back to the crop inset when both confidence passes are empty."""
    image = np.zeros((100, 200, 3), dtype=np.uint8)
    detector = _Detector({})

    np.testing.assert_array_equal(
        manual_crop.propose_sam_box(image, detector, DETECTOR_CONFIG),
        manual_crop.inset_crop_box(image),
    )


def test_refine_sam_crop_box_tightens_vertical_margin_without_clipping_cantilevers():
    """Keep full horizontal strip span while removing header/pier vertical margins."""
    min_refined_top = 45.0
    max_refined_bottom = 175.0
    image = np.zeros((260, 2200, 3), dtype=np.uint8)
    detector = _Detector({0.25: [_Box([120.0, 55.0, 1850.0, 165.0], 0.6, 1)]})

    refined = manual_crop.refine_sam_crop_box(image, detector, DETECTOR_CONFIG)
    inset = manual_crop.inset_crop_box(image)

    assert refined[0] == pytest.approx(float(inset[0]))
    assert refined[2] == pytest.approx(float(inset[2]))
    assert refined[1] > min_refined_top
    assert refined[3] < max_refined_bottom


def test_select_best_sam_mask_rejects_full_inset_box_fill_artifact():
    """Reject a degenerate whole-box rectangle mask that sits just inside crop edges."""
    box = np.array([40.0, 5.0, 1960.0, 245.0], dtype=np.float32)
    inset_rect = np.zeros((250, 2000), dtype=bool)
    inset_rect[3:247, 35:1965] = True
    deck_mask = np.zeros((250, 2000), dtype=bool)
    deck_mask[65:155, 80:1920] = True
    masks = np.stack([inset_rect, deck_mask])
    scores = np.array([0.85, 0.78])

    assert manual_crop.select_best_sam_mask(masks, scores, box=box) == 1


def test_t_girder_template_initializes_full_reference_width():
    """Initialize TGirderTemplate across 100% of reference width, not 75%."""
    import sys

    vendor_dir = str(MANUAL_CROP_PATH.parents[1])
    if vendor_dir not in sys.path:
        sys.path.insert(0, vendor_dir)
    from shapely.geometry import box as shapely_box
    from templates.t_girder_template import TGirderTemplate

    ref = shapely_box(100.0, 70.0, 2100.0, 155.0)
    template = TGirderTemplate()
    params = template.estimate_initial_parameters_simple(ref)
    poly = template.make_polygon_from_params(params)

    assert poly.bounds[0] == pytest.approx(100.0)
    assert poly.bounds[2] == pytest.approx(2100.0)
