import type { CrossSectionFeature, CrossSectionFeatureCollection } from "../types/workflow"

export type CropPoint = [number, number]

function isSamePoint(a: CropPoint, b: CropPoint): boolean {
  return a[0] === b[0] && a[1] === b[1]
}

export interface SanitizedProfileRing {
  points: CropPoint[]
  removedVertices: number
  error?: string
}

function squaredDistance(a: CropPoint, b: CropPoint): number {
  return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2
}

function distanceToSegment(point: CropPoint, start: CropPoint, end: CropPoint): number {
  const dx = end[0] - start[0]
  const dy = end[1] - start[1]
  const lengthSquared = dx ** 2 + dy ** 2
  if (lengthSquared === 0) return Math.sqrt(squaredDistance(point, start))
  const t = Math.max(
    0,
    Math.min(1, ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / lengthSquared)
  )
  return Math.hypot(point[0] - (start[0] + t * dx), point[1] - (start[1] + t * dy))
}

function signedArea(points: CropPoint[]): number {
  return points.reduce((sum, point, index) => {
    const next = points[(index + 1) % points.length]
    return sum + point[0] * next[1] - next[0] * point[1]
  }, 0)
}

function removeConsecutiveDuplicates(points: CropPoint[], tolerance: number): CropPoint[] {
  const toleranceSquared = tolerance ** 2
  return points.reduce<CropPoint[]>(
    (cleaned, point) =>
      (
        cleaned.length === 0 ||
        squaredDistance(cleaned[cleaned.length - 1], point) > toleranceSquared
      ) ?
        [...cleaned, point]
      : cleaned,
    []
  )
}

function removeCollinearPoints(points: CropPoint[], tolerance: number): CropPoint[] {
  let current = points
  let changed = true
  while (changed && current.length > 3) {
    changed = false
    current = current.filter((point, index) => {
      const previous = current[(index - 1 + current.length) % current.length]
      const next = current[(index + 1) % current.length]
      const removable = distanceToSegment(point, previous, next) <= tolerance
      changed ||= removable
      return !removable
    })
  }
  return current
}

function simplifyOpenPath(points: CropPoint[], tolerance: number): CropPoint[] {
  if (points.length <= 2) return points
  const start = points[0]
  const end = points[points.length - 1]
  let maxDistance = 0
  let splitIndex = 0
  for (let index = 1; index < points.length - 1; index += 1) {
    const distance = distanceToSegment(points[index], start, end)
    if (distance > maxDistance) {
      maxDistance = distance
      splitIndex = index
    }
  }
  if (maxDistance <= tolerance) return [start, end]
  const left = simplifyOpenPath(points.slice(0, splitIndex + 1), tolerance)
  const right = simplifyOpenPath(points.slice(splitIndex), tolerance)
  return [...left.slice(0, -1), ...right]
}

function simplifyClosedPath(points: CropPoint[], tolerance: number): CropPoint[] {
  let startIndex = 0
  let endIndex = 0
  for (let index = 1; index < points.length; index += 1) {
    if (points[index][0] < points[startIndex][0]) startIndex = index
    if (points[index][0] > points[endIndex][0]) endIndex = index
  }
  if (startIndex === endIndex) {
    for (let index = 1; index < points.length; index += 1) {
      if (points[index][1] < points[startIndex][1]) startIndex = index
      if (points[index][1] > points[endIndex][1]) endIndex = index
    }
  }
  const ordered = [...points.slice(startIndex), ...points.slice(0, startIndex)]
  const split = (endIndex - startIndex + points.length) % points.length
  const firstPath = simplifyOpenPath(ordered.slice(0, split + 1), tolerance)
  const secondPath = simplifyOpenPath([...ordered.slice(split), ordered[0]], tolerance)
  return [...firstPath.slice(0, -1), ...secondPath.slice(0, -1)]
}

function orientation(a: CropPoint, b: CropPoint, c: CropPoint): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}

function hasSelfIntersection(points: CropPoint[]): boolean {
  for (let first = 0; first < points.length; first += 1) {
    const firstNext = (first + 1) % points.length
    for (let second = first + 1; second < points.length; second += 1) {
      const secondNext = (second + 1) % points.length
      if (
        first === second ||
        firstNext === second ||
        secondNext === first ||
        (first === 0 && secondNext === 0)
      ) {
        continue
      }
      const a = orientation(points[first], points[firstNext], points[second])
      const b = orientation(points[first], points[firstNext], points[secondNext])
      const c = orientation(points[second], points[secondNext], points[first])
      const d = orientation(points[second], points[secondNext], points[firstNext])
      if (a * b < 0 && c * d < 0) return true
    }
  }
  return false
}

/**
 * Simplify a pixel-derived ring for metre-space preview and IFC export.
 *
 * The editor keeps the original drawing contour; this only removes geometry
 * that is smaller than the scan resolution so triangulation remains stable.
 */
