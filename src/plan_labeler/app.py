"""FastAPI application for geo-labeler."""

import importlib
import importlib.util
import io
import json
import logging
import os
import re

import fastapi
import fastapi.responses
import fastapi.staticfiles
from pydantic import BaseModel

from plan_labeler import PROJECT_ROOT
from plan_labeler.crosssectai import (
    CrossSectAIError,
    detect_cross_sections,
    ensure_ready,
    propose_composite_contour,
    propose_cross_section_box,
)

logger = logging.getLogger(__name__)


class _BridgeAxisRequest(BaseModel):
    """Request body for POST /api/ifc."""

    point1: tuple[float, float]
    point2: tuple[float, float]
    px_per_meter: float
    bridge_name: str = "Bruecke"
    origin_x: float = 0.0
    origin_y: float = 0.0
    origin_z: float = 0.0
    side_offset_m: float = 0.0
    road_axis_angle_rad: float | None = None
    profile_width_m: float = 10.0
    profile_height_m: float = 1.0
    profile_points_m: list[list[float]] | None = None
    crs: str | None = None
    world_point1: tuple[float, float] | None = None
    world_point2: tuple[float, float] | None = None


class _CrossSectionMergeRequest(BaseModel):
    """Crop-local polygon rings requested for an explicit geometric union."""

    rings: list[list[tuple[float, float]]]


class _CrossSectionRefinementRequest(BaseModel):
    """Crop-local rings for a user-confirmed refinement operation."""

    baseline: list[tuple[float, float]]
    proposal: list[tuple[float, float]]
    operation: str


def _generate_ifc_bytes(request: _BridgeAxisRequest) -> bytes:
    """Generate IFC bytes from a validated API request."""
    from plan_labeler.ifc_generator import generate_bridge_ifc

    return generate_bridge_ifc(
        point1=request.point1,
        point2=request.point2,
        px_per_meter=request.px_per_meter,
        bridge_name=request.bridge_name,
        origin_x=request.origin_x,
        origin_y=request.origin_y,
        origin_z=request.origin_z,
        side_offset_m=request.side_offset_m,
        road_axis_angle_rad=request.road_axis_angle_rad,
        profile_width_m=request.profile_width_m,
        profile_height_m=request.profile_height_m,
        profile_points_m=request.profile_points_m,
        crs=request.crs,
        world_point1=request.world_point1,
        world_point2=request.world_point2,
    )


# Configuration
DIST_DIR = PROJECT_ROOT / "web" / "dist"
STORAGE_DIR = PROJECT_ROOT / "data"
HAS_LABELER = importlib.util.find_spec("plan_labeler.labeler_routes") is not None
INDEX_ENTRY_PAGE = "index.html"
BRIDGE_ENTRY_PAGE = "bridge.html"
LABELER_ENTRY_PAGE = "labeler/index.html"
DEFAULT_ENTRY_PAGE = INDEX_ENTRY_PAGE if HAS_LABELER else BRIDGE_ENTRY_PAGE
ENTRY_PAGE_ENV_VAR = "GEO_LABELER_ENTRY_PAGE"
VALID_ENTRY_PAGES = (
    (INDEX_ENTRY_PAGE, BRIDGE_ENTRY_PAGE, LABELER_ENTRY_PAGE)
    if HAS_LABELER
    else (INDEX_ENTRY_PAGE, BRIDGE_ENTRY_PAGE)
)
MIN_MERGE_REGIONS = 2
NEARBY_EXTENSION_GAP_PX = 12
EXTENSION_SIMPLIFY_TOLERANCE_PX = 3


def expected_entry_pages() -> tuple[str, ...]:
    """
    Return the built HTML entry pages expected in ``DIST_DIR``.

    Returns
    -------
    tuple[str, ...]
        Relative HTML entry page paths under ``DIST_DIR``.
    """
    return VALID_ENTRY_PAGES


