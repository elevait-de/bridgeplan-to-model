import type { Dimensions } from "../utils/coordinateUtils"
import type { Point } from "../utils/point"

import { DraggableOverlayPoint, type OverlayPointDragEvent } from "./DraggableOverlayPoint"
import { TransformedElement } from "./TransformedElement"

interface TwoPointOverlayProps {
  point1: Point | null
  point2: Point | null
  /** Live cursor position shown as dashed preview line when only point1 is set */
  previewPoint: Point | null
  viewerScale: number
  position: { x: number; y: number }
  imageDimensions: Dimensions
  /** CSS hex color for the overlay elements */
  color: string
  /** Whether to draw the line between the two points (default: true) */
  showLine?: boolean
  onMovePoint?: (index: 0 | 1, event: OverlayPointDragEvent) => void
  onMovePointEnd?: () => void
}

/**
 * SVG overlay that renders two measurement points and the line between them.
 * Uses the same TransformedElement transform as the image so coordinates
 * are always in image-pixel space.
 */
export function TwoPointOverlay({
  point1,
  point2,
  previewPoint,
  viewerScale,
  position,
  imageDimensions,
  color,
  showLine = true,
  onMovePoint,
  onMovePointEnd,
}: TwoPointOverlayProps) {
  if (!point1 && !point2) return null

  // Visual sizes are divided by viewerScale so they stay constant in screen pixels
  const sw = 2 / viewerScale

  const endPoint = point2 ?? previewPoint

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
        style={{ overflow: "visible" }}
      >
        {/* Line between points (solid if confirmed, dashed if preview) */}
        {showLine && point1 && endPoint && (
          <line
            x1={point1.x}
            y1={point1.y}
            x2={endPoint.x}
            y2={endPoint.y}
            stroke={color}
            strokeWidth={sw}
            strokeDasharray={point2 ? undefined : `${8 / viewerScale} ${5 / viewerScale}`}
            strokeOpacity={point2 ? 1 : 0.7}
          />
        )}

        {point1 && (
          <DraggableOverlayPoint
            x={point1.x}
            y={point1.y}
            viewerScale={viewerScale}
            color={color}
            variant="hollow-circle"
            label="1 · ziehen"
            draggable={onMovePoint !== undefined}
            onDrag={(event) => onMovePoint?.(0, event)}
            onDragEnd={() => onMovePointEnd?.()}
          />
        )}

        {point2 && (
          <DraggableOverlayPoint
            x={point2.x}
            y={point2.y}
            viewerScale={viewerScale}
            color={color}
            label="2 · ziehen"
            draggable={onMovePoint !== undefined}
            onDrag={(event) => onMovePoint?.(1, event)}
            onDragEnd={() => onMovePointEnd?.()}
          />
        )}
      </svg>
    </TransformedElement>
  )
}
