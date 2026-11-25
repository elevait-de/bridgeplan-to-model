"""Minimal server starter – used by start.bat / start.ps1."""
import sys
import os

os.chdir(os.path.dirname(os.path.abspath(__file__)))
sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
sys.stderr.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]

import uvicorn
from plan_labeler.app import create_app

app = create_app()
uvicorn.run(app, host="127.0.0.1", port=8080, log_level="info")
