"""CrossSectAI setup and command-line integration helpers."""
# ruff: noqa: TRY003

import base64
import importlib.util
import json
import logging
import math
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from types import ModuleType

from PIL import Image, ImageDraw

from plan_labeler import PROJECT_ROOT

CROSSSECTAI_DIR = PROJECT_ROOT / "vendor" / "crosssectai"
DETECTION_BUNDLE_DIR = PROJECT_ROOT / "data" / "detection"
SAM2_CHECKPOINT = CROSSSECTAI_DIR / "weights" / "sam2.1_hiera_tiny.pt"
YOLO_WEIGHTS = CROSSSECTAI_DIR / "weights" / "yolov8m_multi.pt"
SAM2_CHECKPOINT_URL = (
    "https://dl.fbaipublicfiles.com/segment_anything_2/092824/sam2.1_hiera_tiny.pt"
)
MIN_COMPOSITE_REGIONS = 2
DETECTION_APPROACHES = ("line", "sam")
MIN_POLYGON_VERTICES = 3
COMPOSITE_MAX_VERTICES = 64
logger = logging.getLogger(__name__)
_WORKER_LOCK = threading.Lock()
_WORKER_PROCESS: subprocess.Popen[str] | None = None
_WORKER_SOURCE_MTIME_NS: int | None = None


class CrossSectAIError(RuntimeError):
    """Raised when CrossSectAI cannot be set up or run."""


class _CrossSectAINoDetectionError(CrossSectAIError):
    """Raised when the worker finished cleanly without finding a polygon."""


class CrossSectAICommandError(CrossSectAIError):
    """Raised when a required executable is unavailable."""

    def __init__(self, command: str) -> None:
        """Describe the missing executable."""
        super().__init__(f"Required command not found: {command}")


PromptPoint = tuple[float, float, int]
ClosureLine = tuple[tuple[float, float], tuple[float, float]]
CropRing = list[tuple[float, float]]


