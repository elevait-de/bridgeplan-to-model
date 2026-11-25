"""Nox sessions for Plan Labeler project."""

from pathlib import Path

import nox

# Default sessions to run when just calling 'nox'
# pre-commit (auto-fix), lint (extra checks), type check, tests, frontend
nox.options.sessions = ["pre_commit", "lint", "type_check", "test", "web-check"]

# Python versions to test against
PYTHON_VERSIONS = ["3.12"]

# Directories to check
SOURCE_DIRS = ["src", "tests"]


def _setup_node_env(session):
    """Install Node.js via conda and npm dependencies."""
    session.conda_install("nodejs", channel="conda-forge")
    session.run("bash", "-c", "cd web && npm ci --prefer-offline", external=True)


@nox.session(python=PYTHON_VERSIONS)
def lint(session):
    """Run ruff linter on all source files."""
    session.install("ruff")
    session.run("ruff", "check", *SOURCE_DIRS)


@nox.session(python=PYTHON_VERSIONS)
def format(session):
    """Format code with ruff and fix issues."""
    session.install("ruff")
    session.run("ruff", "format", *SOURCE_DIRS)
    session.run("ruff", "check", "--fix", *SOURCE_DIRS)


@nox.session(python=PYTHON_VERSIONS)
def format_check(session):
    """Check if code is formatted correctly without making changes."""
    session.install("ruff")
    session.run("ruff", "format", "--check", *SOURCE_DIRS)


@nox.session(python=PYTHON_VERSIONS)
def type_check(session):
    """Run mypy type checker."""
    session.install("-r", "requirements.txt")
    session.install("-e", ".[develop]", "-c", "requirements.txt")
    session.run("mypy", "src")


@nox.session(python=PYTHON_VERSIONS)
def test(session):
    """Run pytest tests."""
    session.install("-r", "requirements.txt")
    session.install("-e", ".[develop]", "-c", "requirements.txt")
    session.run("pytest", "-v")


@nox.session(python=PYTHON_VERSIONS)
def test_cov(session):
    """Run pytest with coverage report."""
    session.install("-r", "requirements.txt")
    session.install("-e", ".[develop]", "-c", "requirements.txt")
    session.run(
        "pytest",
        "--cov=src",
        "--cov-report=html",
        "--cov-report=term-missing",
        "-v",
    )


@nox.session(python=PYTHON_VERSIONS)
def test_all_versions(session):
    """Run tests against all supported Python versions."""
    session.install("-r", "requirements.txt")
    session.install("-e", ".[develop]", "-c", "requirements.txt")
    session.run("pytest", "-v")


@nox.session(python=False)
def pre_commit(session):
    """Run pre-commit on all files."""
    session.run("pre-commit", "run", "--all-files", external=True)


@nox.session(python=False)
def pre_commit_install(session):
    """Install pre-commit hooks."""
    session.run("pre-commit", "install", external=True)


@nox.session(python=False)
def clean(session):
    """Clean up generated files and caches."""
    import shutil
    from pathlib import Path

    paths_to_remove = [
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".coverage",
        "htmlcov",
        ".nox",
        "dist",
        "build",
        "*.egg-info",
    ]

    for pattern in paths_to_remove:
        if "*" in pattern:
            # Handle wildcards
            for path in Path(".").glob(pattern):
                if path.is_dir():
                    shutil.rmtree(path, ignore_errors=True)
                    session.log(f"Removed directory: {path}")
                else:
                    path.unlink(missing_ok=True)
                    session.log(f"Removed file: {path}")
        else:
            path = Path(pattern)
            if path.exists():
                if path.is_dir():
                    shutil.rmtree(path, ignore_errors=True)
                    session.log(f"Removed directory: {path}")
                else:
                    path.unlink()
                    session.log(f"Removed file: {path}")

    # Remove all __pycache__ directories
    for pycache in Path(".").rglob("__pycache__"):
        shutil.rmtree(pycache, ignore_errors=True)
        session.log(f"Removed: {pycache}")

    # Remove all .pyc and .pyo files
    for pyc in Path(".").rglob("*.pyc"):
        pyc.unlink()
    for pyo in Path(".").rglob("*.pyo"):
        pyo.unlink()

    session.log("Cleanup complete!")


@nox.session(python=False)
def check_all(session):
    """Run all checks: format check, lint, type check, and tests."""
    session.notify("format_check")
    session.notify("lint")
    session.notify("type_check")
    session.notify("test")


@nox.session(python=PYTHON_VERSIONS)
def freeze(session):
    """Generate requirements.txt (now automated via pre-commit pip-compile hook)."""
    session.install("uv")
    session.run(
        "uv",
        "pip",
        "compile",
        "pyproject.toml",
        "-o",
        "requirements.txt",
        "--python-version",
        "3.12",
    )
    session.log("Generated requirements.txt from pyproject.toml")
    session.log(
        "Note: This is now automated via pre-commit hook when pyproject.toml changes"
    )


# Frontend (web) sessions
@nox.session(venv_backend="conda", name="web-lint")
def web_lint(session):
    """Run ESLint on frontend code."""
    _setup_node_env(session)
    session.run("bash", "-c", "cd web && npm run lint", external=True)


@nox.session(venv_backend="conda", name="web-format")
def web_format(session):
    """Format frontend code with Prettier."""
    _setup_node_env(session)
    session.run("bash", "-c", "cd web && npm run format", external=True)


@nox.session(venv_backend="conda", name="web-typecheck")
def web_typecheck(session):
    """Run TypeScript type checking on frontend."""
    _setup_node_env(session)
    session.run("bash", "-c", "cd web && npm run typecheck", external=True)


@nox.session(python=False, name="web-check")
def web_check(session):
    """Run all frontend checks (lint + typecheck)."""
    session.notify("web-lint")
    session.notify("web-typecheck")


IMAGE = "geo-labeler:latest"


@nox.session(python=False, name="docker-build")
def docker_build(session):
    """Build the geo-labeler demonstrator image.

    Extra arguments are forwarded to ``docker build`` before the context path.
    """
    session.run("docker", "build", "-t", IMAGE, *session.posargs, ".", external=True)


@nox.session(python=False, name="docker-run")
def docker_run(session):
    """Build the image and run the demonstrator on port 8080.

    Extra arguments are forwarded to ``docker run`` before the image name.
    The host ``data`` directory is mounted at ``/app/data``.
    """
    session.run("docker", "build", "-t", IMAGE, ".", external=True)
    data_mount = f"{Path(__file__).resolve().parent / 'data'}:/app/data"
    session.run(
        "docker",
        "run",
        "--rm",
        "-p",
        "8080:8080",
        "-v",
        data_mount,
        *session.posargs,
        IMAGE,
        external=True,
    )
