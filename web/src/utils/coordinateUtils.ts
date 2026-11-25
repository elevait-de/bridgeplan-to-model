/**
 * Utility functions for coordinate transformations between viewport and image space
 */

import { GEOMETRY_CONFIG } from "../constants"

import { Point } from "./point"

export interface Dimensions {
  width: number
  height: number
}

export interface ViewportBounds {
  left: number
  right: number
  top: number
  bottom: number
}

/**
 * Helper: Calculate image position in viewport
 * Returns the scaled image dimensions and its position in the viewport
 */
export interface ImageInViewport {
  scaledWidth: number
  scaledHeight: number
  leftInViewport: number
  topInViewport: number
}

export function calculateImageInViewport(
  containerDimensions: Dimensions,
  imageDimensions: Dimensions,
  scale: number,
  position: Point
): ImageInViewport {
  const viewportCenterX = containerDimensions.width / 2
  const viewportCenterY = containerDimensions.height / 2

  const scaledWidth = imageDimensions.width * scale
  const scaledHeight = imageDimensions.height * scale
  const imageCenterX = viewportCenterX + position.x
  const imageCenterY = viewportCenterY + position.y
  const leftInViewport = imageCenterX - scaledWidth / 2
  const topInViewport = imageCenterY - scaledHeight / 2

  return {
    scaledWidth,
    scaledHeight,
    leftInViewport,
    topInViewport,
  }
}

/**
 * Calculate the viewport bounds in image coordinates
 */
export function calculateViewportInImageCoordinates(
  containerDimensions: Dimensions,
  imageDimensions: Dimensions,
  scale: number,
  position: Point
): ViewportBounds {
  const { leftInViewport, topInViewport } = calculateImageInViewport(
    containerDimensions,
    imageDimensions,
    scale,
    position
  )

  const imageLeft = (0 - leftInViewport) / scale
  const imageTop = (0 - topInViewport) / scale
  const imageRight = (containerDimensions.width - leftInViewport) / scale
  const imageBottom = (containerDimensions.height - topInViewport) / scale

  return {
    left: Math.round(imageLeft),
    right: Math.round(imageRight),
    top: Math.round(imageTop),
    bottom: Math.round(imageBottom),
  }
}

/**
 * Convert a viewport point to image coordinates
 */
export function viewportToImageCoordinates(
  viewportPoint: Point,
  containerDimensions: Dimensions,
  imageDimensions: Dimensions,
  scale: number,
  position: Point,
  options?: { round?: boolean }
): Point {
  const { leftInViewport, topInViewport } = calculateImageInViewport(
    containerDimensions,
    imageDimensions,
    scale,
    position
  )

  const x = (viewportPoint.x - leftInViewport) / scale
  const y = (viewportPoint.y - topInViewport) / scale

  if (options?.round) {
    return new Point(Math.round(x), Math.round(y))
  }

  return new Point(x, y)
}

/**
 * Calculate the viewport center in image coordinates
 */
export function calculateViewportCenter(
  containerDimensions: Dimensions,
  imageDimensions: Dimensions,
  scale: number,
  position: Point
): Point {
  const viewportCenterX = containerDimensions.width / 2
  const viewportCenterY = containerDimensions.height / 2

  return viewportToImageCoordinates(
    new Point(viewportCenterX, viewportCenterY),
    containerDimensions,
    imageDimensions,
    scale,
    position,
    { round: true }
  )
}

/**
 * Calculate the squared distance between two points (avoids sqrt for performance).
 */
export function distanceSquared(p1: Point, p2: Point): number {
  const delta = p2.sub(p1)
  return delta.dot(delta)
}

/**
 * Calculate the closest point on a line segment to a given point.
 * Also returns the parameter t (0-1) indicating position along the segment.
 *
 * @param point - The point to project onto the segment
 * @param segmentStart - Start point of the line segment
 * @param segmentEnd - End point of the line segment
 * @returns Object with the closest point and parameter t
 */
export function closestPointOnSegment(
  point: Point,
  segmentStart: Point,
  segmentEnd: Point
): { point: Point; t: number } {
  const segmentVec = segmentEnd.sub(segmentStart)
  const lengthSquared = segmentVec.dot(segmentVec)

  if (lengthSquared === 0) {
    // Handle degenerate case (segment is actually a point)
    return { point: segmentStart, t: 0 }
  }

  // Calculate parameter t (0 = start, 1 = end) for closest point
  const pointVec = point.sub(segmentStart)
  const t = Math.max(0, Math.min(1, pointVec.dot(segmentVec) / lengthSquared))

  const closestPoint = segmentStart.add(segmentVec.scale(t))

  return { point: closestPoint, t }
}

/**
 * Find the closest line segment to a point in a LineString.
 *
 * @param point - The point to test
 * @param coordinates - Array of LineString coordinates
 * @param maxDistance - Maximum distance to consider (in pixels)
 * @returns Object with segment index, closest point, and distance, or null if no segment within maxDistance
 */
export function findClosestSegment(
  point: Point,
  coordinates: [number, number][],
  maxDistance: number = GEOMETRY_CONFIG.SEGMENT_PROXIMITY_THRESHOLD
): { segmentIndex: number; closestPoint: Point; distance: number } | null {
  if (coordinates.length < 2) return null

  let minDistance = Infinity
  let closestSegmentIndex = -1
  let bestPoint: Point | null = null

  // Check each line segment
  for (let i = 0; i < coordinates.length - 1; i++) {
    const segmentStart = Point.fromTuple(coordinates[i])
    const segmentEnd = Point.fromTuple(coordinates[i + 1])

    const { point: projectedPoint } = closestPointOnSegment(point, segmentStart, segmentEnd)
    const distance = point.distanceTo(projectedPoint)

    if (distance < minDistance) {
      minDistance = distance
      closestSegmentIndex = i
      bestPoint = projectedPoint
    }
  }

  // Only return if within tolerance
  if (minDistance <= maxDistance && bestPoint) {
    return {
      segmentIndex: closestSegmentIndex,
      closestPoint: bestPoint,
      distance: minDistance,
    }
  }

  return null
}
