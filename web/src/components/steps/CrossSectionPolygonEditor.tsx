import type { PointerEvent } from "react"
import { useEffect, useRef, useState } from "react"

import type { CropRect, CrossSectionFeature } from "../../types/workflow"
import type { Dimensions } from "../../utils/coordinateUtils"
import {
  type CropPoint,
  findClosestSegment,
  getCropLocalRing,
  insertPointOnSegment,
  replacePoint,
  withCropLocalRing,
} from "../../utils/crossSectionPolygon"
import { DraggableOverlayPoint } from "../DraggableOverlayPoint"
import { TransformedElement } from "../TransformedElement"

type PointerInput = Pick<PointerEvent<SVGElement>, "clientX" | "clientY" | "shiftKey" | "ctrlKey">

interface CrossSectionPolygonEditorProps {
  feature: CrossSectionFeature
  rect: CropRect
  viewerScale: number
  position: { x: number; y: number }
  imageDimensions: Dimensions
  snapEnabled: boolean
  orthogonalSnapEnabled: boolean
  snapPoint: (
    point: CropPoint,
    polygonPoints: CropPoint[],
    excludedIndex: number | null,
    orthogonalFirst: boolean
  ) => CropPoint
  selectedVertexIndex: number | null
  selectedVertexIndexes: Set<number>
  onSelectedVertexChange: (index: number | null) => void
  onSelectedVerticesChange: (indexes: Set<number>) => void
  onDeleteSelected: () => void
  onChange: (feature: CrossSectionFeature) => void
}

