import { useEffect, useRef, useState } from "react"
import {
  ArrowRight,
  CheckCircle,
  Download,
  Eye,
  EyeOff,
  Hand,
  Info,
  MousePointer2,
  Pencil,
  RotateCcw,
  ScanSearch,
  Sparkles,
  Undo2,
  X,
} from "lucide-react"

import { useCenterlineSnap } from "../../hooks/useCenterlineSnap"
import { useImageCrop } from "../../hooks/useImageCrop"
import type {
  CropRect,
  CrossSectionClosureLine,
  CrossSectionDetectionResponse,
  CrossSectionFeatureCollection,
  CrossSectionPromptPoint,
  CrossSectionRefinementProposal,
} from "../../types/workflow"
import { zoomSnapRadius } from "../../utils/centerlineSnap"
import type { Dimensions } from "../../utils/coordinateUtils"
import { clampCropRect } from "../../utils/cropRect"
import {
  getActiveCrossSectionFeatures,
  getCropLocalRing,
  isActiveCrossSectionFeature,
  removePoints,
  replaceFeaturesWithMergedFeature,
  withCropLocalRing,
} from "../../utils/crossSectionPolygon"
import { computePdfCropScale, type PdfPageSource } from "../../utils/pdfRenderer"
import { DraggableOverlayPoint, type OverlayPointDragEvent } from "../DraggableOverlayPoint"
import { RectangleOverlay } from "../RectangleOverlay"
import { SmartSnappingPanel } from "../SmartSnappingPanel"
import { TransformedElement } from "../TransformedElement"

import {
  detectionNeedsForegroundPoint,
  getCropWorkflowState,
  getDetectClosurePayload,
  getDetectPromptPayload,
  readApiJsonPayload,
  remapClosureLines,
  remapCropLocalPoints,
  scaleDetectionResponse,
  scaleRing,
} from "./cropWorkflow"
import { CrossSectionPolygonEditor } from "./CrossSectionPolygonEditor"
import {
  type GeometryChoice,
  getGeometryCandidate,
  getRecommendedGeometryChoice,
  getRetainedGeometryChoice,
} from "./geometryChoice"

export type CropInteractionMode = "draw" | "pan" | "prompt" | "closure" | "region-select"

function CrossSectionPreview({
  cropUrl,
  rect,
  result,
}: {
  cropUrl: string
  rect: CropRect
  result: CrossSectionFeatureCollection
}) {
  return (
    <div className="rounded-lg overflow-hidden border border-green-300 bg-black">
      <div className="relative" style={{ aspectRatio: `${rect.width} / ${rect.height}` }}>
        <img
          src={cropUrl}
          alt="Ausgewählter Querschnitt"
          className="absolute inset-0 h-full w-full"
        />
        <svg
          aria-label="Von CrossSectAI erkannte Querschnitte"
          className="absolute inset-0 h-full w-full"
          viewBox={`0 0 ${rect.width} ${rect.height}`}
        >
          {result.features.map((feature, index) => {
            const color =
              typeof feature.properties.color === "string" ? feature.properties.color : "#22c55e"
            const points = getCropLocalRing(feature)
              .map(([x, y]) => `${x},${y}`)
              .join(" ")
            return (
              <polygon
                key={feature.properties.id ?? index}
                points={points}
                fill={color}
                fillOpacity="0.25"
                stroke={color}
                strokeWidth="3"
              />
            )
          })}
        </svg>
      </div>
    </div>
  )
}

function CrossSectionOverlay({
  rect,
  result,
  viewerScale,
  position,
  imageDimensions,
  onSelectFeature,
  selectedFeatureIndexes = new Set<number>(),
  selectionMode = false,
  interactive = true,
}: {
  rect: CropRect
  result: CrossSectionFeatureCollection
  viewerScale: number
  position: { x: number; y: number }
  imageDimensions: Dimensions
  onSelectFeature: (index: number) => void
  selectedFeatureIndexes?: Set<number>
  selectionMode?: boolean
  interactive?: boolean
}) {
  const [hoveredFeatureIndex, setHoveredFeatureIndex] = useState<number | null>(null)

  return (
    <TransformedElement
      scale={viewerScale}
      position={position}
      dimensions={imageDimensions}
      style={{ pointerEvents: interactive ? "auto" : "none" }}
    >
      <svg
        width={imageDimensions.width}
        height={imageDimensions.height}
        className="absolute inset-0"
        style={{ overflow: "visible" }}
      >
        {result.features.map((feature, index) => {
          const color =
            typeof feature.properties.color === "string" ? feature.properties.color : "#22c55e"
          const points = getCropLocalRing(feature)
            .map(([x, y]) => `${rect.x + x},${rect.y + y}`)
            .join(" ")
          return (
            <g key={feature.properties.id ?? index}>
              <polygon
                points={points}
                fill={color}
                fillOpacity={
                  selectedFeatureIndexes.has(index) ? 0.55
                  : hoveredFeatureIndex === index ?
                    0.5
                  : 0.25
                }
                stroke={selectedFeatureIndexes.has(index) ? "#0f766e" : color}
                strokeWidth={(hoveredFeatureIndex === index ? 5 : 3) / viewerScale}
                className={interactive ? "cursor-pointer transition-all" : ""}
                onPointerEnter={() => interactive && setHoveredFeatureIndex(index)}
                onPointerLeave={() => interactive && setHoveredFeatureIndex(null)}
                onPointerDown={(event) => {
                  if (!interactive || event.button !== 0) return
                  event.preventDefault()
                  event.stopPropagation()
                  onSelectFeature(index)
                }}
              />
              {selectionMode && (
                <text
                  x={rect.x + getCropLocalRing(feature)[0][0] + 8 / viewerScale}
                  y={rect.y + getCropLocalRing(feature)[0][1] - 8 / viewerScale}
                  fill="#111827"
                  fontSize={14 / viewerScale}
                  fontWeight="bold"
                  pointerEvents="none"
                >
                  {index + 1}
                </text>
              )}
            </g>
          )
        })}
      </svg>
    </TransformedElement>
  )
}

function CrossSectionPromptOverlay({
  rect,
  points,
  viewerScale,
  position,
  imageDimensions,
  onAddPoint,
  onUpdatePoint,
  promptLabel,
}: {
  rect: CropRect
  points: CrossSectionPromptPoint[]
  viewerScale: number
  position: { x: number; y: number }
  imageDimensions: Dimensions
  onAddPoint: (point: CrossSectionPromptPoint) => void
  onUpdatePoint: (index: number, point: { x: number; y: number }) => void
  promptLabel: 0 | 1
}) {
  return (
    <TransformedElement
      scale={viewerScale}
      position={position}
      dimensions={imageDimensions}
      style={{ pointerEvents: "auto" }}
    >
      <svg
        width={imageDimensions.width}
        height={imageDimensions.height}
        className="absolute inset-0"
      >
        <rect
          x={rect.x}
          y={rect.y}
          width={rect.width}
          height={rect.height}
          fill="transparent"
          className="cursor-crosshair"
          onPointerDown={(event) => {
            if (event.button !== 0) return
            event.preventDefault()
            event.stopPropagation()
            const bounds = event.currentTarget.getBoundingClientRect()
            const x = Math.max(
              0,
              Math.min(rect.width, ((event.clientX - bounds.left) / bounds.width) * rect.width)
            )
            const y = Math.max(
              0,
              Math.min(rect.height, ((event.clientY - bounds.top) / bounds.height) * rect.height)
            )
            onAddPoint({ x, y, label: promptLabel })
          }}
        />
        {points.map((point, index) => {
          const color = point.label ? "#16a34a" : "#dc2626"
          return (
            <DraggableOverlayPoint
              key={`${point.label}-${index}`}
              x={rect.x + point.x}
              y={rect.y + point.y}
              viewerScale={viewerScale}
              color={color}
              variant={point.label ? "circle" : "diamond"}
              badge={`${index + 1}`}
              radius={point.label ? 8 : 7}
              onDrag={(event) => {
                onUpdatePoint(index, {
                  x: event.point.x - rect.x,
                  y: event.point.y - rect.y,
                })
              }}
            />
          )
        })}
      </svg>
    </TransformedElement>
  )
}

function CrossSectionClosureOverlay({
  rect,
  closureLines,
  closureStart,
  previewPoint,
  viewerScale,
  position,
  imageDimensions,
  interactive,
  onClick,
  onPreviewPoint,
  editingEndpoint,
  onSelectEndpoint,
  onMoveEndpoint,
  onMoveStart,
}: {
  rect: CropRect
  closureLines: CrossSectionClosureLine[]
  closureStart: { x: number; y: number } | null
  previewPoint: { x: number; y: number } | null
  viewerScale: number
  position: { x: number; y: number }
  imageDimensions: Dimensions
  interactive: boolean
  onClick: (point: { x: number; y: number }) => void
  onPreviewPoint: (point: { x: number; y: number } | null) => void
  editingEndpoint: { lineIndex: number; endpoint: "start" | "end" } | null
  onSelectEndpoint: (lineIndex: number, endpoint: "start" | "end") => void
  onMoveEndpoint: (
    lineIndex: number,
    endpoint: "start" | "end",
    point: { x: number; y: number },
    modifiers: Pick<OverlayPointDragEvent, "shiftKey" | "ctrlKey">
  ) => void
  onMoveStart: (
    point: { x: number; y: number },
    modifiers: Pick<OverlayPointDragEvent, "shiftKey" | "ctrlKey">
  ) => void
}) {
  return (
    <TransformedElement
      scale={viewerScale}
      position={position}
      dimensions={imageDimensions}
      style={{ pointerEvents: interactive ? "auto" : "none" }}
    >
      <svg
        width={imageDimensions.width}
        height={imageDimensions.height}
        className="absolute inset-0"
      >
        <rect
          x={rect.x}
          y={rect.y}
          width={rect.width}
          height={rect.height}
          fill="transparent"
          className="cursor-crosshair"
          onPointerDown={(event) => {
            if (!interactive || event.button !== 0) return
            event.preventDefault()
            event.stopPropagation()
            const bounds = event.currentTarget.getBoundingClientRect()
            onClick({
              x: Math.max(
                0,
                Math.min(rect.width, ((event.clientX - bounds.left) / bounds.width) * rect.width)
              ),
              y: Math.max(
                0,
                Math.min(rect.height, ((event.clientY - bounds.top) / bounds.height) * rect.height)
              ),
            })
          }}
          onPointerMove={(event) => {
            if (!interactive) return
            const bounds = event.currentTarget.getBoundingClientRect()
            onPreviewPoint({
              x: Math.max(
                0,
                Math.min(rect.width, ((event.clientX - bounds.left) / bounds.width) * rect.width)
              ),
              y: Math.max(
                0,
                Math.min(rect.height, ((event.clientY - bounds.top) / bounds.height) * rect.height)
              ),
            })
          }}
          onPointerLeave={() => onPreviewPoint(null)}
        />
        {closureLines.map((closureLine, index) => (
          <g key={index}>
            <line
              x1={rect.x + closureLine.start.x}
              y1={rect.y + closureLine.start.y}
              x2={rect.x + closureLine.end.x}
              y2={rect.y + closureLine.end.y}
              stroke="#f97316"
              strokeWidth={4 / viewerScale}
              strokeDasharray={`${8 / viewerScale} ${5 / viewerScale}`}
            />
            <text
              x={rect.x + closureLine.start.x}
              y={rect.y + closureLine.start.y - 8 / viewerScale}
              fill="#9a3412"
              fontSize={12 / viewerScale}
              fontWeight="bold"
            >
              {index + 1}
            </text>
            {(["start", "end"] as const).map((endpoint) => {
              const point = closureLine[endpoint]
              const selected =
                editingEndpoint?.lineIndex === index && editingEndpoint.endpoint === endpoint
              return (
                <DraggableOverlayPoint
                  key={endpoint}
                  x={rect.x + point.x}
                  y={rect.y + point.y}
                  viewerScale={viewerScale}
                  color={selected ? "#2563eb" : "#f97316"}
                  selected={selected}
                  radius={7}
                  onDrag={(event) => {
                    onSelectEndpoint(index, endpoint)
                    onMoveEndpoint(
                      index,
                      endpoint,
                      { x: event.point.x - rect.x, y: event.point.y - rect.y },
                      event
                    )
                  }}
                />
              )
            })}
          </g>
        ))}
        {closureStart && (
          <DraggableOverlayPoint
            x={rect.x + closureStart.x}
            y={rect.y + closureStart.y}
            viewerScale={viewerScale}
            color="#f97316"
            radius={6}
            onDrag={(event) => {
              onMoveStart({ x: event.point.x - rect.x, y: event.point.y - rect.y }, event)
            }}
          />
        )}
        {closureStart && previewPoint && (
          <line
            x1={rect.x + closureStart.x}
            y1={rect.y + closureStart.y}
            x2={rect.x + previewPoint.x}
            y2={rect.y + previewPoint.y}
            stroke="#fb923c"
            strokeWidth={3 / viewerScale}
            strokeDasharray={`${6 / viewerScale} ${4 / viewerScale}`}
            pointerEvents="none"
          />
        )}
      </svg>
    </TransformedElement>
  )
}

