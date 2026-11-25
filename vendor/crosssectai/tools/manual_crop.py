"""Helpers for segmenting one manually selected cross-section crop."""

from collections.abc import Mapping, Sequence
from typing import TypedDict

import numpy as np
from shapely import Polygon

_MIN_BORDER_EDGES = 2
_CROP_TOO_SMALL_ERROR = "Crop is too small for an inset segmentation prompt."
_MASK_DIMENSIONS_ERROR = "Mask must be a two-dimensional binary image."
_INSET_FRACTION = 0.02
_DEFAULT_CONFIDENCE = 0.25
_DEFAULT_FALLBACK_CONFIDENCE = 0.05
_DEFAULT_IOU = 0.7
_DEFAULT_IMAGE_SIZE = 1024
_DEFAULT_DEVICE = "cpu"


class CrossSectionBox(TypedDict):
    """One YOLO cross-section box in crop-local pixels."""

    xyxy: list[float]
    confidence: float
    class_id: int
    class_name: str


def inset_crop_box(
    image: np.ndarray, inset_fraction: float = _INSET_FRACTION
) -> np.ndarray:
    """Return an inset XYXY box that prompts SAM to segment the crop content."""
    height, width = image.shape[:2]
    inset_x = max(1, round(width * inset_fraction))
    inset_y = max(1, round(height * inset_fraction))
    if width <= 2 * inset_x or height <= 2 * inset_y:
        raise ValueError(_CROP_TOO_SMALL_ERROR)
    return np.array([inset_x, inset_y, width - inset_x, height - inset_y])


def _detector_settings(config: Mapping[str, object]) -> Mapping[str, object]:
    section = config.get("CrossSectionDetector", {})
    if not isinstance(section, Mapping):
        return {}
    return section


def _as_sequence(value: object) -> list[object]:
    current = value.detach().cpu() if hasattr(value, "detach") else value
    if hasattr(current, "tolist"):
        current = current.tolist()
    if isinstance(current, (str, bytes)) or not isinstance(current, Sequence):
        msg = "YOLO box values must be a sequence."
        raise TypeError(msg)
    return list(current)


def _float_row(value: object) -> list[float]:
    row = _as_sequence(value)
    if row and isinstance(row[0], (list, tuple)):
        row = list(row[0])
    return [float(item) for item in row]


def _predict_boxes(
    image: np.ndarray,
    detector: object,
    settings: Mapping[str, object],
    confidence: float,
) -> list[CrossSectionBox]:
    predict = getattr(detector, "predict", None)
    if predict is None:
        msg = "Cross-section detector must provide predict()."
        raise TypeError(msg)
    prediction = predict(
        source=image,
        conf=confidence,
        iou=float(settings.get("iou", _DEFAULT_IOU)),
        imgsz=int(settings.get("imgsz", _DEFAULT_IMAGE_SIZE)),
        device=str(settings.get("device", _DEFAULT_DEVICE)),
        verbose=False,
    )
    if not prediction:
        return []
    result = prediction[0]
    detected = getattr(result, "boxes", None)
    if detected is None or len(detected) == 0:
        return []
    names = getattr(result, "names", {}) or {}
    boxes: list[CrossSectionBox] = []
    for box in detected:
        class_id = int(_float_row(box.cls)[0])
        boxes.append(
            {
                "xyxy": _float_row(box.xyxy),
                "confidence": float(_float_row(box.conf)[0]),
                "class_id": class_id,
                "class_name": str(names.get(class_id, class_id)),
            }
        )
    return boxes


def collect_cross_section_boxes(
    image: np.ndarray,
    detector: object,
    config: Mapping[str, object],
) -> list[CrossSectionBox]:
    """Detect cross-section boxes, retrying once at the fallback confidence."""
    settings = _detector_settings(config)
    primary = float(settings.get("conf", _DEFAULT_CONFIDENCE))
    fallback = float(settings.get("fallback_conf", _DEFAULT_FALLBACK_CONFIDENCE))
    confidences = [primary] if fallback == primary else [primary, fallback]
    for confidence in confidences:
        boxes = _predict_boxes(image, detector, settings, confidence)
        if boxes:
            return boxes
    return []


def _foreground_points(
    point_coords: np.ndarray | None,
    point_labels: np.ndarray | None,
) -> list[tuple[float, float]]:
    if (
        point_coords is None
        or point_labels is None
        or len(point_coords) != len(point_labels)
    ):
        return []
    return [
        (float(x), float(y))
        for (x, y), label in zip(point_coords, point_labels, strict=True)
        if int(label) == 1
    ]


