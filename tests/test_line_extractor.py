"""Tests for prompt-seeded line-drawing extraction."""

import importlib.util
import sys
from pathlib import Path

import cv2
import numpy as np
from shapely.geometry import Point, Polygon

LINE_EXTRACTOR_PATH = (
    Path(__file__).parents[1] / "vendor" / "crosssectai" / "tools" / "line_extractor.py"
)
sys.path.insert(0, str(LINE_EXTRACTOR_PATH.parents[1]))
SPEC = importlib.util.spec_from_file_location("line_extractor", LINE_EXTRACTOR_PATH)
assert SPEC and SPEC.loader
line_extractor = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(line_extractor)


_MAX_COMPONENT_CACHE_ENTRIES = 2
_MIN_SURVIVING_PINCH_AREA = 3500


def _outlined_rectangle() -> np.ndarray:
    image = np.full((100, 160, 3), 255, dtype=np.uint8)
    cv2.rectangle(image, (20, 25), (140, 75), (0, 0, 0), 2)
    return image


def _outlined_l_shape() -> np.ndarray:
    image = np.full((120, 120, 3), 255, dtype=np.uint8)
    outline = np.array(
        [[20, 20], [90, 20], [90, 45], [45, 45], [45, 90], [20, 90]],
        dtype=np.int32,
    )
    cv2.polylines(image, [outline], isClosed=True, color=(0, 0, 0), thickness=2)
    return image


def _two_outlined_rectangles() -> np.ndarray:
    image = np.full((120, 220, 3), 255, dtype=np.uint8)
    cv2.rectangle(image, (20, 25), (85, 90), (0, 0, 0), 2)
    cv2.rectangle(image, (130, 25), (195, 90), (0, 0, 0), 2)
    return image


def test_extracts_enclosed_region_from_foreground_prompt():
    """Extract the closed region containing a foreground prompt."""
    extractor = line_extractor.LineExtractor()

    result = extractor.extract(
        _outlined_rectangle(),
        point_coords=np.array([[80, 50]], dtype=np.float32),
        point_labels=np.array([1], dtype=np.int32),
    )

    assert result.reason is None
    assert result.polygon is not None
    assert result.ink_mask is not None
    assert result.polygon.contains(Point(80, 50))


def test_reuses_pixel_only_preprocessing_for_different_prompts():
    """Prompt retries reuse masks/components while still selecting per prompt."""
    line_extractor.LineExtractor._ink_mask_cache.clear()
    line_extractor.LineExtractor._component_cache.clear()
    extractor = line_extractor.LineExtractor()
    image = _two_outlined_rectangles()

    first = extractor.extract(
        image,
        point_coords=np.array([[50, 50]], dtype=np.float32),
        point_labels=np.array([1], dtype=np.int32),
    )
    second = extractor.extract(
        image,
        point_coords=np.array([[165, 50]], dtype=np.float32),
        point_labels=np.array([1], dtype=np.int32),
    )

    assert first.polygon is not None and first.polygon.contains(Point(50, 50))
    assert second.polygon is not None and second.polygon.contains(Point(165, 50))
    assert len(line_extractor.LineExtractor._ink_mask_cache) == 1
    assert (
        1
        <= len(line_extractor.LineExtractor._component_cache)
        <= _MAX_COMPONENT_CACHE_ENTRIES
    )


def test_foreground_prompt_on_ink_selects_the_adjacent_enclosed_region():
    """Keep line extraction active when a foreground point lands on the outline."""
    extractor = line_extractor.LineExtractor()

    result = extractor.extract(
        _outlined_rectangle(),
        point_coords=np.array([[80, 25]], dtype=np.float32),
        point_labels=np.array([1], dtype=np.int32),
    )

    assert result.reason is None
    assert result.polygon is not None
    assert result.polygon.contains(Point(80, 50))


def test_ignores_an_unresolvable_foreground_prompt_when_another_seed_is_valid():
    """Do not force SAM fallback because one positive point landed on stray ink."""
    extractor = line_extractor.LineExtractor()
    image = _outlined_rectangle()
    cv2.line(image, (5, 5), (15, 5), (0, 0, 0), 2)

    result = extractor.extract(
        image,
        point_coords=np.array([[80, 50], [10, 5]], dtype=np.float32),
        point_labels=np.array([1, 1], dtype=np.int32),
    )

    assert result.reason is None
    assert result.polygon is not None
    assert result.polygon.contains(Point(80, 50))


