"""Utility functions and constants for Plan Labeler."""

import logging
import subprocess
from pathlib import Path

logger = logging.getLogger(__name__)


def run_command(
    command: str, cwd: Path | None = None, check: bool = True
) -> tuple[bool, str, str]:
    """Run a command and return the result.

    Parameters
    ----------
    command : str
        The command to run.
    cwd : Path or None, optional
        Working directory for the command.
    check : bool, optional
        Whether to check the return code (default: True).

    Returns
    -------
    tuple[bool, str, str]
        Tuple of (success, stdout, stderr).
    """
    logger.debug(f"Running command: {command}")
    if cwd:
        logger.debug(f"Working directory: {cwd}")

    try:
        result: subprocess.CompletedProcess[str] | subprocess.CalledProcessError
        result = subprocess.run(
            command, shell=True, cwd=cwd, check=check, capture_output=True, text=True
        )
    except subprocess.CalledProcessError as e:
        result = e  # CalledProcessError has same attributes as CompletedProcess

    # Log the result (works for both CompletedProcess and CalledProcessError)
    logger.debug(f"Command exit code: {result.returncode}")
    if result.stdout:
        logger.debug(f"Command stdout: {result.stdout}")
    if result.stderr:
        logger.debug(f"Command stderr: {result.stderr}")

    return result.returncode == 0, result.stdout, result.stderr
