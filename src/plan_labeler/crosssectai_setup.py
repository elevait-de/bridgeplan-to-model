"""CLI command for preparing the optional CrossSectAI integration."""

import argparse

from plan_labeler.crosssectai import CrossSectAIError, setup_crosssectai


def main() -> None:
    """Install CrossSectAI dependencies and optionally download SAM weights."""
    parser = argparse.ArgumentParser(
        description="Set up the CrossSectAI cross-section detection integration."
    )
    parser.add_argument(
        "--skip-model-download",
        action="store_true",
        help="Install dependencies but do not download the SAM 2.1 Tiny checkpoint.",
    )
    args = parser.parse_args()
    try:
        setup_crosssectai(download_model=not args.skip_model_download)
    except CrossSectAIError as exc:
        parser.error(str(exc))
    print("CrossSectAI is ready.")


if __name__ == "__main__":
    main()
