"""geo-labeler launcher CLI entry point."""

from plan_labeler.main import run_app


def main() -> None:
    """Run the shared server and open the tool launcher."""
    run_app(
        app_name="geo-labeler",
        description="geo-labeler - Choose a plan workflow",
        enable_rebuild_flag=True,
    )