def _save_detection_bundle(  # noqa: PLR0913
    image_bytes: bytes,
    filename: str,
    prompt_points: list[PromptPoint],
    closure_lines: list[ClosureLine],
    approach: str,
    result: dict[str, object],
) -> Path:
    """Persist everything needed to reproduce one successful detection."""
    timestamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
    bundle_dir = DETECTION_BUNDLE_DIR / f"{Path(filename).stem}-{timestamp}"
    bundle_dir.mkdir(parents=True, exist_ok=False)
    (bundle_dir / "crop.png").write_bytes(image_bytes)
    (bundle_dir / "request.json").write_text(
        json.dumps(
            {
                "filename": filename,
                "prompt_points": [
                    {"x": x, "y": y, "label": label} for x, y, label in prompt_points
                ],
                "closure_lines": [
                    {
                        "start": {"x": start_x, "y": start_y},
                        "end": {"x": end_x, "y": end_y},
                    }
                    for (start_x, start_y), (end_x, end_y) in closure_lines
                ],
                "approach": approach,
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    (bundle_dir / "result.geojson").write_text(
        json.dumps(result, indent=2),
        encoding="utf-8",
    )
    logger.info("Saved CrossSectAI detection bundle: %s", bundle_dir)
    return bundle_dir


def validate_prompt_points(
    prompt_points: object, *, require_foreground: bool = True
) -> list[PromptPoint]:
    """Validate crop-local SAM point prompts from the multipart API payload."""
    if not isinstance(prompt_points, list) or (
        require_foreground and not prompt_points
    ):
        raise CrossSectAIError(
            "At least one foreground point is required to detect a cross-section."
        )
    if not prompt_points:
        return []

    validated_points: list[PromptPoint] = []
    for point in prompt_points:
        if not isinstance(point, dict):
            raise CrossSectAIError(
                "Prompt points must be objects with x, y, and label."
            )
        x, y, label = point.get("x"), point.get("y"), point.get("label")
        if (
            isinstance(x, bool)
            or isinstance(y, bool)
            or not isinstance(x, (int, float))
            or not isinstance(y, (int, float))
            or not math.isfinite(x)
            or not math.isfinite(y)
            or label not in (0, 1)
        ):
            raise CrossSectAIError(
                "Prompt points require finite x/y coordinates and a label of 0 or 1."
            )
        validated_points.append((float(x), float(y), int(label)))

    if require_foreground and not any(label == 1 for _, _, label in validated_points):
        raise CrossSectAIError(
            "At least one foreground point is required to detect a cross-section."
        )
    return validated_points


def resolve_prompt_points(
    image_bytes: bytes, prompt_points: object, approach: str
) -> list[PromptPoint]:
    """Validate explicit prompts, or seed the line extractor at the crop centre.

    SAM segments the crop box and keeps an omitted point list empty. The line
    extractor still receives a centre seed when the caller supplies no points.
    """
    require_foreground = approach != "sam"
    if approach == "sam" and not prompt_points:
        return []
    if prompt_points is not None:
        return validate_prompt_points(
            prompt_points, require_foreground=require_foreground
        )
    try:
        with Image.open(BytesIO(image_bytes)) as image:
            width, height = image.size
    except (OSError, ValueError) as exc:
        raise CrossSectAIError("Uploaded crop is not a readable image.") from exc
    if width < 1 or height < 1:
        raise CrossSectAIError("Uploaded crop has invalid dimensions.")
    return [(width / 2, height / 2, 1)]


def validate_closure_lines(
    image_bytes: bytes,
    closure_lines: object,
) -> list[ClosureLine]:
    """Validate bounded crop-local lines used to close open profile boundaries."""
    if closure_lines is None:
        return []
    max_closure_lines = 12
    if not isinstance(closure_lines, list) or len(closure_lines) > max_closure_lines:
        raise CrossSectAIError(
            f"At most {max_closure_lines} closure lines may be supplied."
        )
    if not closure_lines:
        return []
    try:
        with Image.open(BytesIO(image_bytes)) as image:
            width, height = image.size
    except (OSError, ValueError) as exc:
        raise CrossSectAIError("Uploaded crop is not a readable image.") from exc
    validated_lines: list[ClosureLine] = []
    for line in closure_lines:
        if not isinstance(line, dict):
            raise CrossSectAIError("A closure line must contain start and end points.")
        endpoints: list[tuple[float, float]] = []
        for key in ("start", "end"):
            point = line.get(key)
            if not isinstance(point, dict):
                raise CrossSectAIError(
                    "A closure line must contain start and end points."
                )
            x, y = point.get("x"), point.get("y")
            if (
                isinstance(x, bool)
                or isinstance(y, bool)
                or not isinstance(x, (int, float))
                or not isinstance(y, (int, float))
                or not math.isfinite(x)
                or not math.isfinite(y)
                or not (0 <= x <= width and 0 <= y <= height)
            ):
                raise CrossSectAIError(
                    "Closure endpoints must be finite points inside the crop."
                )
            endpoints.append((float(x), float(y)))
        if endpoints[0] == endpoints[1]:
            raise CrossSectAIError("Closure endpoints must be different.")
        validated_lines.append((endpoints[0], endpoints[1]))
    return validated_lines


def _apply_closure_lines(
    image_bytes: bytes,
    closure_lines: list[ClosureLine],
) -> bytes:
    """Render optional user-guided barriers into the analysis crop only."""
    if not closure_lines:
        return image_bytes
    with Image.open(BytesIO(image_bytes)) as image:
        analysis_image = image.convert("RGB")
    draw = ImageDraw.Draw(analysis_image)
    for start, end in closure_lines:
        draw.line((start, end), fill=(0, 0, 0), width=4)
    output = BytesIO()
    analysis_image.save(output, format="PNG")
    return output.getvalue()


def propose_composite_contour(  # noqa: PLR0912, PLR0915
    image_bytes: bytes,
    rings: list[CropRing],
) -> CropRing:
    """Propose one scan-aligned outline for nearby selected profile compartments.

    The operation is deliberately conservative: selected components must form one
    close spatial cluster and the reconstructed exterior must stay aligned to
    drawing ink.  It therefore cannot invent a contour across a genuine gap.
    """
    if len(rings) < MIN_COMPOSITE_REGIONS:
        raise CrossSectAIError("Select at least two regions to combine.")
    try:
        import cv2  # pyright: ignore[reportMissingImports]
        import numpy as np
        from shapely.geometry import Polygon  # type: ignore[import-not-found]
    except ImportError as exc:  # pragma: no cover - covered by setup validation
        raise CrossSectAIError(
            "Contour reconstruction dependencies are unavailable."
        ) from exc

    with Image.open(BytesIO(image_bytes)) as image:
        grayscale = np.asarray(image.convert("L"))
    height, width = grayscale.shape
    polygons = [Polygon(ring) for ring in rings]
    if any(
        polygon.is_empty
        or not polygon.is_valid
        or polygon.geom_type != "Polygon"
        or polygon.area <= 0
        for polygon in polygons
    ):
        raise CrossSectAIError(
            "Each selected region must contain a valid polygon ring."
        )

    dpi_scale = max(1.0, min(3.0, max(width, height) / 1200.0))
    max_gap_px = round(
        max(
            12 * dpi_scale,
            min(32 * dpi_scale, min(width, height) * 0.015 * dpi_scale),
        )
    )
    remaining = {0}
    while True:
        connected = {
            index
            for index in range(len(polygons))
            if any(
                polygons[index].distance(polygons[other]) <= max_gap_px
                for other in remaining
            )
        }
        expanded = remaining | connected
        if expanded == remaining:
            break
        remaining = expanded
    if len(remaining) != len(polygons):
        raise CrossSectAIError(
            "The selected regions do not form one nearby drawing envelope. "
            "Keep them separate or add a closure line."
        )

    mask = np.zeros((height, width), dtype=np.uint8)
    for ring in rings:
        points = np.rint(np.asarray(ring, dtype=np.float32)).astype(np.int32)
        cv2.fillPoly(mask, [points], 255)
    kernel_size = max_gap_px * 2 + 1
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (kernel_size, kernel_size))
    envelope = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel)
    contours, _ = cv2.findContours(envelope, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    if len(contours) != 1:
        raise CrossSectAIError(
            "The selected regions do not form one unambiguous drawing envelope."
        )
    raw_contour = contours[0].reshape(-1, 2)
    raw_candidate = Polygon(raw_contour)
    min_x, min_y, max_x, max_y = raw_candidate.bounds
    scale_px = max(1.0, min(max_x - min_x, max_y - min_y))
    epsilon = max(1.0, scale_px * 0.003)
    max_epsilon = max(2.0, scale_px * 0.05)
    contour = raw_contour
    candidate = raw_candidate
    best_candidate: Polygon | None = None
    best_contour: np.ndarray | None = None
    while epsilon <= max_epsilon:
        approximation = cv2.approxPolyDP(
            raw_contour.reshape(-1, 1, 2),
            epsilon,
            closed=True,
        ).reshape(-1, 2)
        approximation_candidate = Polygon(approximation)
        if (
            len(approximation) >= MIN_POLYGON_VERTICES
            and approximation_candidate.is_valid
            and approximation_candidate.area >= raw_candidate.area * 0.985
        ):
            if best_contour is None or len(approximation) < len(best_contour):
                best_candidate = approximation_candidate
                best_contour = approximation
        epsilon *= 1.35
    if best_candidate is None or best_contour is None:
        raise CrossSectAIError(
            "The proposed outline could not be simplified without changing its shape."
        )
    contour = best_contour
    candidate = best_candidate
    if len(contour) > COMPOSITE_MAX_VERTICES:
        raise CrossSectAIError(
            "The proposed outline is too detailed to edit safely. "
            "Keep the regions separate or refine the selection."
        )
    source_area = sum(polygon.area for polygon in polygons)
    if (
        not candidate.is_valid
        or candidate.is_empty
        or candidate.area > source_area * 1.8
    ):
        raise CrossSectAIError(
            "The proposed outline would add too much unobserved area. "
            "Keep the regions separate."
        )

    _, ink = cv2.threshold(
        grayscale,
        0,
        255,
        cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU,
    )
    distance_to_ink = cv2.distanceTransform((ink == 0).astype(np.uint8), cv2.DIST_L2, 3)
    boundary = np.zeros_like(mask)
    cv2.drawContours(boundary, [contours[0]], -1, 255, 1)
    distances = distance_to_ink[boundary > 0]
    if len(distances) == 0 or float(np.quantile(distances, 0.8)) > max_gap_px:
        raise CrossSectAIError(
            "The proposed outline cannot be aligned to the drawing ink. "
            "Keep the regions separate or correct the selection."
        )
    return [(float(x), float(y)) for x, y in contour]


def _run(
    command: list[str],
    *,
    cwd: Path,
    env: dict[str, str] | None = None,
    stream_output: bool = False,
) -> subprocess.CompletedProcess[str]:
    """Run a checked subprocess and expose its diagnostic output."""
    try:
        if stream_output:
            process = subprocess.Popen(
                command,
                cwd=cwd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                env=env,
                bufsize=1,
            )
            output_lines: list[str] = []
            assert process.stdout is not None
            for output_line in process.stdout:
                output_lines.append(output_line)
                logger.info("CrossSectAI: %s", output_line.rstrip())
            return_code = process.wait()
            output = "".join(output_lines)
            if return_code:
                raise subprocess.CalledProcessError(  # noqa: TRY301
                    return_code,
                    command,
                    output=output,
                )
            return subprocess.CompletedProcess(command, return_code, output, "")
        return subprocess.run(
            command,
            cwd=cwd,
            check=True,
            capture_output=True,
            text=True,
            env=env,
        )
    except FileNotFoundError as exc:
        raise CrossSectAICommandError(command[0]) from exc
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or "").strip() or (exc.stdout or "").strip() or str(exc)
        raise CrossSectAIError(detail) from exc


def _require_crosssectai_source() -> None:
    """Ensure the bundled CrossSectAI source is available."""
    if not (CROSSSECTAI_DIR / "main.py").is_file():
        raise CrossSectAIError(
            "Bundled CrossSectAI source is missing. Reinstall this version of "
            "Plan Labeler, then run `plan-labeler-crosssectai-setup`."
        )


def ensure_ready(*, require_yolo: bool = False) -> None:
    """Validate that the local CrossSectAI environment can run inference."""
    _require_crosssectai_source()
    packages = ["cv2", "sam2", "scipy", "torch"]
    if require_yolo:
        packages.append("ultralytics")
    missing_packages = [
        package for package in packages if importlib.util.find_spec(package) is None
    ]
    if missing_packages:
        raise CrossSectAIError(
            "CrossSectAI dependencies are missing "
            f"({', '.join(missing_packages)}). Run "
            "`uv run --extra crosssectai plan-labeler-crosssectai-setup`."
        )
    if not SAM2_CHECKPOINT.is_file():
        raise CrossSectAIError(
            "SAM 2.1 Tiny weights are missing. Run `plan-labeler-crosssectai-setup` "
            f"to download them to {SAM2_CHECKPOINT}."
        )
    if require_yolo and not YOLO_WEIGHTS.is_file():
        raise CrossSectAIError(
            "YOLOv8 cross-section weights are missing at "
            f"{YOLO_WEIGHTS}. Restore vendor/crosssectai/weights/yolov8m_multi.pt."
        )


def setup_crosssectai(*, download_model: bool = True) -> None:
    """Install the uv-managed CrossSectAI extra and obtain SAM weights."""
    _require_crosssectai_source()

    _run(
        ["uv", "sync", "--extra", "crosssectai"],
        cwd=PROJECT_ROOT,
        env={**os.environ, "SAM2_BUILD_CUDA": "0"},
    )
    if download_model and not SAM2_CHECKPOINT.is_file():
        SAM2_CHECKPOINT.parent.mkdir(parents=True, exist_ok=True)
        try:
            urllib.request.urlretrieve(SAM2_CHECKPOINT_URL, SAM2_CHECKPOINT)
        except OSError as exc:
            raise CrossSectAIError(
                "Could not download SAM 2.1 Tiny weights from "
                f"{SAM2_CHECKPOINT_URL}: {exc}"
            ) from exc

    if download_model and not SAM2_CHECKPOINT.is_file():
        raise CrossSectAIError(
            f"SAM 2.1 Tiny download did not create {SAM2_CHECKPOINT}"
        )


def _load_manual_crop() -> ModuleType:
    """Load the vendored crop helpers without importing YOLO."""
    module_name = "plan_labeler_vendor_manual_crop"
    cached = sys.modules.get(module_name)
    if cached is not None:
        return cached
    spec = importlib.util.spec_from_file_location(
        module_name, CROSSSECTAI_DIR / "tools" / "manual_crop.py"
    )
    if spec is None or spec.loader is None:
        raise CrossSectAIError("CrossSectAI crop helpers are missing.")
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


def _decode_bgr_image(image_bytes: bytes) -> object:
    """Decode an uploaded crop into a BGR array for YOLO."""
    import numpy as np

    try:
        with Image.open(BytesIO(image_bytes)) as image:
            rgb = np.asarray(image.convert("RGB"))
    except (OSError, ValueError) as exc:
        raise CrossSectAIError("Uploaded crop is not a readable image.") from exc
    if rgb.ndim != 3 or rgb.shape[0] < 1 or rgb.shape[1] < 1:  # noqa: PLR2004
        raise CrossSectAIError("Uploaded crop has invalid dimensions.")
    return rgb[:, :, ::-1].copy()


def _detector_config() -> dict[str, object]:
    """Read the bundled YOLO settings."""
    import yaml

    try:
        document = yaml.safe_load(
            (CROSSSECTAI_DIR / "default.yaml").read_text(encoding="utf-8")
        )
    except (OSError, yaml.YAMLError) as exc:
        raise CrossSectAIError(
            "CrossSectionDetector configuration is unreadable."
        ) from exc
    section = (
        document.get("CrossSectionDetector") if isinstance(document, dict) else None
    )
    if not isinstance(section, dict):
        raise CrossSectAIError("CrossSectionDetector configuration is missing.")
    return section


def _detect_cross_section_boxes(image: object) -> list[dict[str, object]]:
    """Run the cached YOLO detector and return every box from the winning pass."""
    vendor = str(CROSSSECTAI_DIR)
    inserted = vendor not in sys.path
    if inserted:
        sys.path.insert(0, vendor)
    try:
        from tools.cross_section_detector import get_cross_section_detector
    finally:
        if inserted and sys.path and sys.path[0] == vendor:
            sys.path.pop(0)

    manual_crop = _load_manual_crop()
    detector = get_cross_section_detector(str(YOLO_WEIGHTS))
    config = {"CrossSectionDetector": _detector_config()}
    return list(manual_crop.collect_cross_section_boxes(image, detector, config))


def _crop_box_payload(box: dict[str, object]) -> dict[str, object]:
    """Convert an XYXY detection into the crop-local rectangle returned by the API."""
    xyxy = box.get("xyxy")
    if not isinstance(xyxy, list) or len(xyxy) != 4:  # noqa: PLR2004
        raise CrossSectAIError("No cross-section box was detected in this crop.")
    x1, y1, x2, y2 = (round(float(value)) for value in xyxy)
    width = x2 - x1
    height = y2 - y1
    if width < 1 or height < 1:
        raise CrossSectAIError("No cross-section box was detected in this crop.")
    confidence = box.get("confidence")
    class_name = box.get("class_name")
    return {
        "x": x1,
        "y": y1,
        "width": width,
        "height": height,
        "confidence": float(confidence)
        if isinstance(confidence, (int, float))
        else 0.0,
        "class_name": str(class_name) if class_name is not None else "",
    }


def propose_cross_section_box(image_bytes: bytes) -> dict[str, object]:
    """Return the best YOLO cross-section box inside one uploaded crop.

    Parameters
    ----------
    image_bytes : bytes
        PNG crop whose pixels are the coordinate space of the returned box.

    Returns
    -------
    dict[str, object]
        Crop-local ``x``, ``y``, ``width``, ``height``, ``confidence``, and
        ``class_name``.

    Raises
    ------
    CrossSectAIError
        The crop is unreadable or YOLO finds no cross-section.
    """
    ensure_ready(require_yolo=True)
    image = _decode_bgr_image(image_bytes)
    manual_crop = _load_manual_crop()
    chosen = manual_crop.select_cross_section_box(_detect_cross_section_boxes(image))
    if chosen is None:
        raise CrossSectAIError("No cross-section box was detected in this crop.")
    return _crop_box_payload(chosen)


def validate_detection_approach(approach: object) -> str:
    """Return the selected detector, or reject an unknown value.

    Parameters
    ----------
    approach : object
        Requested detector. ``line`` reads the drawing and ``sam`` segments
        the crop directly.

    Returns
    -------
    str
        ``line`` or ``sam``.
    """
    if not isinstance(approach, str) or approach not in DETECTION_APPROACHES:
        msg = "approach must be 'line' or 'sam'."
        raise CrossSectAIError(msg)
    return approach


def _run_detection(
    input_path: Path,
    output_dir: Path,
    prompt_points: list[PromptPoint],
    approach: str,
) -> Path:
    """Run CrossSectAI once and return its expected GeoJSON path."""
    command = [
        sys.executable,
        "-u",
        "main.py",
        "--input",
        str(input_path),
        "--output",
        str(output_dir),
        "--approach",
        approach,
    ]
    for x, y, label in prompt_points:
        command.extend(["--point", str(x), str(y), str(label)])
    _run(command, cwd=CROSSSECTAI_DIR, stream_output=True)
    return output_dir / f"{input_path.stem}.geojson"


def _latest_vendor_mtime_ns() -> int:
    """Return the latest modification timestamp across vendor Python/config files."""
    latest = 0
    for pattern in (
        "*.py",
        "tools/*.py",
        "templates/*.py",
        "utils/*.py",
        "default.yaml",
    ):
        for candidate in CROSSSECTAI_DIR.glob(pattern):
            try:
                latest = max(latest, candidate.stat().st_mtime_ns)
            except OSError:
                continue
    return latest


def _stop_worker() -> None:
    """Stop an unhealthy persistent detector worker."""
    global _WORKER_PROCESS, _WORKER_SOURCE_MTIME_NS  # noqa: PLW0603
    if _WORKER_PROCESS is not None:
        _WORKER_PROCESS.terminate()
        _WORKER_PROCESS = None
    _WORKER_SOURCE_MTIME_NS = None


def _worker_detection(
    image_bytes: bytes,
    filename: str,
    prompt_points: list[PromptPoint],
    approach: str,
) -> dict[str, object]:
    """Run one request through the persistent detector worker."""
    global _WORKER_PROCESS, _WORKER_SOURCE_MTIME_NS  # noqa: PLW0603
    with _WORKER_LOCK:
        current_mtime_ns = _latest_vendor_mtime_ns()
        if (
            _WORKER_PROCESS is not None
            and _WORKER_SOURCE_MTIME_NS is not None
            and _WORKER_SOURCE_MTIME_NS != current_mtime_ns
        ):
            _stop_worker()
        if _WORKER_PROCESS is None or _WORKER_PROCESS.poll() is not None:
            _WORKER_PROCESS = subprocess.Popen(
                [sys.executable, "-u", "worker.py"],
                cwd=CROSSSECTAI_DIR,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                text=True,
            )
            _WORKER_SOURCE_MTIME_NS = current_mtime_ns
        if _WORKER_PROCESS.stdin is None or _WORKER_PROCESS.stdout is None:
            _stop_worker()
            raise CrossSectAIError("CrossSectAI worker did not expose a JSON channel.")
        request = {
            "image_base64": base64.b64encode(image_bytes).decode("ascii"),
            "filename": filename,
            "points": prompt_points,
            "approach": approach,
        }
        try:
            _WORKER_PROCESS.stdin.write(json.dumps(request) + "\n")
            _WORKER_PROCESS.stdin.flush()
            response = json.loads(_WORKER_PROCESS.stdout.readline())
        except (BrokenPipeError, json.JSONDecodeError, OSError) as exc:
            _stop_worker()
            raise CrossSectAIError("CrossSectAI worker request failed.") from exc
        if response.get("ok") is not True:
            error_message = str(response.get("error", "CrossSectAI worker failed."))
            if response.get("no_detection") is True:
                raise _CrossSectAINoDetectionError(error_message)
            raise CrossSectAIError(error_message)
        result = response.get("result")
        if not isinstance(result, dict):
            raise CrossSectAIError("CrossSectAI worker returned no GeoJSON result.")
        if result.get("type") != "FeatureCollection" or not result.get("features"):
            raise _CrossSectAINoDetectionError(
                "No cross-section was detected in this crop."
            )
        return result


def _read_geojson(output_path: Path) -> dict[str, object]:
    """Load and validate CrossSectAI's FeatureCollection output."""
    try:
        result = json.loads(output_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise CrossSectAIError("CrossSectAI returned invalid GeoJSON.") from exc
    if result.get("type") != "FeatureCollection" or not result.get("features"):
        raise CrossSectAIError("No cross-section was detected in this crop.")
    return result


def detect_cross_sections(
    image_bytes: bytes,
    filename: str,
    prompt_points: object = None,
    closure_lines: object = None,
    approach: object = "line",
) -> dict[str, object]:
    """Run CrossSectAI on one uploaded PNG and return its FeatureCollection."""
    validated_approach = validate_detection_approach(approach)
    ensure_ready()
    validated_points = resolve_prompt_points(
        image_bytes, prompt_points, validated_approach
    )
    validated_closures = validate_closure_lines(image_bytes, closure_lines)
    started_at = time.perf_counter()
    analysis_image_bytes = _apply_closure_lines(image_bytes, validated_closures)
    closure_rendered_at = time.perf_counter()
    safe_stem = Path(filename or "cross_section.png").stem or "cross_section"
    worker_filename = f"{safe_stem}.png"
    try:
        result = _worker_detection(
            analysis_image_bytes,
            worker_filename,
            validated_points,
            validated_approach,
        )
    except _CrossSectAINoDetectionError:
        raise
    except CrossSectAIError:
        logger.warning("CrossSectAI worker unavailable; falling back to one-shot CLI.")
        with tempfile.TemporaryDirectory(prefix="crosssectai-") as workspace:
            output_dir = Path(workspace) / "output"
            input_path = Path(workspace) / worker_filename
            input_path.write_bytes(analysis_image_bytes)
            output_path = _run_detection(
                input_path, output_dir, validated_points, validated_approach
            )
            if not output_path.is_file():
                raise CrossSectAIError(
                    "No enclosed cross-section profile was found. Leave a small "
                    "margin around the outline and place foreground points "
                    "inside the profile."
                )
            result = _read_geojson(output_path)
    result["timings_ms"] = {
        "closure_render": round((closure_rendered_at - started_at) * 1000, 1),
        "detection": round((time.perf_counter() - closure_rendered_at) * 1000, 1),
    }
    try:
        _save_detection_bundle(
            analysis_image_bytes,
            filename,
            validated_points,
            validated_closures,
            validated_approach,
            result,
        )
    except OSError as exc:
        logger.warning("Could not save CrossSectAI detection bundle: %s", exc)
    return result