def test_extracts_disconnected_foreground_regions_without_merging_them():
    """Keep separately prompted enclosed profiles as distinct regions."""
    extractor = line_extractor.LineExtractor()

    result = extractor.extract(
        _two_outlined_rectangles(),
        point_coords=np.array([[50, 55], [165, 55]], dtype=np.float32),
        point_labels=np.array([1, 1], dtype=np.int32),
    )

    assert result.reason is None
    assert result.polygon is None
    assert len(result.polygons) == len(result.component_ranks)
    assert result.polygons[0].contains(Point(50, 55))
    assert result.polygons[1].contains(Point(165, 55))
    assert result.component_provenance == ("direct", "direct")
    assert result.component_direct_seed_counts == (1, 1)
    assert result.component_ink_proxied_seed_counts == (0, 0)
    assert result.component_ranks == ("primary", "secondary")
    assert result.direct_seed_count == sum(result.component_direct_seed_counts)
    assert result.ink_proxied_seed_count == 0


def test_reconstructs_one_outline_for_nearby_drafting_split_regions():
    """Promote adjacent prompt-selected compartments to one fitted profile."""
    extractor = line_extractor.LineExtractor(component_join_kernel_size=11)
    mask = np.zeros((100, 220), dtype=np.uint8)
    mask[25:90, 20:85] = 1
    mask[25:90, 90:155] = 1

    outline = extractor.reconstruct_shared_outline(mask)

    assert outline is not None
    assert outline.contains(Point(50, 55))
    assert outline.contains(Point(120, 55))


def test_does_not_reconstruct_an_outline_across_a_genuine_gap():
    """Keep distant selected profiles in explicit multi-region review."""
    extractor = line_extractor.LineExtractor(component_join_kernel_size=11)
    mask = np.zeros((100, 220), dtype=np.uint8)
    mask[25:90, 20:85] = 1
    mask[25:90, 130:195] = 1

    assert extractor.reconstruct_shared_outline(mask) is None


def test_ranks_direct_regions_before_ink_proxied_regions():
    """Emit the direct prompt selection as the stable primary region."""
    extractor = line_extractor.LineExtractor()

    result = extractor.extract(
        _two_outlined_rectangles(),
        point_coords=np.array([[20, 25], [165, 55]], dtype=np.float32),
        point_labels=np.array([1, 1], dtype=np.int32),
    )

    assert result.reason is None
    assert len(result.polygons) == len(result.component_ranks)
    assert result.polygons[0].contains(Point(165, 55))
    assert result.polygons[1].contains(Point(50, 55))
    assert result.component_provenance == ("direct", "ink-proxied")
    assert result.component_direct_seed_counts == (1, 0)
    assert result.component_ink_proxied_seed_counts == (0, 1)
    assert result.component_ranks == ("primary", "secondary")


def test_filters_only_tiny_singly_prompted_ink_proxy_artifacts():
    """Drop a weak ink proxy without removing the directly prompted profile."""
    extractor = line_extractor.LineExtractor()
    image = _outlined_rectangle()
    cv2.rectangle(image, (10, 85), (17, 92), (0, 0, 0), 2)

    result = extractor.extract(
        image,
        point_coords=np.array([[80, 50], [13, 85]], dtype=np.float32),
        point_labels=np.array([1, 1], dtype=np.int32),
    )

    assert result.reason is None
    assert result.polygon is not None
    assert result.polygon.contains(Point(80, 50))
    assert result.component_provenance == ("direct",)
    assert result.component_direct_seed_counts == (1,)
    assert result.component_ink_proxied_seed_counts == (0,)


def test_rejects_prompt_region_that_leaks_to_crop_edge():
    """Reject a selected component connected to the crop exterior."""
    extractor = line_extractor.LineExtractor()

    result = extractor.extract(
        np.full((100, 160, 3), 255, dtype=np.uint8),
        point_coords=np.array([[80, 50]], dtype=np.float32),
        point_labels=np.array([1], dtype=np.int32),
    )

    assert result.polygon is None
    assert "crop edge" in result.reason


def test_rejects_component_containing_a_background_prompt():
    """Reject an enclosed region that contains a background prompt."""
    extractor = line_extractor.LineExtractor()

    result = extractor.extract(
        _outlined_rectangle(),
        point_coords=np.array([[80, 50], [90, 50]], dtype=np.float32),
        point_labels=np.array([1, 0], dtype=np.int32),
    )

    assert result.polygon is None
    assert "background point" in result.reason


