import type {
  CrossSectionDetectionResponse,
  CrossSectionFeatureCollection,
} from "../../types/workflow"

export type GeometryChoice = "template" | "template-aligned" | "contour"

function hasCleanDiagnostics(collection: CrossSectionFeatureCollection): boolean {
  return collection.features.every(
    (feature) => feature.properties.fit_diagnostics?.cap_satisfied !== false
  )
}

/** Return the collection selected for editing and export, when it is available. */
export function getGeometryCandidate(
  response: CrossSectionDetectionResponse,
  choice: GeometryChoice
): CrossSectionFeatureCollection | null {
  if (choice === "template") return response
  return response.alternatives?.[choice] ?? null
}

/** Prefer Smart Kontur for line detection. SAM defaults to the strict IFC template. */
export function getRecommendedGeometryChoice(
  response: CrossSectionDetectionResponse
): GeometryChoice {
  const contour = response.alternatives?.contour
  const templateAligned = response.alternatives?.["template-aligned"]
  const extractionMethod = response.detection_summary?.extraction_method
  const samDetection = extractionMethod === "sam" || extractionMethod === "sam-fallback"

  if (samDetection && response.detection_summary?.recommended_candidate === "template") {
    return "template"
  }
  if (response.detection_summary?.recommended_candidate === "contour" && contour) {
    return "contour"
  }
  if (contour && hasCleanDiagnostics(contour)) return "contour"
  if (templateAligned && hasCleanDiagnostics(templateAligned)) return "template-aligned"
  if (contour) return "contour"
  if (templateAligned) return "template-aligned"
  return "template"
}

/** Retain a selected export geometry across detection runs when it remains available. */
export function getRetainedGeometryChoice(
  response: CrossSectionDetectionResponse,
  previousChoice: GeometryChoice
): GeometryChoice {
  return previousChoice !== "template" && response.alternatives?.[previousChoice] ?
      previousChoice
    : "template"
}
