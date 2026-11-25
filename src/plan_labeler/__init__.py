"""Plan Labeler - A modern web-based plan document viewer."""

from pathlib import Path

try:
    from plan_labeler._version import version as __version__
except ImportError:
    # Fallback for development without installation
    __version__ = "0.0.0.dev0"

# Project root directory
# In development (editable install): go up 2 levels from __init__.py
# This works because we use editable installs (-e) in nox sessions
PROJECT_ROOT = Path(__file__).parents[2]
