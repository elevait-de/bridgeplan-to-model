import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertCircle,
  ArrowRight,
  CheckCircle,
  Download,
  FileCode2,
  Gauge,
  MapPin,
  Maximize2,
  Route,
  Ruler,
  Shapes,
  Upload,
} from "lucide-react"

import type {
  BridgeAxis,
  CrossSectionFeature,
  CrossSectionFeatureCollection,
  ExportDraft,
  GeoRefCalibration,
  RoadAxis,
  ScaleCalibration,
} from "../../types/workflow"
import {
  getActiveCrossSectionFeatures,
  getCropLocalRing,
  sanitizeProfileRing,
} from "../../utils/crossSectionPolygon"
import { sheetShearRate } from "../../utils/georef"

const BridgeModelPreview = lazy(async () => {
  const module = await import("../BridgeModelPreview")
  return { default: module.BridgeModelPreview }
})

/** Bundle a raw pixel-coordinate ring into the parsed-polygon result shape. */
function toPolygonResult(coords: [number, number][]): {
  pts: [number, number][]
  pixelWidth: number
  pixelHeight: number
} {
  const xs = coords.map((c) => c[0])
  const ys = coords.map((c) => c[1])
  return {
    pts: coords,
    pixelWidth: Math.max(...xs) - Math.min(...xs),
    pixelHeight: Math.max(...ys) - Math.min(...ys),
  }
}

/** Render a fitted cross-section polygon without needing the source plan image. */
function PolygonPreview({ points }: { points: [number, number][] }) {
  const { pts, pixelWidth, pixelHeight } = toPolygonResult(points)
  const minX = Math.min(...pts.map(([x]) => x))
  const minY = Math.min(...pts.map(([, y]) => y))
  const scale = Math.min(96 / Math.max(pixelWidth, 1), 56 / Math.max(pixelHeight, 1))
  const polygonPoints = pts
    .map(([x, y]) => `${8 + (x - minX) * scale},${8 + (y - minY) * scale}`)
    .join(" ")

  return (
    <svg
      aria-label="Vorschau des erkannten Querschnitts"
      className="h-16 w-28 rounded border border-gray-200 bg-white"
      viewBox="0 0 112 72"
    >
      <polygon points={polygonPoints} fill="#D2DBA4" stroke="#4d7c0f" strokeWidth="2" />
    </svg>
  )
}
/** Minimal GeoJSON feature shape used while picking a polygon ring. */
interface GeoJsonFeature {
  geometry?: {
    type?: string
    coordinates?: unknown
  }
}

function asPointRing(value: unknown): [number, number][] | null {
  if (
    !Array.isArray(value) ||
    !value.every(
      (point) =>
        Array.isArray(point) &&
        point.length >= 2 &&
        typeof point[0] === "number" &&
        typeof point[1] === "number"
    )
  ) {
    return null
  }
  return value as [number, number][]
}

/**
 * Extract a closed polygon ring from a GeoJSON FeatureCollection.
 *
 * Supports two geometry formats:
 * - `Polygon` (current partner format): `coordinates` is `[outerRing, ...holes]`,
 *   the outer ring is used and any holes are ignored.
 * - `LineString` (legacy format): a closed ring of points (first === last).
 */
function parseGeoJsonPolygon(
  text: string
): { pts: [number, number][]; pixelWidth: number; pixelHeight: number } | null {
  try {
    const geo = JSON.parse(text) as { features?: GeoJsonFeature[] }
    const features = geo.features ?? []

    const polygonRings = features
      .filter((feature) => feature.geometry?.type === "Polygon")
      .map((feature) => {
        const coordinates = feature.geometry?.coordinates
        return Array.isArray(coordinates) ? asPointRing(coordinates[0]) : null
      })
      .filter((ring): ring is [number, number][] => ring !== null)
    if (polygonRings.length) {
      return toPolygonResult(
        polygonRings.reduce((best, ring) => (ring.length > best.length ? ring : best))
      )
    }

    const lineStrings = features.filter((feature) => feature.geometry?.type === "LineString")
    if (!lineStrings.length) return null
    // Prefer closed rings (first === last) and longest
    const rings = lineStrings
      .map((feature) => asPointRing(feature.geometry?.coordinates))
      .filter((ring): ring is [number, number][] => ring !== null)
    const closed = rings.filter((coords) => {
      if (coords.length <= 2) return false
      const first = coords[0]
      const last = coords[coords.length - 1]
      return first[0] === last[0] && first[1] === last[1]
    })
    const candidates = closed.length ? closed : rings
    if (!candidates.length) return null
    return toPolygonResult(
      candidates.reduce((best, ring) => (ring.length > best.length ? ring : best))
    )
  } catch {
    return null
  }
}

/** Convert pixel polygon to centred metres, flipping Y axis. */
function polygonPxToMetres(pts: [number, number][], pxPerMeter: number): [number, number][] {
  const xs = pts.map((p) => p[0])
  const ys = pts.map((p) => p[1])
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2
  return pts.map(([px, py]) => [(px - cx) / pxPerMeter, -(py - cy) / pxPerMeter])
}

interface StepExportProps {
  bridgeAxis: BridgeAxis | null
  roadAxis: RoadAxis | null
  scaleCalibration: ScaleCalibration | null
  /** Optional separate scale for the cross-section plan (Step 3). Falls back to scaleCalibration if null. */
  querschnittScaleCalibration: ScaleCalibration | null
  imageName: string | null
  /** Both bridge axis points in world coordinates, computed from georef step. */
  georefPoints: {
    p1: { x: number; y: number; z: number }
    p2: { x: number; y: number; z: number }
  } | null
  geoRefCalibration: GeoRefCalibration | null
  crossSectionResult: CrossSectionFeatureCollection | null
  draft: ExportDraft
  onDraftChange: (draft: ExportDraft) => void
}

interface BenchmarkThresholdMetrics {
  threshold_m: number
  precision: number
  coverage: number
  f_score: number
}

interface BenchmarkDistanceMetrics {
  chamfer_mean_m: number
  chamfer_median_m: number
  p95_m: number
  hausdorff_m: number
  thresholds: BenchmarkThresholdMetrics[]
  aabb_iou: number
  obb_iou: number
}

interface BenchmarkPlacementMetrics {
  centroid_offset_m: number[]
  centroid_distance_m: number
  heading_delta_deg: number
  elevation_delta_m: number
}

interface BenchmarkOverlay {
  positions_m: number[]
  deviations_world_m: number[]
  deviations_aligned_m: number[]
  aligned_matrix: number[]
  triangle_count: number
  truncated: boolean
  max_deviation_m: number
  render_positions_m: number[] | null
  render_normals: number[] | null
  render_indices: number[] | null
  render_deviations_world_m: number[] | null
  render_deviations_aligned_m: number[] | null
}

interface BenchmarkReport {
  generated: {
    schema: string
    product_count: number
    extents_m: number[]
  }
  reference: {
    schema: string
    product_count: number
    names: string[]
    extents_m: number[]
  }
  world: BenchmarkDistanceMetrics
  aligned: BenchmarkDistanceMetrics | null
  placement: BenchmarkPlacementMetrics
  aabb_iou: number
  obb_iou: number
  extent_delta_m: number[]
  overlay: BenchmarkOverlay | null
}

interface IfcProductSummary {
  global_id: string
  name: string
  ifc_class: string
}

interface IfcInventory {
  schema: string
  product_count: number
  products: IfcProductSummary[]
}

/**
 * Placement error above which the world-frame scores stop being informative:
 * they then only restate the offset instead of describing surface quality.
 */
const PLACEMENT_TOLERANCE_M = 5

/** Default name filter for Bestand objects that should be compared to the generated deck. */
const DEFAULT_REF_NAME_CONTAINS = "Überbau"

/** Render a distance without drowning the reader in digits. */
function formatDistance(metres: number): string {
  const absolute = Math.abs(metres)
  if (absolute >= 1000)
    return `${(metres / 1000).toLocaleString("de-DE", { maximumFractionDigits: 1 })} km`
  if (absolute >= 1) return `${metres.toFixed(2)} m`
  return `${(metres * 100).toFixed(1)} cm`
}

