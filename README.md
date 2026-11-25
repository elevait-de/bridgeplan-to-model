# BridgePlan to Model (`geo-labeler`)

BridgePlan to Model is a web application for turning 2D bridge engineering drawings (PDFs and raster images) into 3D IFC4 bridge deck models. It runs a local Python (FastAPI) backend and a React/TypeScript frontend.

## What It Does

The guided workflow walks through each step on the drawing:

1. **Upload plan**: Load a PDF page or image (PNG, JPG, TIFF, BMP, GIF, WEBP).
2. **Calibrate scale**: Pick two points on a known dimension to compute pixels per meter.
3. **Bridge axis**: Mark the longitudinal bridge axis.
4. **Road axis**: Mark the crossed road or obstacle axis to derive skew angles at the abutments.
5. **Cross-section**: Crop the cross-section from the plan and extract its closed polygon either with built-in line extraction or optional CrossSectAI (SAM 2.1 Tiny + optional YOLOv8 crop tightening), or supply/edit a rectangular or GeoJSON profile.
6. **Georeferencing (optional)**: Tie two plan points to real-world coordinates (and an optional CRS tag) to place the model in world space.
7. **3D preview, IFC4 export, and benchmark**: Inspect the generated deck in Three.js, download an IFC4 file (`IfcBuildingElementProxy` with oblique abutment faces), and optionally compare its geometry against a reference IFC file.

## Requirements

- **Python 3.12+**
- **Node.js 20.19+** (or **22.12+**) and **npm**
- **Docker** with Compose v2 (optional, for containerized runs)

## Quick Start

### Option 1: Using `uv` (Recommended)

```bash
uv run bridgeplan-to-model
```

Other flags:

```bash
uv run bridgeplan-to-model --debug     # verbose logging
uv run bridgeplan-to-model --rebuild   # reinstall npm packages and rebuild frontend
uv run geo-labeler                     # opens the root entry page
```

### Option 2: Using `pip` / Conda

Create a Python 3.12+ environment (for example via `conda env create -f environment.yml && conda activate plan-labeler`), or install into your active virtualenv:

```bash
pip install -e .
bridgeplan-to-model
```

On Windows, you can also use `start.bat` or `start.ps1` (pass `-Rebuild` to force a frontend rebuild).

The startup commands verify Node.js/npm, install frontend dependencies in `web/` if missing, build `web/dist/` if needed, start the FastAPI server on port `8080`, and open the browser.

### Option 3: Docker

The container image bundles the built frontend, the IFC benchmark extra, and CPU-only CrossSectAI with SAM 2.1 Tiny weights. It listens on port `8080` and runs as UID `1000`.

```bash
docker compose up --build
```

Or build and run directly:

```bash
docker build -t geo-labeler:latest .
docker run --rm -p 8080:8080 -v "$(pwd)/data:/app/data" geo-labeler:latest
```

Once running, open `http://localhost:8080/` (API docs at `http://localhost:8080/docs`, health check at `http://localhost:8080/api/health`).

## Optional: CrossSectAI Cross-Section Detection

Cross-section crops can be analyzed with the vendored CrossSectAI pipeline in `vendor/crosssectai/`. Its machine-learning dependencies stay isolated in the `crosssectai` optional extra.

### Setup with `uv`

Requires Python 3.12+, `uv`, `git`, and ~5 GB free disk space:

```bash
uv run --extra crosssectai plan-labeler-crosssectai-setup
```

This installs the extra and downloads the SAM 2.1 Tiny checkpoint to `vendor/crosssectai/weights/sam2.1_hiera_tiny.pt` (use `--skip-model-download` to skip the weight download).

### Setup with `pip`

```bash
SAM2_BUILD_CUDA=0 pip install -e ".[crosssectai]"
mkdir -p vendor/crosssectai/weights
curl -L -o vendor/crosssectai/weights/sam2.1_hiera_tiny.pt \
  https://dl.fbaipublicfiles.com/segment_anything_2/092824/sam2.1_hiera_tiny.pt
```