def _points_inside(box: CrossSectionBox, points: Sequence[tuple[float, float]]) -> int:
    x1, y1, x2, y2 = box["xyxy"]
    return sum(x1 <= x <= x2 and y1 <= y <= y2 for x, y in points)


def select_cross_section_box(
    boxes: Sequence[CrossSectionBox],
    *,
    point_coords: np.ndarray | None = None,
    point_labels: np.ndarray | None = None,
) -> CrossSectionBox | None:
    """Prefer the box containing the most foreground points, else the top score."""
    if not boxes:
        return None
    foreground = _foreground_points(point_coords, point_labels)
    return max(
        boxes,
        key=lambda box: (_points_inside(box, foreground), float(box["confidence"])),
    )


def _crop_already_frames_detection(image: np.ndarray, box: CrossSectionBox) -> bool:
    """Return whether the crop is already as tight as the SAM inset box."""
    height, width = image.shape[:2]
    inset_x = max(1, round(width * _INSET_FRACTION))
    inset_y = max(1, round(height * _INSET_FRACTION))
    x1, y1, x2, y2 = box["xyxy"]
    return (
        x1 <= inset_x
        and y1 <= inset_y
        and x2 >= width - inset_x
        and y2 >= height - inset_y
    )


def propose_sam_box(
    image: np.ndarray,
    detector: object,
    config: Mapping[str, object],
    point_coords: np.ndarray | None = None,
    point_labels: np.ndarray | None = None,
) -> np.ndarray:
    """Return an XYXY SAM prompt, using YOLO when it finds a tighter girder box."""
    boxes = collect_cross_section_boxes(image, detector, config)
    chosen = select_cross_section_box(
        boxes,
        point_coords=point_coords,
        point_labels=point_labels,
    )
    if chosen is None or _crop_already_frames_detection(image, chosen):
        return inset_crop_box(image)
    return np.asarray(chosen["xyxy"], dtype=np.float32)


def refine_sam_crop_box(
    image: np.ndarray,
    detector: object | None,
    config: Mapping[str, object],
    point_coords: np.ndarray | None = None,
    point_labels: np.ndarray | None = None,
) -> np.ndarray:
    """Tighten loose vertical/page margins with YOLO without clipping cantilevers."""
    inset = inset_crop_box(image).astype(np.float32)
    if detector is None:
        return inset
    boxes = collect_cross_section_boxes(image, detector, config)
    chosen = select_cross_section_box(
        boxes,
        point_coords=point_coords,
        point_labels=point_labels,
    )
    if chosen is None or _crop_already_frames_detection(image, chosen):
        return inset

    height, width = image.shape[:2]
    bx1, by1, bx2, by2 = (float(v) for v in chosen["xyxy"])
    pad_x = max(2.0, (bx2 - bx1) * 0.02)
    pad_y = max(2.0, (by2 - by1) * 0.04)
    x1 = max(float(inset[0]), bx1 - pad_x)
    y1 = max(float(inset[1]), by1 - pad_y)
    x2 = min(float(inset[2]), bx2 + pad_x)
    y2 = min(float(inset[3]), by2 + pad_y)

    # On wide user-drawn cross-section strips, YOLO often clips thin horizontal
    # cantilevers while framing the vertical deck height accurately.
    if width >= height * 2.5 and (bx2 - bx1) >= width * 0.5:
        x1, x2 = float(inset[0]), float(inset[2])

    for fx, fy in _foreground_points(point_coords, point_labels):
        x1 = min(x1, max(float(inset[0]), fx - pad_x))
        y1 = min(y1, max(float(inset[1]), fy - pad_y))
        x2 = max(x2, min(float(inset[2]), fx + pad_x))
        y2 = max(y2, min(float(inset[3]), fy + pad_y))

    if x2 <= x1 or y2 <= y1:
        return inset
    return np.array([x1, y1, x2, y2], dtype=np.float32)


def touches_multiple_crop_edges(
    mask: np.ndarray, *, min_edge_fraction: float = 0.5
) -> bool:
    """Return whether a mask spans a large fraction of at least two crop borders."""
    if mask.ndim != _MIN_BORDER_EDGES:
        raise ValueError(_MASK_DIMENSIONS_ERROR)
    edges = (mask[0, :], mask[-1, :], mask[:, 0], mask[:, -1])
    edge_count = sum(
        bool(edge.any() and float(np.mean(edge)) >= min_edge_fraction) for edge in edges
    )
    return edge_count >= _MIN_BORDER_EDGES


