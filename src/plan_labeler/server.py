#!/usr/bin/env python3
"""FastAPI server to serve the Plan Labeler web application."""

import argparse
import logging
import sys
import threading
import time
from collections.abc import Callable

import uvicorn

from plan_labeler.app import (
    DEFAULT_ENTRY_PAGE,
    DIST_DIR,
    ENTRY_PAGE_ENV_VAR,
    VALID_ENTRY_PAGES,
    create_app,
    expected_entry_pages,
    resolve_entry_page,
)

# Set up logger
logger = logging.getLogger(__name__)

# Server configuration constants
DEFAULT_PORT = 8080


def start_server(
    port: int = DEFAULT_PORT,
    debug: bool = False,
    on_ready: Callable[[int], None] | None = None,
    entry_page: str | None = None,
) -> None:
    """
    Start the FastAPI server with uvicorn.

    Automatically retries with the next port if the current port is in use.

    Parameters
    ----------
    port : int, optional
        Port number to serve on, by default DEFAULT_PORT (8080).
    debug : bool, optional
        Enable debug mode with verbose logging, by default False.
    on_ready : callable, optional
        Callback function called with the port number when server is ready.
    entry_page : str or None, optional
        Built HTML entry page served at ``/``, by default None.
    """
    resolved_entry_page = resolve_entry_page(entry_page)
    app = create_app(debug=debug, entry_page=resolved_entry_page)

    if debug:
        logger.debug("🐛 Server debug mode enabled")
        logger.debug(f"📂 Serving static files from: {DIST_DIR}")

    logger.info(f"🚀 Plan Labeler server starting on http://localhost:{port}")
    logger.info(f"📁 API documentation available at http://localhost:{port}/docs")

    # Track if port binding failed
    port_in_use = threading.Event()

    # Configure uvicorn logging
    # In normal mode, completely hide uvicorn's internal messages
    # In debug mode, show everything
    uvicorn_log_level = "debug" if debug else "critical"

    # Run uvicorn in a separate thread
    def run_server() -> None:
        """Run the uvicorn server in a thread."""
        try:
            uvicorn.run(
                app,
                host="0.0.0.0",
                port=port,
                log_level=uvicorn_log_level,
                access_log=debug,
            )
        except SystemExit as e:
            # uvicorn calls sys.exit(1) when it cannot bind to the port
            # Check if this is specifically a port binding error (errno 98)
            cause = e.__cause__ or e.__context__
            while cause is not None:
                if isinstance(cause, OSError) and cause.errno == 98:  # noqa: PLR2004
                    # Port is in use - show our friendly message
                    logger.warning(
                        f"⚠️  Port {port} is already in use. Trying port {port + 1}..."
                    )
                    port_in_use.set()
                    return
                cause = cause.__cause__ or cause.__context__
            # Different error - re-raise
            raise

    server_thread = threading.Thread(target=run_server, daemon=True)
    server_thread.start()

    # Wait a moment for server to start (or fail)
    time.sleep(1.5)

    # Check if port binding failed
    if port_in_use.is_set():
        # Port was in use - retry with next port
        start_server(
            port + 1,
            debug=debug,
            on_ready=on_ready,
            entry_page=resolved_entry_page,
        )
        return

    # Check if server is still running
    if not server_thread.is_alive():
        # Server thread died unexpectedly
        logger.exception("❌ Error starting server")
        sys.exit(1)

    # Server is running successfully
    logger.info("✅ Server ready! Press Ctrl+C to stop.")

    # Notify caller that server is ready
    if on_ready:
        on_ready(port)

    # Wait for server thread (blocks until Ctrl+C or error)
    try:
        server_thread.join()
    except KeyboardInterrupt:
        logger.info("\n🛑 Server stopped.")


def _has_build() -> bool:
    """Check if all expected React entry pages have been built."""
    if not DIST_DIR.exists():
        logger.error("❌ React app not built. Please run 'npm run build' first.")
        logger.info("💡 Or run 'bridgeplan-to-model --rebuild' to build automatically.")
        return False
    for entry in expected_entry_pages():
        if not (DIST_DIR / entry).is_file():
            logger.error(
                f"❌ Entry page '{entry}' not built. Please run 'npm run build' first."
            )
            logger.info(
                "💡 Or run 'bridgeplan-to-model --rebuild' to build automatically."
            )
            return False
    return True


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    """
    Parse command-line arguments for standalone server execution.

    Parameters
    ----------
    argv : list[str] or None, optional
        Argument list to parse. Defaults to ``sys.argv[1:]``.

    Returns
    -------
    argparse.Namespace
        Parsed CLI options.
    """
    parser = argparse.ArgumentParser(
        description="Start the geo-labeler FastAPI server."
    )
    parser.add_argument(
        "--port",
        type=int,
        default=DEFAULT_PORT,
        help=f"Port number to listen on (default: {DEFAULT_PORT}).",
    )
    parser.add_argument(
        "--debug",
        action="store_true",
        help="Enable debug mode with verbose logging.",
    )
    parser.add_argument(
        "--entry-page",
        choices=VALID_ENTRY_PAGES,
        default=None,
        help=(
            "Built HTML page served at '/' "
            f"(defaults to ${ENTRY_PAGE_ENV_VAR} or {DEFAULT_ENTRY_PAGE})."
        ),
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    """
    Run the standalone FastAPI server.

    Parameters
    ----------
    argv : list[str] or None, optional
        Command-line arguments. Defaults to ``sys.argv[1:]``.
    """
    args = _parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.debug else logging.INFO,
        format="%(message)s",
        handlers=[logging.StreamHandler(sys.stdout)],
    )

    if not _has_build():
        sys.exit(1)
    start_server(
        port=args.port,
        debug=args.debug,
        entry_page=args.entry_page,
    )


if __name__ == "__main__":
    main()