export function sanitizeProfileRing(
  sourcePoints: CropPoint[],
  pixelSizeM: number
): SanitizedProfileRing {
  const sourceVertexCount = sourcePoints.length
  const source = [...sourcePoints]
  while (source.length > 1 && isSamePoint(source[0], source[source.length - 1])) {
    source.pop()
  }
  if (!Number.isFinite(pixelSizeM) || pixelSizeM <= 0) {
    return { points: [], removedVertices: source.length, error: "Ungültiger Querschnittsmaßstab." }
  }
  if (source.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y))) {
    return { points: [], removedVertices: source.length, error: "Profil enthält ungültige Punkte." }
  }

  const cleaned = removeCollinearPoints(
    removeConsecutiveDuplicates(source, pixelSizeM * 0.25),
    pixelSizeM * 0.5
  )
  let tolerance = pixelSizeM
  let points = simplifyClosedPath(cleaned, tolerance)
  while (points.length > 512 && tolerance < pixelSizeM * 5) {
    tolerance *= 1.5
    points = simplifyClosedPath(cleaned, tolerance)
  }
  points = removeCollinearPoints(points, pixelSizeM * 0.5)
  const removedVertices = sourceVertexCount - points.length
  if (points.length < 3 || Math.abs(signedArea(points)) < pixelSizeM ** 2) {
    return {
      points: [],
      removedVertices,
      error: "Profil ist nach der Vereinfachung zu klein oder degeneriert.",
    }
  }
  if (hasSelfIntersection(points)) {
    return {
      points: [],
      removedVertices,
      error: "Profil ist selbstschneidend. Bitte in Schritt 6 bearbeiten.",
    }
  }
  return { points: signedArea(points) < 0 ? points.reverse() : points, removedVertices }
}

/** Return an editable, crop-local ring without the duplicated closing point. */
export function getCropLocalRing(feature: CrossSectionFeature): CropPoint[] {
  const [centerX, centerY] = feature.properties.center ?? [0, 0]
  const points = feature.geometry.coordinates[0].map(
    ([x, y]) => [x + centerX, y + centerY] as CropPoint
  )
  return points.length > 1 && isSamePoint(points[0], points[points.length - 1]) ?
      points.slice(0, -1)
    : points
}

/** Replace a feature's polygon with a crop-local ring while retaining its coordinate convention. */
export function withCropLocalRing(
  feature: CrossSectionFeature,
  points: CropPoint[]
): CrossSectionFeature {
  if (points.length < 3) throw new Error("Ein Polygon benötigt mindestens drei Punkte.")
  const [centerX, centerY] = feature.properties.center ?? [0, 0]
  const relativeRing = points.map(([x, y]) => [x - centerX, y - centerY] as CropPoint)
  return {
    ...feature,
    geometry: {
      ...feature.geometry,
      coordinates: [[...relativeRing, relativeRing[0]]],
    },
  }
}

/** Ignored detection regions remain reviewable but must not reach preview or IFC export. */
export function isActiveCrossSectionFeature(feature: CrossSectionFeature): boolean {
  return feature.properties.region_disposition !== "ignore"
}

/** Return only the regions explicitly kept during multi-region review. */
export function getActiveCrossSectionFeatures(
  result: CrossSectionFeatureCollection
): CrossSectionFeatureCollection {
  return {
    ...result,
    features: result.features.filter(isActiveCrossSectionFeature),
  }
}

/**
 * Replace a selected subset with one merged feature at the first selected position.
 * Every unselected feature retains its order and geometry.
 */
export function replaceFeaturesWithMergedFeature(
  result: CrossSectionFeatureCollection,
  selectedIndexes: number[],
  mergedFeature: CrossSectionFeature
): CrossSectionFeatureCollection {
  const selected = new Set(selectedIndexes)
  const firstSelectedIndex = Math.min(...selectedIndexes)
  if (selected.size < 2 || firstSelectedIndex < 0) {
    throw new Error("Für eine Zusammenführung müssen mindestens zwei Bereiche ausgewählt sein.")
  }
  return {
    ...result,
    features: result.features.flatMap((feature, index) => {
      if (!selected.has(index)) return [feature]
      return index === firstSelectedIndex ? [mergedFeature] : []
    }),
  }
}

export function insertPointOnSegment(
  points: CropPoint[],
  segmentIndex: number,
  point: CropPoint
): CropPoint[] {
  return [...points.slice(0, segmentIndex + 1), point, ...points.slice(segmentIndex + 1)]
}

/** Index of the closed-ring edge nearest to a crop-local point. */
export function findClosestSegment(points: CropPoint[], point: CropPoint): number {
  let closestIndex = 0
  let closestDistanceSquared = Number.POSITIVE_INFINITY

  for (let index = 0; index < points.length; index += 1) {
    const start = points[index]
    const end = points[(index + 1) % points.length]
    const segmentX = end[0] - start[0]
    const segmentY = end[1] - start[1]
    const segmentLengthSquared = segmentX * segmentX + segmentY * segmentY
    const projection =
      segmentLengthSquared === 0 ? 0 : (
        Math.max(
          0,
          Math.min(
            1,
            ((point[0] - start[0]) * segmentX + (point[1] - start[1]) * segmentY) /
              segmentLengthSquared
          )
        )
      )
    const closestX = start[0] + projection * segmentX
    const closestY = start[1] + projection * segmentY
    const distanceSquared = (point[0] - closestX) ** 2 + (point[1] - closestY) ** 2
    if (distanceSquared < closestDistanceSquared) {
      closestDistanceSquared = distanceSquared
      closestIndex = index
    }
  }

  return closestIndex
}

export function replacePoint(
  points: CropPoint[],
  pointIndex: number,
  point: CropPoint
): CropPoint[] {
  return points.map((current, index) => (index === pointIndex ? point : current))
}

export function removePoint(points: CropPoint[], pointIndex: number): CropPoint[] {
  if (points.length <= 3) return points
  return points.filter((_, index) => index !== pointIndex)
}

/** Delete an explicit selection only when the closed ring remains a polygon. */
export function removePoints(points: CropPoint[], pointIndexes: Set<number>): CropPoint[] {
  if (!pointIndexes.size || points.length - pointIndexes.size < 3) return points
  return points.filter((_, index) => !pointIndexes.has(index))
}