interface StepCropProps {
  stepNumber: number
  label: string
  liveRect: CropRect | null
  confirmedRect: CropRect | null
  isDrawing: boolean
  viewerScale: number
  position: { x: number; y: number }
  imageDimensions: Dimensions
  imageUrl: string
  imageName: string
  pdfSource?: PdfPageSource | null
  color: string
  interactionMode: CropInteractionMode
  onInteractionModeChange: (mode: CropInteractionMode) => void
  crossSectionResult: CrossSectionFeatureCollection | null
  modelCrossSectionResult: CrossSectionFeatureCollection | null
  onDetected: (result: CrossSectionFeatureCollection) => void
  onModelDetected: (result: CrossSectionFeatureCollection) => void
  onReset: () => void
  onNext: () => void
  onUpdateRect?: (rect: CropRect) => void
}

export function StepCrop({
  stepNumber,
  label,
  liveRect,
  confirmedRect,
  isDrawing,
  viewerScale,
  position,
  imageDimensions,
  imageUrl,
  imageName,
  pdfSource = null,
  color,
  interactionMode,
  onInteractionModeChange,
  crossSectionResult,
  modelCrossSectionResult,
  onDetected,
  onModelDetected,
  onReset,
  onNext,
  onUpdateRect,
}: StepCropProps) {
  const { cropAndDownload, cropToBlob, cropToBlobWithScale, cropWithDetectionToBlob } =
    useImageCrop()
  const [exported, setExported] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [proposingBox, setProposingBox] = useState(false)
  const [detectionStage, setDetectionStage] = useState<string | null>(null)
  const [detectionStartedAt, setDetectionStartedAt] = useState<number | null>(null)
  const [detectionElapsedSeconds, setDetectionElapsedSeconds] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [setupError, setSetupError] = useState<string | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [promptPoints, setPromptPoints] = useState<CrossSectionPromptPoint[]>([])
  const [promptLabel, setPromptLabel] = useState<0 | 1>(1)
  const [detectionApproach, setDetectionApproach] = useState<"line" | "sam">("line")
  const [closureLines, setClosureLines] = useState<CrossSectionClosureLine[]>([])
  const [closureStart, setClosureStart] = useState<{ x: number; y: number } | null>(null)
  const [closureEditingEndpoint, setClosureEditingEndpoint] = useState<{
    lineIndex: number
    endpoint: "start" | "end"
  } | null>(null)
  const [closurePreviewPoint, setClosurePreviewPoint] = useState<{ x: number; y: number } | null>(
    null
  )
  const [isRefining, setIsRefining] = useState(false)
  const [detectedResult, setDetectedResult] = useState<CrossSectionFeatureCollection | null>(
    crossSectionResult
  )
  const [modelResult, setModelResult] = useState<CrossSectionFeatureCollection | null>(
    modelCrossSectionResult
  )
  const [detectionSummary, setDetectionSummary] =
    useState<CrossSectionDetectionResponse["detection_summary"]>()
  const [contourResult, setContourResult] = useState<CrossSectionFeatureCollection | null>(null)
  const [templateAlignedResult, setTemplateAlignedResult] =
    useState<CrossSectionFeatureCollection | null>(null)
  const [rawDetectionResult, setRawDetectionResult] =
    useState<CrossSectionFeatureCollection | null>(null)
  const [showRawDetection, setShowRawDetection] = useState(false)
  const [mergingRegions, setMergingRegions] = useState(false)
  const [proposingComposite, setProposingComposite] = useState(false)
  const [touchingMergeIndexes, setTouchingMergeIndexes] = useState<Set<number>>(new Set())
  const [isRegionSelecting, setIsRegionSelecting] = useState(false)
  const [refinementProposal, setRefinementProposal] =
    useState<CrossSectionRefinementProposal | null>(null)
  const [proposalModelResult, setProposalModelResult] =
    useState<CrossSectionDetectionResponse | null>(null)
  const [refinementOperation, setRefinementOperation] =
    useState<CrossSectionRefinementProposal["operation"]>("extend")
  const [replacePromptPoints, setReplacePromptPoints] = useState<CrossSectionPromptPoint[]>([])
  const [compositePreview, setCompositePreview] = useState<{
    ring: [number, number][]
    selectedIndexes: number[]
  } | null>(null)
  const [geometryChoice, setGeometryChoice] = useState<GeometryChoice>("template")
  const [editingFeatureIndex, setEditingFeatureIndex] = useState<number | null>(null)
  const [selectedVertexIndex, setSelectedVertexIndex] = useState<number | null>(null)
  const [selectedVertexIndexes, setSelectedVertexIndexes] = useState<Set<number>>(new Set())
  const pendingResultRef = useRef<CrossSectionFeatureCollection | null | undefined>(undefined)
  const detectRef = useRef<() => void>(() => undefined)
  const previousConfirmedRectRef = useRef<CropRect | null>(confirmedRect)
  const pointsRectRef = useRef<CropRect | null>(confirmedRect)
  const applyingRectUpdateRef = useRef(false)
  const wasRefiningRef = useRef(false)
  const [snapEnabled, setSnapEnabled] = useState(true)
  const [orthogonalSnapEnabled, setOrthogonalSnapEnabled] = useState(false)
  const [polygonSnapEnabled, setPolygonSnapEnabled] = useState(false)
  const [polygonOrthogonalSnapEnabled, setPolygonOrthogonalSnapEnabled] = useState(true)
  const [shiftPressed, setShiftPressed] = useState(false)
  const [ctrlPressed, setCtrlPressed] = useState(false)
  const {
    snapPoint,
    scale: snapResolutionScale,
    status: snapStatus,
  } = useCenterlineSnap(imageUrl, confirmedRect, pdfSource)
  // Kept during the staged migration so the former controls cannot compete with
  // the state-driven workflow above.
  const showLegacyPanel = false
  const workflowState = getCropWorkflowState({
    hasCrop: confirmedRect !== null,
    hasResult: detectedResult !== null,
    isDetecting: exporting,
    isRefining,
  })
  const rawDetectionVertexCount =
    rawDetectionResult?.features.reduce(
      (vertexCount, feature) => vertexCount + getCropLocalRing(feature).length,
      0
    ) ?? 0
  const isMultiRegionDetection =
    detectedResult?.features.some(
      (feature) => feature.properties.detection_mode === "multi-region"
    ) ?? false
  const hasStrictIfcModel =
    modelResult?.features.some((feature) => feature.properties.candidate === "template") ?? false
  const recommendedChoice = modelResult ? getRecommendedGeometryChoice(modelResult) : "contour"
  const activeDetectedResult = detectedResult ? getActiveCrossSectionFeatures(detectedResult) : null
  const activeFeatureIndexes =
    detectedResult ?
      detectedResult.features.flatMap((feature, index) =>
        isActiveCrossSectionFeature(feature) ? [index] : []
      )
    : []
  const compositePreviewResult =
    compositePreview && detectedResult ?
      {
        type: "FeatureCollection" as const,
        features: [
          withCropLocalRing(
            {
              ...detectedResult.features[compositePreview.selectedIndexes[0]],
              properties: {
                ...detectedResult.features[compositePreview.selectedIndexes[0]].properties,
                color: "#7c3aed",
              },
            },
            compositePreview.ring
          ),
        ],
      }
    : null
  const detectionFeedback =
    detectionStage === null ? "Erkennung läuft…" : `${detectionStage} · ${detectionElapsedSeconds}s`

  // A new crop starts point placement for line detection. Dragging the box does not.
  useEffect(() => {
    const previousRect = previousConfirmedRectRef.current
    previousConfirmedRectRef.current = confirmedRect
    const appliedByHandle = applyingRectUpdateRef.current
    applyingRectUpdateRef.current = false
    if (appliedByHandle) return
    pointsRectRef.current = confirmedRect
    if (confirmedRect && !isDrawing && confirmedRect !== previousRect) {
      setPromptPoints([])
      setClosureLines([])
      setClosureStart(null)
      setReplacePromptPoints([])
      setRefinementProposal(null)
      if (detectionApproach === "line") {
        setIsRefining(true)
        onInteractionModeChange("prompt")
      } else {
        setIsRefining(false)
        onInteractionModeChange("pan")
      }
    }
  }, [confirmedRect, detectionApproach, isDrawing, onInteractionModeChange])

  useEffect(() => {
    if (pendingResultRef.current !== undefined) {
      if (crossSectionResult === pendingResultRef.current) {
        pendingResultRef.current = undefined
      }
      return
    }
    if (crossSectionResult === detectedResult) return
    setDetectedResult(crossSectionResult)
    setContourResult(null)
    setTemplateAlignedResult(null)
    setRawDetectionResult(null)
    setShowRawDetection(false)
    setGeometryChoice("template")
    setTouchingMergeIndexes(new Set())
    setCompositePreview(null)
    if (!crossSectionResult) {
      setEditingFeatureIndex(null)
      setSelectedVertexIndex(null)
    }
  }, [crossSectionResult, detectedResult])

  useEffect(() => {
    setModelResult(modelCrossSectionResult)
  }, [modelCrossSectionResult])

  useEffect(() => {
    if (!exporting || detectionStartedAt === null) return
    const updateElapsedTime = () => {
      setDetectionElapsedSeconds(Math.floor((Date.now() - detectionStartedAt) / 1000))
    }
    updateElapsedTime()
    const intervalId = window.setInterval(updateElapsedTime, 500)
    return () => window.clearInterval(intervalId)
  }, [detectionStartedAt, exporting])

  useEffect(() => {
    void fetch("/api/cross-section/status")
      .then((response) => response.json())
      .then((status: { ready?: boolean; detail?: string }) => {
        setSetupError(
          status.ready ? null : (status.detail ?? "CrossSectAI ist nicht eingerichtet.")
        )
      })
      .catch(() => setSetupError("CrossSectAI-Status konnte nicht geprüft werden."))
  }, [])

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    }
  }, [previewUrl])

  useEffect(() => {
    if (!confirmedRect) {
      setPreviewUrl(null)
      setPromptPoints([])
      setClosureLines([])
      setClosureStart(null)
      setRefinementProposal(null)
      return
    }
    let cancelled = false
    void cropToBlob(imageUrl, confirmedRect, pdfSource).then((crop) => {
      if (!cancelled) setPreviewUrl(URL.createObjectURL(crop))
    })
    return () => {
      cancelled = true
    }
  }, [confirmedRect, cropToBlob, imageUrl, pdfSource])

  useEffect(() => {
    if (
      isRefining &&
      !wasRefiningRef.current &&
      detectedResult &&
      refinementOperation !== "replace"
    ) {
      setReplacePromptPoints(promptPoints)
      setPromptPoints([])
    }
    wasRefiningRef.current = isRefining
  }, [detectedResult, isRefining, promptPoints, refinementOperation])

  const selectRefinementOperation = (operation: CrossSectionRefinementProposal["operation"]) => {
    if (operation === refinementOperation) return
    if (operation === "replace") {
      setPromptPoints(replacePromptPoints)
    } else if (refinementOperation === "replace") {
      setReplacePromptPoints(promptPoints)
      setPromptPoints([])
    }
    setRefinementOperation(operation)
  }

  const baseName = imageName.replace(/\.[^.]+$/, "")
  const suffix = "querschnitt"
  const downloadName = `${baseName}_${suffix}.png`

  const commitDetectedResult = (result: CrossSectionFeatureCollection) => {
    const activeResult = getActiveCrossSectionFeatures(result)
    pendingResultRef.current = activeResult
    setDetectedResult(result)
    onDetected(activeResult)
  }

  const updateRegionDisposition = (featureIndex: number, disposition: "keep" | "ignore") => {
    if (!detectedResult) return
    const updatedResult = {
      ...detectedResult,
      features: detectedResult.features.map((feature, index) =>
        index === featureIndex ?
          {
            ...feature,
            properties: {
              ...feature.properties,
              region_disposition: disposition,
            },
          }
        : feature
      ),
    }
    commitDetectedResult(updatedResult)
    setCompositePreview(null)
    setTouchingMergeIndexes((selected) => {
      const next = new Set(selected)
      if (disposition === "ignore") next.delete(featureIndex)
      return next
    })
    setEditingFeatureIndex(null)
    setSelectedVertexIndex(null)
  }

  const handleDetect = async () => {
    if (!confirmedRect) return
    if (
      detectionNeedsForegroundPoint(detectionApproach) &&
      !promptPoints.some((point) => point.label === 1)
    ) {
      setError("Setzen Sie mindestens einen Vordergrundpunkt, bevor Sie erkennen.")
      setIsRefining(true)
      onInteractionModeChange("prompt")
      return
    }
    setExporting(true)
    setDetectionStage("Ausschnitt wird vorbereitet")
    setDetectionStartedAt(Date.now())
    setDetectionElapsedSeconds(0)
    setError(null)
    try {
      const { blob: crop, scale: cropScale } = await cropToBlobWithScale(
        imageUrl,
        confirmedRect,
        pdfSource
      )
      setDetectionStage(
        detectionApproach === "sam" ?
          "SAM segmentiert den Ausschnitt"
        : "Region Growing wächst vom Vordergrundpunkt"
      )
      const formData = new FormData()
      formData.append("file", crop, downloadName)
      if (promptPoints.length > 0) {
        formData.append("prompt_points", getDetectPromptPayload(promptPoints, cropScale))
      }
      formData.append("approach", detectionApproach)
      const closurePayload = getDetectClosurePayload(closureLines, cropScale)
      if (closurePayload) formData.append("closure_lines", closurePayload)
      const response = await fetch("/api/cross-section/detect", {
        method: "POST",
        body: formData,
      })
      const payload = await readApiJsonPayload<CrossSectionDetectionResponse>(
        response,
        "Querschnittserkennung fehlgeschlagen."
      )
      if (!("features" in payload) || payload.features.length === 0) {
        throw new Error("Kein Querschnitt erkannt.")
      }
      const detected = scaleDetectionResponse(
        payload as CrossSectionDetectionResponse,
        1 / cropScale,
        cropScale
      )
      const extractionMethod = detected.detection_summary?.extraction_method
      const samResult = extractionMethod === "sam" || extractionMethod === "sam-fallback"
      const retainedChoice =
        modelResult && !samResult ?
          getRetainedGeometryChoice(detected, geometryChoice)
        : getRecommendedGeometryChoice(detected)
      const selectedResult = getGeometryCandidate(detected, retainedChoice)
      if (selectedResult) {
        if (detectedResult) {
          setRefinementProposal({ result: selectedResult, operation: refinementOperation })
          setProposalModelResult(detected)
        } else {
          setModelResult(detected)
          setDetectionSummary(detected.detection_summary)
          commitDetectedResult(selectedResult)
          onModelDetected(detected)
        }
      }
      setContourResult(detected.alternatives?.contour ?? null)
      setTemplateAlignedResult(detected.alternatives?.["template-aligned"] ?? null)
      setRawDetectionResult(detected.alternatives?.raw ?? null)
      setShowRawDetection(false)
      setGeometryChoice(retainedChoice)
      setCompositePreview(null)
      setTouchingMergeIndexes(new Set())
      setExported(false)
      setIsRefining(false)
      onInteractionModeChange("pan")
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setExporting(false)
      setDetectionStage(null)
      setDetectionStartedAt(null)
    }
  }
  detectRef.current = () => {
    void handleDetect()
  }

  useEffect(() => {
    if (
      !isRefining ||
      exporting ||
      (detectionNeedsForegroundPoint(detectionApproach) &&
        !promptPoints.some((point) => point.label === 1))
    ) {
      return
    }
    const handleEnter = (event: KeyboardEvent) => {
      if (
        event.key !== "Enter" ||
        event.isComposing ||
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        event.target instanceof HTMLSelectElement
      ) {
        return
      }
      event.preventDefault()
      detectRef.current()
    }
    window.addEventListener("keydown", handleEnter)
    return () => window.removeEventListener("keydown", handleEnter)
  }, [detectionApproach, exporting, isRefining, promptPoints])

  const handleDownload = async () => {
    if (!confirmedRect) return
    setError(null)
    try {
      await cropAndDownload(imageUrl, confirmedRect, downloadName, pdfSource)
    } catch (err) {
      setError(String(err))
    }
  }

  const handleDownloadWithDetection = async () => {
    if (!confirmedRect || !detectedResult) return
    setError(null)
    try {
      const png = await cropWithDetectionToBlob(imageUrl, confirmedRect, detectedResult, pdfSource)
      const url = URL.createObjectURL(png)
      const anchor = document.createElement("a")
      anchor.href = url
      anchor.download = `${baseName}_${suffix}_mit-erkennung.png`
      document.body.appendChild(anchor)
      anchor.click()
      document.body.removeChild(anchor)
      URL.revokeObjectURL(url)
    } catch (err) {
      setError(String(err))
    }
  }

  const updateEditedFeature = (
    featureIndex: number,
    feature: CrossSectionFeatureCollection["features"][number]
  ) => {
    if (!detectedResult) return
    const updatedResult = {
      ...detectedResult,
      features: detectedResult.features.map((current, index) =>
        index === featureIndex ? feature : current
      ),
    }
    commitDetectedResult(updatedResult)
  }

  const selectGeometryChoice = (choice: GeometryChoice) => {
    if (!modelResult) return
    const nextResult = getGeometryCandidate(
      {
        ...modelResult,
        alternatives: {
          ...(contourResult ? { contour: contourResult } : {}),
          ...(templateAlignedResult ? { "template-aligned": templateAlignedResult } : {}),
          ...(rawDetectionResult ? { raw: rawDetectionResult } : {}),
        },
      },
      choice
    )
    if (!nextResult) return
    setGeometryChoice(choice)
    commitDetectedResult(nextResult)
    setShowRawDetection(false)
    setTouchingMergeIndexes(new Set())
    setCompositePreview(null)
    setEditingFeatureIndex(null)
    setSelectedVertexIndex(null)
  }

  const applyRefinementProposal = async (
    operation: CrossSectionRefinementProposal["operation"]
  ) => {
    if (!detectedResult || !refinementProposal) return
    if (operation === "replace") {
      commitDetectedResult(refinementProposal.result)
      setModelResult(proposalModelResult ?? refinementProposal.result)
      onModelDetected(proposalModelResult ?? refinementProposal.result)
      setRefinementProposal(null)
      setProposalModelResult(null)
      return
    }
    const baseline = detectedResult.features[0]
    const proposal = refinementProposal.result.features[0]
    if (!baseline || !proposal) {
      setError("Für die Verfeinerung wird jeweils ein Polygon benötigt.")
      return
    }
    setError(null)
    try {
      const refineScale =
        pdfSource && confirmedRect ? computePdfCropScale(confirmedRect, pdfSource.baseScale) : 1
      const response = await fetch("/api/cross-section/refine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseline: scaleRing(getCropLocalRing(baseline), refineScale),
          proposal: scaleRing(getCropLocalRing(proposal), refineScale),
          operation,
        }),
      })
      const payload = await readApiJsonPayload<{ rings?: [number, number][][] }>(
        response,
        "Die Verfeinerung konnte nicht angewendet werden."
      )
      if (!payload.rings?.length) {
        throw new Error("Die Verfeinerung konnte nicht angewendet werden.")
      }
      const refinedResult = {
        ...detectedResult,
        features: [
          ...payload.rings.map((ring, index) =>
            withCropLocalRing(
              {
                ...baseline,
                properties: {
                  ...baseline.properties,
                  id: `${baseline.properties.id ?? "refined"}-${index + 1}`,
                  name: operation === "extend" ? "Erweiterte Kontur" : "Beschnittene Kontur",
                },
              },
              scaleRing(ring, 1 / refineScale)
            )
          ),
          ...detectedResult.features.slice(1),
          ...(operation === "extend" ? refinementProposal.result.features.slice(1) : []),
        ],
      }
      commitDetectedResult(refinedResult)
      setModelResult(refinedResult)
      onModelDetected(refinedResult)
      setRefinementProposal(null)
      setProposalModelResult(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleMergeRegions = async () => {
    if (detectedResult === null) return
    const selectedIndexes = [...touchingMergeIndexes].filter((index) =>
      isActiveCrossSectionFeature(detectedResult.features[index])
    )
    if (selectedIndexes.length < 2) {
      setError("Wählen Sie mindestens zwei behaltene Bereiche für die Touching Union aus.")
      return
    }
    setMergingRegions(true)
    setError(null)
    try {
      const response = await fetch("/api/cross-section/merge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rings: selectedIndexes.map((index) => getCropLocalRing(detectedResult.features[index])),
        }),
      })
      const payload = await readApiJsonPayload<{ ring?: [number, number][] }>(
        response,
        "Die ausgewählten Bereiche konnten nicht als Touching Union zusammengeführt werden."
      )
      if (payload.ring === undefined) {
        throw new Error(
          "Die ausgewählten Bereiche konnten nicht als Touching Union zusammengeführt werden."
        )
      }
      const sourceFeature = detectedResult.features[selectedIndexes[0]]
      const mergedFeature = withCropLocalRing(
        {
          ...sourceFeature,
          properties: {
            ...sourceFeature.properties,
            name: "Touching Union",
            candidate: "contour",
            region_merge: "touching-union",
          },
        },
        payload.ring
      )
      const mergedResult = replaceFeaturesWithMergedFeature(
        detectedResult,
        selectedIndexes,
        mergedFeature
      )
      commitDetectedResult(mergedResult)
      setGeometryChoice("contour")
      setTouchingMergeIndexes(new Set())
      setIsRegionSelecting(false)
      setEditingFeatureIndex(null)
      setSelectedVertexIndex(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setMergingRegions(false)
    }
  }

  const handleProposeComposite = async () => {
    if (!detectedResult || !confirmedRect) return
    const selectedIndexes = [...touchingMergeIndexes].filter((index) =>
      isActiveCrossSectionFeature(detectedResult.features[index])
    )
    if (selectedIndexes.length < 2) {
      setError("Wählen Sie mindestens zwei behaltene Bereiche für die Smart Kontur aus.")
      return
    }
    setProposingComposite(true)
    setError(null)
    try {
      const { blob: crop, scale: cropScale } = await cropToBlobWithScale(
        imageUrl,
        confirmedRect,
        pdfSource
      )
      const compositeSource =
        rawDetectionResult?.features.length === detectedResult.features.length ?
          rawDetectionResult
        : detectedResult
      const formData = new FormData()
      formData.append("file", crop, downloadName)
      formData.append(
        "rings",
        JSON.stringify(
          selectedIndexes.map((index) =>
            scaleRing(getCropLocalRing(compositeSource.features[index]), cropScale)
          )
        )
      )
      const response = await fetch("/api/cross-section/composite", {
        method: "POST",
        body: formData,
      })
      const payload = await readApiJsonPayload<{ ring?: [number, number][] }>(
        response,
        "Für die ausgewählten Bereiche konnte keine gemeinsame Smart Kontur erstellt werden."
      )
      if (!payload.ring) {
        throw new Error(
          "Für die ausgewählten Bereiche konnte keine gemeinsame Smart Kontur erstellt werden."
        )
      }
      setCompositePreview({ ring: scaleRing(payload.ring, 1 / cropScale), selectedIndexes })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setProposingComposite(false)
    }
  }

  const applyCompositePreview = () => {
    if (!detectedResult || !compositePreview) return
    const sourceFeature = detectedResult.features[compositePreview.selectedIndexes[0]]
    const compositeFeature = withCropLocalRing(
      {
        ...sourceFeature,
        properties: {
          ...sourceFeature.properties,
          name: "Smart Kontur · kombinierte Bereiche",
          candidate: "contour",
          region_merge: "smart-envelope",
          detection_mode:
            detectedResult.features.length === compositePreview.selectedIndexes.length ?
              "single-region"
            : "multi-region",
          fit_diagnostics: {
            ...sourceFeature.properties.fit_diagnostics,
            source: "scan-validated composite of selected regions",
          },
        },
      },
      compositePreview.ring
    )
    const result = replaceFeaturesWithMergedFeature(
      detectedResult,
      compositePreview.selectedIndexes,
      compositeFeature
    )
    commitDetectedResult(result)
    setModelResult(null)
    setDetectionSummary(undefined)
    setContourResult(null)
    setTemplateAlignedResult(null)
    setRawDetectionResult(null)
    setGeometryChoice("contour")
    setTouchingMergeIndexes(new Set())
    setIsRegionSelecting(false)
    setCompositePreview(null)
    setEditingFeatureIndex(null)
    setSelectedVertexIndex(null)
  }

  const handleDeleteVertex = () => {
    if (editingFeatureIndex === null || !detectedResult) return
    const feature = detectedResult.features[editingFeatureIndex]
    const points = getCropLocalRing(feature)
    const indexes =
      selectedVertexIndexes.size ? selectedVertexIndexes
      : selectedVertexIndex === null ? new Set<number>()
      : new Set([selectedVertexIndex])
    if (!indexes.size) return
    if (points.length - indexes.size < 3) {
      setError(
        "Ein Polygon benötigt mindestens drei Punkte; diese Auswahl kann nicht gelöscht werden."
      )
      return
    }
    updateEditedFeature(
      editingFeatureIndex,
      withCropLocalRing(feature, removePoints(points, indexes))
    )
    setSelectedVertexIndex(null)
    setSelectedVertexIndexes(new Set())
  }

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      if (editingFeatureIndex !== null) {
        setEditingFeatureIndex(null)
        setSelectedVertexIndex(null)
        setSelectedVertexIndexes(new Set())
      }
      if (isRegionSelecting) setTouchingMergeIndexes(new Set())
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [editingFeatureIndex, isRegionSelecting])

  useEffect(() => {
    const updateModifierState = (event: KeyboardEvent) => {
      const pressed = event.type === "keydown"
      if (event.key === "Shift") setShiftPressed(pressed)
      if (event.key === "Control") setCtrlPressed(pressed)
    }
    const resetModifierState = () => {
      setShiftPressed(false)
      setCtrlPressed(false)
    }

    window.addEventListener("keydown", updateModifierState)
    window.addEventListener("keyup", updateModifierState)
    window.addEventListener("blur", resetModifierState)
    return () => {
      window.removeEventListener("keydown", updateModifierState)
      window.removeEventListener("keyup", updateModifierState)
      window.removeEventListener("blur", resetModifierState)
    }
  }, [])

  const clearStaleDetection = () => {
    setDetectedResult(null)
    setContourResult(null)
    setTemplateAlignedResult(null)
    setRawDetectionResult(null)
    setShowRawDetection(false)
    setDetectionSummary(undefined)
    setModelResult(null)
    setRefinementProposal(null)
    setProposalModelResult(null)
    setCompositePreview(null)
    setTouchingMergeIndexes(new Set())
    setEditingFeatureIndex(null)
    setSelectedVertexIndex(null)
    setSelectedVertexIndexes(new Set())
    setGeometryChoice("template")
  }

  const handleCropRectChange = (nextRect: CropRect) => {
    const origin = pointsRectRef.current
    if (!origin || !onUpdateRect) return
    const clamped = clampCropRect(nextRect, imageDimensions)
    if (
      clamped.x === origin.x &&
      clamped.y === origin.y &&
      clamped.width === origin.width &&
      clamped.height === origin.height
    ) {
      return
    }
    const hadDetection = detectedResult !== null || modelResult !== null
    pointsRectRef.current = clamped
    applyingRectUpdateRef.current = true
    setPromptPoints((points) => remapCropLocalPoints(points, origin, clamped))
    setClosureLines((lines) => remapClosureLines(lines, origin, clamped))
    setReplacePromptPoints((points) => remapCropLocalPoints(points, origin, clamped))
    setClosureStart((start) => {
      if (!start) return null
      const [shifted] = remapCropLocalPoints([start], origin, clamped)
      return shifted ?? null
    })
    if (hadDetection) clearStaleDetection()
    onUpdateRect(clamped)
  }

  const handleProposeBox = async () => {
    if (!confirmedRect || !onUpdateRect) return
    setProposingBox(true)
    setError(null)
    try {
      const { blob: crop, scale: cropScale } = await cropToBlobWithScale(
        imageUrl,
        confirmedRect,
        pdfSource
      )
      const formData = new FormData()
      formData.append("file", crop, downloadName)
      const response = await fetch("/api/cross-section/propose-box", {
        method: "POST",
        body: formData,
      })
      const payload = await readApiJsonPayload<{
        x: number
        y: number
        width: number
        height: number
      }>(response, "Kein Querschnitt im Ausschnitt erkannt.")
      if (payload.width === undefined) {
        throw new Error("Kein Querschnitt im Ausschnitt erkannt.")
      }
      handleCropRectChange({
        x: confirmedRect.x + payload.x / cropScale,
        y: confirmedRect.y + payload.y / cropScale,
        width: payload.width / cropScale,
        height: payload.height / cropScale,
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setProposingBox(false)
    }
  }

  const proposeBoxButton = onUpdateRect && (
    <button
      type="button"
      onClick={() => void handleProposeBox()}
      disabled={proposingBox || exporting || setupError !== null}
      className="w-full rounded-lg border border-violet-300 bg-white px-3 py-2 text-sm font-semibold text-violet-800 disabled:opacity-60"
    >
      {proposingBox ? "Querschnitt-Box wird vorgeschlagen…" : "Querschnitt-Box vorschlagen (YOLO)"}
    </button>
  )

  const beginPromptPlacement = () => {
    setClosureStart(null)
    setClosureEditingEndpoint(null)
    setIsRefining(true)
    setError(null)
    onInteractionModeChange("prompt")
  }

  const selectDetectionApproach = (approach: "line" | "sam") => {
    setDetectionApproach(approach)
    if (!confirmedRect) return
    setClosureStart(null)
    setClosureEditingEndpoint(null)
    setError(null)
    if (approach === "line") {
      setIsRefining(true)
      onInteractionModeChange("prompt")
      return
    }
    onInteractionModeChange("pan")
    if (!detectedResult) setIsRefining(false)
  }

  const beginAdjustment = () => {
    setIsRefining(true)
    setError(null)
    onInteractionModeChange(detectionApproach === "line" ? "prompt" : "pan")
  }

  const hasForegroundPoint = promptPoints.some((point) => point.label === 1)

  const detectionApproachChooser = (
    <div className="space-y-1">
      <p className="text-xs font-medium text-gray-700">Erkennungsverfahren</p>
      <div className="grid grid-cols-2 gap-2 rounded-lg bg-gray-100 p-1">
        <button
          type="button"
          onClick={() => selectDetectionApproach("line")}
          aria-pressed={detectionApproach === "line"}
          className={`whitespace-nowrap rounded px-2 py-1.5 text-xs font-medium ${
            detectionApproach === "line" ? "bg-violet-700 text-white" : "text-gray-600"
          }`}
        >
          Region Growing
        </button>
        <button
          type="button"
          onClick={() => selectDetectionApproach("sam")}
          aria-pressed={detectionApproach === "sam"}
          className={`rounded px-2 py-1.5 text-xs font-medium ${
            detectionApproach === "sam" ? "bg-violet-700 text-white" : "text-gray-600"
          }`}
        >
          SAM
        </button>
      </div>
      <p className="text-xs text-gray-500">
        {detectionApproach === "line" ?
          "Wächst vom Vordergrundpunkt durch die freie Fläche bis an die gezeichnete Linie."
        : "Segmentiert die Fläche im orangefarbenen Rechteck. Das Rechteck ist der Prompt."}
      </p>
    </div>
  )

  const detectButton = (
    <button
      onClick={handleDetect}
      disabled={exporting || setupError !== null}
      className="flex w-full items-center justify-center gap-2 rounded-lg bg-violet-700 px-3 py-2 text-sm font-semibold text-white disabled:opacity-60"
    >
      <ScanSearch className="h-4 w-4" />
      {exporting ?
        detectionFeedback
      : detectedResult ?
        `Vorschlag zum ${
          refinementOperation === "replace" ? "Ersetzen"
          : refinementOperation === "extend" ? "Erweitern"
          : "Entfernen"
        } erkennen`
      : "Erkennen"}
    </button>
  )

  const activeModifierLabel =
    shiftPressed && ctrlPressed ? "Shift + Ctrl"
    : shiftPressed ? "Shift"
    : ctrlPressed ? "Ctrl"
    : ""
  const snappingIsActive = snapEnabled || orthogonalSnapEnabled || shiftPressed || ctrlPressed
  const polygonSnappingIsActive = polygonSnapEnabled || polygonOrthogonalSnapEnabled || ctrlPressed
  const snapClosurePoint = (
    point: { x: number; y: number },
    other: { x: number; y: number } | null,
    modifiers: { shiftKey: boolean; ctrlKey: boolean }
  ) => {
    const active =
      snapEnabled ||
      orthogonalSnapEnabled ||
      modifiers.shiftKey ||
      modifiers.ctrlKey ||
      shiftPressed ||
      ctrlPressed
    if (!active) return point
    const references: [number, number][] = other ? [[other.x, other.y]] : []
    const snapped = snapPoint(
      [point.x, point.y],
      references,
      null,
      orthogonalSnapEnabled || modifiers.ctrlKey || ctrlPressed,
      zoomSnapRadius(viewerScale, snapResolutionScale)
    )
    return { x: snapped[0], y: snapped[1] }
  }

  return (
    <>
      {/* Rectangle SVG overlay */}
      <RectangleOverlay
        rect={liveRect}
        isDrawing={isDrawing}
        viewerScale={viewerScale}
        position={position}
        imageDimensions={imageDimensions}
        color={color}
        showCorners={!onUpdateRect}
      />
      {confirmedRect &&
        detectedResult &&
        activeDetectedResult &&
        activeDetectedResult.features.length > 0 && (
          <>
            {editingFeatureIndex !== null && !showRawDetection ?
              <CrossSectionPolygonEditor
                feature={detectedResult.features[editingFeatureIndex]}
                rect={confirmedRect}
                viewerScale={viewerScale}
                position={position}
                imageDimensions={imageDimensions}
                snapEnabled={polygonSnapEnabled}
                orthogonalSnapEnabled={polygonOrthogonalSnapEnabled}
                snapPoint={(point, polygonPoints, excludedIndex, orthogonalFirst) =>
                  snapPoint(
                    point,
                    polygonPoints,
                    excludedIndex,
                    orthogonalFirst,
                    zoomSnapRadius(viewerScale, snapResolutionScale)
                  )
                }
                selectedVertexIndex={selectedVertexIndex}
                selectedVertexIndexes={selectedVertexIndexes}
                onSelectedVertexChange={(index) => {
                  setSelectedVertexIndex(index)
                  setSelectedVertexIndexes(index === null ? new Set() : new Set([index]))
                }}
                onSelectedVerticesChange={(indexes) => {
                  setSelectedVertexIndexes(indexes)
                  setSelectedVertexIndex(indexes.size === 1 ? [...indexes][0] : null)
                }}
                onDeleteSelected={handleDeleteVertex}
                onChange={(feature) => updateEditedFeature(editingFeatureIndex, feature)}
              />
            : <CrossSectionOverlay
                rect={confirmedRect}
                result={
                  showRawDetection && rawDetectionResult ? rawDetectionResult : activeDetectedResult
                }
                viewerScale={viewerScale}
                position={position}
                imageDimensions={imageDimensions}
                onSelectFeature={(index) => {
                  if (showRawDetection) return
                  const featureIndex = activeFeatureIndexes[index]
                  if (isRegionSelecting) {
                    setTouchingMergeIndexes((current) => {
                      const next = new Set(current)
                      if (next.has(featureIndex)) next.delete(featureIndex)
                      else next.add(featureIndex)
                      return next
                    })
                    return
                  }
                  setEditingFeatureIndex(activeFeatureIndexes[index])
                  setSelectedVertexIndex(null)
                }}
                selectedFeatureIndexes={
                  new Set(
                    [...touchingMergeIndexes]
                      .map((featureIndex) => activeFeatureIndexes.indexOf(featureIndex))
                      .filter((index) => index >= 0)
                  )
                }
                selectionMode={isRegionSelecting}
              />
            }
          </>
        )}
      {confirmedRect && compositePreviewResult && (
        <CrossSectionOverlay
          rect={confirmedRect}
          result={compositePreviewResult}
          viewerScale={viewerScale}
          position={position}
          imageDimensions={imageDimensions}
          interactive={false}
          onSelectFeature={() => undefined}
        />
      )}
      {confirmedRect && refinementProposal && (
        <CrossSectionOverlay
          rect={confirmedRect}
          result={{
            ...refinementProposal.result,
            features: refinementProposal.result.features.map((feature) => ({
              ...feature,
              properties: { ...feature.properties, color: "#2563eb" },
            })),
          }}
          viewerScale={viewerScale}
          position={position}
          imageDimensions={imageDimensions}
          interactive={false}
          onSelectFeature={() => undefined}
        />
      )}
      {confirmedRect && isRefining && interactionMode === "prompt" && (
        <CrossSectionPromptOverlay
          rect={confirmedRect}
          points={promptPoints}
          viewerScale={viewerScale}
          position={position}
          imageDimensions={imageDimensions}
          promptLabel={promptLabel}
          onAddPoint={(point) => {
            setPromptPoints((current) => [...current, point])
            setError(null)
          }}
          onUpdatePoint={(index, point) => {
            setPromptPoints((current) =>
              current.map((item, itemIndex) =>
                itemIndex === index ?
                  {
                    ...item,
                    x: Math.max(0, Math.min(confirmedRect.width, point.x)),
                    y: Math.max(0, Math.min(confirmedRect.height, point.y)),
                  }
                : item
              )
            )
          }}
        />
      )}
      {confirmedRect && (interactionMode === "closure" || closureLines.length > 0) && (
        <CrossSectionClosureOverlay
          rect={confirmedRect}
          closureLines={closureLines}
          closureStart={closureStart}
          previewPoint={closurePreviewPoint}
          viewerScale={viewerScale}
          position={position}
          imageDimensions={imageDimensions}
          interactive={interactionMode === "closure"}
          editingEndpoint={closureEditingEndpoint}
          onSelectEndpoint={(lineIndex, endpoint) => {
            setClosureEditingEndpoint({ lineIndex, endpoint })
            setClosureStart(null)
          }}
          onMoveEndpoint={(lineIndex, endpoint, point, modifiers) => {
            const line = closureLines[lineIndex]
            if (!line) return
            const other = endpoint === "start" ? line.end : line.start
            const snapped = snapClosurePoint(point, other, modifiers)
            setClosureLines((current) =>
              current.map((item, index) =>
                index === lineIndex ? { ...item, [endpoint]: snapped } : item
              )
            )
          }}
          onMoveStart={(point, modifiers) => {
            setClosureStart(snapClosurePoint(point, null, modifiers))
          }}
          onClick={(point) => {
            const modifiers = { shiftKey: shiftPressed, ctrlKey: ctrlPressed }
            if (closureEditingEndpoint) {
              const line = closureLines[closureEditingEndpoint.lineIndex]
              const other =
                line ?
                  closureEditingEndpoint.endpoint === "start" ?
                    line.end
                  : line.start
                : null
              const snappedPoint = snapClosurePoint(point, other, modifiers)
              setClosureLines((current) =>
                current.map((lineItem, index) =>
                  index === closureEditingEndpoint.lineIndex ?
                    { ...lineItem, [closureEditingEndpoint.endpoint]: snappedPoint }
                  : lineItem
                )
              )
              setClosureEditingEndpoint(null)
              setClosurePreviewPoint(null)
              return
            }
            const snappedPoint = snapClosurePoint(point, closureStart, modifiers)
            if (closureStart === null) {
              setClosureStart(snappedPoint)
              setClosurePreviewPoint(null)
              return
            }
            setClosureLines((current) => [...current, { start: closureStart, end: snappedPoint }])
            setClosureStart(null)
            setClosurePreviewPoint(null)
          }}
          onPreviewPoint={(point) => {
            if (!point) {
              setClosurePreviewPoint(null)
              return
            }
            const editingLine =
              closureEditingEndpoint ? closureLines[closureEditingEndpoint.lineIndex] : null
            const other =
              editingLine ?
                closureEditingEndpoint?.endpoint === "start" ?
                  editingLine.end
                : editingLine.start
              : closureStart
            const snapped = snapClosurePoint(point, other, {
              shiftKey: shiftPressed,
              ctrlKey: ctrlPressed,
            })
            setClosurePreviewPoint(snapped)
          }}
        />
      )}

      {onUpdateRect && (
        <RectangleOverlay
          rect={liveRect}
          isDrawing={isDrawing}
          viewerScale={viewerScale}
          position={position}
          imageDimensions={imageDimensions}
          color={color}
          handlesOnly
          onRectChange={handleCropRectChange}
        />
      )}

      {/* Control panel — bottom-left, stop all mouse events from bubbling to viewer */}
      <div
        data-viewer-overlay
        className="absolute bottom-4 left-4 top-4 z-10 flex min-h-0 w-80"
        onMouseDown={(e) => e.stopPropagation()}
        onMouseMove={(e) => e.stopPropagation()}
        onMouseUp={(e) => e.stopPropagation()}
      >
        <div
          className="flex min-h-0 w-full flex-col rounded-xl bg-white/95 p-4 shadow-lg backdrop-blur-sm"
          style={{ borderColor: color, borderWidth: 1, borderStyle: "solid" }}
        >
          {/* Header with step number + mode toggle */}
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <div
                className="w-6 h-6 rounded-full text-white flex items-center justify-center text-xs font-bold shrink-0"
                style={{ backgroundColor: color }}
              >
                {stepNumber}
              </div>
              <h3 className="font-semibold text-gray-800">{label}</h3>
            </div>

            {/* Pan / Draw toggle */}
            <div className="hidden flex items-center gap-1 bg-gray-100 rounded-lg p-0.5">
              <button
                onClick={() => onInteractionModeChange("pan")}
                title="Navigieren (Pan)"
                className={[
                  "flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium transition-colors",
                  interactionMode === "pan" ?
                    "bg-white shadow-sm text-gray-800"
                  : "text-gray-400 hover:text-gray-600",
                ].join(" ")}
              >
                <Hand className="w-3.5 h-3.5" />
                Pan
              </button>
              <button
                onClick={() => onInteractionModeChange("draw")}
                title="Ausschnitt zeichnen"
                className={[
                  "flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium transition-colors",
                  interactionMode === "draw" ?
                    "bg-white shadow-sm text-gray-800"
                  : "text-gray-400 hover:text-gray-600",
                ].join(" ")}
              >
                <Pencil className="w-3.5 h-3.5" />
                Zeichnen
              </button>
              {confirmedRect && (
                <button
                  onClick={() => {
                    setIsRefining(true)
                    onInteractionModeChange("prompt")
                  }}
                  title="Segmentierungspunkte setzen"
                  className={[
                    "flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium transition-colors",
                    interactionMode === "prompt" ?
                      "bg-white shadow-sm text-violet-800"
                    : "text-gray-400 hover:text-gray-600",
                  ].join(" ")}
                >
                  <MousePointer2 className="w-3.5 h-3.5" />
                  {detectedResult ? "Verbessern" : "Punkte"}
                </button>
              )}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1">
            {workflowState === "selecting" && (
              <div className="space-y-3">
                <div className="flex items-start gap-2 rounded-lg bg-gray-50 p-3 text-sm text-gray-700">
                  <Info className="mt-0.5 h-4 w-4 shrink-0" style={{ color }} />
                  <span>Ziehen Sie ein Rechteck um den Querschnitt.</span>
                </div>
                <button
                  onClick={() => onInteractionModeChange("draw")}
                  className="w-full rounded-lg px-3 py-2 text-sm font-semibold text-white"
                  style={{ backgroundColor: color }}
                >
                  Querschnitt mit Rechteck markieren
                </button>
                <div className="grid grid-cols-1 gap-2">
                  <button
                    onClick={() => onInteractionModeChange("pan")}
                    className="rounded-lg border border-gray-200 px-3 py-2 text-xs text-gray-600"
                  >
                    Bild verschieben
                  </button>
                </div>
                {isDrawing && <p className="text-xs text-gray-500">Zum Bestätigen loslassen…</p>}
              </div>
            )}
            {(workflowState === "ready" || workflowState === "detecting") && confirmedRect && (
              <div className="space-y-3">
                <div className="rounded-lg p-3 text-sm" style={{ backgroundColor: `${color}15` }}>
                  <p className="font-medium" style={{ color }}>
                    Ausschnitt bereit
                  </p>
                  <p className="font-mono text-xs text-gray-600">
                    {confirmedRect.width} × {confirmedRect.height} px
                  </p>
                </div>
                {error && <p className="rounded bg-red-50 p-2 text-xs text-red-700">{error}</p>}
                {setupError && (
                  <p className="rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800">
                    {setupError}
                  </p>
                )}
                {detectionApproachChooser}
                {detectionApproach === "line" ?
                  <>
                    <button
                      onClick={beginPromptPlacement}
                      disabled={setupError !== null}
                      className="flex w-full items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-semibold text-white disabled:opacity-60"
                      style={{ backgroundColor: color }}
                    >
                      <Pencil className="h-4 w-4" />
                      {hasForegroundPoint ? "Punkte ändern" : "Vordergrundpunkt setzen"}
                    </button>
                    {hasForegroundPoint && detectButton}
                    <button
                      onClick={() => {
                        setClosureStart(null)
                        setClosureEditingEndpoint(null)
                        setIsRefining(true)
                        onInteractionModeChange("closure")
                      }}
                      disabled={setupError !== null}
                      className="w-full text-xs font-semibold text-orange-800 disabled:opacity-60"
                    >
                      Offene Kante schließen
                    </button>
                  </>
                : <>
                    <p className="text-xs text-gray-600">
                      Ziehen Sie die Kanten des Rechtecks, bis es den Querschnitt umfasst.
                    </p>
                    {proposeBoxButton}
                    {detectButton}
                    <button
                      onClick={beginPromptPlacement}
                      disabled={setupError !== null}
                      className="w-full text-xs text-gray-600 disabled:opacity-60"
                    >
                      {hasForegroundPoint ?
                        "Gesetzte Punkte ändern"
                      : "Optional: Fläche mit Punkten eingrenzen"}
                    </button>
                  </>
                }
                {interactionMode === "draw" && (
                  <p className="text-xs text-gray-500">
                    Ziehen Sie ein neues Rechteck. Das bisherige wird ersetzt.
                  </p>
                )}
                <button
                  onClick={() => onInteractionModeChange("draw")}
                  className="w-full text-xs text-gray-600"
                >
                  Rechteck neu zeichnen
                </button>
              </div>
            )}
            {workflowState === "reviewing" && confirmedRect && detectedResult && (
              <>
                {refinementProposal && (
                  <div className="space-y-2 rounded-lg border border-blue-300 bg-blue-50 p-3 text-xs text-blue-950">
                    <p className="font-semibold">Neue Erkennung als Vorschlag</p>
                    <p>
                      Blau zeigt die neue Kontur für „
                      {refinementProposal.operation === "replace" ?
                        "Ersetzen"
                      : refinementProposal.operation === "extend" ?
                        "Erweitern"
                      : "Entfernen"}
                      “. Ihre bearbeitete Kontur bleibt unverändert.
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        onClick={() => void applyRefinementProposal(refinementProposal.operation)}
                        className="rounded border border-blue-500 bg-white px-2 py-1 font-semibold"
                      >
                        Übernehmen
                      </button>
                      <button
                        onClick={() => {
                          setRefinementProposal(null)
                          setProposalModelResult(null)
                        }}
                        className="rounded border border-gray-300 bg-white px-2 py-1 font-semibold"
                      >
                        Verwerfen
                      </button>
                    </div>
                  </div>
                )}
                <div className={refinementProposal ? "hidden" : "space-y-3"}>
                  <div className="flex items-center gap-1.5 text-xs font-medium text-green-700">
                    <CheckCircle className="h-4 w-4" /> {activeDetectedResult?.features.length} von{" "}
                    {detectedResult.features.length} Polygon
                    {detectedResult.features.length === 1 ? "" : "en"} behalten
                  </div>
                  {isMultiRegionDetection && (
                    <details className="rounded-lg border border-violet-200 bg-violet-50 p-3 text-xs text-violet-950">
                      <summary className="cursor-pointer font-semibold">Ergebnis prüfen</summary>
                      <div className="mt-2 space-y-2">
                        <p>Behaltene Bereiche können bearbeitet und exportiert werden.</p>
                        <div className="space-y-1.5">
                          {detectedResult.features.map((feature, index) => {
                            const kept = isActiveCrossSectionFeature(feature)
                            return (
                              <div
                                key={feature.properties.id ?? index}
                                className="flex items-center justify-between gap-2 rounded border border-violet-100 bg-white p-2"
                              >
                                <span>
                                  Bereich {index + 1}
                                  {feature.properties.region_merge === "touching-union" ?
                                    " · Touching Union"
                                  : ""}
                                </span>
                                <button
                                  onClick={() =>
                                    updateRegionDisposition(index, kept ? "ignore" : "keep")
                                  }
                                  aria-pressed={kept}
                                  className={[
                                    "rounded border px-2 py-1 font-semibold",
                                    kept ?
                                      "border-green-300 bg-green-50 text-green-800"
                                    : "border-gray-300 bg-gray-50 text-gray-600",
                                  ].join(" ")}
                                >
                                  {kept ? "Behalten" : "Ignoriert"}
                                </button>
                              </div>
                            )
                          })}
                        </div>
                        {activeDetectedResult?.features.length === 0 && (
                          <p className="rounded border border-amber-300 bg-amber-50 p-2 text-amber-900">
                            Behalten Sie mindestens einen Bereich, um fortzufahren.
                          </p>
                        )}
                      </div>
                    </details>
                  )}
                  {isMultiRegionDetection && (
                    <p className="rounded border border-violet-300 bg-violet-50 p-2 text-xs text-violet-950">
                      Die Erkennung hat Teilbereiche statt einer gemeinsamen Außenkontur gefunden.
                      Prüfen Sie die Bereiche und wählen Sie anschließend „Äußere Hülle
                      vorschlagen“, um die vollständige Querschnittshülle als Vorschau zu prüfen.
                    </p>
                  )}
                  {detectedResult.features.some(
                    (feature) => feature.properties.extraction_method === "sam-fallback"
                  ) && (
                    <p className="rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">
                      Region Growing war nicht eindeutig. SAM wurde als Fallback verwendet.
                    </p>
                  )}
                  {detectionSummary?.recommended_action === "add-closure" && (
                    <p className="rounded border border-orange-300 bg-orange-50 p-2 text-xs text-orange-950">
                      Die Profilkante ist offen oder berührt den Ausschnittrand. Setzen Sie eine
                      Schließlinie und erkennen Sie erneut, oder prüfen Sie Smart Kontur.
                    </p>
                  )}
                  {detectionSummary?.recommended_action === "accept-contour" &&
                    detectionSummary.template_fit === "mismatch" && (
                      <p className="rounded border border-violet-200 bg-violet-50 p-2 text-xs text-violet-950">
                        Das IFC-Template passt nicht gut zur erkannten Zeichnungsform. Smart Kontur
                        wird empfohlen; das parametrische Modell bleibt auswählbar.
                      </p>
                    )}
                  {interactionMode === "closure" && (
                    <div className="space-y-2 rounded border border-orange-300 bg-orange-50 p-2 text-xs text-orange-950">
                      <p>
                        <span className="font-semibold">Schließlinie setzen:</span>{" "}
                        {closureStart ?
                          "Klicken Sie jetzt auf das zweite Ende der Lücke."
                        : "Klicken Sie auf das erste Ende der Lücke."}
                      </p>
                      <SmartSnappingPanel
                        snapEnabled={snapEnabled}
                        orthogonalSnapEnabled={orthogonalSnapEnabled}
                        isActive={snappingIsActive}
                        isTemporarilyToggled={shiftPressed || ctrlPressed}
                        temporaryModifierLabel={activeModifierLabel}
                        snapStatus={snapStatus}
                        onSnapEnabledChange={setSnapEnabled}
                        onOrthogonalSnapEnabledChange={setOrthogonalSnapEnabled}
                      />
                      {closureLines.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {closureLines.map((_, index) => (
                            <button
                              key={index}
                              onClick={() =>
                                setClosureLines((current) =>
                                  current.filter((_, lineIndex) => lineIndex !== index)
                                )
                              }
                              className="rounded border border-orange-300 bg-white px-2 py-1 font-semibold"
                            >
                              Linie {index + 1} entfernen
                            </button>
                          ))}
                          <button
                            onClick={() => setClosureLines((current) => current.slice(0, -1))}
                            className="rounded border border-orange-300 bg-white px-2 py-1 font-semibold"
                          >
                            Letzte rückgängig
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                  {closureLines.length > 0 && interactionMode !== "closure" && (
                    <p className="rounded border border-orange-300 bg-orange-50 p-2 text-xs text-orange-950">
                      {closureLines.length} Schließlinie{closureLines.length === 1 ? "" : "n"}{" "}
                      aktiv. Sie werden nur bei der nächsten Erkennung als temporäre
                      Zeichnungskanten verwendet.
                    </p>
                  )}
                  {previewUrl && activeDetectedResult && (
                    <CrossSectionPreview
                      cropUrl={previewUrl}
                      rect={confirmedRect}
                      result={activeDetectedResult}
                    />
                  )}
                  {(contourResult || templateAlignedResult) && (
                    <div className="space-y-2 rounded-lg border border-gray-200 bg-gray-50 p-3 text-xs text-gray-700">
                      <p className="font-semibold text-gray-800">Empfohlene Geometrie</p>
                      {contourResult && (
                        <button
                          onClick={() => selectGeometryChoice("contour")}
                          className={[
                            "w-full rounded border px-3 py-2 text-left transition-colors",
                            geometryChoice === "contour" ?
                              "border-violet-600 bg-violet-50 text-violet-950"
                            : recommendedChoice === "contour" ?
                              "border-violet-200 bg-gradient-to-br from-violet-50 to-indigo-50 text-violet-950 hover:border-violet-400"
                            : "border-gray-300 bg-white hover:border-violet-300",
                          ].join(" ")}
                        >
                          <span className="flex items-center justify-between gap-2">
                            <span className="flex items-center gap-1.5 font-semibold">
                              <Sparkles className="h-4 w-4 text-violet-600" aria-hidden="true" />
                              Smart Kontur
                            </span>
                            {recommendedChoice === "contour" && (
                              <span className="rounded-full bg-violet-600 px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-white">
                                EMPFOHLEN
                              </span>
                            )}
                          </span>
                          <span className="mt-0.5 block">
                            Zeichnungsgetreu, bereinigt und mit wenigen editierbaren Punkten.
                          </span>
                        </button>
                      )}
                      {!contourResult && templateAlignedResult && (
                        <button
                          onClick={() => selectGeometryChoice("template-aligned")}
                          className={[
                            "w-full rounded border px-3 py-2 text-left",
                            geometryChoice === "template-aligned" ?
                              "border-violet-600 bg-violet-50 text-violet-950"
                            : "border-gray-300 bg-white hover:border-violet-300",
                          ].join(" ")}
                        >
                          <span className="block font-semibold">Smart Alignment · empfohlen</span>
                          <span className="mt-0.5 block">
                            Template an Linienmitten und markante Kanten angepasst.
                          </span>
                        </button>
                      )}
                      {hasStrictIfcModel && (
                        <button
                          onClick={() => selectGeometryChoice("template")}
                          className={[
                            "w-full rounded border px-3 py-2 text-left",
                            geometryChoice === "template" ?
                              "border-green-600 bg-green-50 text-green-900"
                            : "border-gray-300 bg-white hover:border-green-300",
                          ].join(" ")}
                        >
                          <span className="flex items-center justify-between gap-2">
                            <span className="block font-semibold">Strenges IFC-Modell</span>
                            {recommendedChoice === "template" && (
                              <span className="rounded-full bg-green-700 px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-white">
                                EMPFOHLEN
                              </span>
                            )}
                          </span>
                          <span className="mt-0.5 block">
                            Parametrisches Template für einen möglichst eindeutigen IFC-Export.
                          </span>
                        </button>
                      )}
                      {geometryChoice === "contour" && (
                        <p className="rounded border border-violet-200 bg-violet-50 p-2 text-violet-950">
                          {isMultiRegionDetection ?
                            "Smart Kontur bewahrt die getrennten Zeichnungsbereiche und richtet jede Kontur an ihren Linienmitten aus."
                          : "Smart Kontur folgt den Linienmitten der Zeichnung und bereinigt Scanrauschen. Sie enthält keine parametrisierte Bauteilsemantik für IFC."
                          }
                        </p>
                      )}
                      {geometryChoice === "template-aligned" && (
                        <p className="rounded border border-violet-200 bg-violet-50 p-2 text-violet-950">
                          Smart Alignment bewahrt markante Ecken, richtet Kanten an den Linienmitten
                          aus und priorisiert gerade beziehungsweise rechtwinklige Kanten.
                        </p>
                      )}
                      <details className="rounded border border-gray-200 bg-white p-2">
                        <summary className="cursor-pointer font-medium">Ergebnis prüfen</summary>
                        <div className="mt-2 space-y-2">
                          {contourResult && templateAlignedResult && (
                            <button
                              onClick={() => selectGeometryChoice("template-aligned")}
                              className={[
                                "w-full rounded border px-3 py-2 text-left",
                                geometryChoice === "template-aligned" ?
                                  "border-violet-600 bg-violet-50 text-violet-950"
                                : "border-gray-300 bg-white hover:border-violet-300",
                              ].join(" ")}
                            >
                              <span className="block font-semibold">Smart Alignment</span>
                              <span className="mt-0.5 block">
                                Template an Linienmitten und markante Kanten angepasst.
                              </span>
                            </button>
                          )}
                          {rawDetectionResult && (
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded bg-slate-50 px-2 py-1.5">
                              <Eye
                                className="h-3.5 w-3.5 shrink-0 text-slate-500"
                                aria-hidden="true"
                              />
                              <span className="font-medium text-slate-700">Roh-Erkennung</span>
                              <span className="text-slate-500">
                                {rawDetectionVertexCount} Punkte · nur Kontrolle
                              </span>
                              <button
                                onClick={() => {
                                  setShowRawDetection((shown) => !shown)
                                  setEditingFeatureIndex(null)
                                  setSelectedVertexIndex(null)
                                }}
                                aria-pressed={showRawDetection}
                                className="ml-auto flex shrink-0 items-center gap-1 font-semibold text-slate-700 underline decoration-slate-300 underline-offset-2 hover:text-slate-950"
                              >
                                {showRawDetection ?
                                  <>
                                    <EyeOff className="h-3.5 w-3.5" />
                                    Zurück zur Geometrie
                                  </>
                                : "Ansehen"}
                              </button>
                              {showRawDetection && (
                                <p className="w-full rounded border border-amber-200 bg-amber-50 p-2 text-amber-950">
                                  Prüfansicht aktiv: Diese dichte Rohkontur kann nicht bearbeitet
                                  oder exportiert werden.
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      </details>
                    </div>
                  )}
                  {error && <p className="rounded bg-red-50 p-2 text-xs text-red-700">{error}</p>}
                  {refinementProposal && (
                    <div className="space-y-2 rounded-lg border border-blue-300 bg-blue-50 p-3 text-xs text-blue-950">
                      <p className="font-semibold">Neue Erkennung als Vorschlag</p>
                      <p>
                        Blau zeigt die neue Kontur für „
                        {refinementProposal.operation === "replace" ?
                          "Ersetzen"
                        : refinementProposal.operation === "extend" ?
                          "Erweitern"
                        : "Entfernen"}
                        “. Ihre bearbeitete Kontur bleibt unverändert.
                      </p>
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          onClick={() => void applyRefinementProposal(refinementProposal.operation)}
                          className="rounded border border-blue-500 bg-white px-2 py-1 font-semibold"
                        >
                          Übernehmen
                        </button>
                        <button
                          onClick={() => setRefinementProposal(null)}
                          className="rounded border border-gray-300 bg-white px-2 py-1 font-semibold"
                        >
                          Verwerfen
                        </button>
                      </div>
                    </div>
                  )}
                  {showRawDetection ?
                    null
                  : editingFeatureIndex === null ?
                    <div className="space-y-2 rounded-lg border border-emerald-200 bg-emerald-50/50 p-3">
                      <p className="text-xs font-semibold text-emerald-950">Nächster Schritt</p>
                      <p className="text-xs text-emerald-900">
                        Kleine Abweichung? Bearbeiten Sie die Kontur direkt.
                      </p>
                      <div className="space-y-2">
                        {activeFeatureIndexes.length > 1 && (
                          <div className="rounded border border-emerald-200 bg-white p-2 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-emerald-950">
                                {isRegionSelecting ?
                                  `${touchingMergeIndexes.size} Bereiche ausgewählt`
                                : "Bereiche auf dem Plan auswählen"}
                              </span>
                              <button
                                onClick={() => {
                                  setIsRegionSelecting((selecting) => !selecting)
                                  setTouchingMergeIndexes(new Set())
                                }}
                                className="rounded border border-emerald-300 px-2 py-1 font-semibold text-emerald-800"
                              >
                                {isRegionSelecting ? "Auswahl beenden" : "Polygone kombinieren"}
                              </button>
                            </div>
                            {isRegionSelecting && (
                              <p className="mt-1 text-emerald-800">
                                Klicken Sie auf alle Bereiche, die Sie kombinieren möchten. Esc
                                leert die Auswahl.
                              </p>
                            )}
                          </div>
                        )}
                        {activeFeatureIndexes.length > 1 && (
                          <div className="space-y-2 rounded border border-emerald-300 bg-white p-2 text-xs">
                            <p className="font-semibold text-emerald-950">
                              {touchingMergeIndexes.size} Bereiche ausgewählt
                            </p>
                            <p className="text-emerald-800">
                              Klicken Sie auf alle Bereiche, die Sie kombinieren möchten.
                            </p>
                            <button
                              onClick={handleMergeRegions}
                              disabled={mergingRegions || touchingMergeIndexes.size < 2}
                              className="w-full rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800 disabled:opacity-60"
                            >
                              {mergingRegions ? "Zusammenführen läuft…" : "Zusammenführen"}
                            </button>
                            <button
                              onClick={handleProposeComposite}
                              disabled={proposingComposite || touchingMergeIndexes.size < 2}
                              className="w-full rounded-lg border border-violet-300 bg-violet-50 px-3 py-2 text-xs font-semibold text-violet-900 disabled:opacity-60"
                            >
                              {proposingComposite ?
                                "Äußere Hülle wird geprüft…"
                              : "Äußere Hülle vorschlagen"}
                            </button>
                            {compositePreview && (
                              <div className="space-y-2 rounded border border-violet-300 bg-violet-50 p-2 text-violet-950">
                                <p className="font-semibold">Vorschlag bereit</p>
                                <div className="flex gap-2">
                                  <button
                                    onClick={applyCompositePreview}
                                    className="rounded border border-violet-700 bg-violet-700 px-2 py-1 font-semibold text-white"
                                  >
                                    Übernehmen
                                  </button>
                                  <button
                                    onClick={() => setCompositePreview(null)}
                                    className="rounded border border-violet-300 bg-white px-2 py-1 font-semibold text-violet-900"
                                  >
                                    Verwerfen
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                        {showLegacyPanel &&
                          activeFeatureIndexes.length > 1 &&
                          !isRegionSelecting && (
                            <details className="rounded border border-emerald-200 bg-white p-2">
                              <summary className="cursor-pointer text-xs font-semibold text-emerald-950">
                                Ergebnis prüfen · Bereiche kombinieren
                              </summary>
                              <div className="mt-2 space-y-2">
                                <p className="text-xs text-emerald-800">
                                  Wählen Sie die Bereiche, die zusammengehören. Andere behaltene
                                  Bereiche bleiben unverändert.
                                </p>
                                <div className="flex flex-wrap gap-1.5">
                                  {activeFeatureIndexes.map((index) => {
                                    const selected = touchingMergeIndexes.has(index)
                                    return (
                                      <button
                                        key={detectedResult.features[index].properties.id ?? index}
                                        onClick={() => {
                                          setTouchingMergeIndexes((current) => {
                                            const next = new Set(current)
                                            if (next.has(index)) next.delete(index)
                                            else next.add(index)
                                            return next
                                          })
                                          setCompositePreview(null)
                                        }}
                                        aria-pressed={selected}
                                        className={[
                                          "rounded border px-2 py-1 text-xs font-semibold",
                                          selected ?
                                            "border-emerald-600 bg-emerald-100 text-emerald-900"
                                          : "border-gray-300 bg-white text-gray-600",
                                        ].join(" ")}
                                      >
                                        Bereich {index + 1}
                                      </button>
                                    )
                                  })}
                                </div>
                                <button
                                  onClick={handleMergeRegions}
                                  disabled={mergingRegions || touchingMergeIndexes.size < 2}
                                  className="w-full rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 disabled:opacity-60"
                                >
                                  {mergingRegions ?
                                    "Touching Union läuft…"
                                  : "Touching Union erstellen"}
                                </button>
                                <button
                                  onClick={handleProposeComposite}
                                  disabled={proposingComposite || touchingMergeIndexes.size < 2}
                                  className="w-full rounded-lg border border-violet-300 bg-violet-50 px-3 py-2 text-xs font-semibold text-violet-900 hover:bg-violet-100 disabled:opacity-60"
                                >
                                  {proposingComposite ?
                                    "Äußere Hülle wird geprüft…"
                                  : "Äußere Hülle vorschlagen"}
                                </button>
                                <p className="text-xs text-emerald-800">
                                  Die äußere Hülle prüft, ob die Auswahl eine gemeinsame
                                  Zeichnungshülle hat. Sie wird erst nach Ihrer Bestätigung
                                  übernommen.
                                </p>
                                {compositePreview && (
                                  <div className="space-y-2 rounded border border-violet-300 bg-violet-50 p-2 text-violet-950">
                                    <p className="font-semibold">
                                      Smart Kontur bereit zur Übernahme
                                    </p>
                                    <p>
                                      Die violette Kontur im großen Ausschnitt wurde an der
                                      Zeichnung geprüft. Nicht ausgewählte Bereiche bleiben
                                      erhalten.
                                    </p>
                                    <div className="flex gap-2">
                                      <button
                                        onClick={applyCompositePreview}
                                        className="rounded border border-violet-700 bg-violet-700 px-2 py-1 font-semibold text-white hover:bg-violet-800"
                                      >
                                        Übernehmen
                                      </button>
                                      <button
                                        onClick={() => setCompositePreview(null)}
                                        className="rounded border border-violet-300 bg-white px-2 py-1 font-semibold text-violet-900 hover:bg-violet-100"
                                      >
                                        Verwerfen
                                      </button>
                                    </div>
                                  </div>
                                )}
                              </div>
                            </details>
                          )}
                        {!isRegionSelecting &&
                          activeDetectedResult?.features.map((feature, activeIndex) => (
                            <button
                              key={feature.properties.id ?? activeFeatureIndexes[activeIndex]}
                              onClick={() => {
                                setEditingFeatureIndex(activeFeatureIndexes[activeIndex])
                                setSelectedVertexIndex(null)
                              }}
                              className="flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-600 px-3 py-2 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700"
                            >
                              <Pencil className="h-4 w-4" />
                              Bereich {activeFeatureIndexes[activeIndex] + 1} bearbeiten
                            </button>
                          ))}
                      </div>
                      {!isRegionSelecting && (
                        <div className="border-t border-emerald-200 pt-2">
                          <p className="mb-1 text-xs text-emerald-900">Falscher Bereich erkannt?</p>
                          <button
                            onClick={beginAdjustment}
                            className="flex w-full items-center justify-center gap-2 rounded-lg border border-violet-300 bg-white px-3 py-2 text-xs font-semibold text-violet-800 hover:bg-violet-50"
                          >
                            <ScanSearch className="h-3.5 w-3.5" />
                            Erkennung anpassen
                          </button>
                        </div>
                      )}
                      {!isRegionSelecting && (
                        <div className="border-t border-emerald-200 pt-2">
                          <p className="mb-1 text-xs text-emerald-900">
                            Kontur durch eine unterbrochene Linie offen?
                          </p>
                          <button
                            onClick={() => {
                              if (interactionMode === "closure") {
                                setClosureStart(null)
                                onInteractionModeChange("pan")
                                return
                              }
                              if (closureLines.length) {
                                setClosureLines([])
                                setClosureStart(null)
                                return
                              }
                              setClosureStart(null)
                              onInteractionModeChange("closure")
                            }}
                            className="flex w-full items-center justify-center gap-2 rounded-lg border border-orange-300 bg-white px-3 py-2 text-xs font-semibold text-orange-800 hover:bg-orange-50"
                          >
                            {interactionMode === "closure" ?
                              "Schließlinie abbrechen"
                            : closureLines.length ?
                              "Schließlinien entfernen"
                            : "Offene Kante schließen"}
                          </button>
                          {!closureLines.length && interactionMode !== "closure" && (
                            <p className="mt-1 text-xs text-emerald-800">
                              Klicken Sie nacheinander auf die zwei Enden der Lücke.
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  : <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">
                      <p>
                        Punkte ziehen oder in den Ausschnitt klicken, um einen Punkt hinzuzufügen.
                      </p>
                      <SmartSnappingPanel
                        snapEnabled={polygonSnapEnabled}
                        orthogonalSnapEnabled={polygonOrthogonalSnapEnabled}
                        isActive={polygonSnappingIsActive}
                        isTemporarilyToggled={ctrlPressed}
                        temporaryModifierLabel={ctrlPressed ? "Ctrl" : ""}
                        snapStatus={snapStatus}
                        onSnapEnabledChange={setPolygonSnapEnabled}
                        onOrthogonalSnapEnabledChange={setPolygonOrthogonalSnapEnabled}
                      />
                      <div className="flex gap-2">
                        <button
                          onClick={handleDeleteVertex}
                          disabled={
                            selectedVertexIndex === null && selectedVertexIndexes.size === 0
                          }
                          className="rounded border border-amber-400 px-2 py-1 disabled:opacity-40"
                        >
                          Gewählten Punkt löschen
                        </button>
                        <button
                          onClick={() => {
                            setEditingFeatureIndex(null)
                            setSelectedVertexIndex(null)
                          }}
                          className="rounded border border-amber-400 px-2 py-1"
                        >
                          Bearbeitung fertig
                        </button>
                      </div>
                    </div>
                  }
                  <details className="text-xs text-gray-500">
                    <summary className="cursor-pointer">Downloads</summary>
                    <div className="mt-2 flex gap-2">
                      <button
                        onClick={handleDownloadWithDetection}
                        className="rounded border px-2 py-1"
                      >
                        PNG mit Polygon
                      </button>
                      <button onClick={handleDownload} className="rounded border px-2 py-1">
                        Nur PNG
                      </button>
                    </div>
                  </details>
                </div>
              </>
            )}
            {workflowState === "refining" && (
              <div className="space-y-3">
                {detectionApproachChooser}
                {detectedResult && (
                  <div className="space-y-1 rounded-lg border border-blue-200 bg-blue-50 p-2 text-xs text-blue-950">
                    <p className="font-semibold">Neue Erkennung anschließend …</p>
                    <div className="grid grid-cols-3 gap-1">
                      {(
                        [
                          ["replace", "ersetzen"],
                          ["extend", "erweitern"],
                          ["remove", "entfernen"],
                        ] as const
                      ).map(([operation, label]) => (
                        <button
                          key={operation}
                          onClick={() => selectRefinementOperation(operation)}
                          aria-pressed={refinementOperation === operation}
                          className={[
                            "rounded border px-1 py-1 font-semibold",
                            refinementOperation === operation ?
                              "border-blue-700 bg-blue-700 text-white"
                            : "border-blue-200 bg-white text-blue-900",
                          ].join(" ")}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <p>
                      Die Auswahl erzeugt nur einen Vorschlag; Sie bestätigen ihn nach der
                      Erkennung.
                    </p>
                  </div>
                )}
                {error && <p className="rounded bg-red-50 p-2 text-xs text-red-700">{error}</p>}
                {detectionApproach === "sam" && (
                  <>
                    <div className="rounded-lg border border-violet-200 bg-violet-50 p-3 text-xs text-violet-900">
                      <p className="font-semibold">Rechteck an den Querschnitt anpassen</p>
                      <p className="mt-1">
                        SAM verwendet diese Fläche. Ziehen Sie Kanten und Ecken, oder lassen Sie
                        eine Box vorschlagen.
                      </p>
                    </div>
                    {proposeBoxButton}
                    {detectButton}
                  </>
                )}
                {detectionApproach === "line" && (
                  <div className="rounded-lg border border-violet-200 bg-violet-50 p-3 text-xs text-violet-900">
                    {interactionMode === "closure" ?
                      <>
                        <p className="font-semibold">Offene Kante schließen</p>
                        <p className="mt-1">
                          Klicken Sie nacheinander auf die zwei Enden der Lücke.
                        </p>
                      </>
                    : <>
                        <p className="font-semibold">
                          Vordergrundpunkt auf die Bauteilfläche setzen
                        </p>
                        <p className="mt-1">
                          Kreis = die gesuchte Fläche, Raute = ein Bereich, der nicht dazugehört.
                        </p>
                      </>
                    }
                  </div>
                )}
                {(detectionApproach === "line" ||
                  interactionMode === "prompt" ||
                  interactionMode === "closure" ||
                  promptPoints.length > 0) && (
                  <>
                    <div className="grid grid-cols-2 gap-2 rounded-lg bg-gray-100 p-1">
                      <button
                        onClick={() => {
                          setPromptLabel(1)
                          onInteractionModeChange("prompt")
                        }}
                        className={`rounded px-2 py-1.5 text-xs font-medium ${promptLabel === 1 ? "bg-green-600 text-white" : "text-gray-600"}`}
                      >
                        ● Vordergrund
                      </button>
                      <button
                        onClick={() => {
                          setPromptLabel(0)
                          onInteractionModeChange("prompt")
                        }}
                        className={`rounded px-2 py-1.5 text-xs font-medium ${promptLabel === 0 ? "bg-red-600 text-white" : "text-gray-600"}`}
                      >
                        ◆ Hintergrund
                      </button>
                    </div>
                    <p className="text-xs text-gray-600" aria-live="polite">
                      {promptPoints.length} Punkt{promptPoints.length === 1 ? "" : "e"} gesetzt
                      {detectionApproach === "sam" &&
                        ". Sie grenzen die SAM-Fläche zusätzlich ein."}
                    </p>
                    <button
                      onClick={() => {
                        if (interactionMode === "closure") {
                          setClosureStart(null)
                          setClosureEditingEndpoint(null)
                          onInteractionModeChange("prompt")
                        } else {
                          setClosureStart(null)
                          setClosureEditingEndpoint(null)
                          onInteractionModeChange("closure")
                        }
                      }}
                      className="w-full rounded border border-orange-300 bg-white px-2 py-1.5 text-xs font-semibold text-orange-800"
                    >
                      {interactionMode === "closure" ?
                        "Weiter Punkte setzen"
                      : "Schließlinien setzen oder bearbeiten"}
                    </button>
                    <div className="flex gap-2">
                      <button
                        onClick={() => setPromptPoints((points) => points.slice(0, -1))}
                        disabled={!promptPoints.length}
                        className="flex-1 rounded border px-2 py-1.5 text-xs disabled:opacity-40"
                      >
                        <Undo2 className="mr-1 inline h-3 w-3" />
                        Rückgängig
                      </button>
                      <button
                        onClick={() => setPromptPoints([])}
                        disabled={!promptPoints.length}
                        className="flex-1 rounded border px-2 py-1.5 text-xs disabled:opacity-40"
                      >
                        <X className="mr-1 inline h-3 w-3" />
                        Leeren
                      </button>
                    </div>
                    {detectionApproach === "sam" && interactionMode === "prompt" && (
                      <button
                        onClick={() => onInteractionModeChange("pan")}
                        className="w-full text-xs text-gray-600"
                      >
                        Punkte beenden und Rechteck anpassen
                      </button>
                    )}
                  </>
                )}
                {detectionApproach === "sam" &&
                  interactionMode !== "prompt" &&
                  interactionMode !== "closure" &&
                  promptPoints.length === 0 && (
                    <button onClick={beginPromptPlacement} className="w-full text-xs text-gray-600">
                      Optional: Fläche mit Punkten eingrenzen
                    </button>
                  )}
                {detectionApproach === "line" && detectButton}
                <button
                  onClick={() => {
                    setIsRefining(false)
                    setError(null)
                    onInteractionModeChange("pan")
                  }}
                  className="w-full text-xs text-gray-600"
                >
                  Abbrechen
                </button>
              </div>
            )}
          </div>
          {showLegacyPanel && (
            <>
              <p className="mb-3 text-[10px] font-medium text-violet-700">
                Für Polygon-Export erforderlich
              </p>

              {/* Instructions */}
              {!confirmedRect && (
                <div className="space-y-2 mb-3">
                  <div className="flex items-start gap-2 p-2 bg-gray-50 rounded-lg text-sm text-gray-700">
                    <Info className="w-4 h-4 shrink-0 mt-0.5" style={{ color }} />
                    <span>
                      {interactionMode === "draw" ?
                        "Rechteck über den Bereich ziehen (Klick + Ziehen)"
                      : 'Bild verschieben — dann auf "Zeichnen" wechseln'}
                    </span>
                  </div>
                  {isDrawing && (
                    <p className="text-xs text-gray-400 pl-1">
                      Loslassen um Auswahl zu bestätigen…
                    </p>
                  )}
                </div>
              )}

              {/* Confirmed rect + export */}
              {confirmedRect && (
                <div className="space-y-3">
                  <div className="p-2 rounded-lg text-sm" style={{ backgroundColor: `${color}15` }}>
                    <p className="font-medium mb-0.5" style={{ color }}>
                      Ausgewählter Bereich
                    </p>
                    <p className="text-gray-600 font-mono text-xs">
                      {confirmedRect.width} × {confirmedRect.height} px
                    </p>
                    <p className="text-gray-400 text-xs">
                      Position: ({confirmedRect.x}, {confirmedRect.y})
                    </p>
                  </div>

                  {error && <p className="text-xs text-red-600 bg-red-50 p-2 rounded">{error}</p>}
                  {setupError && (
                    <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 p-2 rounded">
                      {setupError}
                      <br />
                      Im Projektordner ausführen:{" "}
                      <code>uv run --extra crosssectai plan-labeler-crosssectai-setup</code>
                    </p>
                  )}

                  {isRefining && (
                    <div className="space-y-1 rounded-lg border border-violet-200 bg-violet-50 p-2">
                      <div className="flex items-center justify-between">
                        <p className="text-xs font-medium text-violet-800">
                          Segmentierungspunkte ({promptPoints.length})
                        </p>
                        {promptPoints.length > 0 && (
                          <button
                            onClick={() => setPromptPoints([])}
                            className="text-xs text-violet-700 hover:text-violet-900"
                          >
                            Punkte löschen
                          </button>
                        )}
                      </div>
                      <p className="text-xs text-gray-600">
                        „Punkte“ wählen und direkt im großen Ausschnitt klicken. Shift-Klick
                        markiert Hintergrund.
                      </p>
                    </div>
                  )}

                  {exported && (
                    <div className="flex items-center gap-1.5 text-xs text-green-700 bg-green-50 p-2 rounded-lg">
                      <CheckCircle className="w-3.5 h-3.5" />
                      Querschnitt erkannt und für den IFC-Export übernommen.
                    </div>
                  )}
                  {previewUrl && detectedResult && (
                    <div className="space-y-1">
                      <p className="text-xs font-medium text-green-800">
                        CrossSectAI-Erkennung ({detectedResult.features.length})
                      </p>
                      <CrossSectionPreview
                        cropUrl={previewUrl}
                        rect={confirmedRect}
                        result={detectedResult}
                      />
                    </div>
                  )}
                  {detectedResult && (
                    <div className="space-y-2">
                      {editingFeatureIndex === null ?
                        <div className="flex flex-wrap gap-2">
                          {detectedResult.features.map((feature, index) => (
                            <button
                              key={feature.properties.id ?? index}
                              onClick={() => {
                                setEditingFeatureIndex(index)
                                setSelectedVertexIndex(null)
                              }}
                              className="text-sm font-semibold text-white border border-green-600 bg-green-600 hover:bg-green-700 rounded-lg px-3 py-2 shadow-sm"
                            >
                              Polygon {index + 1} bearbeiten
                            </button>
                          ))}
                        </div>
                      : <div className="rounded-lg border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 space-y-2">
                          <p>
                            Punkte ziehen · im Ausschnitt klicken, um einen Punkt hinzuzufügen ·
                            Punkte sind nummeriert.
                          </p>
                          <SmartSnappingPanel
                            snapEnabled={snapEnabled}
                            orthogonalSnapEnabled={orthogonalSnapEnabled}
                            isActive={snappingIsActive}
                            isTemporarilyToggled={shiftPressed || ctrlPressed}
                            temporaryModifierLabel={activeModifierLabel}
                            snapStatus={snapStatus}
                            onSnapEnabledChange={setSnapEnabled}
                            onOrthogonalSnapEnabledChange={setOrthogonalSnapEnabled}
                          />
                          <div className="flex gap-2">
                            <button
                              onClick={handleDeleteVertex}
                              disabled={selectedVertexIndex === null}
                              className="rounded border border-amber-400 px-2 py-1 disabled:opacity-40 hover:bg-amber-100"
                            >
                              Gewählten Punkt löschen
                            </button>
                            <button
                              onClick={() => {
                                setEditingFeatureIndex(null)
                                setSelectedVertexIndex(null)
                              }}
                              className="rounded border border-amber-400 px-2 py-1 hover:bg-amber-100"
                            >
                              Bearbeitung fertig
                            </button>
                            {modelResult && (
                              <button
                                onClick={() => {
                                  setDetectedResult(modelResult)
                                  setGeometryChoice("template")
                                  setSelectedVertexIndex(null)
                                }}
                                className="rounded border border-amber-400 px-2 py-1 hover:bg-amber-100"
                              >
                                Modell zurücksetzen
                              </button>
                            )}
                          </div>
                        </div>
                      }
                    </div>
                  )}

                  {exporting && detectionStage && (
                    <p
                      className="rounded bg-violet-50 px-3 py-2 text-xs text-violet-900"
                      aria-live="polite"
                    >
                      {detectionStage} · {detectionElapsedSeconds}s
                    </p>
                  )}

                  {detectedResult ?
                    <>
                      <button
                        onClick={handleDownloadWithDetection}
                        className="w-full flex items-center justify-center gap-2 py-2 px-3 rounded-lg text-sm font-semibold text-white bg-green-600 hover:bg-green-700 shadow-sm"
                      >
                        <Download className="w-4 h-4" />
                        PNG mit Polygon speichern
                      </button>
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          onClick={handleDownload}
                          className="flex items-center justify-center gap-2 py-2 px-3 rounded-lg text-sm font-semibold text-gray-700 border border-gray-300 hover:bg-gray-50"
                        >
                          <Download className="w-4 h-4" />
                          PNG speichern
                        </button>
                        <button
                          onClick={() => {
                            setIsRefining(true)
                            setError(null)
                            onInteractionModeChange("prompt")
                          }}
                          disabled={exporting || setupError !== null}
                          className="flex items-center justify-center gap-2 py-2 px-3 rounded-lg text-sm font-medium text-gray-500 border border-gray-200 hover:bg-gray-50 transition-opacity disabled:opacity-60"
                        >
                          <ScanSearch className="w-4 h-4" />
                          {exporting ? detectionFeedback : "Punkte ändern"}
                        </button>
                      </div>
                    </>
                  : <div className="grid grid-cols-2 gap-2">
                      <button
                        onClick={() => {
                          setIsRefining(true)
                          setError(null)
                          onInteractionModeChange("prompt")
                        }}
                        disabled={exporting || setupError !== null}
                        className="flex items-center justify-center gap-2 py-2 px-3 rounded-lg text-sm font-semibold text-white transition-opacity disabled:opacity-60"
                        style={{ backgroundColor: color }}
                      >
                        <ScanSearch className="w-4 h-4" />
                        {exporting ? detectionFeedback : "Punkte setzen"}
                      </button>
                      <button
                        onClick={handleDownload}
                        className="flex items-center justify-center gap-2 py-2 px-3 rounded-lg text-sm font-semibold text-gray-700 border border-gray-300 hover:bg-gray-50"
                      >
                        <Download className="w-4 h-4" />
                        PNG speichern
                      </button>
                    </div>
                  }
                </div>
              )}
            </>
          )}

          {/* Footer */}
          <div
            className={
              refinementProposal ? "hidden" : (
                "flex items-center justify-between mt-3 pt-3 border-t border-gray-100"
              )
            }
          >
            <button
              onClick={() => {
                onReset()
                setExported(false)
                setDetectedResult(null)
                setModelResult(null)
                setDetectionSummary(undefined)
                setContourResult(null)
                setTemplateAlignedResult(null)
                setRawDetectionResult(null)
                setShowRawDetection(false)
                setTouchingMergeIndexes(new Set())
                setGeometryChoice("template")
                setEditingFeatureIndex(null)
                setSelectedVertexIndex(null)
                setSelectedVertexIndexes(new Set())
                setPreviewUrl(null)
                setPromptPoints([])
                setClosureLines([])
                setClosureStart(null)
                setRefinementProposal(null)
                onInteractionModeChange("draw")
              }}
              className="flex shrink-0 items-center gap-1 text-xs text-gray-400 transition-colors hover:text-gray-600"
            >
              <RotateCcw className="w-3 h-3" />
              Zurücksetzen
            </button>

            {workflowState === "reviewing" && (
              <button
                onClick={() => {
                  if (activeDetectedResult && activeDetectedResult.features.length > 0) {
                    onDetected(activeDetectedResult)
                    onModelDetected(activeDetectedResult)
                  }
                  setExported(true)
                  onNext()
                }}
                disabled={!activeDetectedResult?.features.length}
                className="flex items-center gap-1.5 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40"
                style={{ color }}
              >
                Weiter zu Schritt {stepNumber + 1}
                <ArrowRight className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </>
  )
}