(`SAM2_BUILD_CUDA=0` skips compiling SAM 2's optional CUDA extension; `sam-2` is pulled from Git because it is not on PyPI.)

### Running with CrossSectAI

```bash
uv run --extra crosssectai bridgeplan-to-model --rebuild
```

CPU inference is the default and can take tens of seconds per crop. On a CUDA-capable host, adjust `vendor/crosssectai/default.yaml` to use `cuda:0`.

Each successful detection saves a reproducibility bundle (`crop.png`, `request.json`, `result.geojson`) under `data/detection/<crop-name>-<timestamp>/`.

### Template-Fitting Limitation

CrossSectAI's template output fits the extracted mask to one of the bundled parametric templates (slab, T-girder, or tapered T-girder). Drawings with kerbs, local steps, or asymmetric edges outside those template families will lose unrepresentable detail in the template candidate; select the extracted contour candidate directly when you need the raw as-drawn profile.

## Optional: IFC Model Benchmark

The export step can compare the generated bridge deck against a reference IFC file. It tessellates both models, selects reference objects whose name contains `Überbau` by default (configurable), excludes generated helper solids (`_Querschnitt_Mitte`, `_Strassenachse`, `_Brueckenachse`), and reports surface distance, F-score, bounding-box overlap, and dimension differences.

Placement error and shape error are reported separately so a non-georeferenced model does not drown shape accuracy in world-coordinate offset. In the 3D preview, `Weltlage` shows true relative placement while `Best-Fit` aligns the reference onto the deck.

Install the optional numerical extra and run via UI or CLI:

```bash
uv run --extra benchmark bridgeplan-to-model --rebuild

uv run --extra benchmark bridgeplan-benchmark \
  generated.ifc \
  /path/to/reference.ifc \
  --align pca
```

Use `--ref-name-contains` if the reference superstructure uses a different name.

## Development

### Backend (Python)

```bash
uv sync --extra develop
# or: pip install -e ".[develop]"

nox                # default sessions: pre_commit, lint, type_check, test, web-check
nox -s lint        # ruff check
nox -s format      # ruff format + fix
nox -s type_check  # mypy src
nox -s test        # pytest
nox -s docker-build
nox -s docker-run
```

### Frontend (TypeScript / React)

```bash
cd web
npm install
npm run dev        # Vite dev server at http://localhost:3000 (proxies /api to :8080)
npm run build      # TypeScript check + production build in web/dist/
npm run check      # ESLint + tsc --noEmit
npm test           # Vitest unit tests
```

## Project Structure

```text
.
├── src/plan_labeler/        # FastAPI app, server CLI, IFC generator, IFC benchmark, CrossSectAI bridge
├── vendor/crosssectai/      # Vendored CrossSectAI pipeline, templates, and YOLOv8 weights
├── web/                     # React 19 + TypeScript + Vite + Tailwind + Three.js frontend
├── tests/                   # Pytest backend and CrossSectAI tests
├── Dockerfile               # Multi-stage CPU demonstrator image
├── compose.yaml             # Local Docker Compose definition
├── noxfile.py               # Lint, type-check, test, and Docker automation
└── pyproject.toml           # Python package metadata, dependencies, and tool configuration
```

## Versioning

Versions are derived automatically from git tags via `setuptools-scm` (`bridgeplan-to-model --version`).

## License and Third-Party Notices

This repository is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** (see `LICENSE`), because the optional CrossSectAI crop-box detection integrates `ultralytics` (YOLOv8) and bundles `vendor/crosssectai/weights/yolov8m_multi.pt`.

Third-party components included or installed by optional extras:

- **CrossSectAI** (`vendor/crosssectai/`): MIT License, Copyright (c) 2025 Informatik im Bauwesen // Computing in Engineering (`vendor/crosssectai/LICENSE`).
- **Segment Anything 2 (`sam-2`)**: Apache License 2.0 (installed by the `crosssectai` extra; weights downloaded at setup or image build time).
- **IfcOpenShell**: LGPL-3.0-or-later.
- **Ultralytics (`ultralytics`)**: AGPL-3.0 (or Ultralytics Enterprise license).
