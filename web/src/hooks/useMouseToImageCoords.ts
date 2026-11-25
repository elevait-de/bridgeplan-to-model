/**
 * Custom hook for converting mouse events to image coordinates
 */

import { type RefObject, useCallback } from "react"

import type { Dimensions } from "../utils/coordinateUtils"
import { viewportToImageCoordinates } from "../utils/coordinateUtils"
import { Point } from "../utils/point"

interface UseMouseToImageCoordsProps {
  containerRef: RefObject<HTMLDivElement | null>
  imageDimensions: Dimensions
  scale: number
  position: Point
  /** When provided, reads live transform (for DOM-first pan/zoom). */
  scaleRef?: RefObject<number>
  positionRef?: RefObject<Point>
}

export function useMouseToImageCoords({
  containerRef,
  imageDimensions,
  scale,
  position,
  scaleRef,
  positionRef,
}: UseMouseToImageCoordsProps) {
  /**
   * Convert a mouse event to image coordinates
   * Returns null if the container is not ready or image not loaded
   */
  const getImageCoordsFromEvent = useCallback(
    (e: React.MouseEvent): Point | null => {
      if (!containerRef.current || imageDimensions.width === 0) {
        return null
      }

      const containerRect = containerRef.current.getBoundingClientRect()
      const viewportX = e.clientX - containerRect.left
      const viewportY = e.clientY - containerRect.top

      return viewportToImageCoordinates(
        new Point(viewportX, viewportY),
        {
          width: containerRect.width,
          height: containerRect.height,
        },
        imageDimensions,
        scaleRef?.current ?? scale,
        positionRef?.current ?? position
      )
    },
    [containerRef, imageDimensions, scale, position, scaleRef, positionRef]
  )

  return { getImageCoordsFromEvent }
}
