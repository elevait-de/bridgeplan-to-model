"""Detection-result guidance derived from already validated candidates."""


def build_detection_summary(  # noqa: PLR0913
    *,
    extraction_method: str,
    line_extraction_reason: str | None,
    contour_diagnostics: dict[str, object],
    template_objective_loss: float | None,
    template_loss_threshold: float,
    template_iou: float | None = None,
    min_template_iou: float = 0.78,
    region_count: int = 1,
) -> dict[str, object]:
    """Describe the safest next geometry-review action without replacing candidates."""
    contour_is_safe = (
        contour_diagnostics.get("cap_satisfied") is not False
        and contour_diagnostics.get("local_alignment_safe") is not False
    )
    is_template_mismatch = (
        template_objective_loss is not None
        and template_objective_loss > template_loss_threshold
    ) or (template_iou is not None and template_iou < min_template_iou)
    if region_count > 1:
        recommended_action = "review-regions"
    elif line_extraction_reason and (
        "open" in line_extraction_reason.lower()
        or "crop edge" in line_extraction_reason.lower()
    ):
        recommended_action = "add-closure"
    elif is_template_mismatch:
        recommended_action = "accept-contour"
    else:
        recommended_action = "accept-template"
    return {
        "topology": "multi-closed" if region_count > 1 else "single-closed",
        "region_count": region_count,
        "extraction_method": extraction_method,
        "template_fit": "mismatch" if is_template_mismatch else "credible",
        "recommended_candidate": "contour"
        if contour_is_safe and recommended_action != "accept-template"
        else "template",
        "recommended_action": recommended_action,
    }
