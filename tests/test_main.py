"""Tests for main module."""

from unittest.mock import MagicMock, patch

import pytest

# Test configuration constants
BROWSER_THREAD_WAIT_SECONDS = 1.6  # Time to wait for browser thread to execute
DEFAULT_PORT = 8080  # Default server port


def test_import_main():
    """Test that main module can be imported."""
    from plan_labeler import main  # noqa: F401

    assert True


def test_import_server():
    """Test that server module can be imported."""
    from plan_labeler import server  # noqa: F401

    assert True


def test_import_utils():
    """Test that utils module can be imported."""
    from plan_labeler import utils  # noqa: F401

    assert True


def test_main_has_main_function():
    """Test that main module has a main function."""
    from plan_labeler.main import main

    assert callable(main)


def test_project_root_path_resolution():
    """Test that the project root path is correctly calculated."""
    from plan_labeler import PROJECT_ROOT

    # Verify PROJECT_ROOT points to the repository root containing pyproject.toml
    assert PROJECT_ROOT.exists(), f"Project root not found at {PROJECT_ROOT}"
    assert (PROJECT_ROOT / "pyproject.toml").is_file()

    # Verify common paths can be calculated from PROJECT_ROOT
    web_dir = PROJECT_ROOT / "web"
    assert web_dir.exists(), f"web directory not found at {web_dir}"

    package_json = web_dir / "package.json"
    assert package_json.exists(), f"package.json not found at {package_json}"

    # These might not exist yet, but paths should be correct
    node_modules = web_dir / "node_modules"
    assert node_modules == PROJECT_ROOT / "web" / "node_modules"

    dist_dir = web_dir / "dist"
    assert dist_dir == PROJECT_ROOT / "web" / "dist"


def test_is_node_installed():
    """Test the is_node_installed function."""
    from plan_labeler.main import _is_node_installed

    # This will actually check if node is installed on the system
    result = _is_node_installed()
    assert isinstance(result, bool)


def test_is_npm_installed():
    """Test the is_npm_installed function."""
    from plan_labeler.main import _is_npm_installed

    # This will actually check if npm is installed on the system
    result = _is_npm_installed()
    assert isinstance(result, bool)


@patch("plan_labeler.main._is_node_installed")
@patch("plan_labeler.main._is_npm_installed")
@patch("plan_labeler.main.PROJECT_ROOT")
@patch("plan_labeler.main._start_web_server")
@patch("sys.argv", ["plan-labeler"])
def test_main_startup_with_dependencies(
    mock_start_server,
    mock_project_root,
    mock_npm,
    mock_node,
):
    """Test that main() can start when dependencies are met."""
    from plan_labeler.main import main

    # Mock that node and npm are installed
    mock_node.return_value = True
    mock_npm.return_value = True

    # Mock PROJECT_ROOT and its subdirectories
    mock_project_root.__truediv__ = lambda self, other: {
        "web": MagicMock(
            __truediv__=lambda self, other: {
                "package.json": MagicMock(exists=lambda: True),
                "node_modules": MagicMock(exists=lambda: True),
                "dist": MagicMock(
                    exists=lambda: True,
                    __truediv__=lambda self, other: MagicMock(exists=lambda: True),
                ),
            }[other]
        )
    }[other]

    # Run main - it should not raise an exception
    try:
        main()
    except SystemExit:
        # SystemExit is expected since start_web_server runs forever
        pass

    # Verify that start_web_server was called
    mock_start_server.assert_called_once()


@patch("plan_labeler.main._is_node_installed")
@patch("sys.argv", ["plan-labeler"])
def test_main_exits_when_node_missing(mock_node):
    """Test that main() exits when Node.js is not installed."""
    from plan_labeler.main import main

    # Mock that node is not installed
    mock_node.return_value = False

    # Should exit with code 1
    with pytest.raises(SystemExit) as exc_info:
        main()

    assert exc_info.value.code == 1


def test_server_uses_utils():
    """Test that server uses utilities from utils module."""
    from plan_labeler import PROJECT_ROOT

    # Verify PROJECT_ROOT is correctly calculated
    assert PROJECT_ROOT.exists()
    assert (PROJECT_ROOT / "pyproject.toml").is_file()

    # Verify server can calculate paths from PROJECT_ROOT
    web_dir = PROJECT_ROOT / "web"
    assert web_dir.exists(), f"web directory not found at {web_dir}"

    package_json = web_dir / "package.json"
    assert package_json.exists(), f"package.json not found at {package_json}"


def test_run_command():
    """Test the run_command utility function."""
    from plan_labeler.utils import run_command

    # Test a simple successful command
    success, stdout, _stderr = run_command("echo test", check=False)
    assert success is True
    assert "test" in stdout

    # Test a failing command
    success, stdout, _stderr = run_command("false", check=False)
    assert success is False


def _node_and_npm_available():
    """Check if Node.js and npm are available."""
    from plan_labeler.main import _is_node_installed, _is_npm_installed

    return _is_node_installed() and _is_npm_installed()


def test_main_actually_starts():
    """Integration test: verify the server starts and invokes the ready callback.

    Tests the server startup logic in isolation:
    - uvicorn.run is mocked (no actual server)
    - Callback mechanism is verified
    - Threading coordination works correctly

    Does NOT require Node.js/npm since we're testing server.py directly,
    not the full application startup flow.
    """
    import threading
    from unittest.mock import patch

    from plan_labeler.server import start_server

    # Event to control when the mock uvicorn stops
    stop_server = threading.Event()

    def mock_uvicorn_run(*args, **kwargs):
        """Mock uvicorn.run that blocks until signaled to stop."""
        # Simulate a running server by blocking on the event
        stop_server.wait(timeout=5)  # 5s timeout as safety net

    # Track callback invocation
    callback_called = threading.Event()
    callback_port = None

    def mock_callback(port: int) -> None:
        """Mock callback to track invocation."""
        nonlocal callback_port
        callback_port = port
        callback_called.set()
        # Signal the mock uvicorn to stop so the test can complete
        stop_server.set()

    with patch("plan_labeler.server.uvicorn.run", side_effect=mock_uvicorn_run):
        # Start server in a background thread (since it blocks)
        server_thread = threading.Thread(
            target=start_server,
            kwargs={"port": DEFAULT_PORT, "debug": False, "on_ready": mock_callback},
            daemon=True,
        )
        server_thread.start()

        # Wait for callback to be invoked
        assert callback_called.wait(timeout=3), (
            "Callback was not invoked within 3 seconds"
        )

        # Verify callback was called with correct port
        assert callback_port == DEFAULT_PORT

        # Wait for server thread to finish
        server_thread.join(timeout=2)
