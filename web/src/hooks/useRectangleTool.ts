import { useCallback, useState } from "react"

import type { CropRect } from "../types/workflow"
import { Point } from "../utils/point"

interface UseRectangleToolReturn {
  startPoint: Point | null
  currentPoint: Point | null
  confirmedRect: CropRect | null
  isDrawing: boolean
  onDrawStart: (imgCoords: Point) => void
  onDrawMove: (imgCoords: Point) => void
  onDrawEnd: () => void
  resetRect: () => void
  restoreRect: (rect: CropRect | null) => void
  /** Current rect (during draw or after confirm) */
  liveRect: CropRect | null
}

function pointsToRect(a: Point, b: Point): CropRect {
  const x = Math.round(Math.min(a.x, b.x))
  const y = Math.round(Math.min(a.y, b.y))
  const width = Math.round(Math.abs(b.x - a.x))
  const height = Math.round(Math.abs(b.y - a.y))
  return { x, y, width, height }
}

/**
 * Rectangle drawing tool for crop selection.
 * The caller passes image-space coordinates from mouse events.
 * Mouse-press-drag finalises a rectangle; a second drag overwrites the previous one.
 */
export function useRectangleTool(): UseRectangleToolReturn {
  const [startPoint, setStartPoint] = useState<Point | null>(null)
  const [currentPoint, setCurrentPoint] = useState<Point | null>(null)
  const [isDrawing, setIsDrawing] = useState(false)
  const [confirmedRect, setConfirmedRect] = useState<CropRect | null>(null)

  const onDrawStart = useCallback((imgCoords: Point) => {
    setStartPoint(imgCoords)
    setCurrentPoint(imgCoords)
    setIsDrawing(true)
    setConfirmedRect(null)
  }, [])

  const onDrawMove = useCallback(
    (imgCoords: Point) => {
      if (!isDrawing) return
      setCurrentPoint(imgCoords)
    },
    [isDrawing]
  )

  const onDrawEnd = useCallback(() => {
    if (!isDrawing || !startPoint || !currentPoint) return
    setIsDrawing(false)
    const rect = pointsToRect(startPoint, currentPoint)
    if (rect.width > 2 && rect.height > 2) {
      setConfirmedRect(rect)
    } else {
      // Too small — discard
      setStartPoint(null)
      setCurrentPoint(null)
    }
  }, [isDrawing, startPoint, currentPoint])

  const resetRect = useCallback(() => {
    setStartPoint(null)
    setCurrentPoint(null)
    setConfirmedRect(null)
    setIsDrawing(false)
  }, [])

  const restoreRect = useCallback((rect: CropRect | null) => {
    setStartPoint(null)
    setCurrentPoint(null)
    setConfirmedRect(rect)
    setIsDrawing(false)
  }, [])

  const liveRect =
    isDrawing && startPoint && currentPoint ? pointsToRect(startPoint, currentPoint) : confirmedRect

  return {
    startPoint,
    currentPoint,
    confirmedRect,
    isDrawing,
    onDrawStart,
    onDrawMove,
    onDrawEnd,
    resetRect,
    restoreRect,
    liveRect,
  }
}
