#!/usr/bin/env python3
"""
Plan Labeler - Main entry point.

A modern web-based plan document viewer built with React and served via Python.

This script will:
1. Check if dependencies are installed
2. Build the React application if needed
3. Start the web server
4. Open the application in your default browser

Usage:
    python main.py [--debug]

Options:
    --debug    Enable debug mode with verbose logging
"""

import argparse
import logging
import sys
from collections.abc import Callable

from plan_labeler import PROJECT_ROOT
from plan_labeler.utils import run_command

# Set up logger
logger = logging.getLogger(__name__)


def _is_node_installed() -> bool:
    """Check if Node.js is installed."""
    success, _, _ = run_command("node --version", check=False)
    return success


def _is_npm_installed() -> bool:
    """Check if npm is installed."""
    success, _, _ = run_command("npm --version", check=False)
    return success


def _npm_command_output(stdout: str, stderr: str) -> str:
    """Return the most useful captured npm output for error logs.

    Parameters
    ----------
    stdout : str
        Captured standard output.
    stderr : str
        Captured standard error.

    Returns
    -------
    str
        Combined command output, preferring stderr then stdout.
    """
    details = "\n".join(part.strip() for part in (stderr, stdout) if part.strip())
    return details or "(no output)"


def _install_dependencies() -> bool:
    """Install npm dependencies."""
    logger.info("📦 Installing dependencies...")
    web_dir = PROJECT_ROOT / "web"
    logger.debug(f"Installing dependencies in: {web_dir}")
    success, stdout, stderr = run_command("npm install", cwd=web_dir)
    if not success:
        logger.error(
            f"❌ Failed to install dependencies:\n{_npm_command_output(stdout, stderr)}"
        )
        return False
    logger.info("✅ Dependencies installed successfully")
    return True


def _ensure_npm_dependencies(*, force_rebuild: bool) -> None:
    """Install or refresh npm packages when missing or rebuilding.

    Parameters
    ----------
    force_rebuild : bool
        If True, run ``npm install`` even when ``node_modules`` already exists.
    """
    node_modules = PROJECT_ROOT / "web" / "node_modules"
    if not force_rebuild and node_modules.exists():
        logger.info("✅ Dependencies already installed")
        return

    if force_rebuild and node_modules.exists():
        logger.info("📦 Rebuild requested, refreshing npm dependencies...")
    else:
        logger.info("📦 Dependencies not found, installing...")
    if not _install_dependencies():
        sys.exit(1)


def _build_react_app() -> bool:
    """Build the React application."""
    logger.info("🔨 Building React application...")
    web_dir = PROJECT_ROOT / "web"
    logger.debug(f"Building React app in: {web_dir}")
    success, stdout, stderr = run_command("npm run build", cwd=web_dir)
    if not success:
        logger.error(
            f"❌ Failed to build React app:\n{_npm_command_output(stdout, stderr)}"
        )
        return False
    logger.info("✅ React application built successfully")
    return True


def _start_web_server(
    debug_mode: bool = False, on_ready: Callable[[int], None] | None = None
) -> None:
    """Start the web server.

    Parameters
    ----------
    debug_mode : bool, optional
        Enable debug logging if True.
    on_ready : callable or None, optional
        Callback function called with port number when server is ready.
    """
    logger.info("🚀 Starting web server...")
    try:
        # Import and run the server
        from plan_labeler.server import start_server

        start_server(debug=debug_mode, on_ready=on_ready)
    except ImportError:
        logger.exception("❌ Could not import server module")
        sys.exit(1)
    except Exception:
        logger.exception("❌ Error starting server")
        sys.exit(1)


def _setup_logging(debug_mode: bool) -> None:
    """Configure logging based on debug mode.

    Parameters
    ----------
    debug_mode : bool
        Enable debug logging if True.
    """
    log_level = logging.DEBUG if debug_mode else logging.INFO
    log_format = "%(message)s"  # Simple format to keep emoji output clean

    logging.basicConfig(
        level=log_level, format=log_format, handlers=[logging.StreamHandler(sys.stdout)]
    )

    if debug_mode:
        logger.info("🐛 DEBUG MODE ENABLED - Verbose logging active")
        logger.info("=" * 50)


def _is_frontend_built() -> bool:
    """Return True if all expected Vite entry pages exist in the production build."""
    from plan_labeler.app import expected_entry_pages

    dist_dir = PROJECT_ROOT / "web" / "dist"
    return all((dist_dir / entry).is_file() for entry in expected_entry_pages())


