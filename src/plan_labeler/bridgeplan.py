"""BridgePlan to Model - CLI entry point.

Starts the shared web server and opens the bridge-axis / IFC generation UI
at ``/bridge.html`` (Linux equivalent of ``start.ps1``).
"""

from plan_labeler.main import run_app


def main() -> None:
    """Run BridgePlan to Model."""
    run_app(
        app_name="BridgePlan to Model",
        description=(
            "BridgePlan to Model - Generate IFC bridge models from plan documents"
        ),
        open_path="bridge.html",
        enable_rebuild_flag=True,
    )


if __name__ == "__main__":
    main()
