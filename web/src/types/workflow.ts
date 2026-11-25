/**
 * Workflow state types for the BIM Bridge Axis Extractor.
 */

export type WorkflowStep = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8

export type WorkflowStepRequirement = "required" | "optional" | "conditional"

export interface WorkflowStepDefinition {
  id: WorkflowStep
  label: string
  description: string
  requirement: WorkflowStepRequirement
  requirementDescription?: string
}

/**
 * The completed outputs that determine whether a workflow step is safe to open.
 * Optional steps deliberately do not appear here: their downstream fallbacks
 * make them safe to skip.
 */
export interface WorkflowPrerequisites {
  hasImage: boolean
  hasScaleCalibration: boolean
  hasBridgeAxis: boolean
}

export function isWorkflowStepAccessible(
  step: WorkflowStep,
  { hasImage, hasScaleCalibration, hasBridgeAxis }: WorkflowPrerequisites
): boolean {
  switch (step) {
    case 1:
      return true
    case 2:
      return hasImage
    case 3:
    case 4:
      return hasImage && hasScaleCalibration
    case 5:
    case 6:
    case 7:
    case 8:
      return hasImage && hasScaleCalibration && hasBridgeAxis
  }
}

export interface CropRect {
  x: number
  y: number
  width: number
  height: number
}

export interface CrossSectionPromptPoint {
  x: number
  y: number
  label: 0 | 1
}

export interface CrossSectionClosureLine {
  start: { x: number; y: number }
  end: { x: number; y: number }
}

export type CrossSectionRefinementOperation = "replace" | "extend" | "remove"

/** A fresh detector response retained until the user explicitly applies it. */
export interface CrossSectionRefinementProposal {
  result: CrossSectionFeatureCollection
  operation: CrossSectionRefinementOperation
}

export interface CrossSectionFeature {
  type: "Feature"
  geometry: {
    type: "Polygon"
    coordinates: [number, number][][]
  }
  properties: {
    id?: string
    name?: string
    center?: [number, number]
    candidate?: "template" | "contour" | "template-aligned" | "raw"
    extraction_method?: "line-drawing" | "sam" | "sam-fallback"
    detection_mode?: "single-region" | "multi-region"
    region_index?: number
    /** Region-review choice. Ignored regions stay available for later review but are not exported. */
    region_disposition?: "keep" | "ignore"
    /** Marks a feature created from a selected region subset. */
    region_merge?: "touching-union" | "smart-envelope"
    /** Render magnification factor relative to logical plan coordinates for high-DPI PDF crops. */
    crop_scale?: number
    fit_diagnostics?: {
      template_class?: number
      objective_loss?: number
      source?: string
      raw_vertex_count?: number
      exported_vertex_count?: number
      epsilon_px?: number
      scale_px?: number
      cap_satisfied?: boolean
      split_count?: number
      mean_centerline_distance_px?: number
    }
    [key: string]: unknown
  }
}

export interface CrossSectionFeatureCollection {
  type: "FeatureCollection"
  features: CrossSectionFeature[]
}

export interface CrossSectionDetectionSummary {
  topology: "single-closed" | "multi-closed"
  region_count: number
  extraction_method: "line-drawing" | "line-drawing-shared-outline" | "sam" | "sam-fallback"
  template_fit: "credible" | "mismatch"
  recommended_candidate: "template" | "contour"
  recommended_action: "accept-template" | "accept-contour" | "add-closure" | "review-regions"
}

/**
 * CrossSectAI keeps the template fit as its default collection and may also
 * return candidates that preserve the detected drawing geometry.
 */
export interface CrossSectionDetectionResponse extends CrossSectionFeatureCollection {
  alternatives?: {
    contour?: CrossSectionFeatureCollection
    "template-aligned"?: CrossSectionFeatureCollection
    /** Original extraction result for diagnostic inspection only. */
    raw?: CrossSectionFeatureCollection
  }
  /** Additive routing guidance; absence preserves responses from older detectors. */
  detection_summary?: CrossSectionDetectionSummary
}

export interface ScaleCalibration {
  point1: { x: number; y: number }
  point2: { x: number; y: number }
  realDistanceM: number
  pxPerMeter: number
}

export interface BridgeAxis {
  point1: { x: number; y: number }
  point2: { x: number; y: number }
  lengthM: number
  angleRad: number
}

/** One reference point linking a plan pixel position to a world coordinate. */
export interface GeoRefPoint {
  pixel: { x: number; y: number }
  world: { x: number; y: number; z: number }
}

/** Two reference points that fully define the pixel→world transformation. */
export interface GeoRefCalibration {
  point1: GeoRefPoint
  point2: GeoRefPoint
  /** Optional label for the coordinate reference system (e.g. "GK3", "UTM32N"). */
  crs?: string
}

/** Optional road axis for skew-angle computation. */
export interface RoadAxis {
  point1: { x: number; y: number }
  point2: { x: number; y: number }
  /** Angle of the road axis from horizontal (IFC convention, Y flipped). */
  angleRad: number
}

export interface PointDraft {
  point1: { x: number; y: number } | null
  point2: { x: number; y: number } | null
}

export interface GeoRefDraft {
  p1x: string
  p1y: string
  p1z: string
  p2x: string
  p2y: string
  p2z: string
  crs: string
}

export interface ExportDraft {
  profileMode: "rect" | "geojson"
  profileWidth: string
  profileHeight: string
  geojsonText: string
  selectedCrossSectionIndex: number | null
  originX: string
  originY: string
  originZ: string
}

export interface BridgePlanSession {
  version: 1
  savedAt: string
  imageName: string
  imageDimensions: Dimensions
  currentStep: WorkflowStep
  completedUpTo: WorkflowStep
  scaleCalibration: ScaleCalibration | null
  querschnittScaleCalibration: ScaleCalibration | null
  bridgeAxis: BridgeAxis | null
  roadAxis: RoadAxis | null
  geoRefCalibration: GeoRefCalibration | null
  crossSectionResult: CrossSectionFeatureCollection | null
  cropRect: CropRect | null
  pointDrafts: {
    scale: PointDraft
    querschnittScale: PointDraft
    bridgeAxis: PointDraft
    roadAxis: PointDraft
    geoRef: PointDraft
  }
  scaleDistanceDrafts: {
    bridge: string
    crossSection: string
  }
  geoRefDraft: GeoRefDraft
  exportDraft: ExportDraft
  /** Present only in portable `.bridgeplan.json` downloads. */
  imageDataUrl?: string
}

export type Dimensions = { width: number; height: number }

export const WORKFLOW_STEPS: WorkflowStepDefinition[] = [
  { id: 1, label: "Upload", description: "Plan laden", requirement: "required" },
  {
    id: 2,
    label: "Maßstab",
    description: "Pixel pro Meter kalibrieren",
    requirement: "required",
  },
  {
    id: 3,
    label: "QS-Maßstab",
    description: "Maßstab Querschnitt",
    requirement: "optional",
  },
  { id: 4, label: "Achse", description: "Brückenachse abgreifen", requirement: "required" },
  {
    id: 5,
    label: "Straßenachse",
    description: "Schiefwinkel erfassen",
    requirement: "optional",
  },
  {
    id: 6,
    label: "Querschnitt",
    description: "Ausschnitt markieren",
    requirement: "conditional",
    requirementDescription: "Für den Polygon-Export erforderlich",
  },
  {
    id: 7,
    label: "Georef",
    description: "Weltkoordinaten zuweisen",
    requirement: "optional",
  },
  { id: 8, label: "IFC Export", description: "BIM-Modell erstellen", requirement: "required" },
]