def _ensure_frontend(*, force_rebuild: bool) -> None:
    """Install npm dependencies and build the React apps if needed.

    Parameters
    ----------
    force_rebuild : bool
        If True, run ``npm install`` and ``npm run build`` even when a
        production build already exists.
    """
    package_json = PROJECT_ROOT / "web" / "package.json"
    if not package_json.exists():
        logger.error(
            f"❌ package.json not found at {package_json}. "
            "Please ensure you're running from within the project structure."
        )
        sys.exit(1)

    if not _is_node_installed():
        logger.error(
            "❌ Node.js is not installed. "
            "Please install Node.js from https://nodejs.org/"
        )
        sys.exit(1)

    if not _is_npm_installed():
        logger.error(
            "❌ npm is not installed. Please install npm (usually comes with Node.js)"
        )
        sys.exit(1)

    logger.info("✅ Node.js and npm are available")
    _ensure_npm_dependencies(force_rebuild=force_rebuild)

    if force_rebuild or not _is_frontend_built():
        if force_rebuild:
            logger.info("🔨 Rebuild requested, building frontend...")
        else:
            logger.info("🔨 React app not built, building...")
        if not _build_react_app():
            sys.exit(1)
    else:
        logger.info("✅ React app already built")


def run_app(
    *,
    app_name: str,
    description: str,
    open_path: str = "",
    enable_rebuild_flag: bool = False,
) -> None:
    """Run the web application CLI.

    Shared by ``plan-labeler`` and ``bridgeplan-to-model``. Ensures Node.js/npm
    are available, installs and builds the frontend if needed, then starts the
    FastAPI server and opens a browser.

    Parameters
    ----------
    app_name : str
        Display name used in startup log messages.
    description : str
        Argument-parser description shown in ``--help``.
    open_path : str, optional
        Path opened in the browser after the server starts. Empty string
        opens the tool launcher at ``/``; ``labeler/`` opens Plan Labeler;
        ``bridge.html`` opens BridgePlan.
    enable_rebuild_flag : bool, optional
        If True, expose a ``--rebuild`` CLI flag that refreshes npm
        dependencies and rebuilds the frontend.
    """
    from plan_labeler import __version__

    # Parse command line arguments
    parser = argparse.ArgumentParser(description=description)
    parser.add_argument(
        "--version", action="version", version=f"%(prog)s {__version__}"
    )
    parser.add_argument(
        "--debug", action="store_true", help="Enable debug mode with verbose logging"
    )
    if enable_rebuild_flag:
        parser.add_argument(
            "--rebuild",
            action="store_true",
            help="Refresh npm dependencies and force a new frontend build",
        )
    args = parser.parse_args()

    # Set up logging
    _setup_logging(args.debug)

    logger.info(f"🏗️  {app_name} - Starting up...")
    logger.info("=" * 50)

    _ensure_frontend(force_rebuild=bool(getattr(args, "rebuild", False)))

    logger.info("=" * 50)
    logger.info("🎉 Everything is ready!")
    logger.info("🌐 Starting web server and opening browser...")
    logger.info("=" * 50)

    # Define callback to open browser when server is ready
    import webbrowser

    def open_browser(port: int) -> None:
        """Open browser when server is ready."""
        from plan_labeler.app import HAS_LABELER

        page_url = (
            f"http://localhost:{port}/{open_path}"
            if open_path
            else f"http://localhost:{port}"
        )
        logger.info(f"   geo-labeler:         http://localhost:{port}/")
        if HAS_LABELER:
            logger.info(f"   Plan Labeler:        http://localhost:{port}/labeler/")
        logger.info(f"   BridgePlan to Model: http://localhost:{port}/bridge.html")
        if args.debug:
            logger.debug(f"🌐 Opening browser at {page_url}")
        webbrowser.open(page_url)

    # Start the web server (blocks until Ctrl+C)
    _start_web_server(debug_mode=args.debug, on_ready=open_browser)


def main() -> None:
    """Run Plan Labeler."""
    run_app(
        app_name="Plan Labeler",
        description="Plan Labeler - Modern web-based plan document viewer",
        open_path="labeler/",
    )


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        logger.info("\n🛑 Plan Labeler stopped by user")
        sys.exit(0)
    except Exception:
        logger.exception("\n❌ Unexpected error")
        sys.exit(1)
