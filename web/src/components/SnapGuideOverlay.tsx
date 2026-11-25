import type { SmartSnapContinuation, SnapMode } from "../utils/centerlineSnap"
import type { Dimensions } from "../utils/coordinateUtils"
import type { Point } from "../utils/point"

import { TransformedElement } from "./TransformedElement"

export interface SnapGuide {
  rawPoint: Point
  snappedPoint: Point
  mode: SnapMode
  continuation: SmartSnapContinuation | null
}

interface SnapGuideOverlayProps {
  guide: SnapGuide | null
  viewerScale: number
  position: { x: number; y: number }
  imageDimensions: Dimensions
}

const MODE_COLORS: Record<Exclude<SnapMode, "free">, string> = {
  scan: "#0ea5e9",
  junction: "#f59e0b",
  orthogonal: "#8b5cf6",
  continuation: "#06b6d4",
}

export function SnapGuideOverlay({
  guide,
  viewerScale,
  position,
  imageDimensions,
}: SnapGuideOverlayProps) {
  if (!guide || guide.mode === "free") return null

  const color = MODE_COLORS[guide.mode]
  const markerRadius = 6 / viewerScale
  const markerStroke = 2 / viewerScale
  const offsetDistance = guide.rawPoint.distanceTo(guide.snappedPoint)
  const showOffset = offsetDistance > 2 / viewerScale
  const continuationLength = 80 / viewerScale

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
        aria-hidden="true"
      >
        {guide.mode === "continuation" && guide.continuation && (
          <line
            x1={guide.continuation.point[0] - guide.continuation.tangent.x * continuationLength}
            y1={guide.continuation.point[1] - guide.continuation.tangent.y * continuationLength}
            x2={guide.continuation.point[0] + guide.continuation.tangent.x * continuationLength}
            y2={guide.continuation.point[1] + guide.continuation.tangent.y * continuationLength}
            stroke={color}
            strokeWidth={markerStroke}
            strokeDasharray={`${5 / viewerScale} ${4 / viewerScale}`}
            strokeOpacity={0.7}
          />
        )}
        {showOffset && (
          <line
            x1={guide.rawPoint.x}
            y1={guide.rawPoint.y}
            x2={guide.snappedPoint.x}
            y2={guide.snappedPoint.y}
            stroke={color}
            strokeWidth={markerStroke}
            strokeDasharray={`${3 / viewerScale} ${3 / viewerScale}`}
            strokeOpacity={0.7}
          />
        )}
        {guide.mode === "junction" ?
          <rect
            x={guide.snappedPoint.x - markerRadius}
            y={guide.snappedPoint.y - markerRadius}
            width={markerRadius * 2}
            height={markerRadius * 2}
            fill="white"
            fillOpacity={0.7}
            stroke={color}
            strokeWidth={markerStroke}
            transform={`rotate(45 ${guide.snappedPoint.x} ${guide.snappedPoint.y})`}
          />
        : guide.mode === "orthogonal" ?
          <>
            <line
              x1={guide.snappedPoint.x - markerRadius}
              y1={guide.snappedPoint.y}
              x2={guide.snappedPoint.x + markerRadius}
              y2={guide.snappedPoint.y}
              stroke={color}
              strokeWidth={markerStroke}
            />
            <line
              x1={guide.snappedPoint.x}
              y1={guide.snappedPoint.y - markerRadius}
              x2={guide.snappedPoint.x}
              y2={guide.snappedPoint.y + markerRadius}
              stroke={color}
              strokeWidth={markerStroke}
            />
          </>
        : <circle
            cx={guide.snappedPoint.x}
            cy={guide.snappedPoint.y}
            r={markerRadius}
            fill="white"
            fillOpacity={0.7}
            stroke={color}
            strokeWidth={markerStroke}
          />
        }
      </svg>
    </TransformedElement>
  )
}
