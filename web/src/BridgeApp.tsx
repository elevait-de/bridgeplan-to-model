import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Download, FolderOpen, RotateCcw } from "lucide-react"

import type { OverlayPointDragEvent } from "./components/DraggableOverlayPoint"
import ImageViewer from "./components/ImageViewer"
import { type SnapGuide, SnapGuideOverlay } from "./components/SnapGuideOverlay"
import { StepAxis } from "./components/steps/StepAxis"
import { type CropInteractionMode, StepCrop } from "./components/steps/StepCrop"
import { StepExport } from "./components/steps/StepExport"
import { StepGeoRef } from "./components/steps/StepGeoRef"
import { StepRoadAxis } from "./components/steps/StepRoadAxis"
import { StepScale } from "./components/steps/StepScale"
import { type LoadedPdfState, StepUpload } from "./components/steps/StepUpload"
import { ViewerControls } from "./components/ViewerControls"
import { ViewerLoadingOverlay } from "./components/ViewerLoadingOverlay"
import { WorkflowStepper } from "./components/WorkflowStepper"
import { useAutoFitImage } from "./hooks/useAutoFitImage"
import { useCenterlineSnap } from "./hooks/useCenterlineSnap"
import { useImageZoom } from "./hooks/useImageZoom"
import { useMouseToImageCoords } from "./hooks/useMouseToImageCoords"
import { usePdfViewportDetail } from "./hooks/usePdfViewportDetail"
import { useRectangleTool } from "./hooks/useRectangleTool"
import { useSmartSnapPreference } from "./hooks/useSmartSnapPreference"
import { useTwoPointTool } from "./hooks/useTwoPointTool"
import type {
  BridgeAxis,
  BridgePlanSession,
  CrossSectionFeatureCollection,
  ExportDraft,
  GeoRefCalibration,
  GeoRefDraft,
  PointDraft,
  RoadAxis,
  ScaleCalibration,
  WorkflowStep,
} from "./types/workflow"
import { isWorkflowStepAccessible } from "./types/workflow"
import { imageUrlToBlob, loadPortableSession, saveSession } from "./utils/bridgeSession"
import { zoomSnapRadius } from "./utils/centerlineSnap"
import type { Dimensions } from "./utils/coordinateUtils"
import type { CropPoint } from "./utils/crossSectionPolygon"
import { bridgeEndpointsInWorld } from "./utils/georef"
import { type PdfPageSource, snapPointOnDetailSnapshot } from "./utils/pdfRenderer"
import { Point } from "./utils/point"
import { applyViewerTransform } from "./utils/viewerTransform"
import { ZOOM_CONFIG } from "./constants"

/** Max pixel movement between mousedown and mouseup to count as a click (not a drag). */
const CLICK_THRESHOLD_PX = 5

/** Crop step colors */
const CROP_COLORS = { 6: "#ea580c" } as const

const EMPTY_GEOREF_DRAFT: GeoRefDraft = {
  p1x: "",
  p1y: "",
  p1z: "",
  p2x: "",
  p2y: "",
  p2z: "",
  crs: "",
}
const EMPTY_EXPORT_DRAFT: ExportDraft = {
  profileMode: "rect",
  profileWidth: "10.0",
  profileHeight: "1.0",
  geojsonText: "",
  selectedCrossSectionIndex: null,
  originX: "",
  originY: "",
  originZ: "",
}

function pointDraft(tool: { point1: Point | null; point2: Point | null }): PointDraft {
  return {
    point1: tool.point1 && { x: tool.point1.x, y: tool.point1.y },
    point2: tool.point2 && { x: tool.point2.x, y: tool.point2.y },
  }
}

function draftOrCalibration(
  draft: PointDraft,
  point1: { x: number; y: number } | null | undefined,
  point2: { x: number; y: number } | null | undefined
): PointDraft {
  if (draft.point1 || draft.point2) return draft
  return { point1: point1 ?? null, point2: point2 ?? null }
}