export function CrossSectionPolygonEditor({
  feature,
  rect,
  viewerScale,
  position,
  imageDimensions,
  snapEnabled,
  orthogonalSnapEnabled,
  snapPoint,
  selectedVertexIndex,
  selectedVertexIndexes,
  onSelectedVertexChange,
  onSelectedVerticesChange,
  onDeleteSelected,
  onChange,
}: CrossSectionPolygonEditorProps) {
  const svgRef = useRef<SVGSVGElement>(null)
  const pendingPointerRef = useRef<PointerInput | null>(null)
  const pointerFrameRef = useRef<number | null>(null)
  const [cursorPoint, setCursorPoint] = useState<CropPoint | null>(null)
  const [marqueeStart, setMarqueeStart] = useState<CropPoint | null>(null)
  const [marqueeEnd, setMarqueeEnd] = useState<CropPoint | null>(null)
  const marqueeRef = useRef<{ start: CropPoint; end: CropPoint } | null>(null)
  const points = getCropLocalRing(feature)
  const color = typeof feature.properties.color === "string" ? feature.properties.color : "#22c55e"

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        (selectedVertexIndex === null && selectedVertexIndexes.size === 0) ||
        (event.key !== "Delete" && event.key !== "Backspace")
      ) {
        return
      }
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
        return
      event.preventDefault()
      onDeleteSelected()
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [onDeleteSelected, selectedVertexIndex, selectedVertexIndexes])

  useEffect(() => {
    return () => {
      if (pointerFrameRef.current !== null) cancelAnimationFrame(pointerFrameRef.current)
    }
  }, [])

  const getPointerPoint = (event: PointerInput): CropPoint | null => {
    const svg = svgRef.current
    if (!svg) return null
    const bounds = svg.getBoundingClientRect()
    if (!bounds.width || !bounds.height) return null
    return [
      ((event.clientX - bounds.left) / bounds.width) * imageDimensions.width - rect.x,
      ((event.clientY - bounds.top) / bounds.height) * imageDimensions.height - rect.y,
    ]
  }

  const getCropPoint = (
    event: PointerInput,
    excludedIndex: number | null = null
  ): CropPoint | null => {
    const point = getPointerPoint(event)
    if (!point) return null
    return snapEnabled || orthogonalSnapEnabled || event.ctrlKey ?
        snapPoint(point, points, excludedIndex, orthogonalSnapEnabled || event.ctrlKey)
      : point
  }

  const processPointerUpdate = (event: PointerInput) => {
    const cursor = getPointerPoint(event)
    if (!cursor) return
    setCursorPoint(cursor)
  }

  const moveVertex = (
    index: number,
    cursor: CropPoint,
    modifiers: { ctrlKey: boolean }
  ) => {
    const point =
      snapEnabled || orthogonalSnapEnabled || modifiers.ctrlKey ?
        snapPoint(cursor, points, index, orthogonalSnapEnabled || modifiers.ctrlKey)
      : cursor
    onChange(withCropLocalRing(feature, replacePoint(points, index, point)))
  }

  const flushPendingPointerUpdate = () => {
    if (pointerFrameRef.current !== null) {
      cancelAnimationFrame(pointerFrameRef.current)
      pointerFrameRef.current = null
    }
    const pending = pendingPointerRef.current
    pendingPointerRef.current = null
    if (pending) processPointerUpdate(pending)
  }

  const queuePointerUpdate = (event: PointerEvent<SVGElement>) => {
    if (marqueeRef.current) {
      const point = getPointerPoint(event)
      if (point) {
        marqueeRef.current.end = point
        setMarqueeEnd(point)
      }
      return
    }
    pendingPointerRef.current = {
      clientX: event.clientX,
      clientY: event.clientY,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
    }
    if (pointerFrameRef.current !== null) return

    pointerFrameRef.current = requestAnimationFrame(() => {
      pointerFrameRef.current = null
      const pending = pendingPointerRef.current
      pendingPointerRef.current = null
      if (pending) processPointerUpdate(pending)
    })
  }

  const polygonPoints = points.map(([x, y]) => `${rect.x + x},${rect.y + y}`).join(" ")

  const addPoint = (event: PointerEvent<SVGElement>) => {
    const newPoint = getCropPoint(event)
    if (!newPoint) return
    const segmentIndex = findClosestSegment(points, newPoint)
    onChange(withCropLocalRing(feature, insertPointOnSegment(points, segmentIndex, newPoint)))
    onSelectedVertexChange(segmentIndex + 1)
  }

  const startMarquee = (
    event: PointerInput & { currentTarget: SVGElement; pointerId: number }
  ) => {
    const point = getPointerPoint(event)
    if (!point) return
    event.currentTarget.setPointerCapture(event.pointerId)
    marqueeRef.current = { start: point, end: point }
    setMarqueeStart(point)
    setMarqueeEnd(point)
  }

  return (
    <TransformedElement
      scale={viewerScale}
      position={position}
      dimensions={imageDimensions}
      style={{ pointerEvents: "auto" }}
    >
      <svg
        ref={svgRef}
        width={imageDimensions.width}
        height={imageDimensions.height}
        className="absolute inset-0"
        style={{ overflow: "visible", touchAction: "none", userSelect: "none", cursor: "none" }}
        onMouseDown={(event) => {
          if (event.button !== 0) return
          event.preventDefault()
          event.stopPropagation()
        }}
        onContextMenu={(event) => event.preventDefault()}
        onPointerMove={queuePointerUpdate}
        onPointerUp={() => {
          flushPendingPointerUpdate()
          const marquee = marqueeRef.current
          if (marquee) {
            const minX = Math.min(marquee.start[0], marquee.end[0])
            const maxX = Math.max(marquee.start[0], marquee.end[0])
            const minY = Math.min(marquee.start[1], marquee.end[1])
            const maxY = Math.max(marquee.start[1], marquee.end[1])
            onSelectedVerticesChange(
              new Set(
                points.flatMap((point, index) =>
                  point[0] >= minX && point[0] <= maxX && point[1] >= minY && point[1] <= maxY ?
                    [index]
                  : []
                )
              )
            )
          }
          marqueeRef.current = null
          setMarqueeStart(null)
          setMarqueeEnd(null)
        }}
        onPointerLeave={() => {
          if (pointerFrameRef.current !== null) {
            cancelAnimationFrame(pointerFrameRef.current)
            pointerFrameRef.current = null
          }
          pendingPointerRef.current = null
          marqueeRef.current = null
          setMarqueeStart(null)
          setMarqueeEnd(null)
        }}
      >
        <rect
          x={rect.x}
          y={rect.y}
          width={rect.width}
          height={rect.height}
          fill="transparent"
          style={{ cursor: "crosshair" }}
          onPointerDown={(event) => {
            if (event.button !== 0) return
            event.stopPropagation()
            if (event.shiftKey) {
              startMarquee(event)
              return
            }
            addPoint(event)
          }}
        />
        <polygon
          points={polygonPoints}
          fill={color}
          fillOpacity={0.18}
          stroke={color}
          strokeWidth={3 / viewerScale}
          pointerEvents="none"
        />
        {cursorPoint && (
          <g pointerEvents="none">
            {(
              [
                {
                  x1: rect.x + cursorPoint[0] - 9 / viewerScale,
                  y1: rect.y + cursorPoint[1],
                  x2: rect.x + cursorPoint[0] + 9 / viewerScale,
                  y2: rect.y + cursorPoint[1],
                },
                {
                  x1: rect.x + cursorPoint[0],
                  y1: rect.y + cursorPoint[1] - 9 / viewerScale,
                  x2: rect.x + cursorPoint[0],
                  y2: rect.y + cursorPoint[1] + 9 / viewerScale,
                },
              ] as const
            ).map((line, index) => (
              <g key={index}>
                <line {...line} stroke="white" strokeWidth={3 / viewerScale} />
                <line {...line} stroke="#111827" strokeWidth={1 / viewerScale} />
              </g>
            ))}
          </g>
        )}
        {marqueeStart && marqueeEnd && (
          <rect
            x={rect.x + Math.min(marqueeStart[0], marqueeEnd[0])}
            y={rect.y + Math.min(marqueeStart[1], marqueeEnd[1])}
            width={Math.abs(marqueeEnd[0] - marqueeStart[0])}
            height={Math.abs(marqueeEnd[1] - marqueeStart[1])}
            fill="#0ea5e933"
            stroke="#0284c7"
            strokeWidth={2 / viewerScale}
            strokeDasharray={`${5 / viewerScale} ${4 / viewerScale}`}
            pointerEvents="none"
          />
        )}
        {points.map((point, index) => {
          const nextPoint = points[(index + 1) % points.length]
          return (
            <g key={index}>
              <line
                x1={rect.x + point[0]}
                y1={rect.y + point[1]}
                x2={rect.x + nextPoint[0]}
                y2={rect.y + nextPoint[1]}
                stroke="transparent"
                strokeWidth={14 / viewerScale}
                style={{ cursor: "copy" }}
                onPointerDown={(event) => {
                  if (event.button !== 0) return
                  event.stopPropagation()
                  if (event.shiftKey) {
                    startMarquee(event)
                    return
                  }
                  addPoint(event)
                }}
              />
              <DraggableOverlayPoint
                x={rect.x + point[0]}
                y={rect.y + point[1]}
                viewerScale={viewerScale}
                color={color}
                selected={selectedVertexIndexes.has(index) || selectedVertexIndex === index}
                label={`${index + 1}`}
                onShiftPointerDown={(event) => startMarquee(event)}
                onDrag={(event) => {
                  onSelectedVertexChange(index)
                  moveVertex(
                    index,
                    [event.point.x - rect.x, event.point.y - rect.y],
                    event
                  )
                }}
              />
            </g>
          )
        })}
      </svg>
    </TransformedElement>
  )
}
