"""Tests for the optional CrossSectAI integration."""

import json
from contextlib import nullcontext
from io import BytesIO
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw

from plan_labeler import crosssectai
from plan_labeler.app import create_app

HTTP_OK = 200
HTTP_UNPROCESSABLE_ENTITY = 422
PROMPT_POINTS = [{"x": 20, "y": 30, "label": 1}, {"x": 5, "y": 10, "label": 0}]
MERGED_MAX_X = 20.0
MERGED_MAX_Y = 10.0
COMPOSITE_MIN_X = 12
COMPOSITE_MAX_X = 88
COMPOSITE_MAX_VERTICES = 64


def png_bytes(width: int = 100, height: int = 60) -> bytes:
    """Create a valid PNG crop for prompt-free detection tests."""
    buffer = BytesIO()
    Image.new("RGB", (width, height)).save(buffer, format="PNG")
    return buffer.getvalue()


def compartment_png() -> bytes:
    """Create two nearby outlined compartments inside one drawing envelope."""
    image = Image.new("RGB", (100, 60), "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle((10, 10, 45, 45), outline="black", width=2)
    draw.rectangle((51, 10, 90, 45), outline="black", width=2)
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def _disable_worker(monkeypatch) -> None:
    def fail(*_args: object) -> dict[str, object]:
        msg = "worker disabled in CLI test"
        raise crosssectai.CrossSectAIError(msg)

    monkeypatch.setattr(crosssectai, "_worker_detection", fail)


def test_detect_cross_sections_returns_cli_geojson(monkeypatch, tmp_path: Path):
    """Read the single-image GeoJSON created by the CrossSectAI CLI."""
    monkeypatch.setattr(crosssectai, "ensure_ready", lambda **_kwargs: None)
    monkeypatch.setattr(crosssectai, "DETECTION_BUNDLE_DIR", tmp_path / "bundles")
    _disable_worker(monkeypatch)
    result = {
        "type": "FeatureCollection",
        "features": [{"type": "Feature", "geometry": {"type": "Polygon"}}],
        "alternatives": {
            "contour": {
                "type": "FeatureCollection",
                "features": [{"type": "Feature", "geometry": {"type": "Polygon"}}],
            }
        },
    }
    captured_command: list[str] = []

    def write_geojson(command: list[str], *, cwd: Path, **_kwargs: object):
        captured_command.extend(command)
        output_dir = Path(command[command.index("--output") + 1])
        input_path = Path(command[command.index("--input") + 1])
        output_dir.mkdir()
        (output_dir / f"{input_path.stem}.geojson").write_text(json.dumps(result))

    monkeypatch.setattr(crosssectai, "_run", write_geojson)
    monkeypatch.setattr(
        crosssectai.tempfile,
        "TemporaryDirectory",
        lambda **_: nullcontext(str(tmp_path)),
    )

    detected = crosssectai.detect_cross_sections(b"png", "crop.png", PROMPT_POINTS)
    assert set(detected["timings_ms"]) == {"closure_render", "detection"}
    assert detected["type"] == result["type"]
    assert detected["features"] == result["features"]
    assert captured_command[-10:-8] == ["--approach", "line"]
    assert captured_command[-8:] == [
        "--point",
        "20.0",
        "30.0",
        "1",
        "--point",
        "5.0",
        "10.0",
        "0",
    ]
    bundle = next((tmp_path / "bundles").iterdir())
    assert (bundle / "crop.png").read_bytes() == b"png"
    assert (
        json.loads((bundle / "request.json").read_text())["prompt_points"]
        == PROMPT_POINTS
    )
    assert json.loads((bundle / "request.json").read_text())["approach"] == "line"
    assert json.loads((bundle / "result.geojson").read_text()) == detected


def test_detect_cross_sections_passes_the_selected_approach(
    monkeypatch, tmp_path: Path
):
    """Ask the CLI for SAM alone, using the crop itself instead of YOLO."""
    readiness_checks: list[dict[str, object]] = []

    def ready(**kwargs: object) -> None:
        readiness_checks.append(kwargs)

    monkeypatch.setattr(crosssectai, "ensure_ready", ready)
    monkeypatch.setattr(crosssectai, "DETECTION_BUNDLE_DIR", tmp_path / "bundles")
    _disable_worker(monkeypatch)
    captured_command: list[str] = []

    def write_geojson(command: list[str], *, cwd: Path, **_kwargs: object):
        captured_command.extend(command)
        output_dir = Path(command[command.index("--output") + 1])
        input_path = Path(command[command.index("--input") + 1])
        output_dir.mkdir()
        (output_dir / f"{input_path.stem}.geojson").write_text(
            json.dumps({"type": "FeatureCollection", "features": [{"type": "Feature"}]})
        )

    monkeypatch.setattr(crosssectai, "_run", write_geojson)
    monkeypatch.setattr(
        crosssectai.tempfile,
        "TemporaryDirectory",
        lambda **_: nullcontext(str(tmp_path)),
    )

    crosssectai.detect_cross_sections(b"png", "crop.png", PROMPT_POINTS, approach="sam")

    assert captured_command[captured_command.index("--approach") + 1] == "sam"
    assert readiness_checks == [{}]


def test_sam_detection_omits_points_when_none_were_supplied(
    monkeypatch, tmp_path: Path
):
    """Segment a SAM crop from its box instead of inventing a centre prompt."""
    monkeypatch.setattr(crosssectai, "ensure_ready", lambda **_kwargs: None)
    monkeypatch.setattr(crosssectai, "DETECTION_BUNDLE_DIR", tmp_path / "bundles")
    _disable_worker(monkeypatch)
    captured_command: list[str] = []

    def write_geojson(command: list[str], *, cwd: Path, **_kwargs: object):
        captured_command.extend(command)
        output_dir = Path(command[command.index("--output") + 1])
        input_path = Path(command[command.index("--input") + 1])
        output_dir.mkdir()
        (output_dir / f"{input_path.stem}.geojson").write_text(
            json.dumps({"type": "FeatureCollection", "features": [{"type": "Feature"}]})
        )

    monkeypatch.setattr(crosssectai, "_run", write_geojson)
    monkeypatch.setattr(
        crosssectai.tempfile,
        "TemporaryDirectory",
        lambda **_: nullcontext(str(tmp_path)),
    )

    crosssectai.detect_cross_sections(b"png", "crop.png", approach="sam")

    assert "--point" not in captured_command
    assert captured_command[captured_command.index("--approach") + 1] == "sam"


def test_detect_cross_sections_reports_missing_cli_output(monkeypatch, tmp_path: Path):
    """Turn a silent CLI no-detection result into an actionable error."""
    monkeypatch.setattr(crosssectai, "ensure_ready", lambda **_kwargs: None)
    _disable_worker(monkeypatch)
    monkeypatch.setattr(crosssectai, "_run", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(
        crosssectai.tempfile,
        "TemporaryDirectory",
        lambda **_: nullcontext(str(tmp_path)),
    )

    with pytest.raises(crosssectai.CrossSectAIError, match="No enclosed cross-section"):
        crosssectai.detect_cross_sections(b"png", "crop.png", PROMPT_POINTS)


def test_detect_cross_sections_uses_crop_center_without_prompts(
    monkeypatch, tmp_path: Path
):
    """Derive a foreground seed from decoded crop dimensions for first runs."""
    monkeypatch.setattr(crosssectai, "ensure_ready", lambda **_kwargs: None)
    monkeypatch.setattr(crosssectai, "DETECTION_BUNDLE_DIR", tmp_path / "bundles")
    _disable_worker(monkeypatch)
    captured_command: list[str] = []

    def write_geojson(command: list[str], *, cwd: Path, **_kwargs: object):
        captured_command.extend(command)
        output_dir = Path(command[command.index("--output") + 1])
        input_path = Path(command[command.index("--input") + 1])
        output_dir.mkdir()
        (output_dir / f"{input_path.stem}.geojson").write_text(
            json.dumps({"type": "FeatureCollection", "features": [{"type": "Feature"}]})
        )

    monkeypatch.setattr(crosssectai, "_run", write_geojson)
    monkeypatch.setattr(
        crosssectai.tempfile,
        "TemporaryDirectory",
        lambda **_: nullcontext(str(tmp_path)),
    )

    crosssectai.detect_cross_sections(png_bytes(), "crop.png")

    assert captured_command[-6:-4] == ["--approach", "line"]
    assert captured_command[-4:] == ["--point", "50.0", "30.0", "1"]


def test_detection_api_returns_feature_collection(monkeypatch):
    """Expose the CLI output through the crop detection API."""
    result = {
        "type": "FeatureCollection",
        "features": [{"type": "Feature", "geometry": {"type": "Polygon"}}],
        "alternatives": {
            "contour": {
                "type": "FeatureCollection",
                "features": [{"type": "Feature", "geometry": {"type": "Polygon"}}],
            }
        },
    }
    monkeypatch.setattr("plan_labeler.app.detect_cross_sections", lambda *_args: result)
    client = TestClient(create_app())

    response = client.post(
        "/api/cross-section/detect",
        files={"file": ("crop.png", b"png", "image/png")},
        data={"prompt_points": json.dumps(PROMPT_POINTS)},
    )

    assert response.status_code == HTTP_OK
    assert response.json() == result


@pytest.mark.parametrize(
    "points",
    (
        None,
        [],
        [{"x": 1, "y": 2, "label": 0}],
        [{"x": "not-a-number", "y": 2, "label": 1}],
    ),
)
def test_detect_cross_sections_requires_valid_foreground_points(points):
    """Reject absent, malformed, and background-only SAM point prompts."""
    with pytest.raises(crosssectai.CrossSectAIError, match="point"):
        crosssectai.validate_prompt_points(points)


def test_detection_api_allows_missing_point_prompts(monkeypatch):
    """Pass prompt-free initial detection through to the integration."""
    received: list[object] = []

    def detect(
        _content: bytes,
        _filename: str,
        points: object,
        closures: object,
        approach: object,
    ) -> dict[str, object]:
        received.append((points, closures, approach))
        return {"type": "FeatureCollection", "features": [{"type": "Feature"}]}

    monkeypatch.setattr("plan_labeler.app.detect_cross_sections", detect)
    client = TestClient(create_app())

    response = client.post(
        "/api/cross-section/detect",
        files={"file": ("crop.png", b"png", "image/png")},
    )

    assert response.status_code == HTTP_OK
    assert received == [(None, None, "line")]


def test_merge_api_unions_touching_cross_section_regions():
    """Allow an explicit merge when detected regions share a structural boundary."""
    client = TestClient(create_app())

    response = client.post(
        "/api/cross-section/merge",
        json={
            "rings": [
                [[0, 0], [10, 0], [10, 10], [0, 10]],
                [[10, 0], [20, 0], [20, 10], [10, 10]],
            ]
        },
    )

    assert response.status_code == HTTP_OK
    ring = response.json()["ring"]
    assert min(point[0] for point in ring) == 0.0
    assert max(point[0] for point in ring) == MERGED_MAX_X
    assert min(point[1] for point in ring) == 0.0
    assert max(point[1] for point in ring) == MERGED_MAX_Y


def test_merge_api_rejects_disconnected_cross_section_regions():
    """Never invent a bridge across a real physical gap."""
    client = TestClient(create_app())

    response = client.post(
        "/api/cross-section/merge",
        json={
            "rings": [
                [[0, 0], [10, 0], [10, 10], [0, 10]],
                [[12, 0], [22, 0], [22, 10], [12, 10]],
            ]
        },
    )

    assert response.status_code == HTTP_UNPROCESSABLE_ENTITY
    assert "do not touch" in response.json()["detail"]


def test_composite_api_proposes_a_scan_aligned_envelope_for_nearby_regions():
    """Offer an explicit Smart Kontur preview for close drawing compartments."""
    client = TestClient(create_app())
    response = client.post(
        "/api/cross-section/composite",
        files={"file": ("crop.png", compartment_png(), "image/png")},
        data={
            "rings": json.dumps(
                [
                    [[12, 12], [43, 12], [43, 43], [12, 43]],
                    [[53, 12], [88, 12], [88, 43], [53, 43]],
                ]
            )
        },
    )

    assert response.status_code == HTTP_OK
    ring = response.json()["ring"]
    assert min(point[0] for point in ring) <= COMPOSITE_MIN_X
    assert max(point[0] for point in ring) >= COMPOSITE_MAX_X
    assert len(ring) <= COMPOSITE_MAX_VERTICES


def test_composite_api_rejects_regions_with_a_real_gap():
    """Do not propose a contour that would bridge separate physical profiles."""
    client = TestClient(create_app())
    response = client.post(
        "/api/cross-section/composite",
        files={"file": ("crop.png", compartment_png(), "image/png")},
        data={
            "rings": json.dumps(
                [
                    [[12, 12], [32, 12], [32, 43], [12, 43]],
                    [[65, 12], [88, 12], [88, 43], [65, 43]],
                ]
            )
        },
    )

    assert response.status_code == HTTP_UNPROCESSABLE_ENTITY
    assert "envelope" in response.json()["detail"]


def test_closure_line_validation_accepts_one_crop_local_segment():
    """Allow the explicit barrier used to close an interrupted scan boundary."""
    lines = crosssectai.validate_closure_lines(
        png_bytes(100, 60),
        [{"start": {"x": 10, "y": 20}, "end": {"x": 10, "y": 40}}],
    )

    assert lines == [((10.0, 20.0), (10.0, 40.0))]


def test_closure_line_validation_accepts_multiple_crop_local_segments():
    """Keep every explicitly supplied closure barrier for the next detection."""
    lines = crosssectai.validate_closure_lines(
        png_bytes(100, 60),
        [
            {"start": {"x": 10, "y": 20}, "end": {"x": 10, "y": 40}},
            {"start": {"x": 60, "y": 10}, "end": {"x": 80, "y": 10}},
        ],
    )

    assert lines == [((10.0, 20.0), (10.0, 40.0)), ((60.0, 10.0), (80.0, 10.0))]


def test_closure_line_validation_rejects_endpoints_outside_the_crop():
    """Do not let an analysis-only closure line escape the selected crop."""
    with pytest.raises(crosssectai.CrossSectAIError, match="inside the crop"):
        crosssectai.validate_closure_lines(
            png_bytes(100, 60),
            [{"start": {"x": -1, "y": 20}, "end": {"x": 10, "y": 40}}],
        )


def test_detection_api_forwards_an_optional_closure_line(monkeypatch):
    """Keep the explicit analysis-only barrier alongside ordinary prompt points."""
    received: list[object] = []

    def detect(*args: object) -> dict[str, object]:
        received.append(args)
        return {"type": "FeatureCollection", "features": [{"type": "Feature"}]}

    monkeypatch.setattr("plan_labeler.app.detect_cross_sections", detect)
    client = TestClient(create_app())
    closure_lines = [{"start": {"x": 10, "y": 20}, "end": {"x": 10, "y": 40}}]

    response = client.post(
        "/api/cross-section/detect",
        files={"file": ("crop.png", b"png", "image/png")},
        data={
            "prompt_points": json.dumps(PROMPT_POINTS),
            "closure_lines": json.dumps(closure_lines),
        },
    )

    assert response.status_code == HTTP_OK
    assert received[0][3] == closure_lines
    assert received[0][4] == "line"


def test_detection_api_forwards_the_selected_approach(monkeypatch):
    """Let the panel choose SAM without also running the line extractor."""
    received: list[object] = []

    def detect(*args: object) -> dict[str, object]:
        received.append(args)
        return {"type": "FeatureCollection", "features": [{"type": "Feature"}]}

    monkeypatch.setattr("plan_labeler.app.detect_cross_sections", detect)
    client = TestClient(create_app())

    response = client.post(
        "/api/cross-section/detect",
        files={"file": ("crop.png", b"png", "image/png")},
        data={"prompt_points": json.dumps(PROMPT_POINTS), "approach": "sam"},
    )

    assert response.status_code == HTTP_OK
    assert received[0][4] == "sam"


def test_detection_api_rejects_an_unknown_approach():
    """Reject a detector name the pipeline cannot apply."""
    client = TestClient(create_app())

    response = client.post(
        "/api/cross-section/detect",
        files={"file": ("crop.png", b"png", "image/png")},
        data={"approach": "auto"},
    )

    assert response.status_code == HTTP_UNPROCESSABLE_ENTITY
    assert "approach" in response.json()["detail"]


def test_refinement_api_extends_a_reviewed_polygon():
    """Union is available only as a deliberate proposal-acceptance action."""
    client = TestClient(create_app())

    response = client.post(
        "/api/cross-section/refine",
        json={
            "baseline": [[0, 0], [10, 0], [10, 10], [0, 10]],
            "proposal": [[10, 0], [20, 0], [20, 10], [10, 10]],
            "operation": "extend",
        },
    )

    assert response.status_code == HTTP_OK
    assert max(point[0] for point in response.json()["rings"][0]) == MERGED_MAX_X


def test_refinement_api_keeps_disconnected_extensions_as_polygons():
    """An extension may add a separate detected profile instead of dropping it."""
    client = TestClient(create_app())

    response = client.post(
        "/api/cross-section/refine",
        json={
            "baseline": [[0, 0], [10, 0], [10, 10], [0, 10]],
            "proposal": [[30, 0], [40, 0], [40, 10], [30, 10]],
            "operation": "extend",
        },
    )

    assert response.status_code == HTTP_OK
    separate_ring_count = 2
    assert len(response.json()["rings"]) == separate_ring_count


def test_refinement_api_joins_nearby_extension_compartments():
    """Small scan gaps are bridged for an intentional extension operation."""
    client = TestClient(create_app())

    response = client.post(
        "/api/cross-section/refine",
        json={
            "baseline": [[0, 0], [10, 0], [10, 10], [0, 10]],
            "proposal": [[12, 0], [22, 0], [22, 10], [12, 10]],
            "operation": "extend",
        },
    )

    assert response.status_code == HTTP_OK
    assert len(response.json()["rings"]) == 1
    nearby_extension_max_vertices = 20
    assert len(response.json()["rings"][0]) < nearby_extension_max_vertices


def test_refinement_api_rejects_empty_polygon_removal():
    """A remove proposal must never silently erase the reviewed profile."""
    client = TestClient(create_app())

    response = client.post(
        "/api/cross-section/refine",
        json={
            "baseline": [[0, 0], [10, 0], [10, 10], [0, 10]],
            "proposal": [[0, 0], [10, 0], [10, 10], [0, 10]],
            "operation": "remove",
        },
    )

    assert response.status_code == HTTP_UNPROCESSABLE_ENTITY
    assert "non-empty" in response.json()["detail"]


def test_propose_cross_section_box_returns_the_crop_local_rectangle(monkeypatch):
    """Translate the selected YOLO box into the crop-local API shape."""
    readiness_checks: list[dict[str, object]] = []

    def ready(**kwargs: object) -> None:
        readiness_checks.append(kwargs)

    monkeypatch.setattr(crosssectai, "ensure_ready", ready)
    monkeypatch.setattr(
        crosssectai,
        "_detect_cross_section_boxes",
        lambda _image: [
            {
                "xyxy": [10.2, 20.4, 110.2, 70.4],
                "confidence": 0.73,
                "class_id": 0,
                "class_name": "Slab",
            }
        ],
    )

    assert crosssectai.propose_cross_section_box(png_bytes()) == {
        "x": 10,
        "y": 20,
        "width": 100,
        "height": 50,
        "confidence": 0.73,
        "class_name": "Slab",
    }
    assert readiness_checks == [{"require_yolo": True}]


def test_propose_cross_section_box_rejects_an_empty_detection(monkeypatch):
    """Tell the caller when YOLO finds no cross-section to snap to."""
    monkeypatch.setattr(crosssectai, "ensure_ready", lambda **_kwargs: None)
    monkeypatch.setattr(crosssectai, "_detect_cross_section_boxes", lambda _image: [])

    with pytest.raises(crosssectai.CrossSectAIError, match="No cross-section box"):
        crosssectai.propose_cross_section_box(png_bytes())


def test_propose_box_api_returns_the_detected_rectangle(monkeypatch):
    """Expose the YOLO box through the crop proposal endpoint."""
    box = {
        "x": 12,
        "y": 8,
        "width": 40,
        "height": 16,
        "confidence": 0.81,
        "class_name": "Slab",
    }
    monkeypatch.setattr(
        "plan_labeler.app.propose_cross_section_box", lambda _content: box
    )
    client = TestClient(create_app())

    response = client.post(
        "/api/cross-section/propose-box",
        files={"file": ("crop.png", png_bytes(), "image/png")},
    )

    assert response.status_code == HTTP_OK
    assert response.json() == box


def test_propose_box_api_returns_422_when_nothing_is_detected(monkeypatch):
    """Keep a missing girder box as a client error instead of an empty rectangle."""

    def fail(_content: bytes) -> dict[str, object]:
        message = "No cross-section box was detected in this crop."
        raise crosssectai.CrossSectAIError(message)

    monkeypatch.setattr("plan_labeler.app.propose_cross_section_box", fail)
    client = TestClient(create_app())

    response = client.post(
        "/api/cross-section/propose-box",
        files={"file": ("crop.png", png_bytes(), "image/png")},
    )

    assert response.status_code == HTTP_UNPROCESSABLE_ENTITY
    assert "No cross-section box" in response.json()["detail"]


def test_detect_cross_sections_passes_png_filename_to_worker(
    monkeypatch, tmp_path: Path
):
    """Keep the .png suffix when forwarding the crop to the persistent worker."""
    monkeypatch.setattr(crosssectai, "ensure_ready", lambda **_kwargs: None)
    monkeypatch.setattr(crosssectai, "DETECTION_BUNDLE_DIR", tmp_path / "bundles")
    seen_filenames: list[str] = []

    def fake_worker(
        _image_bytes: bytes,
        filename: str,
        _prompt_points: list[crosssectai.PromptPoint],
        _approach: str,
    ) -> dict[str, object]:
        seen_filenames.append(filename)
        return {"type": "FeatureCollection", "features": [{"type": "Feature"}]}

    monkeypatch.setattr(crosssectai, "_worker_detection", fake_worker)

    detected = crosssectai.detect_cross_sections(b"png", "my_crop", PROMPT_POINTS)

    assert seen_filenames == ["my_crop.png"]
    assert detected["features"] == [{"type": "Feature"}]


def test_detect_cross_sections_ignores_unwritable_bundle_dir(monkeypatch):
    """Return detection results even when the bundle directory is read-only."""
    monkeypatch.setattr(crosssectai, "ensure_ready", lambda **_kwargs: None)
    monkeypatch.setattr(
        crosssectai,
        "_worker_detection",
        lambda *_args: {"type": "FeatureCollection", "features": [{"type": "Feature"}]},
    )

    def raise_permission_error(*_args, **_kwargs) -> Path:
        msg = "Permission denied"
        raise PermissionError(msg)

    monkeypatch.setattr(crosssectai, "_save_detection_bundle", raise_permission_error)

    detected = crosssectai.detect_cross_sections(b"png", "crop.png", PROMPT_POINTS)

    assert detected["features"] == [{"type": "Feature"}]


def test_detect_cross_sections_does_not_fallback_on_worker_no_detection(monkeypatch):
    """Do not re-run a slow CLI pass when the worker completed with no region."""
    monkeypatch.setattr(crosssectai, "ensure_ready", lambda **_kwargs: None)

    def worker_no_detection(*_args) -> dict[str, object]:
        msg = "No enclosed cross-section profile was found."
        raise crosssectai._CrossSectAINoDetectionError(msg)

    def fail_if_cli_called(*_args, **_kwargs):
        pytest.fail("CLI fallback must not run after worker no_detection")

    monkeypatch.setattr(crosssectai, "_worker_detection", worker_no_detection)
    monkeypatch.setattr(crosssectai, "_run_detection", fail_if_cli_called)

    with pytest.raises(crosssectai.CrossSectAIError, match="No enclosed cross-section"):
        crosssectai.detect_cross_sections(b"png", "crop.png", PROMPT_POINTS)


def test_worker_restarts_automatically_when_vendor_source_mtime_changes(monkeypatch):
    """Avoid serving stale detector modules after vendor files are updated."""
    from io import StringIO

    spawn_count = 0
    terminated: list[int] = []

    class FakeProcess:
        def __init__(self, idx: int) -> None:
            self.idx = idx
            self.stdin = StringIO()
            self.stdout = StringIO(
                json.dumps(
                    {
                        "ok": True,
                        "result": {
                            "type": "FeatureCollection",
                            "features": [{"type": "Feature", "worker": idx}],
                        },
                    }
                )
                + "\n"
            )

        def poll(self) -> None:
            return None

        def terminate(self) -> None:
            terminated.append(self.idx)

    def spawn(*_args, **_kwargs) -> FakeProcess:
        nonlocal spawn_count
        spawn_count += 1
        return FakeProcess(spawn_count)

    mtimes = iter([100, 200])
    crosssectai._stop_worker()
    monkeypatch.setattr(crosssectai.subprocess, "Popen", spawn)
    monkeypatch.setattr(crosssectai, "_latest_vendor_mtime_ns", lambda: next(mtimes))

    first = crosssectai._worker_detection(b"png", "crop.png", [], "line")
    second = crosssectai._worker_detection(b"png", "crop.png", [], "line")
    crosssectai._stop_worker()

    assert first["features"] == [{"type": "Feature", "worker": 1}]
    assert second["features"] == [{"type": "Feature", "worker": 2}]
    assert terminated[:1] == [1]
