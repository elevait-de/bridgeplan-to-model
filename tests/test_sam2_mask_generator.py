"""Tests for the SAM 2 box-prompt adapter without loading model weights."""

import importlib.util
import sys
from pathlib import Path
from types import ModuleType

import numpy as np
import pytest

MASK_GENERATOR_PATH = (
    Path(__file__).parents[1] / "vendor" / "crosssectai" / "tools" / "mask_generator.py"
)


def _load_mask_generator(monkeypatch: pytest.MonkeyPatch):
    """Load the vendored adapter with a fake SAM 2 package."""
    captured: dict[str, object] = {}

    sam2_module = ModuleType("sam2")
    build_sam_module = ModuleType("sam2.build_sam")
    predictor_module = ModuleType("sam2.sam2_image_predictor")

    def build_sam2(config: str, checkpoint: str, *, device: str) -> object:
        captured["build"] = (config, checkpoint, device)
        return object()

    class FakePredictor:
        def __init__(self, model: object) -> None:
            captured["model"] = model

        def set_image(self, image: np.ndarray) -> None:
            captured["image"] = image

        def predict(
            self,
            *,
            box: np.ndarray,
            point_coords: np.ndarray | None = None,
            point_labels: np.ndarray | None = None,
            multimask_output: bool,
        ) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
            captured["predict"] = {
                "box": box,
                "point_coords": point_coords,
                "point_labels": point_labels,
                "multimask_output": multimask_output,
            }
            return (
                np.array([[[0.0, 1.0], [1.0, 0.0]]]),
                np.array([0.9]),
                np.array([[[1.0]]]),
            )

    build_sam_module.build_sam2 = build_sam2
    predictor_module.SAM2ImagePredictor = FakePredictor
    monkeypatch.setitem(sys.modules, "sam2", sam2_module)
    monkeypatch.setitem(sys.modules, "sam2.build_sam", build_sam_module)
    monkeypatch.setitem(sys.modules, "sam2.sam2_image_predictor", predictor_module)

    spec = importlib.util.spec_from_file_location(
        "sam2_mask_generator",
        MASK_GENERATOR_PATH,
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module, captured


def test_mask_generator_converts_bgr_and_preserves_box_prompt(monkeypatch):
    """Convert OpenCV input to RGB and return binary SAM 2 masks."""
    module, captured = _load_mask_generator(monkeypatch)
    config = "configs/sam2.1/sam2.1_hiera_t.yaml"
    generator = module.MaskGenerator("weights/sam2.pt", config, "cpu")
    bgr_image = np.array([[[1, 2, 3], [4, 5, 6]]], dtype=np.uint8)
    box = np.array([10.0, 20.0, 30.0, 40.0])

    generator.set_image(bgr_image)
    masks, scores, logits = generator.predict(box=box, multimask_output=False)

    assert captured["build"] == (config, "weights/sam2.pt", "cpu")
    np.testing.assert_array_equal(
        captured["image"],
        np.array([[[3, 2, 1], [6, 5, 4]]], dtype=np.uint8),
    )
    prediction = captured["predict"]
    np.testing.assert_array_equal(prediction["box"], box)
    assert prediction["point_coords"] is None
    assert prediction["point_labels"] is None
    assert prediction["multimask_output"] is False
    assert masks.dtype == bool
    np.testing.assert_array_equal(masks, np.array([[[False, True], [True, False]]]))
    np.testing.assert_array_equal(scores, np.array([0.9]))
    np.testing.assert_array_equal(logits, np.array([[[1.0]]]))


def test_mask_generator_forwards_foreground_and_background_points(monkeypatch):
    """Forward crop-local foreground and background point prompts to SAM 2."""
    module, captured = _load_mask_generator(monkeypatch)
    generator = module.MaskGenerator("weights/sam2.pt", "config.yaml", "cpu")
    generator.set_image(np.zeros((4, 4, 3), dtype=np.uint8))
    point_coords = np.array([[1.5, 2.5], [3.0, 1.0]], dtype=np.float32)
    point_labels = np.array([1, 0], dtype=np.int32)

    generator.predict(
        box=np.array([0.0, 0.0, 4.0, 4.0]),
        point_coords=point_coords,
        point_labels=point_labels,
        multimask_output=False,
    )

    prediction = captured["predict"]
    np.testing.assert_array_equal(prediction["point_coords"], point_coords)
    np.testing.assert_array_equal(prediction["point_labels"], point_labels)
