"""YOLOv8 detector for bridge cross-section boxes."""

import threading
from pathlib import Path

from ultralytics import YOLO


class CrossSectionDetector(YOLO):
    """YOLO model that finds bridge cross-sections in a crop."""

    def __init__(self, weight_path: str, *args, **kwargs):
        """Load pretrained weights from ``weight_path``."""
        super().__init__(model=weight_path, *args, **kwargs)


_DETECTORS: dict[str, CrossSectionDetector] = {}
_DETECTOR_LOCK = threading.Lock()


def get_cross_section_detector(weight_path: str) -> CrossSectionDetector:
    """Return a cached detector so repeated worker runs reuse the weights."""
    resolved = str(Path(weight_path))
    with _DETECTOR_LOCK:
        detector = _DETECTORS.get(resolved)
        if detector is None:
            detector = CrossSectionDetector(resolved)
            _DETECTORS[resolved] = detector
        return detector