export function StepExport({
  bridgeAxis,
  roadAxis,
  scaleCalibration,
  querschnittScaleCalibration,
  imageName,
  georefPoints,
  geoRefCalibration,
  crossSectionResult,
  draft,
  onDraftChange,
}: StepExportProps) {
  const [loading, setLoading] = useState(false)
  const [exported, setExported] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [referenceIfc, setReferenceIfc] = useState<File | null>(null)
  const [benchmarkLoading, setBenchmarkLoading] = useState(false)
  const [benchmarkError, setBenchmarkError] = useState<string | null>(null)
  const [benchmarkReport, setBenchmarkReport] = useState<BenchmarkReport | null>(null)
  const [overlayMode, setOverlayMode] = useState<"world" | "aligned">("aligned")
  const [previewVisibility, setPreviewVisibility] = useState<"both" | "generated" | "reference">(
    "both"
  )
  const [referenceColorMode, setReferenceColorMode] = useState<"flat" | "deviation">("flat")
  const [referenceMaterialMode, setReferenceMaterialMode] = useState<"lit" | "neutral">("lit")
  const [referenceOpacity, setReferenceOpacity] = useState(1)
  const [refNameContains, setRefNameContains] = useState(DEFAULT_REF_NAME_CONTAINS)
  const [referenceInventory, setReferenceInventory] = useState<IfcInventory | null>(null)
  const [inventoryLoading, setInventoryLoading] = useState(false)
  const [inventoryError, setInventoryError] = useState<string | null>(null)
  const [metricRefGlobalIds, setMetricRefGlobalIds] = useState<string[]>([])
  const [renderRefGlobalIds, setRenderRefGlobalIds] = useState<string[]>([])
  const [inventorySearch, setInventorySearch] = useState("")

  // Cross-section mode: rectangle or polygon (GeoJSON)
  const {
    profileMode,
    profileWidth,
    profileHeight,
    geojsonText,
    selectedCrossSectionIndex,
    originX,
    originY,
    originZ,
  } = draft
  const [parsedPolygon, setParsedPolygon] = useState<{
    pts: [number, number][]
    pixelWidth: number
    pixelHeight: number
  } | null>(null)
  const [geojsonError, setGeojsonError] = useState<string | null>(null)
  const activeCrossSectionResult = useMemo(
    () => (crossSectionResult ? getActiveCrossSectionFeatures(crossSectionResult) : null),
    [crossSectionResult]
  )

  useEffect(() => {
    if (!geojsonText.trim()) {
      setParsedPolygon(null)
      setGeojsonError(null)
      return
    }
    const result = parseGeoJsonPolygon(geojsonText)
    if (result) {
      setParsedPolygon(result)
      setGeojsonError(null)
    } else {
      setParsedPolygon(null)
      setGeojsonError("Kein Polygon (Polygon-Geometrie oder geschlossene LineString) gefunden.")
    }
  }, [geojsonText])

  useEffect(() => {
    if (!activeCrossSectionResult?.features.length) return
    onDraftChange({
      ...draft,
      selectedCrossSectionIndex: activeCrossSectionResult.features.length === 1 ? 0 : null,
      profileMode: "geojson",
    })
    // A detection result is immutable; only update draft when it changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCrossSectionResult])

  const selectedCrossSection: CrossSectionFeature | null =
    selectedCrossSectionIndex === null ? null : (
      (activeCrossSectionResult?.features[selectedCrossSectionIndex] ?? null)
    )
  const selectedCrossSectionPolygon =
    selectedCrossSection ? toPolygonResult(getCropLocalRing(selectedCrossSection)) : null
  const activePolygon = activeCrossSectionResult ? selectedCrossSectionPolygon : parsedPolygon
  const isMultiRegionDetection =
    activeCrossSectionResult?.features.some(
      (feature) => feature.properties.detection_mode === "multi-region"
    ) ?? false
  const effectiveQsScale = querschnittScaleCalibration ?? scaleCalibration
  const profileSanitization = useMemo(() => {
    if (profileMode !== "geojson" || !activePolygon || !effectiveQsScale) return null
    const cropScale = Math.max(1, selectedCrossSection?.properties.crop_scale ?? 1)
    return sanitizeProfileRing(
      polygonPxToMetres(activePolygon.pts, effectiveQsScale.pxPerMeter),
      1 / (effectiveQsScale.pxPerMeter * cropScale)
    )
  }, [activePolygon, effectiveQsScale, profileMode, selectedCrossSection])

  const hasRequiredCrossSection =
    !activeCrossSectionResult || profileMode !== "geojson" || selectedCrossSection !== null
  const hasValidProfile = profileMode !== "geojson" || !activePolygon || !profileSanitization?.error
  const canExport = !!(bridgeAxis && scaleCalibration && hasRequiredCrossSection && hasValidProfile)

  const bridgeBaseName =
    imageName ? imageName.replace(/\.[^.]+$/, "").replace(/\s+/g, "_") : "Bruecke"

  const angleDegs = bridgeAxis ? Math.abs((bridgeAxis.angleRad * 180) / Math.PI).toFixed(1) : null

  /** Sheet-frame road angle. Null means the street is horizontal on the sheet. */
  const roadAxisAngleRad: number | null = roadAxis?.angleRad ?? null

  /**
   * Schiefwinkel display: angle between bridge axis and road axis (0° = perpendicular).
   * When no road axis was set, show the complement of the bridge axis angle.
   */
  const skewDisplayDeg = (() => {
    if (!bridgeAxis) return null
    if (roadAxis) {
      const diff = Math.abs(bridgeAxis.angleRad - roadAxis.angleRad)
      const normalised = diff > Math.PI / 2 ? Math.PI - diff : diff
      return (90 - (normalised * 180) / Math.PI).toFixed(1)
    }
    return (90 - Math.abs((bridgeAxis.angleRad * 180) / Math.PI)).toFixed(1)
  })()

  const previewProfilePointsM = useMemo<[number, number][]>(() => {
    if (profileMode === "geojson" && activePolygon) {
      return profileSanitization?.points ?? []
    }
    const width = Number.parseFloat(profileWidth) || 10.0
    const height = Number.parseFloat(profileHeight) || 1.0
    return [
      [-width / 2, -height / 2],
      [width / 2, -height / 2],
      [width / 2, height / 2],
      [-width / 2, height / 2],
    ]
  }, [activePolygon, profileMode, profileSanitization, profileHeight, profileWidth])

  const previewLengthM = useMemo(() => {
    if (georefPoints) {
      return Math.hypot(
        georefPoints.p2.x - georefPoints.p1.x,
        georefPoints.p2.y - georefPoints.p1.y
      )
    }
    return bridgeAxis?.lengthM ?? 0
  }, [bridgeAxis?.lengthM, georefPoints])

  const previewShearRate = useMemo(() => {
    if (!bridgeAxis) return 0
    return sheetShearRate(bridgeAxis.point1, bridgeAxis.point2, roadAxisAngleRad)
  }, [bridgeAxis, roadAxisAngleRad])

  const generationRequest =
    bridgeAxis && scaleCalibration ?
      {
        point1: [bridgeAxis.point1.x, bridgeAxis.point1.y],
        point2: [bridgeAxis.point2.x, bridgeAxis.point2.y],
        px_per_meter: scaleCalibration.pxPerMeter,
        bridge_name: bridgeBaseName,
        origin_x:
          georefPoints ? georefPoints.p1.x
          : originX ? Number.parseFloat(originX)
          : 0,
        origin_y:
          georefPoints ? georefPoints.p1.y
          : originY ? Number.parseFloat(originY)
          : 0,
        origin_z:
          georefPoints ? georefPoints.p1.z
          : originZ ? Number.parseFloat(originZ)
          : 0,
        world_point1: georefPoints ? [georefPoints.p1.x, georefPoints.p1.y] : null,
        world_point2: georefPoints ? [georefPoints.p2.x, georefPoints.p2.y] : null,
        side_offset_m: 0,
        road_axis_angle_rad: roadAxisAngleRad,
        profile_width_m: profileWidth ? Number.parseFloat(profileWidth) : 10.0,
        profile_height_m: profileHeight ? Number.parseFloat(profileHeight) : 1.0,
        profile_points_m:
          profileMode === "geojson" && activePolygon ? (profileSanitization?.points ?? null) : null,
        crs: geoRefCalibration?.crs ?? null,
      }
    : null

  const generationRequestKey = generationRequest ? JSON.stringify(generationRequest) : ""
  const generationRequestKeyRef = useRef(generationRequestKey)
  generationRequestKeyRef.current = generationRequestKey
  useEffect(() => {
    setBenchmarkReport(null)
    setBenchmarkError(null)
  }, [generationRequestKey])

  const readServerError = async (response: Response): Promise<string> => {
    const text = await response.text()
    try {
      const body = JSON.parse(text) as { detail?: string }
      return body.detail ?? `Server-Fehler ${response.status}`
    } catch {
      return `Server-Fehler ${response.status}: ${text}`
    }
  }

  const loadReferenceInventory = async (file: File, preserveSelection = false) => {
    setInventoryLoading(true)
    setInventoryError(null)
    setReferenceInventory(null)
    if (!preserveSelection) {
      setMetricRefGlobalIds([])
      setRenderRefGlobalIds([])
    }
    try {
      const form = new FormData()
      form.append("reference", file)
      const response = await fetch("/api/ifc/inventory", {
        method: "POST",
        body: form,
      })
      if (!response.ok) {
        throw new Error(await readServerError(response))
      }
      const inventory = (await response.json()) as IfcInventory
      setReferenceInventory(inventory)
      const needle = DEFAULT_REF_NAME_CONTAINS.toLowerCase()
      const preservedMetricIds =
        preserveSelection ?
          metricRefGlobalIds.filter((id) =>
            inventory.products.some((product) => product.global_id === id)
          )
        : []
      const preservedRenderIds =
        preserveSelection ?
          renderRefGlobalIds.filter((id) =>
            inventory.products.some((product) => product.global_id === id)
          )
        : []
      const preselected = inventory.products
        .filter((product) => product.name.toLowerCase().includes(needle))
        .map((product) => product.global_id)
        .filter(Boolean)
      const defaultSelection =
        preselected.length > 0 ?
          preselected
        : inventory.products
            .map((product) => product.global_id)
            .filter(Boolean)
            .slice(0, 1)
      setMetricRefGlobalIds(preservedMetricIds.length > 0 ? preservedMetricIds : defaultSelection)
      setRenderRefGlobalIds(preservedRenderIds.length > 0 ? preservedRenderIds : defaultSelection)
      setInventorySearch(preselected.length > 0 ? DEFAULT_REF_NAME_CONTAINS : "")
      setRefNameContains(DEFAULT_REF_NAME_CONTAINS)
    } catch (err) {
      setInventoryError(String(err))
    } finally {
      setInventoryLoading(false)
    }
  }

  const handleExport = async () => {
    if (!generationRequest) return
    setLoading(true)
    setError(null)

    if (profileMode === "geojson" && activePolygon) {
      if (!profileSanitization || profileSanitization.error) {
        setError(profileSanitization?.error ?? "Profil konnte nicht vereinfacht werden.")
        setLoading(false)
        return
      }
    }

    try {
      const response = await fetch("/api/ifc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(generationRequest),
      })

      if (!response.ok) {
        throw new Error(await readServerError(response))
      }

      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement("a")
      anchor.href = url
      anchor.download = `bruecke_${bridgeBaseName}.ifc`
      document.body.appendChild(anchor)
      anchor.click()
      document.body.removeChild(anchor)
      URL.revokeObjectURL(url)

      setExported(true)
    } catch (err) {
      setError(String(err))
    } finally {
      setLoading(false)
    }
  }

  const handleBenchmark = async () => {
    if (!generationRequest || !referenceIfc) return
    if (referenceInventory && metricRefGlobalIds.length === 0) {
      setBenchmarkError("Bitte mindestens ein Vergleichsobjekt auswählen.")
      return
    }
    if (referenceInventory && renderRefGlobalIds.length === 0) {
      setBenchmarkError("Bitte mindestens ein Vorschauobjekt auswählen.")
      return
    }
    setBenchmarkLoading(true)
    setBenchmarkError(null)
    setBenchmarkReport(null)
    const requestKey = generationRequestKey
    try {
      const form = new FormData()
      form.append("reference", referenceIfc)
      form.append("generation_request", JSON.stringify(generationRequest))
      form.append("ref_name_contains", refNameContains.trim())
      form.append("ref_metric_global_ids", JSON.stringify(metricRefGlobalIds))
      form.append("ref_render_global_ids", JSON.stringify(renderRefGlobalIds))
      form.append("samples", "10000")
      form.append("align", "pca")
      const response = await fetch("/api/ifc/benchmark", {
        method: "POST",
        body: form,
      })
      if (!response.ok) {
        throw new Error(await readServerError(response))
      }
      const report = (await response.json()) as BenchmarkReport
      if (requestKey !== generationRequestKeyRef.current) return
      setBenchmarkReport(report)
      setPreviewVisibility("both")
      // IFC products may share an origin but use opposite local-axis conventions.
      // Show the shape-comparison frame first; world placement remains selectable.
      setOverlayMode("aligned")
    } catch (err) {
      setBenchmarkError(String(err))
    } finally {
      setBenchmarkLoading(false)
      ;(document.activeElement as HTMLElement | null)?.blur()
    }
  }

  const isMisplaced =
    !!benchmarkReport && benchmarkReport.placement.centroid_distance_m > PLACEMENT_TOLERANCE_M
  const headlineMetrics = isMisplaced ? benchmarkReport.aligned : (benchmarkReport?.world ?? null)
  const headlineFScore = headlineMetrics?.thresholds.find(
    (metric) => Math.abs(metric.threshold_m - 0.1) < 1e-9
  )

  const referenceOverlay = useMemo(() => {
    const overlay = benchmarkReport?.overlay
    if (!overlay) return null
    const hasIndexedMesh =
      overlay.render_positions_m !== null &&
      overlay.render_indices !== null &&
      overlay.render_deviations_world_m !== null &&
      overlay.render_deviations_aligned_m !== null
    return {
      positions: overlay.positions_m,
      deviations:
        hasIndexedMesh ?
          overlayMode === "aligned" ?
            (overlay.render_deviations_aligned_m ?? overlay.deviations_aligned_m)
          : (overlay.render_deviations_world_m ?? overlay.deviations_world_m)
        : overlayMode === "aligned" ? overlay.deviations_aligned_m
        : overlay.deviations_world_m,
      matrix: overlayMode === "aligned" ? overlay.aligned_matrix : null,
      maxDeviationM: overlay.max_deviation_m,
      renderPositions: hasIndexedMesh ? (overlay.render_positions_m ?? undefined) : undefined,
      renderNormals: hasIndexedMesh ? (overlay.render_normals ?? undefined) : undefined,
      renderIndices: hasIndexedMesh ? (overlay.render_indices ?? undefined) : undefined,
    }
  }, [benchmarkReport, overlayMode])

  const filteredInventoryProducts = useMemo(() => {
    if (!referenceInventory) return []
    const needle = inventorySearch.trim().toLowerCase()
    if (!needle) return referenceInventory.products
    return referenceInventory.products.filter(
      (product) =>
        product.name.toLowerCase().includes(needle) ||
        product.ifc_class.toLowerCase().includes(needle) ||
        product.global_id.toLowerCase().includes(needle)
    )
  }, [inventorySearch, referenceInventory])

  const updateReferenceSelection = (
    selection: "metric" | "render",
    update: (current: string[]) => string[]
  ) => {
    if (selection === "metric") setMetricRefGlobalIds(update)
    else setRenderRefGlobalIds(update)
    setBenchmarkReport(null)
    setBenchmarkError(null)
  }

  const toggleRefProduct = (globalId: string, selection: "metric" | "render") => {
    if (!globalId) return
    updateReferenceSelection(selection, (current) =>
      current.includes(globalId) ? current.filter((id) => id !== globalId) : [...current, globalId]
    )
  }

  const selectVisibleInventory = (selection: "metric" | "render") => {
    const ids = filteredInventoryProducts.map((product) => product.global_id).filter(Boolean)
    updateReferenceSelection(selection, (current) => [...new Set([...current, ...ids])])
  }

  const clearVisibleInventory = (selection: "metric" | "render") => {
    const visible = new Set(
      filteredInventoryProducts.map((product) => product.global_id).filter(Boolean)
    )
    updateReferenceSelection(selection, (current) => current.filter((id) => !visible.has(id)))
  }

  return (
    <div
      onKeyDown={(event) => {
        if (
          event.key !== "Enter" ||
          event.nativeEvent.isComposing ||
          !(event.target instanceof HTMLInputElement)
        ) {
          return
        }
        event.preventDefault()
        void handleExport()
      }}
    >
      <div className="flex justify-center p-8 pb-24">
        <div className="grid w-full max-w-[120rem] grid-cols-1 gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] lg:gap-6">
          {/* Header */}
          <div className="lg:col-span-2">
            <h2 className="text-xl font-semibold text-gray-900">Schritt 8: IFC Export</h2>
            <p className="text-sm text-gray-500 mt-0.5">
              Aus den erfassten Daten wird ein IFC4-Modell der Brücke generiert.
            </p>
          </div>

          {/* Summary cards */}
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-5 lg:col-span-2">
            <div
              className={[
                "flex items-center gap-3 p-3 rounded-xl border",
                scaleCalibration ?
                  "bg-green-50 border-green-200"
                : "bg-gray-50 border-gray-200 opacity-50",
              ].join(" ")}
            >
              <Ruler
                className={`w-5 h-5 shrink-0 ${scaleCalibration ? "text-green-600" : "text-gray-400"}`}
              />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-gray-800">Maßstab</p>
                {scaleCalibration ?
                  <p className="text-xs text-gray-500 font-mono">
                    {scaleCalibration.pxPerMeter.toFixed(1)} px/m · Referenz:{" "}
                    {scaleCalibration.realDistanceM} m
                  </p>
                : <p className="text-xs text-gray-400">Nicht kalibriert (Schritt 2)</p>}
              </div>
              {scaleCalibration && <CheckCircle className="w-4 h-4 text-green-500 shrink-0" />}
            </div>

            <div
              className={[
                "flex items-center gap-3 p-3 rounded-xl border",
                bridgeAxis ? "bg-blue-50 border-blue-200" : "bg-gray-50 border-gray-200 opacity-50",
              ].join(" ")}
            >
              <Route
                className={`w-5 h-5 shrink-0 ${bridgeAxis ? "text-blue-600" : "text-gray-400"}`}
              />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-gray-800">Brückenachse</p>
                {bridgeAxis ?
                  <p className="text-xs text-gray-500 font-mono">
                    {bridgeAxis.lengthM.toFixed(2)} m · {angleDegs}° · Schiefwinkel:{" "}
                    {skewDisplayDeg}°
                  </p>
                : <p className="text-xs text-gray-400">Nicht gesetzt (Schritt 4)</p>}
              </div>
              {bridgeAxis && <CheckCircle className="w-4 h-4 text-blue-500 shrink-0" />}
            </div>

            <div
              className={[
                "flex items-center gap-3 p-3 rounded-xl border",
                roadAxis ? "bg-amber-50 border-amber-200" : "bg-gray-50 border-gray-200",
              ].join(" ")}
            >
              <Route
                className={`w-5 h-5 shrink-0 ${roadAxis ? "text-amber-600" : "text-gray-300"}`}
              />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-gray-800">
                  Straßenachse <span className="text-xs font-normal text-gray-400">(optional)</span>
                </p>
                {roadAxis ?
                  <p className="text-xs text-gray-500 font-mono">
                    {((roadAxis.angleRad * 180) / Math.PI).toFixed(1)}° zur Horizontalen
                  </p>
                : <p className="text-xs text-gray-400">
                    Nicht gesetzt – Standard: horizontale Straße (Schritt 5)
                  </p>
                }
              </div>
              {roadAxis && <CheckCircle className="w-4 h-4 text-amber-500 shrink-0" />}
            </div>

            <div
              className={[
                "flex items-center gap-3 p-3 rounded-xl border",
                "bg-violet-50 border-violet-200",
              ].join(" ")}
            >
              <Maximize2 className="w-5 h-5 shrink-0 text-violet-600" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-gray-800">
                  Querschnitt ({profileMode === "geojson" ? "Polygon" : "Rechteck"})
                </p>
                <p className="text-xs text-gray-500 font-mono">
                  {profileMode === "geojson" && activePolygon && scaleCalibration ?
                    `${profileSanitization?.points.length ?? activePolygon.pts.length} Punkte für Export · Breite: ${(activePolygon.pixelWidth / (querschnittScaleCalibration ?? scaleCalibration)!.pxPerMeter).toFixed(3)} m · Maßstab: ${querschnittScaleCalibration ? "QS" : "Lageplan"}`
                  : `${profileWidth || "10.0"} m breit · ${profileHeight || "1.0"} m hoch`}
                  {" · "}Schiefwinkel: {skewDisplayDeg ?? "–"}°
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3 p-3 rounded-xl border bg-amber-50 border-amber-200">
              <FileCode2 className="w-5 h-5 shrink-0 mt-0.5 text-amber-600" />
              <div>
                <p className="text-sm font-medium text-amber-900">IFC4 · IfcBuildingElementProxy</p>
                <p className="text-xs text-amber-700 mt-0.5">
                  Profil in XZ-Ebene, Extrusion entlang Brückenachse (+Y) · Schiefe Widerlager via
                  IfcBooleanClippingResult
                </p>
              </div>
            </div>
          </div>

          {/* Cross-section */}
          <div className="h-fit border border-violet-200 rounded-xl p-4 space-y-3 bg-violet-50/40 lg:col-span-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Shapes className="w-4 h-4 text-violet-600" />
                <p className="text-sm font-medium text-gray-700">Querschnitt</p>
              </div>
              {/* Mode toggle */}
              <div className="flex rounded-lg overflow-hidden border border-violet-300 text-xs">
                {(["rect", "geojson"] as const).map((m) => (
                  <button
                    key={m}
                    onClick={() => onDraftChange({ ...draft, profileMode: m })}
                    className={[
                      "px-3 py-1 transition-colors",
                      profileMode === m ?
                        "bg-violet-600 text-white font-semibold"
                      : "bg-white text-gray-600 hover:bg-violet-50",
                    ].join(" ")}
                  >
                    {m === "rect" ? "Rechteck" : "Polygon"}
                  </button>
                ))}
              </div>
            </div>

            {profileMode === "rect" && (
              <>
                <p className="text-xs text-gray-400">
                  Breite (transversal) und Höhe (vertikal) in Metern.
                </p>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Breite (m)</label>
                    <input
                      type="number"
                      step="0.01"
                      min="0.01"
                      value={profileWidth}
                      onChange={(e) => onDraftChange({ ...draft, profileWidth: e.target.value })}
                      placeholder="10.0"
                      className="w-full px-2 py-1.5 text-xs border border-violet-200 rounded-lg font-mono focus:outline-none focus:ring-1 focus:ring-violet-400 bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Höhe (m)</label>
                    <input
                      type="number"
                      step="0.01"
                      min="0.01"
                      value={profileHeight}
                      onChange={(e) => onDraftChange({ ...draft, profileHeight: e.target.value })}
                      placeholder="1.0"
                      className="w-full px-2 py-1.5 text-xs border border-violet-200 rounded-lg font-mono focus:outline-none focus:ring-1 focus:ring-violet-400 bg-white"
                    />
                  </div>
                </div>
              </>
            )}

            {profileMode === "geojson" && (
              <>
                {activeCrossSectionResult && (
                  <div className="bg-green-50 border border-green-200 rounded-lg p-3 space-y-2 text-xs">
                    <p className="text-green-800 font-medium flex items-center gap-1">
                      <CheckCircle className="w-3 h-3" />
                      Von CrossSectAI erkannt
                    </p>
                    {isMultiRegionDetection && (
                      <p className="text-green-700">
                        Mehrteilige Erkennung: Für diesen Export wählen Sie einen getrennten Bereich
                        aus.
                      </p>
                    )}
                    {activeCrossSectionResult.features.length > 1 && (
                      <div className="grid grid-cols-2 gap-2">
                        {activeCrossSectionResult.features.map((feature, index) => {
                          const polygon = toPolygonResult(getCropLocalRing(feature))
                          const isSelected = index === selectedCrossSectionIndex
                          return (
                            <button
                              key={feature.properties.id ?? index}
                              onClick={() =>
                                onDraftChange({ ...draft, selectedCrossSectionIndex: index })
                              }
                              className={[
                                "rounded-lg border p-2 text-left transition-colors",
                                isSelected ?
                                  "border-green-600 bg-green-100 ring-1 ring-green-600"
                                : "border-green-200 bg-white hover:border-green-400",
                              ].join(" ")}
                            >
                              <PolygonPreview points={polygon.pts} />
                              <span className="mt-1 block text-green-900 font-medium">
                                {feature.properties.name ?? "Querschnitt"} {index + 1}
                              </span>
                              <span className="block text-green-700">
                                {polygon.pts.length} Punkte
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    )}
                    {selectedCrossSectionPolygon && (
                      <div className="flex items-center gap-2 text-green-700">
                        {activeCrossSectionResult.features.length === 1 && (
                          <PolygonPreview points={selectedCrossSectionPolygon.pts} />
                        )}
                        <p>
                          {selectedCrossSection?.properties.name ?? "Polygon"} ·{" "}
                          {selectedCrossSectionPolygon.pts.length} Punkte
                        </p>
                      </div>
                    )}
                  </div>
                )}
                {activeCrossSectionResult && !selectedCrossSection && (
                  <p className="text-xs text-amber-700">
                    Bitte einen erkannten Querschnitt auswählen, bevor das IFC generiert wird.
                  </p>
                )}
                {profileSanitization?.error && (
                  <p className="text-xs text-red-600 flex items-center gap-1">
                    <AlertCircle className="w-3 h-3" /> {profileSanitization.error}
                  </p>
                )}
                {profileSanitization && profileSanitization.removedVertices > 0 && (
                  <p className="text-xs text-amber-700">
                    Für 3D und IFC vereinfacht: {activePolygon?.pts.length} auf{" "}
                    {profileSanitization.points.length} Punkte.
                  </p>
                )}
                <p className="text-xs text-gray-400">
                  Optional: eigenes GeoJSON einfügen (FeatureCollection mit Polygon oder
                  LineString). Ohne erkannte Auswahl wird das längste Polygon verwendet.
                </p>
                <textarea
                  rows={5}
                  value={geojsonText}
                  onChange={(e) => onDraftChange({ ...draft, geojsonText: e.target.value })}
                  placeholder={'{\n  "type": "FeatureCollection",\n  "features": [...]\n}'}
                  className="w-full px-2 py-1.5 text-xs border border-violet-200 rounded-lg font-mono focus:outline-none focus:ring-1 focus:ring-violet-400 bg-white resize-y"
                />

                {geojsonError && (
                  <p className="text-xs text-red-600 flex items-center gap-1">
                    <AlertCircle className="w-3 h-3" /> {geojsonError}
                  </p>
                )}

                {!selectedCrossSectionPolygon && parsedPolygon && (
                  <div className="bg-white border border-violet-200 rounded-lg px-3 py-2 text-xs text-gray-600 space-y-1">
                    <p className="text-green-700 font-medium flex items-center gap-1">
                      <CheckCircle className="w-3 h-3" />
                      Polygon erkannt: {parsedPolygon.pts.length} Punkte
                    </p>
                    {scaleCalibration && (
                      <>
                        <p className="font-mono">
                          Breite:{" "}
                          {(
                            parsedPolygon.pixelWidth /
                            (querschnittScaleCalibration ?? scaleCalibration)!.pxPerMeter
                          ).toFixed(3)}{" "}
                          m · Höhe:{" "}
                          {(
                            parsedPolygon.pixelHeight /
                            (querschnittScaleCalibration ?? scaleCalibration)!.pxPerMeter
                          ).toFixed(3)}{" "}
                          m
                        </p>
                        <p className="font-mono text-gray-400">
                          {querschnittScaleCalibration ?
                            `Maßstab QS (Schritt 3): ${querschnittScaleCalibration.pxPerMeter.toFixed(1)} px/m`
                          : `Maßstab Lageplan (Schritt 2): ${scaleCalibration.pxPerMeter.toFixed(1)} px/m`
                          }
                        </p>
                      </>
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          {canExport && previewLengthM > 0 && (
            <div className="h-fit border border-indigo-200 rounded-xl p-4 space-y-3 bg-indigo-50/40 lg:col-span-2 lg:w-3/4 lg:max-w-5xl lg:justify-self-center">
              <div className="space-y-3">
                <div>
                  <p className="text-sm font-medium text-gray-700">3D-Modellvorschau</p>
                  <p className="text-xs text-gray-500 mt-0.5">
                    Linke Maustaste zum Verschieben · Mittlere Maustaste zum Drehen · Strg/Meta +
                    Mausrad zum Zoomen · gelb: Querschnitt in Brückenmitte
                  </p>
                </div>
                {referenceOverlay && (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-cyan-100 bg-white/80 px-3 py-2 text-xs">
                    <div className="flex items-center gap-1.5">
                      <span className="text-gray-500">Anzeige</span>
                      <div className="flex overflow-hidden rounded-md border border-cyan-300">
                        {(
                          [
                            ["generated", "Generiert"],
                            ["both", "Beide"],
                            ["reference", "Referenz"],
                          ] as const
                        ).map(([mode, label]) => (
                          <button
                            key={mode}
                            type="button"
                            onClick={() => setPreviewVisibility(mode)}
                            className={[
                              "px-2 py-1 transition-colors",
                              previewVisibility === mode ?
                                "bg-cyan-700 text-white font-semibold"
                              : "bg-white text-gray-600 hover:bg-cyan-50",
                            ].join(" ")}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-gray-500">Position</span>
                      <div className="flex overflow-hidden rounded-md border border-cyan-300">
                        {(
                          [
                            ["world", "Weltlage"],
                            ["aligned", "Best-Fit"],
                          ] as const
                        ).map(([mode, label]) => (
                          <button
                            key={mode}
                            type="button"
                            onClick={() => setOverlayMode(mode)}
                            className={[
                              "px-2 py-1 transition-colors",
                              overlayMode === mode ?
                                "bg-cyan-700 text-white font-semibold"
                              : "bg-white text-gray-600 hover:bg-cyan-50",
                            ].join(" ")}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-gray-500">Darstellung</span>
                      <div className="flex overflow-hidden rounded-md border border-cyan-300">
                        {(
                          [
                            ["flat", "Einfarbig"],
                            ["deviation", "Abweichung"],
                          ] as const
                        ).map(([mode, label]) => (
                          <button
                            key={mode}
                            type="button"
                            onClick={() => setReferenceColorMode(mode)}
                            className={[
                              "px-2 py-1 transition-colors",
                              referenceColorMode === mode ?
                                "bg-cyan-700 text-white font-semibold"
                              : "bg-white text-gray-600 hover:bg-cyan-50",
                            ].join(" ")}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-gray-500">Licht</span>
                      <div className="flex overflow-hidden rounded-md border border-cyan-300">
                        {(
                          [
                            ["lit", "Beleuchtet"],
                            ["neutral", "Neutral"],
                          ] as const
                        ).map(([mode, label]) => (
                          <button
                            key={mode}
                            type="button"
                            onClick={() => setReferenceMaterialMode(mode)}
                            className={[
                              "px-2 py-1 transition-colors",
                              referenceMaterialMode === mode ?
                                "bg-cyan-700 text-white font-semibold"
                              : "bg-white text-gray-600 hover:bg-cyan-50",
                            ].join(" ")}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                    {previewVisibility !== "generated" && (
                      <label className="flex items-center gap-2 text-gray-600">
                        <span className="shrink-0">Deckkraft</span>
                        <input
                          type="range"
                          min={0}
                          max={100}
                          step={1}
                          value={Math.round(referenceOpacity * 100)}
                          onChange={(event) =>
                            setReferenceOpacity(Number(event.target.value) / 100)
                          }
                          className="h-1.5 w-24 accent-cyan-700"
                        />
                        <span className="w-8 font-mono text-[11px] text-gray-500">
                          {Math.round(referenceOpacity * 100)}%
                        </span>
                      </label>
                    )}
                  </div>
                )}
              </div>
              <Suspense
                fallback={
                  <div className="aspect-square w-full rounded-lg border border-indigo-200 bg-slate-50 flex items-center justify-center text-xs text-gray-500">
                    3D-Vorschau wird geladen…
                  </div>
                }
              >
                <BridgeModelPreview
                  lengthM={previewLengthM}
                  profilePointsM={previewProfilePointsM}
                  shearRate={previewShearRate}
                  referenceOverlay={referenceOverlay}
                  visibility={previewVisibility}
                  referenceColorMode={referenceColorMode}
                  referenceMaterialMode={referenceMaterialMode}
                  referenceOpacity={referenceOpacity}
                />
              </Suspense>

              {referenceOverlay && benchmarkReport?.overlay && (
                <div className="space-y-1.5 rounded-lg border border-cyan-100 bg-white px-3 py-2">
                  <p className="text-xs text-gray-600">
                    {previewVisibility === "generated" ?
                      "Nur das generierte Modell."
                    : previewVisibility === "reference" ?
                      referenceColorMode === "deviation" ?
                        "Nur die Referenzgeometrie – Farbe zeigt Abstand zum generierten Modell."
                      : "Nur die Referenzgeometrie aus dem Bestand-IFC (orange)."
                    : overlayMode === "aligned" ?
                      referenceColorMode === "deviation" ?
                        "Beide Modelle – Bestand eingepasst, Farbe = Abstand."
                      : "Beide Modelle überlagert – indigo: generiert, orange: Bestand (Best-Fit)."
                    : referenceColorMode === "deviation" ?
                      "Beide Modelle – Bestand in Weltlage, Farbe = Abstand."
                    : "Beide Modelle überlagert – indigo: generiert, orange: Bestand (Weltlage)."}
                  </p>
                  {referenceColorMode === "deviation" && (
                    <>
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] text-gray-500">0 cm</span>
                        <span
                          className="h-2 flex-1 rounded-full"
                          style={{
                            background:
                              "linear-gradient(to right, #2563eb 0%, #f59e0b 50%, #dc2626 100%)",
                          }}
                        />
                        <span className="text-[11px] text-gray-500">
                          {formatDistance(benchmarkReport.overlay.max_deviation_m)}
                        </span>
                      </div>
                      <p className="text-[11px] text-gray-400">
                        Farbe = Abstand der Bestandsfläche zum generierten Modell ·{" "}
                        {benchmarkReport.overlay.triangle_count} Dreiecke
                        {benchmarkReport.overlay.truncated && " (begrenzt)"}
                      </p>
                    </>
                  )}
                  {referenceColorMode === "flat" && (
                    <p className="text-[11px] text-gray-400">
                      {benchmarkReport.overlay.triangle_count} Referenz-Dreiecke
                      {benchmarkReport.overlay.truncated && " (begrenzt)"} · Abstandsfärbung unter
                      „Abweichung“
                    </p>
                  )}
                </div>
              )}
              <div className="grid grid-cols-3 gap-2 text-center text-xs">
                <div className="rounded-md bg-white px-2 py-1.5 text-gray-600">
                  <span className="block text-gray-400">Länge</span>
                  <span className="font-mono font-medium">{previewLengthM.toFixed(2)} m</span>
                </div>
                <div className="rounded-md bg-white px-2 py-1.5 text-gray-600">
                  <span className="block text-gray-400">Profilpunkte</span>
                  <span className="font-mono font-medium">{previewProfilePointsM.length}</span>
                </div>
                <div className="rounded-md bg-white px-2 py-1.5 text-gray-600">
                  <span className="block text-gray-400">Schiefwinkel</span>
                  <span className="font-mono font-medium">{skewDisplayDeg ?? "–"}°</span>
                </div>
              </div>
            </div>
          )}

          {/* World coordinates */}
          <div className="border border-gray-200 rounded-xl p-4 space-y-3 lg:col-span-2">
            <div className="flex items-center gap-2">
              <MapPin className="w-4 h-4 text-gray-500" />
              <p className="text-sm font-medium text-gray-700">Weltkoordinaten</p>
              {georefPoints && (
                <span className="ml-auto text-xs bg-violet-100 text-violet-700 px-2 py-0.5 rounded-full font-medium">
                  aus Schritt 7
                </span>
              )}
            </div>

            {georefPoints && geoRefCalibration ?
              /* Read-only display when georef step was used */
              <div className="space-y-3">
                {/* Computed bridge start */}
                <div>
                  <p className="text-xs text-gray-500 mb-1.5 font-medium">
                    Brückenachse-Startpunkt P1 (Weltkoords)
                  </p>
                  <div className="grid grid-cols-3 gap-2">
                    {[
                      { label: "X (m)", value: georefPoints.p1.x },
                      { label: "Y (m)", value: georefPoints.p1.y },
                      { label: "Z (m)", value: georefPoints.p1.z },
                    ].map(({ label, value }) => (
                      <div key={label}>
                        <p className="text-xs text-gray-500 mb-1">{label}</p>
                        <p className="w-full px-2 py-1.5 text-xs border border-violet-200 rounded-lg font-mono bg-violet-50 text-violet-800 font-semibold">
                          {value.toFixed(3)}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
                {/* Computed bridge end */}
                <div>
                  <p className="text-xs text-gray-500 mb-1.5 font-medium">
                    Brückenachse-Endpunkt P2 (Weltkoords)
                  </p>
                  <div className="grid grid-cols-3 gap-2">
                    {[
                      { label: "X (m)", value: georefPoints.p2.x },
                      { label: "Y (m)", value: georefPoints.p2.y },
                      { label: "Z (m)", value: georefPoints.p2.z },
                    ].map(({ label, value }) => (
                      <div key={label}>
                        <p className="text-xs text-gray-500 mb-1">{label}</p>
                        <p className="w-full px-2 py-1.5 text-xs border border-violet-200 rounded-lg font-mono bg-violet-50 text-violet-800">
                          {value.toFixed(3)}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
                {/* Reference points used */}
                <div className="border-t border-gray-100 pt-2 space-y-1">
                  <p className="text-xs text-gray-400 font-medium mb-1">
                    Verwendete Referenzpunkte
                  </p>
                  {[
                    { label: "Ref 1", pt: geoRefCalibration.point1 },
                    { label: "Ref 2", pt: geoRefCalibration.point2 },
                  ].map(({ label, pt }) => (
                    <div key={label} className="flex items-baseline gap-2 text-xs text-gray-500">
                      <span className="font-medium w-10 shrink-0">{label}:</span>
                      <span className="font-mono">
                        X={pt.world.x.toFixed(2)} · Y={pt.world.y.toFixed(2)} · Z=
                        {pt.world.z.toFixed(2)}
                      </span>
                    </div>
                  ))}
                  {geoRefCalibration.crs && (
                    <p className="text-xs text-gray-400">CRS: {geoRefCalibration.crs}</p>
                  )}
                </div>
              </div>
            : /* Manual input when georef was skipped */
              <>
                <p className="text-xs text-gray-400 -mt-1">
                  Leer lassen = lokale Koordinaten (0, 0, 0). Oder Georeferenzierung in Schritt 7
                  nutzen.
                </p>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { label: "X (m)", value: originX, key: "originX" as const, placeholder: "0.0" },
                    { label: "Y (m)", value: originY, key: "originY" as const, placeholder: "0.0" },
                    { label: "Z (m)", value: originZ, key: "originZ" as const, placeholder: "0.0" },
                  ].map(({ label, value, key, placeholder }) => (
                    <div key={label}>
                      <label className="block text-xs text-gray-500 mb-1">{label}</label>
                      <input
                        type="number"
                        step="any"
                        value={value}
                        onChange={(e) => onDraftChange({ ...draft, [key]: e.target.value })}
                        placeholder={placeholder}
                        className="w-full px-2 py-1.5 text-xs border border-gray-200 rounded-lg font-mono focus:outline-none focus:ring-1 focus:ring-blue-400"
                      />
                    </div>
                  ))}
                </div>
              </>
            }
          </div>

          {/* Optional reference benchmark */}
          <div className="border border-cyan-200 rounded-xl p-4 space-y-4 bg-cyan-50/40 lg:col-span-2">
            <div className="flex items-start gap-3">
              <Gauge className="w-5 h-5 mt-0.5 shrink-0 text-cyan-700" />
              <div>
                <p className="text-sm font-medium text-gray-800">
                  Vergleich mit Bestand-IFC{" "}
                  <span className="text-xs font-normal text-gray-500">(optional)</span>
                </p>
                <p className="text-xs text-gray-500 mt-0.5">
                  Vergleicht die Oberflächen des generierten Überbaus mit ausgewählten Objekten aus
                  dem Bestand-IFC. Nach dem Laden erscheint die Objektliste zum Anklicken;
                  standardmäßig werden Namen mit „{DEFAULT_REF_NAME_CONTAINS}“ vorausgewählt.
                </p>
              </div>
            </div>

            <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-end">
              <label className="block">
                <span className="block text-xs text-gray-600 mb-1">Bestand-IFC auswählen</span>
                <span className="flex items-center gap-2 rounded-lg border border-cyan-200 bg-white px-3 py-2 text-xs text-gray-600">
                  <Upload className="h-4 w-4 shrink-0 text-cyan-700" />
                  <span className="min-w-0 flex-1 truncate">
                    {referenceIfc?.name ?? "Keine Referenzdatei ausgewählt"}
                  </span>
                  <input
                    type="file"
                    accept=".ifc,application/x-step,application/octet-stream"
                    className="sr-only"
                    onChange={(event) => {
                      const file = event.target.files?.[0] ?? null
                      setReferenceIfc(file)
                      setBenchmarkReport(null)
                      setBenchmarkError(null)
                      setPreviewVisibility("both")
                      setReferenceInventory(null)
                      setMetricRefGlobalIds([])
                      setRenderRefGlobalIds([])
                      setInventoryError(null)
                      if (file) void loadReferenceInventory(file)
                    }}
                  />
                  <span className="rounded bg-cyan-100 px-2 py-1 font-medium text-cyan-800">
                    Datei wählen
                  </span>
                </span>
              </label>
              <button
                type="button"
                onClick={() => void handleBenchmark()}
                disabled={
                  !canExport ||
                  !referenceIfc ||
                  benchmarkLoading ||
                  inventoryLoading ||
                  (!!referenceInventory &&
                    (metricRefGlobalIds.length === 0 || renderRefGlobalIds.length === 0))
                }
                className="rounded-lg bg-cyan-700 px-4 py-2 text-sm font-semibold text-white hover:bg-cyan-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {benchmarkLoading ? "Vergleich läuft…" : "Geometrie vergleichen"}
              </button>
            </div>

            {inventoryLoading && (
              <p className="text-xs text-cyan-800">IFC-Objekte werden gelesen…</p>
            )}
            {inventoryError && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <p>Objektliste konnte nicht geladen werden: {inventoryError}</p>
                  <label className="mt-2 block">
                    <span className="block text-xs mb-1">Fallback: Name enthält</span>
                    <input
                      type="text"
                      value={refNameContains}
                      onChange={(event) => {
                        setRefNameContains(event.target.value)
                        setBenchmarkReport(null)
                      }}
                      className="w-full rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-mono"
                    />
                  </label>
                </div>
              </div>
            )}

            {referenceInventory && (
              <div className="space-y-2 rounded-lg border border-cyan-100 bg-white p-3">
                <div className="flex flex-wrap items-end gap-2">
                  <label className="min-w-[12rem] flex-1">
                    <span className="block text-xs text-gray-600 mb-1">
                      Objekte suchen / filtern
                    </span>
                    <input
                      type="search"
                      value={inventorySearch}
                      onChange={(event) => setInventorySearch(event.target.value)}
                      placeholder={`z. B. ${DEFAULT_REF_NAME_CONTAINS}, IfcSlab, …`}
                      className="w-full rounded-lg border border-cyan-200 px-3 py-1.5 text-xs font-mono focus:outline-none focus:ring-1 focus:ring-cyan-500"
                    />
                  </label>
                  <div className="flex flex-wrap gap-2 text-[11px]">
                    {(
                      [
                        ["metric", "Vergleich"],
                        ["render", "Vorschau"],
                      ] as const
                    ).map(([selection, label]) => (
                      <div
                        key={selection}
                        className="flex overflow-hidden rounded-md border border-cyan-200"
                      >
                        <button
                          type="button"
                          onClick={() => selectVisibleInventory(selection)}
                          className="bg-cyan-50 px-2 py-1.5 text-cyan-800 hover:bg-cyan-100"
                        >
                          {label} wählen
                        </button>
                        <button
                          type="button"
                          onClick={() => clearVisibleInventory(selection)}
                          className="border-l border-cyan-200 bg-white px-2 py-1.5 text-gray-600 hover:bg-gray-50"
                          aria-label={`${label}: sichtbare abwählen`}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
                <p className="text-[11px] text-gray-500">
                  {referenceInventory.schema} · {referenceInventory.product_count} Objekte mit
                  Geometrie · {metricRefGlobalIds.length} für Vergleich ·{" "}
                  {renderRefGlobalIds.length} für Vorschau
                  {inventorySearch.trim() ? ` · ${filteredInventoryProducts.length} Treffer` : ""}
                </p>
                <div className="max-h-56 overflow-y-auto rounded-md border border-cyan-100 divide-y divide-cyan-50">
                  {filteredInventoryProducts.length === 0 ?
                    <p className="px-3 py-4 text-xs text-gray-400">Keine Treffer.</p>
                  : filteredInventoryProducts.map((product) => {
                      const metricSelected = metricRefGlobalIds.includes(product.global_id)
                      const renderSelected = renderRefGlobalIds.includes(product.global_id)
                      const label = product.name.trim() || "(ohne Name)"
                      return (
                        <div
                          key={product.global_id || `${product.ifc_class}-${label}`}
                          className={[
                            "flex items-start gap-3 px-3 py-2 text-xs hover:bg-cyan-50/60",
                            metricSelected || renderSelected ? "bg-cyan-50" : "bg-white",
                          ].join(" ")}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block font-medium text-gray-800">{label}</span>
                            <span className="block font-mono text-[11px] text-gray-400">
                              {product.ifc_class}
                              {product.global_id ? ` · ${product.global_id}` : ""}
                            </span>
                          </span>
                          <div className="flex shrink-0 gap-3 text-[11px] text-gray-600">
                            <label className="flex cursor-pointer items-center gap-1">
                              <input
                                type="checkbox"
                                checked={metricSelected}
                                disabled={!product.global_id}
                                onChange={() => toggleRefProduct(product.global_id, "metric")}
                              />
                              Vergleich
                            </label>
                            <label className="flex cursor-pointer items-center gap-1">
                              <input
                                type="checkbox"
                                checked={renderSelected}
                                disabled={!product.global_id}
                                onChange={() => toggleRefProduct(product.global_id, "render")}
                              />
                              Vorschau
                            </label>
                          </div>
                        </div>
                      )
                    })
                  }
                </div>
              </div>
            )}

            <div className="rounded-lg border border-cyan-100 bg-white/80 px-3 py-2 text-xs text-gray-500">
              <p>
                <span className="font-medium text-gray-700">Auswahl:</span> „Vergleich“ steuert
                Metriken und Best-Fit; „Vorschau“ steuert ausschließlich die gerenderte
                Referenzgeometrie. Im generierten Modell werden Hilfsobjekte mit Namen auf{" "}
                <span className="font-mono text-gray-600">
                  _Querschnitt_Mitte / _Strassenachse / _Brueckenachse
                </span>{" "}
                ausgeschlossen.
              </p>
              <p className="mt-1.5">
                <span className="font-medium text-gray-700">So lesen Sie die Bewertung:</span>{" "}
                Kleine Abstände und große Prozentwerte sind gut. „Weltkoordinaten“ bewertet Form und
                tatsächliche Lage; „Best-Fit“ verschiebt und dreht die Referenz nur für die
                Formprüfung – Größe und Form werden dabei nicht verändert.
              </p>
            </div>

            {benchmarkError && (
              <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{benchmarkError}</span>
              </div>
            )}

            {benchmarkReport && (
              <div className="space-y-3">
                {isMisplaced && (
                  <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>
                      Das generierte Modell liegt{" "}
                      <span className="font-semibold">
                        {formatDistance(benchmarkReport.placement.centroid_distance_m)}
                      </span>{" "}
                      neben der Referenz. Die Weltkoordinaten-Werte beschreiben damit nur diesen
                      Versatz, nicht die Modellqualität. Für eine bewertbare Lage die
                      Georeferenzierung in Schritt 7 setzen; bis dahin gilt der Best-Fit-Wert.
                    </span>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
                  <div className="rounded-lg border-2 border-cyan-300 bg-white p-3">
                    <span className="block text-xs text-gray-500">
                      Median Chamfer{isMisplaced ? " (Best-Fit)" : ""}
                    </span>
                    <span className="font-mono text-lg font-semibold text-gray-900">
                      {headlineMetrics ? formatDistance(headlineMetrics.chamfer_median_m) : "–"}
                    </span>
                    <span className="block text-[11px] text-gray-400">
                      Typischer Abstand der Oberflächen · kleiner ist besser
                    </span>
                  </div>
                  <div className="rounded-lg border border-cyan-100 bg-white p-3">
                    <span className="block text-xs text-gray-500">F-Score @ 10 cm</span>
                    <span className="font-mono text-lg font-semibold text-gray-900">
                      {headlineFScore ? `${(headlineFScore.f_score * 100).toFixed(1)} %` : "–"}
                    </span>
                    <span className="block text-[11px] text-gray-400">
                      Anteil der Oberfläche innerhalb von 10 cm · größer ist besser
                    </span>
                  </div>
                  <div className="rounded-lg border border-cyan-100 bg-white p-3">
                    <span className="block text-xs text-gray-500">
                      OBB-IoU{isMisplaced ? " (Best-Fit)" : ""}
                    </span>
                    <span className="font-mono text-lg font-semibold text-gray-900">
                      {((headlineMetrics?.obb_iou ?? benchmarkReport.obb_iou) * 100).toFixed(1)} %
                    </span>
                    <span className="block text-[11px] text-gray-400">
                      Überlappung von Länge, Breite und Höhe · größer ist besser
                    </span>
                  </div>
                  <div className="rounded-lg border border-cyan-100 bg-white p-3">
                    <span className="block text-xs text-gray-500">Lageabweichung</span>
                    <span className="font-mono text-lg font-semibold text-gray-900">
                      {formatDistance(benchmarkReport.placement.centroid_distance_m)}
                    </span>
                    <span className="block text-[11px] text-gray-400">
                      Abstand der Modellmitten · kleiner ist besser
                    </span>
                  </div>
                </div>

                <details className="rounded-lg border border-cyan-100 bg-white px-3 py-2 text-xs text-gray-600">
                  <summary className="cursor-pointer font-medium text-gray-800">
                    Was bedeuten die Kennzahlen?
                  </summary>
                  <div className="mt-2 grid gap-x-5 gap-y-1.5 sm:grid-cols-2">
                    <p>
                      <span className="font-medium text-gray-800">Median Chamfer:</span> Der
                      typische Abstand zwischen beiden Oberflächen. Er ist weniger empfindlich
                      gegenüber einzelnen Ausreißern als ein Mittelwert.
                    </p>
                    <p>
                      <span className="font-medium text-gray-800">F-Score @ 10 cm:</span> Wie viel
                      der Oberflächen auf beiden Seiten höchstens 10 cm auseinanderliegt. 100 %
                      bedeutet: alles liegt innerhalb dieser Toleranz.
                    </p>
                    <p>
                      <span className="font-medium text-gray-800">OBB-IoU:</span> Wie stark sich die
                      umschließenden, ausgerichteten Kästen überlappen. Gut für die Gesamtgröße,
                      aber kein Ersatz für die Oberflächenprüfung.
                    </p>
                    <p>
                      <span className="font-medium text-gray-800">P95:</span> 95 % der geprüften
                      Oberflächenpunkte liegen höchstens so weit auseinander. Er zeigt, wie groß
                      Abweichungen außerhalb des typischen Bereichs werden.
                    </p>
                  </div>
                </details>

                <div className="grid gap-3 rounded-lg border border-cyan-100 bg-white p-3 text-xs text-gray-600 md:grid-cols-3">
                  <div>
                    <p className="font-medium text-gray-800">Versatz X / Y / Z</p>
                    <p className="font-mono">
                      {benchmarkReport.placement.centroid_offset_m
                        .map((value) => `${value >= 0 ? "+" : ""}${value.toFixed(2)}`)
                        .join(" / ")}{" "}
                      m
                    </p>
                  </div>
                  <div>
                    <p className="font-medium text-gray-800">Richtungsabweichung</p>
                    <p className="font-mono">
                      {benchmarkReport.placement.heading_delta_deg.toFixed(2)}°
                    </p>
                    <p className="text-gray-400">zwischen den Längsachsen</p>
                  </div>
                  <div>
                    <p className="font-medium text-gray-800">Höhenabweichung</p>
                    <p className="font-mono">
                      {benchmarkReport.placement.elevation_delta_m >= 0 ? "+" : ""}
                      {benchmarkReport.placement.elevation_delta_m.toFixed(2)} m
                    </p>
                  </div>
                </div>

                <div className="grid gap-3 rounded-lg border border-cyan-100 bg-white p-3 text-xs text-gray-600 md:grid-cols-2">
                  <div>
                    <p className="font-medium text-gray-800">Verglichene Geometrie</p>
                    <p>
                      Generiert: {benchmarkReport.generated.product_count} Objekt(e),{" "}
                      {benchmarkReport.generated.schema}
                    </p>
                    <p>
                      Referenz: {benchmarkReport.reference.product_count} Objekt(e),{" "}
                      {benchmarkReport.reference.schema}
                      {metricRefGlobalIds.length > 0 ?
                        <> · {metricRefGlobalIds.length} für Vergleich ausgewählt</>
                      : refNameContains.trim() ?
                        <> · Filter „{refNameContains.trim()}“</>
                      : " · ohne Namensfilter"}
                    </p>
                    <p
                      className="mt-1 break-words"
                      title={benchmarkReport.reference.names.join(", ")}
                    >
                      Ausgewählt:{" "}
                      <span className="font-mono text-gray-700">
                        {benchmarkReport.reference.names.join(", ") || "–"}
                      </span>
                    </p>
                    <p>
                      Vorschau: {renderRefGlobalIds.length} Objekt(e), unabhängig von Metriken und
                      Best-Fit
                    </p>
                  </div>
                  <div>
                    <p className="font-medium text-gray-800">Abmessungsdifferenz L / B / H</p>
                    <p className="font-mono">
                      {benchmarkReport.extent_delta_m
                        .map((value) => `${value >= 0 ? "+" : ""}${value.toFixed(2)} m`)
                        .join(" / ")}
                    </p>
                    <p className="mt-1 text-gray-400">
                      P95: {headlineMetrics ? formatDistance(headlineMetrics.p95_m) : "–"} ·
                      AABB-IoU
                      {isMisplaced ? " (Best-Fit)" : ""}:{" "}
                      {((headlineMetrics?.aabb_iou ?? benchmarkReport.aabb_iou) * 100).toFixed(1)} %
                    </p>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Error / success */}
          {error && (
            <div className="flex items-start gap-2 p-3 bg-red-50 border border-red-200 rounded-xl text-red-700 text-sm lg:col-span-2">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          {exported && !error && (
            <div className="flex items-center gap-2 p-3 bg-green-50 border border-green-200 rounded-xl text-green-700 text-sm lg:col-span-2">
              <CheckCircle className="w-4 h-4 shrink-0" />
              <span>
                Exportiert als{" "}
                <span className="font-mono font-medium">bruecke_{bridgeBaseName}.ifc</span>
              </span>
            </div>
          )}

          {/* Action */}
          {!canExport ?
            <div className="flex items-center gap-2 p-3 bg-orange-50 border border-orange-200 rounded-xl text-orange-800 text-sm lg:col-span-2">
              <ArrowRight className="w-4 h-4 shrink-0" />
              <span>
                {!hasRequiredCrossSection ?
                  "Bitte zuerst einen erkannten Querschnitt auswählen."
                : "Bitte zuerst Schritte 2 (Maßstab) und 4 (Brückenachse) abschließen."}
              </span>
            </div>
          : <button
              onClick={handleExport}
              disabled={loading}
              className="w-full flex items-center justify-center gap-2 py-3 px-4 rounded-xl text-white font-semibold text-base transition-opacity disabled:opacity-60 bg-indigo-600 hover:bg-indigo-700 lg:col-span-2"
            >
              <Download className="w-5 h-5" />
              {loading ?
                "IFC wird generiert…"
              : exported ?
                "IFC erneut herunterladen"
              : "IFC-Modell generieren & herunterladen"}
            </button>
          }
        </div>
      </div>
    </div>
  )
}
