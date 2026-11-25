import numpy as np
from sam2.build_sam import build_sam2
from sam2.sam2_image_predictor import SAM2ImagePredictor

_POINT_COORDINATE_DIMENSIONS = 2
_POINT_PAIR_ERROR = "point_coords and point_labels must be provided together."
_POINT_SHAPE_ERROR = "SAM point prompts must be matching Nx2 coordinates and N labels."


class MaskGenerator:
    """
    SAM 2.1 Tiny adapter for box-prompted cross-section mask generation.

    Args:
        sam_chkpt (str): Path to the SAM model checkpoint file.
        sam_config (str): Name of the SAM 2 model configuration.
        device (str): Torch device identifier, for example, "cuda:0" or "cpu".
    """

    def __init__(self, sam_chkpt: str, sam_config: str, device: str):
        """Load the SAM 2 model and its image predictor."""
        model = build_sam2(sam_config, sam_chkpt, device=device)
        self._predictor = SAM2ImagePredictor(model)

    def set_image(self, image: np.ndarray) -> None:
        """Set an OpenCV BGR image for subsequent box-prompted predictions."""
        self._predictor.set_image(image[:, :, ::-1].copy())

    def predict(
        self,
        *,
        box: np.ndarray,
        point_coords: np.ndarray | None = None,
        point_labels: np.ndarray | None = None,
        multimask_output: bool,
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Return binary masks for a box with optional foreground/background points."""
        if (point_coords is None) != (point_labels is None):
            raise ValueError(_POINT_PAIR_ERROR)
        if point_coords is not None and (
            point_coords.ndim != _POINT_COORDINATE_DIMENSIONS
            or point_coords.shape[1] != _POINT_COORDINATE_DIMENSIONS
            or point_labels is None
            or point_labels.ndim != 1
            or len(point_coords) != len(point_labels)
        ):
            raise ValueError(_POINT_SHAPE_ERROR)

        prediction_args: dict[str, object] = {
            "box": box,
            "multimask_output": multimask_output,
        }
        if point_coords is not None:
            prediction_args["point_coords"] = point_coords
            prediction_args["point_labels"] = point_labels
        masks, scores, logits = self._predictor.predict(**prediction_args)
        return masks.astype(bool), scores, logits
