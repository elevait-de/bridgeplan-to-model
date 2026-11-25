"""Persistent JSONL wrapper around the existing CrossSectAI CLI pipeline."""

from __future__ import annotations

import base64
import contextlib
import json
import runpy
import sys
import tempfile
from pathlib import Path


class _NoDetectionError(Exception):
    """Raised when CrossSectAI finished without producing a polygon."""

    def __init__(self) -> None:
        super().__init__(
            "No enclosed cross-section profile was found. Leave a small "
            "margin around the outline and place foreground points "
            "inside the profile."
        )


def _detect(request: dict[str, object]) -> dict[str, object]:
    image = base64.b64decode(str(request["image_base64"]))
    points = request["points"]
    filename = str(request.get("filename", "cross_section.png"))
    with tempfile.TemporaryDirectory(prefix="crosssectai-worker-") as workspace:
        root = Path(workspace)
        input_path = root / filename
        output_dir = root / "output"
        input_path.write_bytes(image)
        argv = [
            "main.py",
            "--input",
            str(input_path),
            "--output",
            str(output_dir),
        ]
        approach = request.get("approach")
        if approach:
            argv.extend(["--approach", str(approach)])
        for point in points if isinstance(points, list) else []:
            argv.extend(["--point", str(point[0]), str(point[1]), str(point[2])])
        previous_argv = sys.argv
        sys.argv = argv
        try:
            # Progress goes to stderr so the JSONL channel stays clean.
            with contextlib.redirect_stdout(sys.stderr):
                runpy.run_path(
                    str(Path(__file__).with_name("main.py")), run_name="__main__"
                )
        finally:
            sys.argv = previous_argv
        result_path = output_dir / f"{input_path.stem}.geojson"
        if not result_path.is_file():
            raise _NoDetectionError
        return json.loads(result_path.read_text(encoding="utf-8"))


def main() -> None:
    """Serve one request per JSON line until stdin closes."""
    for line in sys.stdin:
        try:
            request = json.loads(line)
            result = _detect(request)
            response: dict[str, object] = {"ok": True, "result": result}
        except _NoDetectionError as exc:
            response = {"ok": False, "no_detection": True, "error": str(exc)}
        except Exception as exc:  # Worker errors are handled by the parent fallback.
            response = {"ok": False, "error": str(exc)}
        sys.stdout.write(json.dumps(response) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