function BridgeApp() {
  const mainRef = useRef<HTMLElement>(null)

  // ── Workflow navigation ──────────────────────────────────────────────────
  const [currentStep, setCurrentStep] = useState<WorkflowStep>(1)
  const [completedUpTo, setCompletedUpTo] = useState<WorkflowStep>(1)

  // ── Step 1: loaded image ─────────────────────────────────────────────────
  const [imageUrl, setImageUrl] = useState<string | null>(null)
  const [imageName, setImageName] = useState<string | null>(null)
  const [imageDimensions, setImageDimensions] = useState<Dimensions>({ width: 0, height: 0 })
  const [viewerLoadedImageUrl, setViewerLoadedImageUrl] = useState<string | null>(null)
  const [pdfState, setPdfState] = useState<LoadedPdfState | null>(null)
  const pdfDocRef = useRef<LoadedPdfState["doc"] | null>(null)

  const replacePdfState = useCallback((next: LoadedPdfState | null) => {
    const previousDoc = pdfDocRef.current
    const nextDoc = next?.doc ?? null
    if (previousDoc && previousDoc !== nextDoc) {
      void previousDoc.loadingTask.destroy()
    }
    pdfDocRef.current = nextDoc
    setPdfState(next)
  }, [])

  useEffect(() => {
    return () => {
      if (pdfDocRef.current) {
        void pdfDocRef.current.loadingTask.destroy()
        pdfDocRef.current = null
      }
    }
  }, [])

  const pdfSource = useMemo<PdfPageSource | null>(
    () =>
      pdfState ?
        {
          doc: pdfState.doc,
          pageNumber: pdfState.pageNumber,
          baseScale: pdfState.baseScale,
        }
      : null,
    [pdfState]
  )

  // ── Step 2: scale calibration (bridge plan) ──────────────────────────────
  const [scaleCalibration, setScaleCalibration] = useState<ScaleCalibration | null>(null)
  const scaleTool = useTwoPointTool()

  // ── Step 3: scale calibration (cross-section plan, optional) ─────────────
  const [querschnittScaleCalibration, setQuerschnittScaleCalibration] =
    useState<ScaleCalibration | null>(null)
  const qsScaleTool = useTwoPointTool()

  // ── Step 4: bridge axis ──────────────────────────────────────────────────
  const [bridgeAxis, setBridgeAxis] = useState<BridgeAxis | null>(null)
  const axisTool = useTwoPointTool()

  // ── Step 5: road axis (optional, for skew angle) ─────────────────────────
  const [roadAxis, setRoadAxis] = useState<RoadAxis | null>(null)
  const roadAxisTool = useTwoPointTool()

  // ── Step 6: crop tool ─────────────────────────────────────────────────────
  const querschnittTool = useRectangleTool()
  const [cropInteractionMode, setCropInteractionMode] = useState<CropInteractionMode>("draw")
  const [crossSectionResult, setCrossSectionResult] =
    useState<CrossSectionFeatureCollection | null>(null)
  const [modelCrossSectionResult, setModelCrossSectionResult] =
    useState<CrossSectionFeatureCollection | null>(null)
  const [bridgeScaleDistanceDraft, setBridgeScaleDistanceDraft] = useState("")
  const [crossSectionScaleDistanceDraft, setCrossSectionScaleDistanceDraft] = useState("")
  const [geoRefDraft, setGeoRefDraft] = useState<GeoRefDraft>(EMPTY_GEOREF_DRAFT)
  const [exportDraft, setExportDraft] = useState<ExportDraft>(EMPTY_EXPORT_DRAFT)
  const [sessionStatus, setSessionStatus] = useState<string | null>(null)

  // ── Step 6: georeferencing (optional) ────────────────────────────────────
  const [geoRefCalibration, setGeoRefCalibration] = useState<GeoRefCalibration | null>(null)
  /** Both bridge axis points in world coordinates (point1 = start, point2 = end). */
  const georefPoints = useMemo(() => {
    if (!geoRefCalibration || !bridgeAxis) return null
    const world = bridgeEndpointsInWorld(
      geoRefCalibration,
      bridgeAxis.point1,
      bridgeAxis.point2,
      scaleCalibration?.pxPerMeter ?? null
    )
    if (!world) return null
    return {
      p1: { ...world.start, z: geoRefCalibration.point1.world.z },
      p2: { ...world.end, z: geoRefCalibration.point2.world.z },
    }
  }, [bridgeAxis, geoRefCalibration, scaleCalibration])
  const geoRefTool = useTwoPointTool()

  // ── Viewer state ─────────────────────────────────────────────────────────
  const [position, setPosition] = useState<Point>(new Point(0, 0))
  const [isDragging, setIsDragging] = useState(false)
  const [dragStart, setDragStart] = useState<Point>(new Point(0, 0))
  const [mouseDownClient, setMouseDownClient] = useState<{ x: number; y: number } | null>(null)
  const [previewPoint, setPreviewPoint] = useState<Point | null>(null)
  const [snapGuide, setSnapGuide] = useState<SnapGuide | null>(null)
  const [draggingTwoPointIndex, setDraggingTwoPointIndex] = useState<0 | 1 | null>(null)
  const {
    enabled: smartSnapEnabled,
    setEnabled: setSmartSnapEnabled,
    isActive: smartSnapIsActive,
    isTemporarilyToggled: shiftPressed,
  } = useSmartSnapPreference(true)
  const containerRef = useRef<HTMLDivElement>(null)
  const detailCanvasRef = useRef<HTMLCanvasElement>(null)
  const importInputRef = useRef<HTMLInputElement>(null)
  const imageObjectUrlRef = useRef<string | null>(null)
  const pendingWheelZoomRef = useRef<{ steps: number; clientX: number; clientY: number } | null>(
    null
  )
  const wheelZoomFrameRef = useRef<number | null>(null)
  const pendingPanPositionRef = useRef<Point | null>(null)
  const panFrameRef = useRef<number | null>(null)
  const draggingTwoPointIndexRef = useRef<0 | 1 | null>(null)

  const {
    scale,
    setScale,
    scaleRef,
    positionRef,
    zoomToPoint,
    handleZoomIn,
    handleZoomOut,
    handleReset,
    beginLiveTransform,
    commitLiveTransform,
  } = useImageZoom({
    containerRef,
    imageDimensions,
    position,
    setPosition,
    debugMode: false,
    liveTransform: true,
    maxScale: ZOOM_CONFIG.BRIDGE_MAX_SCALE,
  })

  const showViewer = currentStep >= 2 && currentStep <= 7 && imageUrl !== null
  const detailSnapshotRef = usePdfViewportDetail({
    pdfSource,
    containerRef,
    detailCanvasRef,
    imageDimensions,
    scale,
    position,
    isDragging,
    enabled: showViewer,
  })

  const { getImageCoordsFromEvent } = useMouseToImageCoords({
    containerRef,
    imageDimensions,
    scale,
    position,
    scaleRef,
    positionRef,
  })
  const fullImageSnapRect = useMemo(
    () =>
      imageUrl && imageDimensions.width > 0 && imageDimensions.height > 0 ?
        { x: 0, y: 0, width: imageDimensions.width, height: imageDimensions.height }
      : null,
    [imageDimensions.height, imageDimensions.width, imageUrl]
  )
  const { snapPointWithContinuation: snapFullImagePoint, status: fullImageSnapStatus } =
    useCenterlineSnap(imageUrl ?? "", fullImageSnapRect)

  const resetWorkflow = useCallback(() => {
    if (imageObjectUrlRef.current) URL.revokeObjectURL(imageObjectUrlRef.current)
    imageObjectUrlRef.current = null
    replacePdfState(null)
    setImageUrl(null)
    setImageName(null)
    setImageDimensions({ width: 0, height: 0 })
    setViewerLoadedImageUrl(null)
    setCurrentStep(1)
    setCompletedUpTo(1)
    setScaleCalibration(null)
    setQuerschnittScaleCalibration(null)
    setBridgeAxis(null)
    setRoadAxis(null)
    setGeoRefCalibration(null)
    setCrossSectionResult(null)
    setModelCrossSectionResult(null)
    setBridgeScaleDistanceDraft("")
    setCrossSectionScaleDistanceDraft("")
    setGeoRefDraft(EMPTY_GEOREF_DRAFT)
    setExportDraft(EMPTY_EXPORT_DRAFT)
    scaleTool.resetPoints()
    qsScaleTool.resetPoints()
    axisTool.resetPoints()
    roadAxisTool.resetPoints()
    geoRefTool.resetPoints()
    querschnittTool.resetRect()
    setSessionStatus("Neue Sitzung gestartet.")
  }, [axisTool, geoRefTool, qsScaleTool, querschnittTool, replacePdfState, roadAxisTool, scaleTool])

  const restoreSession = useCallback(
    (stored: { session: BridgePlanSession; image: Blob }) => {
      const { session, image } = stored
      const imageUrl = URL.createObjectURL(image)
      if (imageObjectUrlRef.current) URL.revokeObjectURL(imageObjectUrlRef.current)
      imageObjectUrlRef.current = imageUrl
      replacePdfState(null)
      setImageUrl(imageUrl)
      setImageName(session.imageName)
      setImageDimensions(session.imageDimensions)
      setViewerLoadedImageUrl(null)
      const sessionPrerequisites = {
        hasImage: true,
        hasScaleCalibration: session.scaleCalibration !== null,
        hasBridgeAxis: session.bridgeAxis !== null,
      }
      const restoredStep =
        ([8, 7, 6, 5, 4, 3, 2, 1] as WorkflowStep[]).find((step) =>
          isWorkflowStepAccessible(step, sessionPrerequisites)
        ) ?? 1
      setCurrentStep(
        isWorkflowStepAccessible(session.currentStep, sessionPrerequisites) ?
          session.currentStep
        : restoredStep
      )
      setCompletedUpTo(session.completedUpTo)
      setScaleCalibration(session.scaleCalibration)
      setQuerschnittScaleCalibration(session.querschnittScaleCalibration)
      setBridgeAxis(session.bridgeAxis)
      setRoadAxis(session.roadAxis)
      setGeoRefCalibration(session.geoRefCalibration)
      setCrossSectionResult(session.crossSectionResult)
      setModelCrossSectionResult(session.crossSectionResult)
      setBridgeScaleDistanceDraft(session.scaleDistanceDrafts.bridge)
      setCrossSectionScaleDistanceDraft(session.scaleDistanceDrafts.crossSection)
      setGeoRefDraft(session.geoRefDraft)
      setExportDraft(session.exportDraft)
      scaleTool.restorePoints(
        draftOrCalibration(
          session.pointDrafts.scale,
          session.scaleCalibration?.point1,
          session.scaleCalibration?.point2
        )
      )
      qsScaleTool.restorePoints(
        draftOrCalibration(
          session.pointDrafts.querschnittScale,
          session.querschnittScaleCalibration?.point1,
          session.querschnittScaleCalibration?.point2
        )
      )
      axisTool.restorePoints(
        draftOrCalibration(
          session.pointDrafts.bridgeAxis,
          session.bridgeAxis?.point1,
          session.bridgeAxis?.point2
        )
      )
      roadAxisTool.restorePoints(
        draftOrCalibration(
          session.pointDrafts.roadAxis,
          session.roadAxis?.point1,
          session.roadAxis?.point2
        )
      )
      geoRefTool.restorePoints(
        draftOrCalibration(
          session.pointDrafts.geoRef,
          session.geoRefCalibration?.point1.pixel,
          session.geoRefCalibration?.point2.pixel
        )
      )
      querschnittTool.restoreRect(session.cropRect)
      setSessionStatus("Sitzung wiederhergestellt.")
    },
    [axisTool, geoRefTool, qsScaleTool, querschnittTool, replacePdfState, roadAxisTool, scaleTool]
  )

  const createSession = useCallback((): BridgePlanSession | null => {
    if (!imageName) return null
    return {
      version: 1,
      savedAt: new Date().toISOString(),
      imageName,
      imageDimensions,
      currentStep,
      completedUpTo,
      scaleCalibration,
      querschnittScaleCalibration,
      bridgeAxis,
      roadAxis,
      geoRefCalibration,
      crossSectionResult,
      cropRect: querschnittTool.confirmedRect,
      pointDrafts: {
        scale: pointDraft(scaleTool),
        querschnittScale: pointDraft(qsScaleTool),
        bridgeAxis: pointDraft(axisTool),
        roadAxis: pointDraft(roadAxisTool),
        geoRef: pointDraft(geoRefTool),
      },
      scaleDistanceDrafts: {
        bridge: bridgeScaleDistanceDraft,
        crossSection: crossSectionScaleDistanceDraft,
      },
      geoRefDraft,
      exportDraft,
    }
  }, [
    axisTool,
    bridgeAxis,
    bridgeScaleDistanceDraft,
    completedUpTo,
    crossSectionResult,
    crossSectionScaleDistanceDraft,
    currentStep,
    exportDraft,
    geoRefCalibration,
    geoRefDraft,
    geoRefTool,
    imageDimensions,
    imageName,
    qsScaleTool,
    querschnittScaleCalibration,
    querschnittTool.confirmedRect,
    roadAxis,
    roadAxisTool,
    scaleCalibration,
    scaleTool,
  ])

  const handleSessionSave = useCallback(async () => {
    if (!imageUrl) return
    const session = createSession()
    if (!session) return
    try {
      const result = await saveSession(session, () => imageUrlToBlob(imageUrl))
      if (result === "saved") setSessionStatus("Sitzungsdatei gespeichert.")
    } catch (error) {
      setSessionStatus(
        error instanceof Error ? error.message : "Sitzung konnte nicht gespeichert werden."
      )
    }
  }, [createSession, imageUrl])

  const handleSessionImport = useCallback(
    async (file: File) => {
      try {
        restoreSession(await loadPortableSession(file))
      } catch (error) {
        setSessionStatus(
          error instanceof Error ? error.message : "Sitzung konnte nicht geladen werden."
        )
      }
    },
    [restoreSession]
  )

  useAutoFitImage({
    // The viewer is mounted from step 2 onward; fitting here ensures its container
    // exists when an uploaded plan first becomes visible.
    imageUrl: currentStep >= 2 ? imageUrl : null,
    containerRef,
    setScale,
    setPosition,
    setImageDimensions,
  })

  // ── Step 1: image loaded callback ────────────────────────────────────────
  const handleImageLoaded = useCallback(
    (
      url: string,
      name: string,
      dimensions: { width: number; height: number },
      nextPdfState: LoadedPdfState | null = null
    ) => {
      if (imageObjectUrlRef.current) URL.revokeObjectURL(imageObjectUrlRef.current)
      imageObjectUrlRef.current = url.startsWith("blob:") ? url : null
      replacePdfState(nextPdfState)
      setImageUrl(url)
      setImageName(name)
      setImageDimensions(dimensions)
      setViewerLoadedImageUrl(null)
      setScaleCalibration(null)
      setQuerschnittScaleCalibration(null)
      setBridgeAxis(null)
      setRoadAxis(null)
      setGeoRefCalibration(null)
      setCrossSectionResult(null)
      setModelCrossSectionResult(null)
      setBridgeScaleDistanceDraft("")
      setCrossSectionScaleDistanceDraft("")
      setGeoRefDraft(EMPTY_GEOREF_DRAFT)
      setExportDraft(EMPTY_EXPORT_DRAFT)
      scaleTool.resetPoints()
      qsScaleTool.resetPoints()
      axisTool.resetPoints()
      roadAxisTool.resetPoints()
      geoRefTool.resetPoints()
      querschnittTool.resetRect()
      setCompletedUpTo(1)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  )

  // ── Navigation helpers ───────────────────────────────────────────────────
  const workflowPrerequisites = useMemo(
    () => ({
      hasImage: imageUrl !== null,
      hasScaleCalibration: scaleCalibration !== null,
      hasBridgeAxis: bridgeAxis !== null,
    }),
    [bridgeAxis, imageUrl, scaleCalibration]
  )

  const goToStep = useCallback(
    (step: WorkflowStep) => {
      if (!isWorkflowStepAccessible(step, workflowPrerequisites)) return
      setCurrentStep(step)
      setPreviewPoint(null)
      if (step === 6) setCropInteractionMode("draw")
    },
    [workflowPrerequisites]
  )

  const advanceToStep = useCallback(
    (step: WorkflowStep) => {
      setCurrentStep(step)
      setPreviewPoint(null)
      if (step > completedUpTo) setCompletedUpTo(step)
    },
    [completedUpTo]
  )

  const handleUploadNext = useCallback(() => {
    if (imageUrl) advanceToStep(2)
  }, [imageUrl, advanceToStep])

  const handleScaleConfirm = useCallback(
    (calibration: ScaleCalibration) => {
      setScaleCalibration(calibration)
      advanceToStep(3)
    },
    [advanceToStep]
  )

  const handleQsScaleConfirm = useCallback(
    (calibration: ScaleCalibration) => {
      setQuerschnittScaleCalibration(calibration)
      advanceToStep(4)
    },
    [advanceToStep]
  )

  const handleQsScaleSkip = useCallback(() => {
    setQuerschnittScaleCalibration(null)
    qsScaleTool.resetPoints()
    advanceToStep(4)
  }, [advanceToStep, qsScaleTool])

  const handleAxisConfirm = useCallback(
    (axis: BridgeAxis) => {
      setBridgeAxis(axis)
      advanceToStep(5)
    },
    [advanceToStep]
  )

  const handleRoadAxisConfirm = useCallback(
    (axis: RoadAxis) => {
      setRoadAxis(axis)
      advanceToStep(6)
    },
    [advanceToStep]
  )

  const handleCrossSectionDetected = useCallback((result: CrossSectionFeatureCollection) => {
    setCrossSectionResult(result)
    setExportDraft((current) => ({
      ...current,
      profileMode: "geojson",
      selectedCrossSectionIndex: result.features.length === 1 ? 0 : null,
    }))
  }, [])

  const handleGeoRefConfirm = useCallback(
    (calib: GeoRefCalibration) => {
      setGeoRefCalibration(calib)
      advanceToStep(8)
    },
    [advanceToStep]
  )

  // ── Viewer mouse handlers ─────────────────────────────────────────────────
  const isCropStep = currentStep === 6
  const isCropRectangleDrawMode = isCropStep && cropInteractionMode === "draw"
  const is2PointStep =
    currentStep === 2 ||
    currentStep === 3 ||
    currentStep === 4 ||
    currentStep === 5 ||
    currentStep === 7

  const activeCropTool = querschnittTool

  const snapTwoPoint = useCallback(
    (
      point: Point,
      firstPoint: Point | null,
      _modifiers: Pick<React.MouseEvent, "shiftKey" | "ctrlKey">
    ) => {
      const snapActive = smartSnapEnabled !== (shiftPressed || _modifiers.shiftKey)
      if (!snapActive) {
        return { point, continuation: null, usedContinuation: false, mode: "free" as const }
      }
      const detailSnapshot = detailSnapshotRef.current
      if (detailSnapshot) {
        const detailSnapped = snapPointOnDetailSnapshot(
          detailSnapshot,
          [point.x, point.y],
          scaleRef.current
        )
        if (detailSnapped) {
          return {
            point: new Point(detailSnapped.point[0], detailSnapped.point[1]),
            continuation: null,
            usedContinuation: false,
            mode: detailSnapped.mode,
          }
        }
      }
      const referencePoints: CropPoint[] = firstPoint ? [[firstPoint.x, firstPoint.y]] : []
      const snapped = snapFullImagePoint(
        [point.x, point.y],
        referencePoints,
        null,
        false,
        null,
        zoomSnapRadius(scaleRef.current)
      )
      return {
        point: new Point(snapped.point[0], snapped.point[1]),
        continuation: null,
        usedContinuation: false,
        mode: snapped.mode,
      }
    },
    [detailSnapshotRef, scaleRef, shiftPressed, smartSnapEnabled, snapFullImagePoint]
  )

  const activeTwoPointTool = useCallback(() => {
    if (currentStep === 2) return scaleTool
    if (currentStep === 3) return qsScaleTool
    if (currentStep === 4) return axisTool
    if (currentStep === 5) return roadAxisTool
    if (currentStep === 7) return geoRefTool
    return null
  }, [axisTool, currentStep, geoRefTool, qsScaleTool, roadAxisTool, scaleTool])

  const moveTwoPoint = useCallback(
    (index: 0 | 1, event: OverlayPointDragEvent) => {
      const tool = activeTwoPointTool()
      if (!tool) return
      const reference = index === 0 ? tool.point2 : tool.point1
      const snapped = snapTwoPoint(new Point(event.point.x, event.point.y), reference, event)
      tool.replacePoint(index, snapped.point)
      setSnapGuide({
        rawPoint: new Point(event.point.x, event.point.y),
        snappedPoint: snapped.point,
        mode: snapped.mode,
        continuation: snapped.continuation,
      })
    },
    [activeTwoPointTool, snapTwoPoint]
  )

  const endTwoPointMove = useCallback(() => {
    setSnapGuide(null)
  }, [])

  const findEditableTwoPointIndex = useCallback(
    (point: Point, tool: ReturnType<typeof activeTwoPointTool>): 0 | 1 | null => {
      if (!tool) return null
      const hitRadius = 14 / scaleRef.current
      const candidates: Array<[0 | 1, Point | null]> = [
        [0, tool.point1],
        [1, tool.point2],
      ]
      let closestIndex: 0 | 1 | null = null
      let closestDistance = hitRadius
      candidates.forEach(([index, candidate]) => {
        if (!candidate) return
        const distance = point.distanceTo(candidate)
        if (distance <= closestDistance) {
          closestIndex = index
          closestDistance = distance
        }
      })
      return closestIndex
    },
    [scaleRef]
  )

  /** Returns true when the event originated from a UI control (button, input, …). */
  const isUITarget = useCallback((e: React.MouseEvent) => {
    return !!(e.target as HTMLElement).closest(
      'button, input, select, textarea, a, [role="button"], [data-ui]'
    )
  }, [])

  const flushPendingPan = useCallback(() => {
    if (panFrameRef.current !== null) {
      cancelAnimationFrame(panFrameRef.current)
      panFrameRef.current = null
    }
    const nextPosition = pendingPanPositionRef.current
    pendingPanPositionRef.current = null
    if (nextPosition) positionRef.current = nextPosition
    commitLiveTransform()
  }, [commitLiveTransform, positionRef])

  const queuePan = useCallback(
    (nextPosition: Point) => {
      pendingPanPositionRef.current = nextPosition
      if (panFrameRef.current !== null) return

      panFrameRef.current = requestAnimationFrame(() => {
        panFrameRef.current = null
        const pendingPosition = pendingPanPositionRef.current
        pendingPanPositionRef.current = null
        if (!pendingPosition) return
        beginLiveTransform()
        positionRef.current = pendingPosition
        applyViewerTransform(containerRef.current, pendingPosition, scaleRef.current)
      })
    },
    [beginLiveTransform, positionRef, scaleRef]
  )

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (e.button === 1) {
        if (isUITarget(e)) return
        e.preventDefault()
        setIsDragging(true)
        setDragStart(new Point(e.clientX - position.x, e.clientY - position.y))
        setMouseDownClient(null)
        return
      }
      if (e.button !== 0) return
      if (isUITarget(e)) return // never intercept UI button clicks
      const imgCoords = getImageCoordsFromEvent(e)
      if (is2PointStep && imgCoords) {
        const index = findEditableTwoPointIndex(imgCoords, activeTwoPointTool())
        if (index !== null) {
          draggingTwoPointIndexRef.current = index
          setDraggingTwoPointIndex(index)
          setPreviewPoint(null)
          setSnapGuide(null)
          return
        }
      }
      if (isCropRectangleDrawMode && imgCoords) {
        setCrossSectionResult(null)
        setModelCrossSectionResult(null)
        activeCropTool.onDrawStart(imgCoords)
      } else {
        setSnapGuide(null)
        setIsDragging(true)
        setDragStart(new Point(e.clientX - position.x, e.clientY - position.y))
        setMouseDownClient({ x: e.clientX, y: e.clientY })
      }
    },
    [
      isUITarget,
      is2PointStep,
      isCropRectangleDrawMode,
      getImageCoordsFromEvent,
      activeTwoPointTool,
      findEditableTwoPointIndex,
      activeCropTool,
      position,
    ]
  )

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      const draggingIndex = draggingTwoPointIndexRef.current
      if (draggingIndex !== null) {
        const imgCoords = getImageCoordsFromEvent(e)
        const tool = activeTwoPointTool()
        if (imgCoords && tool) {
          const referencePoint = draggingIndex === 0 ? tool.point2 : tool.point1
          const snapped = snapTwoPoint(imgCoords, referencePoint, e)
          tool.replacePoint(draggingIndex, snapped.point)
          setSnapGuide({
            rawPoint: imgCoords,
            snappedPoint: snapped.point,
            mode: snapped.mode,
            continuation: snapped.continuation,
          })
        }
        return
      }
      if (isDragging) {
        queuePan(new Point(e.clientX - dragStart.x, e.clientY - dragStart.y))
        return
      }

      const imgCoords = getImageCoordsFromEvent(e)
      if (isCropRectangleDrawMode) {
        if (imgCoords) activeCropTool.onDrawMove(imgCoords)
        return
      }
      if (is2PointStep && imgCoords) {
        const tool = activeTwoPointTool()
        const snapped = snapTwoPoint(imgCoords, tool?.point1 ?? null, e)
        setPreviewPoint(snapped.point)
        setSnapGuide({
          rawPoint: imgCoords,
          snappedPoint: snapped.point,
          mode: snapped.mode,
          continuation: snapped.continuation,
        })
      }
    },
    [
      isCropRectangleDrawMode,
      isDragging,
      is2PointStep,
      dragStart,
      getImageCoordsFromEvent,
      activeCropTool,
      queuePan,
      activeTwoPointTool,
      snapTwoPoint,
    ]
  )

  const handleMouseUp = useCallback(
    (e: React.MouseEvent) => {
      if (e.button === 1) {
        flushPendingPan()
        setIsDragging(false)
        setMouseDownClient(null)
        setSnapGuide(null)
        return
      }
      if (isCropRectangleDrawMode) {
        activeCropTool.onDrawEnd()
        return
      }
      if (draggingTwoPointIndexRef.current !== null) {
        draggingTwoPointIndexRef.current = null
        setDraggingTwoPointIndex(null)
        setMouseDownClient(null)
        setSnapGuide(null)
        return
      }
      flushPendingPan()
      setIsDragging(false)
      if (mouseDownClient && !isUITarget(e)) {
        const dx = e.clientX - mouseDownClient.x
        const dy = e.clientY - mouseDownClient.y
        if (Math.sqrt(dx * dx + dy * dy) < CLICK_THRESHOLD_PX) {
          const imgCoords = getImageCoordsFromEvent(e)
          if (imgCoords) {
            const tool = activeTwoPointTool()
            if (tool) {
              const snapped = snapTwoPoint(imgCoords, tool.point1, e)
              tool.addPoint(snapped.point)
              setSnapGuide(null)
            }
          }
        }
      }
      setMouseDownClient(null)
    },
    [
      isUITarget,
      isCropRectangleDrawMode,
      activeCropTool,
      mouseDownClient,
      activeTwoPointTool,
      getImageCoordsFromEvent,
      flushPendingPan,
      snapTwoPoint,
    ]
  )

  const handleMouseLeave = useCallback(() => {
    flushPendingPan()
    commitLiveTransform()
    setIsDragging(false)
    draggingTwoPointIndexRef.current = null
    setDraggingTwoPointIndex(null)
    setPreviewPoint(null)
    setSnapGuide(null)
    if (isCropRectangleDrawMode && !isDragging && activeCropTool.isDrawing)
      activeCropTool.onDrawEnd()
  }, [activeCropTool, commitLiveTransform, flushPendingPan, isCropRectangleDrawMode, isDragging])

  const zoomFromWheel = useCallback(
    (factor: number, clientX: number, clientY: number) => {
      const rect = containerRef.current!.getBoundingClientRect()
      zoomToPoint(factor, clientX - rect.left, clientY - rect.top)
    },
    [zoomToPoint]
  )

  const queueWheelZoom = useCallback(
    (deltaY: number, clientX: number, clientY: number) => {
      const direction = Math.sign(-deltaY)
      if (direction === 0) return

      const pending = pendingWheelZoomRef.current
      pendingWheelZoomRef.current =
        pending ?
          { steps: pending.steps + direction, clientX, clientY }
        : { steps: direction, clientX, clientY }

      if (wheelZoomFrameRef.current !== null) return
      wheelZoomFrameRef.current = requestAnimationFrame(() => {
        const next = pendingWheelZoomRef.current
        pendingWheelZoomRef.current = null
        wheelZoomFrameRef.current = null
        if (!next) return

        zoomFromWheel(Math.pow(ZOOM_CONFIG.WHEEL_ZOOM_STEP, next.steps), next.clientX, next.clientY)
      })
    },
    [zoomFromWheel]
  )

  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      const target = e.target
      // The left step panel sits inside the viewer. Wheel there scrolls the panel.
      if (target instanceof Element && target.closest("[data-viewer-overlay]")) return
      e.preventDefault()
      if (!e.ctrlKey) queueWheelZoom(e.deltaY, e.clientX, e.clientY)
    },
    [queueWheelZoom]
  )

  const viewerCursor =
    isCropRectangleDrawMode ? "crosshair"
    : isDragging || draggingTwoPointIndex !== null ? "grabbing"
    : is2PointStep ? "crosshair"
    : "grab"

  const viewerImageLoading = showViewer && viewerLoadedImageUrl !== imageUrl

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const handleCtrlWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return
      event.preventDefault()
      queueWheelZoom(event.deltaY, event.clientX, event.clientY)
    }

    container.addEventListener("wheel", handleCtrlWheel, { passive: false })
    return () => {
      container.removeEventListener("wheel", handleCtrlWheel)
      if (wheelZoomFrameRef.current !== null) {
        cancelAnimationFrame(wheelZoomFrameRef.current)
        wheelZoomFrameRef.current = null
      }
      pendingWheelZoomRef.current = null
      if (panFrameRef.current !== null) {
        cancelAnimationFrame(panFrameRef.current)
        panFrameRef.current = null
      }
      pendingPanPositionRef.current = null
    }
  }, [showViewer, queueWheelZoom])

  // Export is a long form; use document scroll and reset when entering.
  useEffect(() => {
    document.documentElement.classList.toggle("bridge-export-step", currentStep === 8)
    return () => document.documentElement.classList.remove("bridge-export-step")
  }, [currentStep])

  useEffect(() => {
    window.scrollTo({ top: 0, left: 0 })
  }, [currentStep])

  void bridgeAxis // used in IFC export
  void roadAxis // used in IFC export

  return (
    <div
      className={["flex flex-col bg-[#f7f3ea]", currentStep === 8 ? "min-h-full" : "h-full"].join(
        " "
      )}
    >
      {/* Header */}
      <header className="bg-[#172a3a] border-t-2 border-t-[#a96f5b] border-b border-[#0e1b25] px-6 py-2.5 flex items-center justify-between shrink-0 shadow-md">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-[#28798f] text-[#fffefa] flex items-center justify-center text-xs font-bold tracking-wide shadow-sm">
            BP
          </div>
          <div>
            <h1 className="text-base font-bold text-[#fffefa] leading-tight tracking-tight">
              BridgePlan to Model
            </h1>
            <div className="flex items-center gap-2 text-xs">
              <p className="text-[#d1dde0]">Brückenpläne → IFC-Modell</p>
              <span className="text-[#6f929d]">/</span>
              <a href="/labeler/" className="text-[#9fd0da] hover:text-[#fffefa] transition-colors">
                Plan Labeler
              </a>
              <span className="text-[#6f929d]">/</span>
              <a
                href="/index.html"
                className="text-[#9fd0da] hover:text-[#fffefa] transition-colors"
              >
                Alle Tools
              </a>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-3">
          {sessionStatus && <span className="text-xs text-[#d1dde0]">{sessionStatus}</span>}
          <input
            ref={importInputRef}
            type="file"
            accept=".bridgeplan,application/x-bridgeplan+json"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0]
              if (file) void handleSessionImport(file)
              event.target.value = ""
            }}
          />
          <div className="flex items-center gap-1 rounded-lg border border-[#38505d] bg-[#203847] p-1">
            <button
              onClick={() => importInputRef.current?.click()}
              className="text-sm text-[#e4edef] hover:text-white hover:bg-white/10 transition-colors flex items-center gap-1.5 rounded-md px-2.5 py-1.5"
            >
              <FolderOpen className="w-4 h-4" />
              Sitzung öffnen
            </button>
            {imageUrl && (
              <button
                onClick={() => void handleSessionSave()}
                className="text-sm text-[#e4edef] hover:text-white hover:bg-white/10 transition-colors flex items-center gap-1.5 rounded-md px-2.5 py-1.5"
              >
                <Download className="w-4 h-4" />
                Sitzung speichern
              </button>
            )}
            <button
              onClick={() => void resetWorkflow()}
              className="text-sm text-[#e4edef] hover:text-white hover:bg-white/10 transition-colors flex items-center gap-1.5 rounded-md px-2.5 py-1.5"
            >
              <RotateCcw className="w-4 h-4" />
              Neu starten
            </button>
          </div>
        </div>
      </header>

      {/* Workflow stepper */}
      <div className="shrink-0">
        <WorkflowStepper
          currentStep={currentStep}
          completedUpTo={completedUpTo}
          isStepAccessible={(step) => isWorkflowStepAccessible(step, workflowPrerequisites)}
          onStepClick={goToStep}
        />
      </div>

      {/* Main content */}
      <main
        ref={mainRef}
        className={currentStep === 8 ? "flex-1" : "flex-1 min-h-0 overflow-hidden"}
      >
        {currentStep === 1 && (
          <StepUpload
            currentImageUrl={imageUrl}
            currentImageName={imageName}
            currentPdfState={pdfState}
            onImageLoaded={handleImageLoaded}
            onNext={handleUploadNext}
          />
        )}

        {showViewer && (
          <div
            ref={containerRef}
            className="h-full relative overflow-hidden bg-[#f7f3ea]"
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={handleMouseLeave}
            onWheel={handleWheel}
            style={{ cursor: viewerCursor }}
          >
            <ImageViewer
              imageUrl={imageUrl}
              scale={scale}
              position={position}
              isDragging={isDragging}
              isZooming
              imageDimensions={imageDimensions}
              cursor={viewerCursor}
              onImageLoad={() => setViewerLoadedImageUrl(imageUrl)}
              detailCanvasRef={pdfSource ? detailCanvasRef : undefined}
            />
            {viewerImageLoading && <ViewerLoadingOverlay message="Plan wird gerendert…" />}
            <SnapGuideOverlay
              guide={is2PointStep ? snapGuide : null}
              viewerScale={scale}
              position={position}
              imageDimensions={imageDimensions}
            />

            {currentStep === 2 && (
              <StepScale
                point1={scaleTool.point1}
                point2={scaleTool.point2}
                previewPoint={scaleTool.point1 && !scaleTool.point2 ? previewPoint : null}
                pixelDistance={scaleTool.pixelDistance}
                viewerScale={scale}
                position={position}
                imageDimensions={imageDimensions}
                existingCalibration={scaleCalibration}
                realDistanceInput={bridgeScaleDistanceDraft}
                onRealDistanceInputChange={setBridgeScaleDistanceDraft}
                onConfirm={handleScaleConfirm}
                onReset={scaleTool.resetPoints}
                onMovePoint={moveTwoPoint}
                onMovePointEnd={endTwoPointMove}
                onNext={() => advanceToStep(3)}
                smartSnapEnabled={smartSnapEnabled}
                smartSnapActive={smartSnapIsActive}
                smartSnapTemporarilyToggled={shiftPressed}
                snapStatus={fullImageSnapStatus}
                onSmartSnapEnabledChange={setSmartSnapEnabled}
              />
            )}

            {currentStep === 3 && (
              <StepScale
                point1={qsScaleTool.point1}
                point2={qsScaleTool.point2}
                previewPoint={qsScaleTool.point1 && !qsScaleTool.point2 ? previewPoint : null}
                pixelDistance={qsScaleTool.pixelDistance}
                viewerScale={scale}
                position={position}
                imageDimensions={imageDimensions}
                existingCalibration={querschnittScaleCalibration}
                realDistanceInput={crossSectionScaleDistanceDraft}
                onRealDistanceInputChange={setCrossSectionScaleDistanceDraft}
                onConfirm={handleQsScaleConfirm}
                onReset={qsScaleTool.resetPoints}
                onMovePoint={moveTwoPoint}
                onMovePointEnd={endTwoPointMove}
                onNext={() => advanceToStep(4)}
                stepNumber={3}
                stepLabel="Maßstab Querschnitt"
                onSkip={handleQsScaleSkip}
                smartSnapEnabled={smartSnapEnabled}
                smartSnapActive={smartSnapIsActive}
                smartSnapTemporarilyToggled={shiftPressed}
                snapStatus={fullImageSnapStatus}
                onSmartSnapEnabledChange={setSmartSnapEnabled}
              />
            )}

            {currentStep === 4 && scaleCalibration && (
              <StepAxis
                point1={axisTool.point1}
                point2={axisTool.point2}
                previewPoint={axisTool.point1 && !axisTool.point2 ? previewPoint : null}
                pixelDistance={axisTool.pixelDistance}
                viewerScale={scale}
                position={position}
                imageDimensions={imageDimensions}
                pxPerMeter={scaleCalibration.pxPerMeter}
                existingAxis={bridgeAxis}
                onConfirm={handleAxisConfirm}
                onReset={axisTool.resetPoints}
                onMovePoint={moveTwoPoint}
                onMovePointEnd={endTwoPointMove}
                onNext={() => advanceToStep(5)}
                smartSnapEnabled={smartSnapEnabled}
                smartSnapActive={smartSnapIsActive}
                smartSnapTemporarilyToggled={shiftPressed}
                snapStatus={fullImageSnapStatus}
                onSmartSnapEnabledChange={setSmartSnapEnabled}
              />
            )}

            {currentStep === 5 && (
              <StepRoadAxis
                point1={roadAxisTool.point1}
                point2={roadAxisTool.point2}
                previewPoint={roadAxisTool.point1 && !roadAxisTool.point2 ? previewPoint : null}
                pixelDistance={roadAxisTool.pixelDistance}
                viewerScale={scale}
                position={position}
                imageDimensions={imageDimensions}
                existingRoadAxis={roadAxis}
                onConfirm={handleRoadAxisConfirm}
                onReset={roadAxisTool.resetPoints}
                onMovePoint={moveTwoPoint}
                onMovePointEnd={endTwoPointMove}
                onSkip={() => {
                  setRoadAxis(null)
                  roadAxisTool.resetPoints()
                  advanceToStep(6)
                }}
                onNext={() => advanceToStep(6)}
                smartSnapEnabled={smartSnapEnabled}
                smartSnapActive={smartSnapIsActive}
                smartSnapTemporarilyToggled={shiftPressed}
                snapStatus={fullImageSnapStatus}
                onSmartSnapEnabledChange={setSmartSnapEnabled}
              />
            )}

            {currentStep === 6 && imageUrl && imageName && (
              <StepCrop
                stepNumber={6}
                label="Querschnitt-Ausschnitt"
                liveRect={activeCropTool.liveRect}
                confirmedRect={activeCropTool.confirmedRect}
                isDrawing={activeCropTool.isDrawing}
                viewerScale={scale}
                position={position}
                imageDimensions={imageDimensions}
                imageUrl={imageUrl}
                imageName={imageName}
                pdfSource={pdfSource}
                color={CROP_COLORS[6]}
                interactionMode={cropInteractionMode}
                onInteractionModeChange={setCropInteractionMode}
                crossSectionResult={crossSectionResult}
                modelCrossSectionResult={modelCrossSectionResult}
                onDetected={handleCrossSectionDetected}
                onModelDetected={setModelCrossSectionResult}
                onReset={() => {
                  activeCropTool.resetRect()
                  setCrossSectionResult(null)
                  setModelCrossSectionResult(null)
                }}
                onNext={() => {
                  advanceToStep(7)
                }}
                onUpdateRect={(rect) => {
                  activeCropTool.restoreRect(rect)
                  setCrossSectionResult(null)
                  setModelCrossSectionResult(null)
                }}
              />
            )}

            {currentStep === 7 && (
              <StepGeoRef
                point1={geoRefTool.point1}
                point2={geoRefTool.point2}
                previewPoint={geoRefTool.point1 && !geoRefTool.point2 ? previewPoint : null}
                pixelDistance={geoRefTool.pixelDistance}
                viewerScale={scale}
                position={position}
                imageDimensions={imageDimensions}
                scaleCalibration={scaleCalibration}
                existingCalib={geoRefCalibration}
                draft={geoRefDraft}
                onDraftChange={setGeoRefDraft}
                onConfirm={handleGeoRefConfirm}
                onReset={geoRefTool.resetPoints}
                onMovePoint={moveTwoPoint}
                onMovePointEnd={endTwoPointMove}
                smartSnapEnabled={smartSnapEnabled}
                smartSnapActive={smartSnapIsActive}
                smartSnapTemporarilyToggled={shiftPressed}
                snapStatus={fullImageSnapStatus}
                onSmartSnapEnabledChange={setSmartSnapEnabled}
                onSkip={() => {
                  setGeoRefCalibration(null)
                  geoRefTool.resetPoints()
                  advanceToStep(8)
                }}
              />
            )}

            <ViewerControls
              scale={scale}
              maxScale={ZOOM_CONFIG.BRIDGE_MAX_SCALE}
              fileName={imageName}
              onZoomIn={handleZoomIn}
              onZoomOut={handleZoomOut}
              onReset={handleReset}
            />
          </div>
        )}

        {currentStep === 8 && (
          <StepExport
            bridgeAxis={bridgeAxis}
            roadAxis={roadAxis}
            scaleCalibration={scaleCalibration}
            querschnittScaleCalibration={querschnittScaleCalibration}
            imageName={imageName}
            georefPoints={georefPoints}
            geoRefCalibration={geoRefCalibration}
            crossSectionResult={crossSectionResult}
            draft={exportDraft}
            onDraftChange={setExportDraft}
          />
        )}
      </main>
    </div>
  )
}

export default BridgeApp
