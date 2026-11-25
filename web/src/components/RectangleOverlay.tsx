import { type PointerEvent as ReactPointerEvent, useRef } from "react"

import type { CropRect } from "../types/workflow"
import type { Dimensions } from "../utils/coordinateUtils"
import { type CropHandle, resizeCropRect } from "../utils/cropRect"

import { TransformedElement } from "./TransformedElement"

interface RectangleOverlayProps {
  rect: CropRect | null
  isDrawing: boolean
  viewerScale: number
  position: { x: number; y: number }
  imageDimensions: Dimensions
  color: string
  onRectChange?: (rect: CropRect) => void
  /** Draw only the drag handles, above other crop overlays. */
  handlesOnly?: boolean
  showCorners?: boolean
}

const CORNER_HANDLES: { id: CropHandle; cursor: string }[] = [
  { id: "nw", cursor: "nwse-resize" },
  { id: "ne", cursor: "nesw-resize" },
  { id: "sw", cursor: "nesw-resize" },
  { id: "se", cursor: "nwse-resize" },
]
const EDGE_HANDLES: { id: CropHandle; cursor: string }[] = [
  { id: "n", cursor: "ns-resize" },
  { id: "s", cursor: "ns-resize" },
  { id: "w", cursor: "ew-resize" },
  { id: "e", cursor: "ew-resize" },
]

function handlePoint(
  rect: CropRect,
  handle: CropHandle
): { x1: number; y1: number; x2: number; y2: number } {
  const right = rect.x + rect.width
  const bottom = rect.y + rect.height
  switch (handle) {
    case "n":
      return { x1: rect.x, y1: rect.y, x2: right, y2: rect.y }
    case "s":
      return { x1: rect.x, y1: bottom, x2: right, y2: bottom }
    case "w":
      return { x1: rect.x, y1: rect.y, x2: rect.x, y2: bottom }
    case "e":
      return { x1: right, y1: rect.y, x2: right, y2: bottom }
    case "nw":
      return { x1: rect.x, y1: rect.y, x2: rect.x, y2: rect.y }
    case "ne":
      return { x1: right, y1: rect.y, x2: right, y2: rect.y }
    case "sw":
      return { x1: rect.x, y1: bottom, x2: rect.x, y2: bottom }
    case "se":
      return { x1: right, y1: bottom, x2: right, y2: bottom }
  }
}

function imagePoint(event: ReactPointerEvent<SVGElement>): { x: number; y: number } | null {
  const svg = event.currentTarget.ownerSVGElement
  if (!svg) return null
  const point = svg.createSVGPoint()
  point.x = event.clientX
  point.y = event.clientY
  const matrix = svg.getScreenCTM()
  if (!matrix) return null
  const local = point.matrixTransform(matrix.inverse())
  return { x: local.x, y: local.y }
}

/**
 * SVG overlay rendering a crop rectangle in image-pixel space.
 * When `onRectChange` is set, the corners and edges can be dragged.
 */
export function RectangleOverlay({
  rect,
  isDrawing,
  viewerScale,
  position,
  imageDimensions,
  color,
  onRectChange,
  handlesOnly = false,
  showCorners = true,
}: RectangleOverlayProps) {
  const dragHandle = useRef<CropHandle | null>(null)
  if (!rect || rect.width < 1 || rect.height < 1) return null

  const sw = 1.5 / viewerScale
  const dashLen = 8 / viewerScale
  const gapLen = 4 / viewerScale
  const interactive = !isDrawing && onRectChange !== undefined
  if (handlesOnly && !interactive) return null

  const updateFromPointer = (event: ReactPointerEvent<SVGElement>) => {
    const handle = dragHandle.current
    if (!handle || !onRectChange) return
    const point = imagePoint(event)
    if (!point) return
    onRectChange(resizeCropRect(rect, handle, point, imageDimensions))
  }

  const startDrag = (event: ReactPointerEvent<SVGElement>, handle: CropHandle) => {
    event.preventDefault()
    event.stopPropagation()
    dragHandle.current = handle
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const endDrag = (event: ReactPointerEvent<SVGElement>) => {
    dragHandle.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  return (
    <TransformedElement
      scale={viewerScale}
      position={position}
      dimensions={imageDimensions}
      style={{ pointerEvents: "none" }}
    >
      <svg
        width={imageDimensions.width}
        height={imageDimensions.height}
        className="absolute inset-0"
        style={{ overflow: "visible", pointerEvents: "none" }}
      >
        {handlesOnly ? null : (
          <>
            {/* Four non-overlapping regions around the clear crop window. */}
            <rect
              x={0}
              y={0}
              width={imageDimensions.width}
              height={rect.y}
              fill="black"
              fillOpacity={0.35}
            />
            <rect
              x={0}
              y={rect.y + rect.height}
              width={imageDimensions.width}
              height={imageDimensions.height - (rect.y + rect.height)}
              fill="black"
              fillOpacity={0.35}
            />
            <rect
              x={0}
              y={rect.y}
              width={rect.x}
              height={rect.height}
              fill="black"
              fillOpacity={0.35}
            />
            <rect
              x={rect.x + rect.width}
              y={rect.y}
              width={imageDimensions.width - (rect.x + rect.width)}
              height={rect.height}
              fill="black"
              fillOpacity={0.35}
            />

            {/* Border */}
            <rect
              x={rect.x}
              y={rect.y}
              width={rect.width}
              height={rect.height}
              fill="none"
              stroke={color}
              strokeWidth={sw}
              strokeDasharray={isDrawing ? `${dashLen} ${gapLen}` : undefined}
            />
          </>
        )}

        {interactive ?
          EDGE_HANDLES.map((handle) => {
            const line = handlePoint(rect, handle.id)
            return (
              <line
                key={handle.id}
                x1={line.x1}
                y1={line.y1}
                x2={line.x2}
                y2={line.y2}
                stroke="transparent"
                strokeWidth={12 / viewerScale}
                data-ui="crop-resize"
                style={{ pointerEvents: "stroke", cursor: handle.cursor, touchAction: "none" }}
                onPointerDown={(event) => startDrag(event, handle.id)}
                onPointerMove={updateFromPointer}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onMouseDown={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                }}
              />
            )
          })
        : null}

        {interactive ?
          CORNER_HANDLES.map((handle) => {
            const point = handlePoint(rect, handle.id)
            return (
              <circle
                key={handle.id}
                cx={point.x1}
                cy={point.y1}
                r={6 / viewerScale}
                fill={color}
                data-ui="crop-resize"
                style={{ pointerEvents: "auto", cursor: handle.cursor, touchAction: "none" }}
                onPointerDown={(event) => startDrag(event, handle.id)}
                onPointerMove={updateFromPointer}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onMouseDown={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                }}
              />
            )
          })
        : showCorners ?
          CORNER_HANDLES.map((handle) => {
            const point = handlePoint(rect, handle.id)
            return (
              <circle
                key={handle.id}
                cx={point.x1}
                cy={point.y1}
                r={4 / viewerScale}
                fill={color}
              />
            )
          })
        : null}
      </svg>
    </TransformedElement>
  )
}
