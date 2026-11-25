"""Detect a bridge cross-section from one crop and write GeoJSON."""

import argparse
from pathlib import Path

import cv2
import numpy as np
import yaml
from templates.slab_template import SlabTemplate
from templates.t_girder_template import TGirderTemplate
from templates.tapered_t_girder_template import TaperedTGirderTemplate
from tools.cross_section_detector import get_cross_section_detector
from tools.detection_summary import build_detection_summary
from tools.ink_matching import (
    create_ink_masks,
    ink_distance_transform,
    sample_contour_points,
    select_ink_mask_for_polygon,
)
from tools.line_extractor import LineExtractor
from tools.manual_crop import (
    refine_sam_crop_box,
    select_best_sam_mask,
    select_best_template,
)
from tools.mask_generator import MaskGenerator
from tools.parameter_extractor import ParameterExtractor
from tools.polygon_simplifier import PolygonSimplifier
from tools.template_outline_fitter import TemplateOutlineFitter
from tqdm import tqdm
from utils import general_utils

if __name__ == "__main__":
    parser = argparse.ArgumentParser()

    parser.add_argument(
        "-i",
        "--input",
        type=Path,
        required=True,
        help="Path to a PNG image or a folder containing PNG images.",
    )
    parser.add_argument(
        "-o", "--output", type=Path, required=True, help="Path to the output directory."
    )
    parser.add_argument(
        "-c",
        "--config",
        type=Path,
        default=Path("default.yaml"),
        help="Optional path to a configuration file (default: default.yaml).",
    )
    parser.add_argument(
        "--point",
        action="append",
        nargs=3,
        type=float,
        metavar=("X", "Y", "LABEL"),
        help=(
            "Crop-local SAM prompt point; LABEL is 1 for foreground or 0 for "
            "background."
        ),
    )
    parser.add_argument(
        "--approach",
        choices=("auto", "line", "sam"),
        default="auto",
        help=(
            "line reads the drawing only, sam segments directly, and auto tries "
            "the drawing extractor before SAM."
        ),
    )

    args = parser.parse_args()
    if (
        args.approach != "sam"
        and args.point
        and not any(label == 1 for _, _, label in args.point)
    ):
        parser.error("At least one --point must have LABEL 1 (foreground).")
    if args.point and any(label not in (0, 1) for _, _, label in args.point):
        parser.error("--point LABEL must be 0 (background) or 1 (foreground).")

    input_path = args.input
    output_dir = args.output
    config_file = args.config

    if input_path.is_file():
        if input_path.suffix.lower() == ".png":
            image_paths = [input_path]
        else:
            msg = f"The provided file is not a PNG image: {input_path}"
            raise ValueError(msg)
    elif input_path.is_dir():
        image_paths = [
            f for f in input_path.iterdir() if input_path.suffix.lower() == ".png"
        ]
    else:
        msg = f"The provided path does not exist: {input_path}"
        raise FileNotFoundError(msg)

    if not output_dir.exists():
        output_dir.mkdir(parents=True, exist_ok=True)

    with open(str(config_file)) as config_file:
        config = yaml.safe_load(config_file)

    # Init components
    line_config = config["LineExtractor"]
    if args.approach == "line":
        line_config["enabled"] = True
        line_config["sam_fallback"] = False
    elif args.approach == "sam":
        line_config["enabled"] = False
        line_config["sam_fallback"] = True
    contour_simplifier_config = config["ContourSimplifier"]
    contour_centerline_config = config["ContourCenterlineOffset"]
    contour_orthogonalizer_config = config["ContourOrthogonalizer"]
    outline_fitter_config = config["TemplateOutlineFitter"]
    recommendation_config = config["DetectionRecommendation"]
    mask_generator = None

    polygon_simplifier = PolygonSimplifier(
        factor_arclength=config["PolygonSimplifier"]["factor_arclength"],
        approx_method=cv2.CHAIN_APPROX_NONE,
    )
    outline_fitter = TemplateOutlineFitter()

    parameter_extractor = ParameterExtractor(
        weight_overlap=config["ParameterOptimizer"]["weight_overlap"],
        weight_distance=config["ParameterOptimizer"]["weight_distance"],
        weight_aspect_ratio=config["ParameterOptimizer"]["weight_aspect_ratio"],
        boundary_samples=config["ParameterOptimizer"]["boundary_samples"],
        ink_loss_weight=config["ParameterOptimizer"]["ink_loss_weight"],
        symmetric_loss_weight=config["ParameterOptimizer"]["symmetric_loss_weight"],
        truncation_distance=config["ParameterOptimizer"]["truncation_distance"],
        ciou_regularization_weight=config["ParameterOptimizer"][
            "ciou_regularization_weight"
        ],
    )
    line_extractor = LineExtractor(
        close_kernel_size=line_config["close_kernel_size"],
        component_join_kernel_size=line_config["component_join_kernel_size"],
        min_area_fraction=line_config["min_area_fraction"],
        min_ink_proxy_area_fraction=line_config["min_ink_proxy_area_fraction"],
        adaptive_block_size=line_config["adaptive_block_size"],
    )

    for img_path in tqdm(image_paths):
        img = cv2.imread(str(img_path))
        if img is None:
            msg = f"Could not read PNG image: {img_path}"
            raise ValueError(msg)

        tqdm.write(
            f"[crosssectai] crop={img_path.name} approach={args.approach} stage=extract"
        )
        geojson_features = []
        height, width = img.shape[:2]
        if args.point:
            prompt_points = args.point
        elif args.approach == "sam":
            prompt_points = []
        else:
            prompt_points = [(width / 2, height / 2, 1)]
        point_coords = None
        point_labels = None
        if prompt_points:
            point_coords = np.array(
                [(x, y) for x, y, _label in prompt_points],
                dtype=np.float32,
            )
            point_labels = np.array(
                [label for _x, _y, label in prompt_points], dtype=np.int32
            )
            if (
                (point_coords[:, 0] < 0).any()
                or (point_coords[:, 0] > width).any()
                or (point_coords[:, 1] < 0).any()
                or (point_coords[:, 1] > height).any()
            ):
                msg = "Prompt points must lie inside the crop image."
                raise ValueError(msg)

        extraction = (
            line_extractor.extract(
                img,
                point_coords=point_coords,
                point_labels=point_labels,
            )
            if line_config["enabled"]
            else None
        )
        reference_polygon = extraction.polygon if extraction else None
        reference_polygons = extraction.polygons if extraction else ()
        ink_mask = extraction.ink_mask if extraction else None
        contour_mask = extraction.contour_mask if extraction else None
        extraction_method = "line-drawing"
        line_extraction_reason = extraction.reason if extraction else None
        if reference_polygon is not None or reference_polygons:
            tqdm.write("[crosssectai] line-extraction=success")
        if (
            reference_polygons
            and contour_mask is not None
            and not np.any(point_labels == 0)
        ):
            shared_outline = line_extractor.reconstruct_shared_outline(
                contour_mask,
                ink_mask=ink_mask,
            )
            if shared_outline is not None:
                reference_polygon = shared_outline
                reference_polygons = ()
                extraction_method = "line-drawing-shared-outline"
                tqdm.write(
                    "[crosssectai] multi-region=auto-composite "
                    "result=single-outline template-fitting=enabled"
                )
        active_centerline_config = (
            {**contour_centerline_config, "local_alignment": False}
            if extraction_method == "line-drawing-shared-outline"
            else contour_centerline_config
        )
        if (
            reference_polygon is None
            and not reference_polygons
            and line_config["sam_fallback"]
        ):
            extraction_method = "sam" if args.approach == "sam" else "sam-fallback"
            # The visible crop is the prompt. A second YOLO pass on an already
            # tight strip truncates the girder, and local ink snapping then
            # pulls the simplified contour onto internal dimension strokes.
            active_centerline_config = {
                **contour_centerline_config,
                "local_alignment": False,
            }
            reason = extraction.reason if extraction else "line extraction is disabled"
            tqdm.write(f"[crosssectai] sam-fallback=started reason={reason}")
            if mask_generator is None:
                mask_generator = MaskGenerator(
                    sam_chkpt=config["MaskGenerator"]["sam_chkpt"],
                    sam_config=config["MaskGenerator"]["sam_config"],
                    device=config["MaskGenerator"]["device"],
                )
            yolo_model_path = Path(config["CrossSectionDetector"]["model"])
            yolo_detector = (
                get_cross_section_detector(str(yolo_model_path))
                if yolo_model_path.is_file()
                else None
            )
            mask_generator.set_image(img)
            sam_box = refine_sam_crop_box(
                img,
                yolo_detector,
                config,
                point_coords=point_coords,
                point_labels=point_labels,
            )
            tqdm.write(
                "[crosssectai] sam-box="
                f"{float(sam_box[0]):.0f},{float(sam_box[1]):.0f},"
                f"{float(sam_box[2]):.0f},{float(sam_box[3]):.0f}"
            )
            masks, scores, _logits = mask_generator.predict(
                box=sam_box,
                point_coords=point_coords,
                point_labels=point_labels,
                multimask_output=config["MaskGenerator"]["multimask"],
            )
            best_mask_index = select_best_sam_mask(
                masks,
                scores,
                box=sam_box,
                point_coords=point_coords,
                point_labels=point_labels,
            )
            if best_mask_index is not None:
                reference_polygon = polygon_simplifier.simplify(masks[best_mask_index])
                if reference_polygon is not None:
                    ink_mask = select_ink_mask_for_polygon(
                        reference_polygon,
                        create_ink_masks(
                            img,
                            close_kernel_size=line_config["close_kernel_size"],
                            adaptive_block_size=line_config["adaptive_block_size"],
                        ),
                    )
                    contour_mask = np.zeros(img.shape[:2], dtype=np.uint8)
                    contour_ring = np.rint(
                        np.asarray(reference_polygon.exterior.coords[:-1])
                    ).astype(np.int32)
                    cv2.polylines(
                        contour_mask,
                        [contour_ring],
                        isClosed=True,
                        color=1,
                        thickness=1,
                    )
                    tqdm.write("[crosssectai] sam-fallback=success")
        if reference_polygons:
            raw_features = []
            contour_features = []
            for region_index, region_polygon in enumerate(reference_polygons):
                component_provenance = extraction.component_provenance[region_index]
                direct_seed_count = extraction.component_direct_seed_counts[
                    region_index
                ]
                ink_proxied_seed_count = extraction.component_ink_proxied_seed_counts[
                    region_index
                ]
                component_rank = extraction.component_ranks[region_index]
                component_diagnostics = {
                    "component_provenance": component_provenance,
                    "direct_seed_count": direct_seed_count,
                    "ink_proxied_seed_count": ink_proxied_seed_count,
                    "component_rank": component_rank,
                }
                raw_feature = general_utils.polygon_to_geojson_feature(
                    region_polygon,
                    template_type=-1,
                    color="#64748b",
                    feature_index=100 + region_index,
                )
                raw_feature["properties"].update(
                    {
                        "name": f"Raw detection region {region_index + 1}",
                        "candidate": "raw",
                        "detection_mode": "multi-region",
                        "region_index": region_index,
                        "extraction_method": extraction_method,
                        "fit_diagnostics": {
                            "source": "original disconnected prompt-selected region",
                            "raw_vertex_count": len(region_polygon.exterior.coords) - 1,
                            **component_diagnostics,
                        },
                    }
                )
                raw_features.append(raw_feature)
                contour_polygon, contour_diagnostics = (
                    polygon_simplifier.simplify_polygon_for_editor(
                        region_polygon,
                        contour_simplifier_config,
                    )
                )
                if contour_polygon is None:
                    contour_polygon = region_polygon
                    contour_diagnostics["exported_vertex_count"] = (
                        len(region_polygon.exterior.coords) - 1
                    )
                    contour_diagnostics.update(
                        {
                            "local_alignment_safe": False,
                            "local_alignment_reason": "simplification-failed",
                        }
                    )
                if polygon_simplifier.is_safe_for_local_alignment(contour_diagnostics):
                    contour_polygon, centerline_diagnostics = (
                        polygon_simplifier.offset_polygon_to_ink_centerline(
                            contour_polygon,
                            ink_mask,
                            active_centerline_config,
                        )
                        if ink_mask is not None
                        else (contour_polygon, {"centerline_offset_px": 0.0})
                    )
                    contour_polygon, orthogonal_diagnostics = (
                        polygon_simplifier.prioritize_orthogonal_edges(
                            contour_polygon,
                            contour_orthogonalizer_config,
                        )
                    )
                else:
                    centerline_diagnostics = {
                        "centerline_offset_px": 0.0,
                        "centerline_postprocessing": "skipped-unsafe-contour",
                    }
                    orthogonal_diagnostics = {
                        "orthogonalized_edges": 0,
                        "orthogonal_postprocessing": "skipped-unsafe-contour",
                    }
                contour_diagnostics.update(centerline_diagnostics)
                contour_diagnostics.update(orthogonal_diagnostics)
                contour_feature = general_utils.polygon_to_geojson_feature(
                    contour_polygon,
                    template_type=-1,
                    color="#2563eb",
                    feature_index=region_index,
                )
                contour_feature["properties"].update(
                    {
                        "name": f"Smart contour region {region_index + 1}",
                        "candidate": "contour",
                        "detection_mode": "multi-region",
                        "region_index": region_index,
                        "extraction_method": extraction_method,
                        "fit_diagnostics": {
                            "source": "disconnected prompt-selected region",
                            **component_diagnostics,
                            **contour_diagnostics,
                        },
                    }
                )
                contour_features.append(contour_feature)
            tqdm.write(
                "[crosssectai] multi-region=success "
                f"regions={len(contour_features)} template-fitting=skipped"
            )
            general_utils.write_geojson_file(
                output_dir,
                img_path.stem,
                contour_features,
                alternatives={
                    "contour": contour_features,
                    "raw": raw_features,
                },
                detection_summary=build_detection_summary(
                    extraction_method=extraction_method,
                    line_extraction_reason=line_extraction_reason,
                    contour_diagnostics=contour_diagnostics,
                    template_objective_loss=None,
                    template_loss_threshold=recommendation_config[
                        "template_loss_threshold"
                    ],
                    region_count=len(contour_features),
                ),
            )
            continue
        if reference_polygon is None:
            reason = (
                extraction.reason
                if extraction
                else "No reference extraction method is enabled."
            )
            tqdm.write(f"Skipping {img_path.name}: {reason}")
            continue

        raw_detection_feature = general_utils.polygon_to_geojson_feature(
            reference_polygon,
            template_type=-1,
            color="#64748b",
            feature_index=3,
        )
        raw_detection_feature["properties"].update(
            {
                "name": "Raw detection",
                "candidate": "raw",
                "extraction_method": extraction_method,
                "fit_diagnostics": {
                    "source": "original extraction before contour cleanup",
                    "raw_vertex_count": len(reference_polygon.exterior.coords) - 1,
                },
            }
        )

        templates = (
            (0, SlabTemplate()),
            (1, TGirderTemplate()),
            (2, TaperedTGirderTemplate()),
        )
        tqdm.write(
            "[crosssectai] stage=template-fitting objective=boundary-to-ink templates=3"
        )
        template_class_id, template, final_parameters = select_best_template(
            reference_polygon,
            parameter_extractor,
            templates,
            ink_distance_map=ink_distance_transform(contour_mask),
            observed_contour_points=sample_contour_points(
                contour_mask,
                config["ParameterOptimizer"]["boundary_samples"],
            ),
            optimizer_options={
                "maxiter": config["ParameterOptimizer"]["maxiter"],
                "global_maxiter": config["ParameterOptimizer"]["global_maxiter"],
                "initial_temp": config["ParameterOptimizer"]["initial_temp"],
            },
        )
        final_loss = parameter_extractor.objective_loss(final_parameters, template)
        tqdm.write(
            "[crosssectai] template-fitting=success "
            f"template_class={template_class_id} objective_loss={final_loss:.6f}"
        )
        final_polygon = template.__class__.make_polygon_from_params(final_parameters)
        union_area = reference_polygon.union(final_polygon).area
        template_iou = (
            float(reference_polygon.intersection(final_polygon).area / union_area)
            if union_area > 0
            else 0.0
        )
        template_feature = general_utils.polygon_to_geojson_feature(
            final_polygon,
            template_class_id,
            config["General"]["final_polygon_color"],
            feature_index=0,
        )
        template_feature["properties"].update(
            {
                "candidate": "template",
                "extraction_method": extraction_method,
                "fit_diagnostics": {
                    "template_class": template_class_id,
                    "objective_loss": round(float(final_loss), 6),
                    "template_iou": round(template_iou, 4),
                },
            }
        )
        contour_polygon, contour_diagnostics = (
            polygon_simplifier.simplify_polygon_for_editor(
                reference_polygon,
                contour_simplifier_config,
            )
        )
        if contour_polygon is None:
            tqdm.write(
                "[crosssectai] contour-simplification=failed using=reference-polygon"
            )
            contour_polygon = reference_polygon
            contour_diagnostics["exported_vertex_count"] = (
                len(reference_polygon.exterior.coords) - 1
            )
            contour_diagnostics.update(
                {
                    "local_alignment_safe": False,
                    "local_alignment_reason": "simplification-failed",
                }
            )
        if polygon_simplifier.is_safe_for_local_alignment(contour_diagnostics):
            contour_polygon, centerline_diagnostics = (
                polygon_simplifier.offset_polygon_to_ink_centerline(
                    contour_polygon,
                    ink_mask,
                    active_centerline_config,
                )
                if ink_mask is not None
                else (contour_polygon, {"centerline_offset_px": 0.0})
            )
            contour_polygon, orthogonal_diagnostics = (
                polygon_simplifier.prioritize_orthogonal_edges(
                    contour_polygon,
                    contour_orthogonalizer_config,
                )
            )
        else:
            centerline_diagnostics = {
                "centerline_offset_px": 0.0,
                "centerline_postprocessing": "skipped-unsafe-contour",
            }
            orthogonal_diagnostics = {
                "orthogonalized_edges": 0,
                "orthogonal_postprocessing": "skipped-unsafe-contour",
            }
        contour_diagnostics.update(centerline_diagnostics)
        contour_diagnostics.update(orthogonal_diagnostics)
        tqdm.write(
            "[crosssectai] contour-simplification=success "
            f"vertices={contour_diagnostics['raw_vertex_count']}"
            f"->{contour_diagnostics['exported_vertex_count']} "
            f"epsilon_px={contour_diagnostics.get('epsilon_px', 'n/a')} "
            f"cap_satisfied={contour_diagnostics.get('cap_satisfied', 'n/a')}"
        )
        contour_feature = general_utils.polygon_to_geojson_feature(
            contour_polygon,
            template_type=-1,
            color="#2563eb",
            feature_index=1,
        )
        contour_feature["properties"].update(
            {
                "name": "Exact drawing outline",
                "candidate": "contour",
                "extraction_method": extraction_method,
                "fit_diagnostics": {
                    "source": "prompt-selected drawing region",
                    **contour_diagnostics,
                },
            }
        )
        alternatives = {
            "contour": [contour_feature],
            "raw": [raw_detection_feature],
        }
        outline_polygon, outline_diagnostics = (
            outline_fitter.fit(contour_polygon, ink_mask, outline_fitter_config)
            if ink_mask is not None
            else (None, {})
        )
        contour_vertex_count = len(contour_polygon.exterior.coords) - 1
        if (
            outline_polygon is not None
            and len(outline_polygon.exterior.coords) - 1 < contour_vertex_count
        ):
            outline_feature = general_utils.polygon_to_geojson_feature(
                outline_polygon,
                template_type=-1,
                color="#7c3aed",
                feature_index=2,
            )
            outline_feature["properties"].update(
                {
                    "name": "Simplified drawing outline",
                    "candidate": "template-aligned",
                    "extraction_method": extraction_method,
                    "fit_diagnostics": {
                        "source": "traced drawing turns aligned to ink centerlines",
                        **outline_diagnostics,
                    },
                }
            )
            alternatives["template-aligned"] = [outline_feature]
            tqdm.write(
                "[crosssectai] template-outline=success "
                f"vertices={outline_diagnostics['template_vertex_count']}"
                f"->{outline_diagnostics['exported_vertex_count']} "
                f"splits={outline_diagnostics['split_count']}"
            )
        else:
            tqdm.write(
                "[crosssectai] template-outline=skipped "
                "no-safe-or-sparser-centerline-fit"
            )
        geojson_features.append(template_feature)

        general_utils.write_geojson_file(
            output_dir,
            img_path.stem,
            geojson_features,
            alternatives=alternatives,
            detection_summary=build_detection_summary(
                extraction_method=extraction_method,
                line_extraction_reason=line_extraction_reason,
                contour_diagnostics=contour_diagnostics,
                template_objective_loss=float(final_loss),
                template_loss_threshold=recommendation_config[
                    "template_loss_threshold"
                ],
                template_iou=template_iou,
            ),
        )
