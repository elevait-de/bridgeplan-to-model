import type { PointerEvent as ReactPointerEvent } from "react"
import { useRef, useState } from "react"

export interface OverlayPointDragEvent {
  point: { x: number; y: number }
  shiftKey: boolean
  ctrlKey: boolean
}

interface DraggableOverlayPointProps {
  x: number
  y: number
  viewerScale: number
  color: string
  variant?: "circle" | "hollow-circle" | "diamond"
  label?: string
  badge?: string
  selected?: boolean
  draggable?: boolean
  radius?: number
  onDrag?: (event: OverlayPointDragEvent) => void
  onDragEnd?: (event: OverlayPointDragEvent) => void
  onShiftPointerDown?: (event: ReactPointerEvent<SVGCircleElement>) => void
}

function clientToSvg(svg: SVGSVGElement, clientX: number, clientY: number) {
  const bounds = svg.getBoundingClientRect()
  const width = svg.width.baseVal.value || bounds.width
  const height = svg.height.baseVal.value || bounds.height
  return {
    x: ((clientX - bounds.left) / bounds.width) * width,
    y: ((clientY - bounds.top) / bounds.height) * height,
  }
}

/**
 * One zoom-stable plan point. The visible mark stays a constant screen size,
 * and the larger hit target captures the pointer so the point can be dragged
 * after it has been placed.
 */
export function DraggableOverlayPoint({
  x,
  y,
  viewerScale,
  color,
  variant = "circle",
  label,
  badge,
  selected = false,
  draggable = true,
  radius = 6,
  onDrag,
  onDragEnd,
  onShiftPointerDown,
}: DraggableOverlayPointProps) {
  const draggingRef = useRef(false)
  const frameRef = useRef<number | null>(null)
  const pendingRef = useRef<OverlayPointDragEvent | null>(null)
  const [grabbing, setGrabbing] = useState(false)

  const readEvent = (event: ReactPointerEvent<SVGCircleElement>): OverlayPointDragEvent | null => {
    const svg = event.currentTarget.ownerSVGElement
    if (!svg) return null
    const point = clientToSvg(svg, event.clientX, event.clientY)
    return { point, shiftKey: event.shiftKey, ctrlKey: event.ctrlKey }
  }

  const emitDrag = (event: OverlayPointDragEvent) => {
    onDrag?.(event)
  }

  const queueDrag = (event: OverlayPointDragEvent) => {
    pendingRef.current = event
    if (frameRef.current !== null) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null
      const pending = pendingRef.current
      pendingRef.current = null
      if (pending) emitDrag(pending)
    })
  }

  const finishDrag = (event: OverlayPointDragEvent | null) => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
    const pending = pendingRef.current ?? event
    pendingRef.current = null
    draggingRef.current = false
    setGrabbing(false)
    if (!pending) return
    emitDrag(pending)
    onDragEnd?.(pending)
  }

  const hitRadius = 14 / viewerScale
  const visualRadius = radius / viewerScale
  const strokeWidth = 2 / viewerScale
  const fill = selected ? "#2563eb" : color

  return (
    <g aria-label={label ?? badge}>
      <circle
        cx={x}
        cy={y}
        r={hitRadius}
        fill="transparent"
        style={{
          cursor: draggable ? (grabbing ? "grabbing" : "grab") : undefined,
          pointerEvents: draggable ? "auto" : "none",
          touchAction: "none",
        }}
        onPointerDown={(event) => {
          if (!draggable || event.button !== 0) return
          if (event.shiftKey && onShiftPointerDown) {
            onShiftPointerDown(event)
            return
          }
          event.preventDefault()
          event.stopPropagation()
          draggingRef.current = true
          setGrabbing(true)
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onMouseDown={(event) => {
          if (!draggable || event.button !== 0) return
          if (event.shiftKey && onShiftPointerDown) return
          event.preventDefault()
          event.stopPropagation()
        }}
        onPointerMove={(event) => {
          if (!draggingRef.current) return
          const next = readEvent(event)
          if (next) queueDrag(next)
        }}
        onPointerUp={(event) => {
          if (!draggingRef.current) return
          finishDrag(readEvent(event))
        }}
        onPointerCancel={(event) => {
          if (!draggingRef.current) return
          finishDrag(readEvent(event))
        }}
      />
      {variant === "diamond" ?
        <rect
          x={x - visualRadius}
          y={y - visualRadius}
          width={visualRadius * 2}
          height={visualRadius * 2}
          fill={fill}
          stroke="white"
          strokeWidth={strokeWidth}
          transform={`rotate(45 ${x} ${y})`}
          pointerEvents="none"
        />
      : variant === "hollow-circle" ?
        <>
          <circle
            cx={x}
            cy={y}
            r={visualRadius * 1.8}
            fill="white"
            fillOpacity={0.7}
            pointerEvents="none"
          />
          <circle
            cx={x}
            cy={y}
            r={visualRadius}
            fill="white"
            stroke={fill}
            strokeWidth={strokeWidth}
            pointerEvents="none"
          />
        </>
      : <>
          <circle
            cx={x}
            cy={y}
            r={visualRadius * 1.8}
            fill="white"
            fillOpacity={0.7}
            pointerEvents="none"
          />
          <circle
            cx={x}
            cy={y}
            r={visualRadius}
            fill={fill}
            stroke="white"
            strokeWidth={strokeWidth * 0.75}
            pointerEvents="none"
          />
        </>
      }
      {badge && (
        <text
          x={x}
          y={y + 4 / viewerScale}
          fill="white"
          fontSize={10 / viewerScale}
          fontWeight="bold"
          textAnchor="middle"
          pointerEvents="none"
        >
          {badge}
        </text>
      )}
      {label && (
        <text
          x={x + 10 / viewerScale}
          y={y - 5 / viewerScale}
          fill={fill}
          fontSize={13 / viewerScale}
          fontWeight="700"
          fontFamily="sans-serif"
          pointerEvents="none"
        >
          {label}
        </text>
      )}
    </g>
  )
}