def resolve_entry_page(entry_page: str | None = None) -> str:
    """
    Resolve and validate the HTML entry page served at ``/``.

    Parameters
    ----------
    entry_page : str or None, optional
        Explicit HTML path relative to ``DIST_DIR``. When ``None``, falls back
        to ``GEO_LABELER_ENTRY_PAGE`` or ``DEFAULT_ENTRY_PAGE``.

    Returns
    -------
    str
        Validated relative HTML path inside ``DIST_DIR``.

    Raises
    ------
    ValueError
        If the configured entry page is not one of ``VALID_ENTRY_PAGES``.
    """
    resolved = entry_page or os.environ.get(ENTRY_PAGE_ENV_VAR) or DEFAULT_ENTRY_PAGE
    if resolved not in VALID_ENTRY_PAGES:
        valid_options = ", ".join(VALID_ENTRY_PAGES)
        msg = f"Unsupported entry page {resolved!r}. Expected one of: {valid_options}"
        raise ValueError(msg)
    return resolved


def create_app(  # noqa: PLR0915
    debug: bool = False,
    entry_page: str | None = None,
) -> fastapi.FastAPI:
    """
    Create and configure FastAPI application.

    Parameters
    ----------
    debug : bool, optional
        Enable debug mode, by default False.
    entry_page : str or None, optional
        Built HTML entry page served at ``/``, by default None (resolves via
        ``GEO_LABELER_ENTRY_PAGE`` or ``DEFAULT_ENTRY_PAGE``).

    Returns
    -------
    fastapi.FastAPI
        Configured FastAPI application instance.

    Raises
    ------
    ValueError
        If ``entry_page`` is not one of ``VALID_ENTRY_PAGES``.
    """
    resolved_entry_page = resolve_entry_page(entry_page)
    app = fastapi.FastAPI(
        title="BridgePlan to Model API",
        description=(
            "API for calibrating bridge plans, extracting cross-sections, "
            "and generating IFC4 models"
        ),
        version="0.1.0",
        debug=debug,
    )

    if HAS_LABELER:
        labeler_routes = importlib.import_module("plan_labeler.labeler_routes")
        app.include_router(labeler_routes.build_labeler_router(STORAGE_DIR))

    # API Routes
    @app.post("/api/convert")
    async def convert_image(file: fastapi.UploadFile) -> fastapi.Response:
        """
        Convert an uploaded image (e.g. TIF/TIFF) to PNG.

        Parameters
        ----------
        file : fastapi.UploadFile
            The uploaded image file.

        Returns
        -------
        fastapi.Response
            PNG image bytes.
        """
        try:
            from PIL import Image

            content = await file.read()
            image = Image.open(io.BytesIO(content))
            image = (
                image.convert("RGBA")
                if image.mode in ("RGBA", "LA")
                else image.convert("RGB")
            )
            output = io.BytesIO()
            image.save(output, format="PNG")
            logger.info(f"Converted {file.filename} ({file.content_type}) to PNG")
            return fastapi.Response(content=output.getvalue(), media_type="image/png")
        except Exception as exc:
            logger.exception("Image conversion failed")
            raise fastapi.HTTPException(status_code=422, detail=str(exc)) from exc

    @app.post("/api/ifc")
    async def generate_ifc(request: _BridgeAxisRequest) -> fastapi.Response:
        """Generate an IFC4 file from bridge axis data and return it as a download.

        Parameters
        ----------
        request : _BridgeAxisRequest
            Bridge axis points in pixel coordinates, scale ratio, and name.

        Returns
        -------
        fastapi.Response
            IFC file as a downloadable binary response.
        """
        try:
            ifc_bytes = _generate_ifc_bytes(request)
            safe_name = re.sub(r"[^\w\-.]", "_", request.bridge_name)
            filename = f"bruecke_{safe_name}.ifc"
            return fastapi.Response(
                content=ifc_bytes,
                media_type="application/x-step",
                headers={"Content-Disposition": f'attachment; filename="{filename}"'},
            )
        except ValueError as exc:
            raise fastapi.HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:
            logger.exception("IFC generation failed")
            raise fastapi.HTTPException(status_code=500, detail=str(exc)) from exc

    @app.post("/api/ifc/inventory")
    async def inventory_ifc(reference: fastapi.UploadFile) -> dict[str, object]:
        """List geometric products in an uploaded reference IFC."""
        if not reference.filename or not reference.filename.casefold().endswith(".ifc"):
            raise fastapi.HTTPException(
                status_code=415,
                detail="Die Referenz muss eine IFC-Datei sein.",
            )
        reference_bytes = await reference.read()
        if not reference_bytes:
            raise fastapi.HTTPException(
                status_code=422,
                detail="Die IFC-Referenzdatei ist leer.",
            )
        try:
            from plan_labeler.ifc_benchmark import list_ifc_products

            return list_ifc_products(reference_bytes).to_dict()
        except Exception as exc:
            logger.exception("IFC inventory failed")
            raise fastapi.HTTPException(status_code=500, detail=str(exc)) from exc

    @app.post("/api/ifc/benchmark")
    async def benchmark_ifc(  # noqa: PLR0913
        reference: fastapi.UploadFile,
        generation_request: str = fastapi.Form(),
        ref_name_contains: str = fastapi.Form(default="Überbau"),
        ref_metric_global_ids: str = fastapi.Form(default="[]"),
        ref_render_global_ids: str = fastapi.Form(default="[]"),
        samples: int = fastapi.Form(default=10_000),
        align: str = fastapi.Form(default="pca"),
        include_overlay: bool = fastapi.Form(default=True),
    ) -> dict[str, object]:
        """Compare a generated bridge model with an uploaded reference IFC."""
        if not reference.filename or not reference.filename.casefold().endswith(".ifc"):
            raise fastapi.HTTPException(
                status_code=415,
                detail="Die Referenz muss eine IFC-Datei sein.",
            )
        reference_bytes = await reference.read()
        if not reference_bytes:
            raise fastapi.HTTPException(
                status_code=422,
                detail="Die IFC-Referenzdatei ist leer.",
            )
        try:
            metric_ids = (
                json.loads(ref_metric_global_ids) if ref_metric_global_ids else []
            )
            render_ids = (
                json.loads(ref_render_global_ids) if ref_render_global_ids else []
            )
        except json.JSONDecodeError as exc:
            raise fastapi.HTTPException(
                status_code=422,
                detail="Reference selections must be JSON arrays of GlobalId strings.",
            ) from exc
        if not all(
            isinstance(selection, list)
            and all(isinstance(item, str) for item in selection)
            for selection in (metric_ids, render_ids)
        ):
            raise fastapi.HTTPException(
                status_code=422,
                detail="Reference selections must be JSON arrays of GlobalId strings.",
            )
        try:
            from plan_labeler.ifc_benchmark import compare_ifc_models

            request = _BridgeAxisRequest.model_validate_json(generation_request)
            report = compare_ifc_models(
                _generate_ifc_bytes(request),
                reference_bytes,
                ref_name_contains=ref_name_contains or None,
                ref_metric_global_ids=set(metric_ids) or None,
                ref_render_global_ids=set(render_ids) or None,
                n_samples=samples,
                align="pca" if align == "pca" else "none",
                include_overlay=include_overlay,
            )
            return report.to_dict()
        except RuntimeError as exc:
            raise fastapi.HTTPException(status_code=503, detail=str(exc)) from exc
        except ValueError as exc:
            raise fastapi.HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:
            logger.exception("IFC benchmark failed")
            raise fastapi.HTTPException(status_code=500, detail=str(exc)) from exc

    @app.post("/api/cross-section/detect")
    async def detect_cross_section(
        file: fastapi.UploadFile,
        prompt_points: str | None = fastapi.Form(default=None),
        closure_lines: str | None = fastapi.Form(default=None),
        approach: str = fastapi.Form(default="line"),
    ) -> dict[str, object]:
        """Detect cross-section polygons in an uploaded PNG crop."""
        if file.content_type not in {"image/png", "application/octet-stream"}:
            raise fastapi.HTTPException(
                status_code=415,
                detail="CrossSectAI accepts PNG images only.",
            )
        content = await file.read()
        if not content:
            raise fastapi.HTTPException(
                status_code=422, detail="Uploaded image is empty."
            )
        try:
            points = json.loads(prompt_points) if prompt_points is not None else None
        except json.JSONDecodeError as exc:
            raise fastapi.HTTPException(
                status_code=422,
                detail="prompt_points must be a JSON array of crop-local points.",
            ) from exc
        try:
            closures = json.loads(closure_lines) if closure_lines is not None else None
        except json.JSONDecodeError as exc:
            raise fastapi.HTTPException(
                status_code=422,
                detail=(
                    "closure_lines must be a JSON array of crop-local line endpoints."
                ),
            ) from exc
        try:
            return detect_cross_sections(
                content,
                file.filename or "cross_section.png",
                points,
                closures,
                approach,
            )
        except CrossSectAIError as exc:
            logger.info("Cross-section detection unavailable: %s", exc)
            raise fastapi.HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:
            logger.exception("Cross-section detection failed")
            raise fastapi.HTTPException(status_code=500, detail=str(exc)) from exc

    @app.post("/api/cross-section/propose-box")
    async def propose_cross_section_crop_box(
        file: fastapi.UploadFile,
    ) -> dict[str, object]:
        """Tighten an uploaded crop to the YOLO cross-section box."""
        if file.content_type not in {"image/png", "application/octet-stream"}:
            raise fastapi.HTTPException(
                status_code=415,
                detail="CrossSectAI accepts PNG images only.",
            )
        content = await file.read()
        if not content:
            raise fastapi.HTTPException(
                status_code=422, detail="Uploaded image is empty."
            )
        try:
            return propose_cross_section_box(content)
        except CrossSectAIError as exc:
            logger.info("Cross-section box proposal unavailable: %s", exc)
            raise fastapi.HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:
            logger.exception("Cross-section box proposal failed")
            raise fastapi.HTTPException(status_code=500, detail=str(exc)) from exc

    @app.post("/api/cross-section/merge")
    async def merge_cross_section_regions(
        request: _CrossSectionMergeRequest,
    ) -> dict[str, list[list[float]]]:
        """Merge touching detected regions without bridging a genuine drawing gap."""
        if len(request.rings) < MIN_MERGE_REGIONS:
            raise fastapi.HTTPException(
                status_code=422,
                detail="Select at least two regions to merge.",
            )
        try:
            from shapely.geometry import Polygon
            from shapely.ops import unary_union

            polygons = [Polygon(ring) for ring in request.rings]
        except (TypeError, ValueError) as exc:
            raise fastapi.HTTPException(
                status_code=422,
                detail="Each region must contain a valid polygon ring.",
            ) from exc
        if any(
            polygon.is_empty or polygon.geom_type != "Polygon" or polygon.area <= 0
            for polygon in polygons
        ):
            raise fastapi.HTTPException(
                status_code=422,
                detail="Each region must contain at least three non-collinear points.",
            )
        merged = unary_union(
            [polygon if polygon.is_valid else polygon.buffer(0) for polygon in polygons]
        )
        if merged.is_empty or merged.geom_type != "Polygon":
            raise fastapi.HTTPException(
                status_code=422,
                detail=(
                    "The selected regions do not touch. Keep them separate or correct "
                    "the detection points."
                ),
            )
        return {
            "ring": [[float(x), float(y)] for x, y in list(merged.exterior.coords)[:-1]]
        }

    @app.post("/api/cross-section/refine")
    async def refine_cross_section(
        request: _CrossSectionRefinementRequest,
    ) -> dict[str, list[list[list[float]]]]:
        """Apply a deliberate add/remove operation to an already reviewed polygon."""
        if request.operation not in {"extend", "remove"}:
            raise fastapi.HTTPException(
                status_code=422,
                detail="operation must be either 'extend' or 'remove'.",
            )
        try:
            from shapely.geometry import Polygon

            baseline = Polygon(request.baseline)
            proposal = Polygon(request.proposal)
        except (TypeError, ValueError) as exc:
            raise fastapi.HTTPException(
                status_code=422,
                detail="Baseline and proposal must be valid polygon rings.",
            ) from exc
        if any(
            polygon.is_empty or polygon.area <= 0 for polygon in (baseline, proposal)
        ):
            raise fastapi.HTTPException(
                status_code=422,
                detail=(
                    "Baseline and proposal must contain at least three "
                    "non-collinear points."
                ),
            )
        baseline = baseline if baseline.is_valid else baseline.buffer(0)
        proposal = proposal if proposal.is_valid else proposal.buffer(0)
        if request.operation == "extend":
            if baseline.distance(proposal) <= NEARBY_EXTENSION_GAP_PX:
                # Join close detector compartments while leaving genuinely separated
                # profiles as independent polygons.
                buffer_distance = NEARBY_EXTENSION_GAP_PX / 2
                refined = (
                    baseline.buffer(buffer_distance, quad_segs=1)
                    .union(proposal.buffer(buffer_distance, quad_segs=1))
                    .buffer(-buffer_distance, quad_segs=1)
                    .simplify(EXTENSION_SIMPLIFY_TOLERANCE_PX, preserve_topology=True)
                )
            else:
                refined = baseline.union(proposal)
        else:
            refined = baseline.difference(proposal)
        if refined.is_empty or refined.area <= 0:
            raise fastapi.HTTPException(
                status_code=422,
                detail="This refinement would not produce a non-empty polygon.",
            )
        geometries = (
            list(refined.geoms) if refined.geom_type == "MultiPolygon" else [refined]
        )
        return {
            "rings": [
                [[float(x), float(y)] for x, y in list(geometry.exterior.coords)[:-1]]
                for geometry in geometries
            ]
        }

    @app.post("/api/cross-section/composite")
    async def propose_cross_section_composite(
        file: fastapi.UploadFile,
        rings: str = fastapi.Form(...),
    ) -> dict[str, list[list[float]]]:
        """Preview a scan-aligned contour spanning selected profile compartments."""
        if file.content_type not in {"image/png", "application/octet-stream"}:
            raise fastapi.HTTPException(
                status_code=415,
                detail="Contour reconstruction accepts PNG images only.",
            )
        try:
            parsed_rings = json.loads(rings)
        except json.JSONDecodeError as exc:
            raise fastapi.HTTPException(
                status_code=422,
                detail="rings must be a JSON array of crop-local polygon rings.",
            ) from exc
        content = await file.read()
        if not content:
            raise fastapi.HTTPException(
                status_code=422, detail="Uploaded image is empty."
            )
        try:
            ring = propose_composite_contour(content, parsed_rings)
        except CrossSectAIError as exc:
            raise fastapi.HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:
            logger.exception("Cross-section composite proposal failed")
            raise fastapi.HTTPException(status_code=500, detail=str(exc)) from exc
        return {"ring": [[x, y] for x, y in ring]}

    @app.get("/api/cross-section/status")
    async def cross_section_status() -> dict[str, object]:
        """Report whether CrossSectAI is ready to analyze crops."""
        try:
            ensure_ready()
        except CrossSectAIError as exc:
            return {"ready": False, "detail": str(exc)}
        return {"ready": True}

    @app.get("/api/health")
    async def health_check() -> dict[str, str]:
        """
        Health check endpoint.

        Returns
        -------
        dict[str, str]
            Status information.
        """
        return {"status": "ok", "service": "plan-labeler"}

    # Serve React static files
    if DIST_DIR.exists():
        app.mount(
            "/assets",
            fastapi.staticfiles.StaticFiles(directory=DIST_DIR / "assets"),
            name="assets",
        )

        @app.get("/{full_path:path}")
        async def serve_spa(full_path: str) -> fastapi.responses.FileResponse:
            """
            Serve React SPA with client-side routing support.

            Parameters
            ----------
            full_path : str
                Requested path.

            Returns
            -------
            fastapi.responses.FileResponse
                HTML or static file response.
            """
            if not full_path:
                return fastapi.responses.FileResponse(DIST_DIR / resolved_entry_page)

            # Try to serve the requested file
            file_path = DIST_DIR / full_path
            if file_path.is_file():
                return fastapi.responses.FileResponse(file_path)

            # Vite emits the Plan Labeler entry as ``labeler/index.html``.
            # Resolve its canonical directory URL before the SPA fallback,
            # otherwise ``/labeler/`` reloads the root entry page.
            directory_index = file_path / "index.html"
            if directory_index.is_file():
                return fastapi.responses.FileResponse(directory_index)

            # Fall back to the configured entry page for client-side routing
            return fastapi.responses.FileResponse(DIST_DIR / resolved_entry_page)
    else:
        logger.warning(f"Static files directory not found: {DIST_DIR}")

    return app
