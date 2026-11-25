"""Tests for configurable server entry-page routing and standalone server CLI."""

from pathlib import Path
from unittest.mock import patch

import fastapi.testclient
import pytest

import plan_labeler.app as app_module
from plan_labeler.app import (
    BRIDGE_ENTRY_PAGE,
    DEFAULT_ENTRY_PAGE,
    ENTRY_PAGE_ENV_VAR,
    HAS_LABELER,
    INDEX_ENTRY_PAGE,
    LABELER_ENTRY_PAGE,
    create_app,
    resolve_entry_page,
)
from plan_labeler.server import DEFAULT_PORT, _parse_args, main

HTTP_OK = 200
CUSTOM_PORT = 9090


@pytest.fixture
def synthetic_dist_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Create a synthetic built frontend tree so tests do not require npm build."""
    dist_dir = tmp_path / "dist"
    (dist_dir / "assets").mkdir(parents=True)
    index_title = "geo-labeler" if HAS_LABELER else "BridgePlan to Model"
    (dist_dir / "index.html").write_text(
        f"<title>{index_title}</title>", encoding="utf-8"
    )
    (dist_dir / "bridge.html").write_text(
        "<title>BridgePlan to Model</title>", encoding="utf-8"
    )
    if HAS_LABELER:
        (dist_dir / "labeler").mkdir(parents=True)
        (dist_dir / "labeler" / "index.html").write_text(
            "<title>Plan Labeler</title>", encoding="utf-8"
        )
    monkeypatch.setattr(app_module, "DIST_DIR", dist_dir)
    return dist_dir


def test_resolve_entry_page_defaults_to_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Default entry page matches DEFAULT_ENTRY_PAGE when unconfigured."""
    monkeypatch.delenv(ENTRY_PAGE_ENV_VAR, raising=False)
    assert resolve_entry_page() == DEFAULT_ENTRY_PAGE


def test_resolve_entry_page_reads_env_var(monkeypatch: pytest.MonkeyPatch) -> None:
    """Environment variable configures the root entry page when arg is omitted."""
    monkeypatch.setenv(ENTRY_PAGE_ENV_VAR, BRIDGE_ENTRY_PAGE)
    assert resolve_entry_page() == BRIDGE_ENTRY_PAGE


def test_resolve_entry_page_prefers_explicit_arg(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Explicit entry_page argument overrides GEO_LABELER_ENTRY_PAGE."""
    monkeypatch.setenv(ENTRY_PAGE_ENV_VAR, INDEX_ENTRY_PAGE)
    assert resolve_entry_page(BRIDGE_ENTRY_PAGE) == BRIDGE_ENTRY_PAGE


def test_resolve_entry_page_rejects_unknown_value() -> None:
    """Unsupported entry pages raise ValueError."""
    with pytest.raises(ValueError, match="Unsupported entry page"):
        resolve_entry_page("../pyproject.toml")


def test_root_serves_default_entry_when_unconfigured(
    synthetic_dist_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """GET / serves the configured default entry page when no override is set."""
    assert synthetic_dist_dir.is_dir()
    monkeypatch.delenv(ENTRY_PAGE_ENV_VAR, raising=False)
    client = fastapi.testclient.TestClient(create_app())

    response = client.get("/")

    assert response.status_code == HTTP_OK
    expected_title = "geo-labeler" if HAS_LABELER else "BridgePlan to Model"
    assert f"<title>{expected_title}</title>" in response.text


def test_root_serves_bridgeplan_when_configured_for_docker(
    synthetic_dist_dir: Path,
) -> None:
    """GET / serves BridgePlan while keeping /index.html accessible."""
    assert synthetic_dist_dir.is_dir()
    client = fastapi.testclient.TestClient(create_app(entry_page=BRIDGE_ENTRY_PAGE))

    root_response = client.get("/")
    index_response = client.get("/index.html")

    assert root_response.status_code == HTTP_OK
    assert "<title>BridgePlan to Model</title>" in root_response.text
    assert index_response.status_code == HTTP_OK

    if HAS_LABELER:
        labeler_response = client.get("/labeler/")
        assert "<title>geo-labeler</title>" in index_response.text
        assert labeler_response.status_code == HTTP_OK
        assert "<title>Plan Labeler</title>" in labeler_response.text
    else:
        assert "<title>BridgePlan to Model</title>" in index_response.text


def test_server_parse_args_accepts_entry_page() -> None:
    """Standalone server CLI parses --entry-page, --port, and --debug."""
    target_entry = LABELER_ENTRY_PAGE if HAS_LABELER else BRIDGE_ENTRY_PAGE
    args = _parse_args(
        ["--port", str(CUSTOM_PORT), "--debug", "--entry-page", target_entry]
    )
    assert args.port == CUSTOM_PORT
    assert args.debug is True
    assert args.entry_page == target_entry


@patch("plan_labeler.server.start_server")
@patch("plan_labeler.server._has_build", return_value=True)
def test_server_main_forwards_entry_page(
    mock_has_build,
    mock_start_server,
) -> None:
    """server.main() forwards --entry-page to start_server()."""
    main(["--entry-page", BRIDGE_ENTRY_PAGE])

    mock_has_build.assert_called_once()
    mock_start_server.assert_called_once_with(
        port=DEFAULT_PORT,
        debug=False,
        entry_page=BRIDGE_ENTRY_PAGE,
    )
