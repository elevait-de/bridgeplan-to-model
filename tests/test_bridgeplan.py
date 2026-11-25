"""Tests for the bridgeplan-to-model CLI entry point."""

from unittest.mock import MagicMock, patch

import pytest


def test_import_bridgeplan():
    """Test that the bridgeplan module can be imported."""
    from plan_labeler import bridgeplan  # noqa: F401

    assert True


def test_bridgeplan_has_main_function():
    """Test that the bridgeplan module exposes a main function."""
    from plan_labeler.bridgeplan import main

    assert callable(main)


@patch("plan_labeler.bridgeplan.run_app")
def test_bridgeplan_main_delegates_to_run_app(mock_run_app):
    """Test that main() starts the shared app runner with BridgePlan branding."""
    from plan_labeler.bridgeplan import main

    main()

    mock_run_app.assert_called_once_with(
        app_name="BridgePlan to Model",
        description=(
            "BridgePlan to Model - Generate IFC bridge models from plan documents"
        ),
        open_path="bridge.html",
        enable_rebuild_flag=True,
    )


@patch("plan_labeler.main._is_node_installed")
@patch("plan_labeler.main._is_npm_installed")
@patch("plan_labeler.main.PROJECT_ROOT")
@patch("plan_labeler.main._start_web_server")
@patch("sys.argv", ["bridgeplan-to-model"])
def test_bridgeplan_startup_with_dependencies(
    mock_start_server,
    mock_project_root,
    mock_npm,
    mock_node,
):
    """Test that bridgeplan.main() can start when dependencies are met."""
    from plan_labeler.bridgeplan import main

    mock_node.return_value = True
    mock_npm.return_value = True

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

    try:
        main()
    except SystemExit:
        pass

    mock_start_server.assert_called_once()


@patch("plan_labeler.main._is_node_installed")
@patch("sys.argv", ["bridgeplan-to-model"])
def test_bridgeplan_exits_when_node_missing(mock_node):
    """Test that bridgeplan.main() exits when Node.js is not installed."""
    from plan_labeler.bridgeplan import main

    mock_node.return_value = False

    with pytest.raises(SystemExit) as exc_info:
        main()

    assert exc_info.value.code == 1


@patch("plan_labeler.main._is_node_installed")
@patch("plan_labeler.main._is_npm_installed")
@patch("plan_labeler.main.PROJECT_ROOT")
@patch("plan_labeler.main._install_dependencies", return_value=True)
@patch("plan_labeler.main._build_react_app", return_value=True)
@patch("plan_labeler.main._start_web_server")
@patch("sys.argv", ["bridgeplan-to-model", "--rebuild"])
def test_bridgeplan_rebuild_forces_build(  # noqa: PLR0913
    mock_start_server,
    mock_build,
    mock_install,
    mock_project_root,
    mock_npm,
    mock_node,
):
    """Test that --rebuild refreshes npm deps and rebuilds even when dist exists."""
    from plan_labeler.bridgeplan import main

    mock_node.return_value = True
    mock_npm.return_value = True

    mock_project_root.__truediv__ = lambda self, other: {
        "web": MagicMock(
            __truediv__=lambda self, other: {
                "package.json": MagicMock(exists=lambda: True),
                "node_modules": MagicMock(exists=lambda: True),
                "dist": MagicMock(
                    exists=lambda: True,
                    __truediv__=lambda self, other: MagicMock(
                        exists=lambda: True, is_file=lambda: True
                    ),
                ),
            }[other]
        )
    }[other]

    try:
        main()
    except SystemExit:
        pass

    mock_install.assert_called_once()
    mock_build.assert_called_once()
    mock_start_server.assert_called_once()
