import { useCallback, useState } from "react"

import { Point } from "../utils/point"

interface PointPair {
  point1: { x: number; y: number } | null
  point2: { x: number; y: number } | null
}

export interface TwoPointSelection {
  point1: Point | null
  point2: Point | null
}

export function replaceTwoPointEndpoint(
  selection: TwoPointSelection,
  index: 0 | 1,
  point: Point
): TwoPointSelection {
  return index === 0 ? { ...selection, point1: point } : { ...selection, point2: point }
}

interface UseTwoPointToolReturn {
  point1: Point | null
  point2: Point | null
  addPoint: (p: Point) => void
  replacePoint: (index: 0 | 1, point: Point) => void
  resetPoints: () => void
  restorePoints: (points: PointPair) => void
  pixelDistance: number | null
}

/**
 * Generic two-point selection tool.
 * Manages the state for placing exactly two points on the viewer.
 * The caller is responsible for calling addPoint on each viewer click.
 */
export function useTwoPointTool(): UseTwoPointToolReturn {
  const [point1, setPoint1] = useState<Point | null>(null)
  const [point2, setPoint2] = useState<Point | null>(null)

  const addPoint = useCallback(
    (p: Point) => {
      if (!point1) {
        setPoint1(p)
      } else if (!point2) {
        setPoint2(p)
      }
      // Both already set → ignore until reset
    },
    [point1, point2]
  )

  const resetPoints = useCallback(() => {
    setPoint1(null)
    setPoint2(null)
  }, [])

  const replacePoint = useCallback(
    (index: 0 | 1, point: Point) => {
      const selection = replaceTwoPointEndpoint({ point1, point2 }, index, point)
      setPoint1(selection.point1)
      setPoint2(selection.point2)
    },
    [point1, point2]
  )

  const restorePoints = useCallback((points: PointPair) => {
    setPoint1(points.point1 ? new Point(points.point1.x, points.point1.y) : null)
    setPoint2(points.point2 ? new Point(points.point2.x, points.point2.y) : null)
  }, [])

  const pixelDistance = point1 && point2 ? point1.distanceTo(point2) : null

  return { point1, point2, addPoint, replacePoint, resetPoints, restorePoints, pixelDistance }
}