_MAX_CROP_FILL_RATIO = 0.90
_MAX_BOX_FILL_RATIO = 0.92


def _is_prompt_box_fill_artifact(
    mask: np.ndarray,
    box: np.ndarray | None = None,
) -> bool:
    """Detect degenerate SAM masks that fill the whole crop or inset prompt box."""
    crop_fill = float(np.mean(mask))
    if crop_fill >= _MAX_CROP_FILL_RATIO:
        return True
    if box is None or len(box) != 4:  # noqa: PLR2004
        return False
    height, width = mask.shape[:2]
    x1 = int(np.clip(np.floor(float(box[0])), 0, width))
    y1 = int(np.clip(np.floor(float(box[1])), 0, height))
    x2 = int(np.clip(np.ceil(float(box[2])), 0, width))
    y2 = int(np.clip(np.ceil(float(box[3])), 0, height))
    box_area = max(1, (x2 - x1) * (y2 - y1))
    if box_area < 0.80 * width * height:
        return False
    inside_fill = float(np.mean(mask[y1:y2, x1:x2])) if x2 > x1 and y2 > y1 else 0.0
    return inside_fill >= _MAX_BOX_FILL_RATIO


def select_best_sam_mask(  # noqa: PLR0913
    masks: np.ndarray,
    scores: np.ndarray,
    *,
    box: np.ndarray | None = None,
    point_coords: np.ndarray | None = None,
    point_labels: np.ndarray | None = None,
    min_relative_area: float = 0.25,
) -> int | None:
    """Select a cross-section mask while avoiding border and ink-only sub-masks."""
    non_empty = [index for index, mask in enumerate(masks) if bool(np.any(mask))]
    if not non_empty:
        return None
    valid = [
        index
        for index in non_empty
        if not touches_multiple_crop_edges(masks[index])
        and not _is_prompt_box_fill_artifact(masks[index], box)
    ]
    candidates = valid or non_empty

    if (
        point_coords is not None
        and point_labels is not None
        and len(point_coords) == len(point_labels)
        and len(point_coords) > 0
    ):
        height, width = masks[0].shape[:2]

        def prompt_agreement(index: int) -> tuple[int, int]:
            mask = masks[index]
            fg_hits = 0
            bg_misses = 0
            for (x, y), label in zip(point_coords, point_labels, strict=True):
                xi = int(np.clip(round(float(x)), 0, width - 1))
                yi = int(np.clip(round(float(y)), 0, height - 1))
                inside = bool(mask[yi, xi])
                if int(label) == 1 and inside:
                    fg_hits += 1
                elif int(label) == 0 and not inside:
                    bg_misses += 1
            return (fg_hits + bg_misses, fg_hits)

        best_agreement = max(prompt_agreement(index) for index in candidates)
        if best_agreement > (0, 0):
            candidates = [
                index
                for index in candidates
                if prompt_agreement(index) == best_agreement
            ]

    areas = {index: float(np.mean(masks[index])) for index in candidates}
    max_area = max(areas.values())
    has_negative_points = point_labels is not None and bool(np.any(point_labels == 0))
    if not has_negative_points and max_area > 0:
        substantial = [
            index
            for index in candidates
            if areas[index] >= max_area * min_relative_area
        ]
        if substantial:
            candidates = substantial

    return max(candidates, key=lambda index: float(scores[index]))


def select_best_template(
    reference_polygon: Polygon,
    parameter_extractor,
    templates: Sequence[tuple[int, object]],
    *,
    ink_distance_map: np.ndarray | None = None,
    observed_contour_points: np.ndarray | None = None,
    optimizer_options: Mapping[str, float | int],
) -> tuple[int, object, Sequence[float]]:
    """Fit templates and return the candidate with the lowest configured objective."""
    candidates: list[tuple[float, int, object, Sequence[float]]] = []
    for template_class_id, template in templates:
        parameters = parameter_extractor.optimize(
            template,
            reference_polygon,
            ink_distance_map=ink_distance_map,
            observed_contour_points=observed_contour_points,
            **optimizer_options,
        )
        loss = parameter_extractor.objective_loss(parameters, template)
        candidates.append((loss, template_class_id, template, parameters))

    _, template_class_id, template, parameters = min(
        candidates,
        key=lambda item: item[0],
    )
    return template_class_id, template, parameters