def test_background_prompt_on_ink_excludes_the_adjacent_free_space():
    """Allow a negative point placed on a scan stroke without invoking a fallback."""
    extractor = line_extractor.LineExtractor()

    result = extractor.extract(
        _outlined_rectangle(),
        point_coords=np.array([[80, 50], [80, 25]], dtype=np.float32),
        point_labels=np.array([1, 0], dtype=np.int32),
    )

    assert result.reason is None
    assert result.polygon is not None
    assert result.polygon.contains(Point(80, 50))
    assert not result.polygon.covers(Point(80, 24))


def test_background_prompt_prevents_convex_hull_from_filling_a_concavity():
    """Keep a negative prompt outside the non-convex traced contour."""
    extractor = line_extractor.LineExtractor()
    background_point = Point(70, 70)

    result = extractor.extract(
        _outlined_l_shape(),
        point_coords=np.array([[30, 30], [70, 70]], dtype=np.float32),
        point_labels=np.array([1, 0], dtype=np.int32),
    )

    assert result.reason is None
    assert result.polygon is not None
    assert result.polygon.contains(Point(30, 30))
    assert not result.polygon.covers(background_point)


def test_background_prompts_prefer_the_tightest_valid_ink_candidate(monkeypatch):
    """Prefer the tightest valid threshold result when negatives are present."""
    extractor = line_extractor.LineExtractor()
    smaller = line_extractor.LineExtractionResult(
        Polygon([(20, 20), (40, 20), (40, 40), (20, 40)])
    )
    larger = line_extractor.LineExtractionResult(
        Polygon([(10, 10), (50, 10), (50, 50), (10, 50)])
    )
    first_mask = np.zeros((2, 2), dtype=np.uint8)
    second_mask = np.ones((2, 2), dtype=np.uint8)

    def ink_masks(_image: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        return first_mask, second_mask

    def select_components(ink: np.ndarray, *_args: object):
        return smaller if ink is first_mask else larger

    monkeypatch.setattr(extractor, "_ink_masks", ink_masks)
    monkeypatch.setattr(extractor, "_select_components", select_components)

    result = extractor.extract(
        _outlined_rectangle(),
        point_coords=np.array([[30, 30], [70, 70]], dtype=np.float32),
        point_labels=np.array([1, 0], dtype=np.int32),
    )

    assert result is smaller


def _hatched_cantilevered_deck_with_layers() -> np.ndarray:
    """Create a cantilevered T-slab with 45-deg hatching, dim lines, and layers."""
    image = np.full((240, 900, 3), 255, dtype=np.uint8)
    deck_outline = np.array(
        [
            [60, 70],
            [450, 64],
            [840, 70],
            [840, 86],
            [700, 102],
            [700, 145],
            [200, 145],
            [200, 102],
            [60, 86],
        ],
        dtype=np.int32,
    )
    deck_mask = np.zeros((240, 900), dtype=np.uint8)
    cv2.fillPoly(deck_mask, [deck_outline], 255)

    # Solid and dashed 45-degree thin hatch lines across the entire concrete interior
    hatch_canvas = np.full_like(image, 255)
    for idx, offset in enumerate(range(-240, 960, 26)):
        pt1 = (offset, 220)
        pt2 = (offset + 220, 0)
        if idx % 2 == 0:
            cv2.line(hatch_canvas, pt1, pt2, (90, 90, 90), 1)
        else:
            for step in range(0, 220, 16):
                cv2.line(
                    hatch_canvas,
                    (offset + step, 220 - step),
                    (offset + step + 9, 220 - step - 9),
                    (90, 90, 90),
                    1,
                )
    # Internal vertical dimension lines + floating dimension text block
    cv2.line(hatch_canvas, (310, 50), (310, 160), (40, 40, 40), 1)
    cv2.line(hatch_canvas, (590, 50), (590, 160), (40, 40, 40), 1)
    cv2.rectangle(hatch_canvas, (435, 98), (468, 114), (40, 40, 40), -1)
    image[deck_mask > 0] = hatch_canvas[deck_mask > 0]

    # Stacked wearing course above deck and horizontal pier elevation strips below deck
    cv2.polylines(
        image,
        [
            np.array(
                [[140, 70], [140, 58], [450, 52], [760, 58], [760, 70]], dtype=np.int32
            )
        ],
        isClosed=False,
        color=(60, 60, 60),
        thickness=1,
    )
    cv2.rectangle(image, (200, 145), (700, 215), (20, 20, 20), 2)
    for pier_y in range(157, 215, 12):
        cv2.line(image, (200, pier_y), (700, pier_y), (60, 60, 60), 1)

    # Thick structural section outline (Schnittkante) of the concrete deck
    cv2.polylines(image, [deck_outline], isClosed=True, color=(0, 0, 0), thickness=4)
    return image


def test_grows_across_concrete_hatching_from_single_seed_without_layer_leak():
    """Extract a hatched cantilevered deck from one seed without layer bleed."""
    extractor = line_extractor.LineExtractor()
    image = _hatched_cantilevered_deck_with_layers()

    result = extractor.extract(
        image,
        point_coords=np.array([[450, 120]], dtype=np.float32),
        point_labels=np.array([1], dtype=np.int32),
    )

    assert result.reason is None
    assert result.polygon is not None
    assert result.polygons == ()
    assert result.polygon.contains(Point(110, 78))
    assert result.polygon.contains(Point(450, 120))
    assert result.polygon.contains(Point(790, 78))
    # Preserves concave underside and excludes wearing course above & pier below
    assert not result.polygon.covers(Point(120, 125))
    assert not result.polygon.covers(Point(450, 60))
    assert not result.polygon.covers(Point(450, 175))


def test_preserves_concave_outline_without_requiring_background_prompts():
    """Single-region extraction keeps concavities instead of forcing a convex hull."""
    extractor = line_extractor.LineExtractor()

    result = extractor.extract(
        _outlined_l_shape(),
        point_coords=np.array([[30, 30]], dtype=np.float32),
        point_labels=np.array([1], dtype=np.int32),
    )

    assert result.reason is None
    assert result.polygon is not None
    assert result.polygon.contains(Point(30, 30))
    assert not result.polygon.covers(Point(70, 70))


def test_isolates_leaking_seed_when_another_foreground_seed_is_enclosed():
    """Keep enclosed regions when one of multiple foreground seeds lands outside."""
    extractor = line_extractor.LineExtractor()

    result = extractor.extract(
        _outlined_rectangle(),
        point_coords=np.array([[80, 50], [5, 5]], dtype=np.float32),
        point_labels=np.array([1, 1], dtype=np.int32),
    )

    assert result.reason is None
    assert result.polygon is not None
    assert result.polygon.contains(Point(80, 50))


def test_component_polygon_survives_self_touching_pinch():
    """Keep the main region when a pinch splits buffer(0) into a MultiPolygon."""
    mask = np.zeros((80, 120), dtype=np.uint8)
    mask[15:65, 15:105] = 1
    mask[39:41, 58:62] = 0
    mask[40, 60] = 1

    polygon = line_extractor.LineExtractor._component_polygon(mask)

    assert polygon is not None
    assert polygon.geom_type == "Polygon"
    assert polygon.area > _MIN_SURVIVING_PINCH_AREA


def test_does_not_bleed_into_adjacent_opposite_hatched_curb():
    """Stop growing when an adjacent curb compartment has -45 deg hatching."""
    image = np.full((150, 420, 3), 255, dtype=np.uint8)
    # Main concrete slab [40..320, 50..110] with +45 deg hatching (dx>0, dy<0)
    slab_mask = np.zeros((150, 420), dtype=np.uint8)
    slab_mask[50:110, 40:320] = 255
    hatch_pos = np.full_like(image, 255)
    for offset in range(-150, 420, 14):
        cv2.line(hatch_pos, (offset, 140), (offset + 140, 0), (160, 160, 160), 1)
    image[slab_mask > 0] = hatch_pos[slab_mask > 0]

    # Adjacent right curb [320..375, 42..72] with -45 deg hatching (dx>0, dy>0)
    curb_mask = np.zeros((150, 420), dtype=np.uint8)
    curb_mask[42:72, 320:375] = 255
    hatch_neg = np.full_like(image, 255)
    for offset in range(180, 420, 10):
        cv2.line(hatch_neg, (offset, 0), (offset + 140, 140), (150, 150, 150), 1)
    image[curb_mask > 0] = hatch_neg[curb_mask > 0]

    # Thin 1-px sub-pixel-style dark outlines (gray=40, thickness=1)
    cv2.rectangle(image, (40, 50), (320, 110), (40, 40, 40), 1)
    cv2.rectangle(image, (320, 42), (375, 72), (40, 40, 40), 1)
    # Internal vertical dimension line across slab
    cv2.line(image, (180, 40), (180, 120), (50, 50, 50), 1)

    extractor = line_extractor.LineExtractor()
    result = extractor.extract(
        image,
        point_coords=np.array([[100, 80]], dtype=np.float32),
        point_labels=np.array([1], dtype=np.int32),
    )

    assert result.reason is None
    assert result.polygon is not None
    assert result.polygon.contains(Point(100, 80))
    assert result.polygon.contains(Point(260, 80))
    assert not result.polygon.covers(Point(348, 56))


def test_ink_seed_inside_already_selected_cell_does_not_jump_into_adjacent_layer():
    """Keep ink-placed seeds inside the seeded slab instead of hopping walls."""
    image = np.full((140, 260, 3), 255, dtype=np.uint8)
    # Main slab [30..230, 50..100] and adjacent top wearing course [30..230, 40..50]
    cv2.rectangle(image, (30, 50), (230, 100), (0, 0, 0), 2)
    cv2.rectangle(image, (30, 40), (230, 50), (0, 0, 0), 2)
    # Internal vertical tick inside slab at (140, 53..58) just 3px below top wall
    cv2.line(image, (140, 53), (140, 58), (0, 0, 0), 2)

    extractor = line_extractor.LineExtractor()
    result = extractor.extract(
        image,
        point_coords=np.array(
            [[80, 75], [140, 54], [180, 45]],
            dtype=np.float32,
        ),
        point_labels=np.array([1, 1, 0], dtype=np.int32),
    )

    assert result.reason is None
    assert result.polygon is not None
    assert result.polygon.contains(Point(80, 75))
    assert not result.polygon.covers(Point(180, 45))


def test_seed_inside_closed_digit_loop_promotes_to_enclosing_region():
    """Promote a single click inside a tiny '0' digit counter to the parent cell."""
    image = _outlined_rectangle()
    # Small '0'-like 7x9 glyph box inside the [20..140, 25..75] rectangle
    cv2.rectangle(image, (76, 46), (83, 54), (0, 0, 0), 2)

    extractor = line_extractor.LineExtractor()
    result = extractor.extract(
        image,
        point_coords=np.array([[79, 50]], dtype=np.float32),
        point_labels=np.array([1], dtype=np.int32),
    )

    assert result.reason is None
    assert result.polygon is not None
    assert result.polygon.contains(Point(40, 50))
    assert result.polygon.contains(Point(120, 50))


def test_rescues_prompted_faint_curb_compartment_across_thresholds():
    """Include a prompted Kappe compartment whose thin top edge is faint gray."""
    image = np.full((150, 420, 3), 255, dtype=np.uint8)
    # Main +45 deg hatched slab [80..360, 65..115] with dark outline
    slab_mask = np.zeros((150, 420), dtype=np.uint8)
    slab_mask[65:115, 80:360] = 255
    hatch_pos = np.full_like(image, 255)
    for offset in range(-150, 420, 14):
        cv2.line(hatch_pos, (offset, 140), (offset + 140, 0), (160, 160, 160), 1)
    image[slab_mask > 0] = hatch_pos[slab_mask > 0]
    cv2.rectangle(image, (80, 65), (360, 115), (20, 20, 20), 2)

    # Adjacent top-left Kappe [30..130, 54..90] whose top line has a faint gray segment
    # (gray=225, sealed in C=24/C=8 but open in C=48)
    cv2.line(image, (30, 54), (30, 90), (20, 20, 20), 2)
    cv2.line(image, (30, 90), (80, 90), (20, 20, 20), 2)
    cv2.line(image, (130, 54), (130, 65), (20, 20, 20), 2)
    cv2.line(image, (30, 54), (130, 54), (200, 200, 200), 1)

    extractor = line_extractor.LineExtractor()
    result = extractor.extract(
        image,
        point_coords=np.array([[42, 72], [220, 90]], dtype=np.float32),
        point_labels=np.array([1, 1], dtype=np.int32),
    )
    shared = (
        extractor.reconstruct_shared_outline(
            result.contour_mask, ink_mask=result.ink_mask
        )
        if result.polygons
        else result.polygon
    )

    assert shared is not None
    assert shared.contains(Point(42, 72))
    assert shared.contains(Point(220, 90))
