import type { CropPoint } from "./crossSectionPolygon"

const INK_THRESHOLD = 155
const MIN_CENTERLINE_RADIUS = 1.25
const JUNCTION_CAPTURE_RADIUS = 12
const MAX_JUNCTION_CAPTURE_RADIUS = 30
const JUNCTION_EXIT_PROGRESS = 5
const JUNCTION_PROBE_RADIUS = 6
const JUNCTION_ANGLE_SAMPLES = 32
const JUNCTION_MIN_CLUSTER_SAMPLES = 2
const FEATURE_OVER_RIDGE_SLACK_PX = 2
const MIN_ZOOM_SNAP_RADIUS = 4
const MAX_ZOOM_SNAP_RADIUS = 15
const SNAP_SCREEN_PX = 14

/** Image-pixel search radius that stays about 14 screen pixels, clamped to 4–15. */
export function zoomSnapRadius(viewerScale: number, resolutionScale: number = 1): number {
  const safeResolution = Math.max(1, resolutionScale)
  return Math.max(
    MIN_ZOOM_SNAP_RADIUS / safeResolution,
    Math.min(MAX_ZOOM_SNAP_RADIUS, SNAP_SCREEN_PX / Math.max(viewerScale, 0.05))
  )
}

function pointDistance(first: CropPoint, second: CropPoint): number {
  return Math.hypot(first[0] - second[0], first[1] - second[1])
}

/**
 * Prefer a raster feature only when it is essentially as close as the stroke
 * under the cursor. A hatch or letter a few pixels away must not win.
 */
function preferNearbyFeature(
  feature: CropPoint | null,
  ridge: CropPoint | null,
  cursor: CropPoint,
  searchRadius: number
): CropPoint | null {
  if (feature && ridge) {
    const slack = Math.min(FEATURE_OVER_RIDGE_SLACK_PX, searchRadius * 0.25)
    return pointDistance(feature, cursor) <= pointDistance(ridge, cursor) + slack ? feature : ridge
  }
  return feature ?? ridge
}

export interface CenterlineMap {
  width: number
  height: number
  distances: Float32Array
  ink: Uint8Array
}

export interface LineTangent {
  x: number
  y: number
  confidence: number
}

export interface SmartSnapContinuation {
  point: CropPoint
  tangent: LineTangent
}

export interface SmartSnapResult {
  point: CropPoint
  continuation: SmartSnapContinuation | null
  isJunction: boolean
  usedContinuation: boolean
  mode: SnapMode
}

export type SnapMode = "free" | "scan" | "junction" | "orthogonal" | "continuation"

interface CenterlineCandidate {
  point: CropPoint
  distanceSquared: number
  strokeRadius: number
  isJunction: boolean
}

export function buildCenterlineMap(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): CenterlineMap {
  const distances = new Float32Array(width * height)
  const ink = new Uint8Array(width * height)
  const infinity = 1_000_000

  for (let index = 0; index < distances.length; index += 1) {
    const pixel = index * 4
    const luminance = rgba[pixel] * 0.2126 + rgba[pixel + 1] * 0.7152 + rgba[pixel + 2] * 0.0722
    if (luminance < INK_THRESHOLD) {
      ink[index] = 1
      distances[index] = infinity
    } else {
      distances[index] = 0
    }
  }

  const diagonal = Math.SQRT2
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x
      if (distances[index] === 0) continue
      let distance = distances[index]
      if (x > 0) distance = Math.min(distance, distances[index - 1] + 1)
      if (y > 0) distance = Math.min(distance, distances[index - width] + 1)
      if (x > 0 && y > 0) distance = Math.min(distance, distances[index - width - 1] + diagonal)
      if (x + 1 < width && y > 0)
        distance = Math.min(distance, distances[index - width + 1] + diagonal)
      distances[index] = distance
    }
  }

  for (let y = height - 1; y >= 0; y -= 1) {
    for (let x = width - 1; x >= 0; x -= 1) {
      const index = y * width + x
      if (distances[index] === 0) continue
      let distance = distances[index]
      if (x + 1 < width) distance = Math.min(distance, distances[index + 1] + 1)
      if (y + 1 < height) distance = Math.min(distance, distances[index + width] + 1)
      if (x + 1 < width && y + 1 < height) {
        distance = Math.min(distance, distances[index + width + 1] + diagonal)
      }
      if (x > 0 && y + 1 < height) {
        distance = Math.min(distance, distances[index + width - 1] + diagonal)
      }
      distances[index] = distance
    }
  }

  return { width, height, distances, ink }
}

function isLocalMaximum(map: CenterlineMap, x: number, y: number): boolean {
  const value = map.distances[y * map.width + x]
  for (let offsetY = -1; offsetY <= 1; offsetY += 1) {
    for (let offsetX = -1; offsetX <= 1; offsetX += 1) {
      if (offsetX === 0 && offsetY === 0) continue
      const neighborX = x + offsetX
      const neighborY = y + offsetY
      if (
        neighborX >= 0 &&
        neighborX < map.width &&
        neighborY >= 0 &&
        neighborY < map.height &&
        map.distances[neighborY * map.width + neighborX] > value
      ) {
        return false
      }
    }
  }
  return true
}

function findCenterlineCandidate(
  map: CenterlineMap,
  point: CropPoint,
  searchRadius: number = 15
): CropPoint | null {
  const minX = Math.max(0, Math.floor(point[0] - searchRadius))
  const maxX = Math.min(map.width - 1, Math.ceil(point[0] + searchRadius))
  const minY = Math.max(0, Math.floor(point[1] - searchRadius))
  const maxY = Math.min(map.height - 1, Math.ceil(point[1] + searchRadius))
  let best: CropPoint | null = null
  let bestDistanceSquared = Number.POSITIVE_INFINITY
  let bestStrokeRadius = 0

  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const strokeRadius = map.distances[y * map.width + x]
      const distanceSquared = (x - point[0]) ** 2 + (y - point[1]) ** 2
      if (
        distanceSquared > searchRadius ** 2 ||
        strokeRadius < MIN_CENTERLINE_RADIUS ||
        !isLocalMaximum(map, x, y)
      ) {
        continue
      }
      if (
        distanceSquared < bestDistanceSquared ||
        (distanceSquared === bestDistanceSquared && strokeRadius > bestStrokeRadius)
      ) {
        best = [x, y]
        bestDistanceSquared = distanceSquared
        bestStrokeRadius = strokeRadius
      }
    }
  }

  return best
}

function findCenterlineCandidates(
  map: CenterlineMap,
  point: CropPoint,
  searchRadius: number
): CenterlineCandidate[] {
  const minX = Math.max(0, Math.floor(point[0] - searchRadius))
  const maxX = Math.min(map.width - 1, Math.ceil(point[0] + searchRadius))
  const minY = Math.max(0, Math.floor(point[1] - searchRadius))
  const maxY = Math.min(map.height - 1, Math.ceil(point[1] + searchRadius))
  const candidates: CenterlineCandidate[] = []

  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const strokeRadius = map.distances[y * map.width + x]
      const distanceSquared = (x - point[0]) ** 2 + (y - point[1]) ** 2
      if (
        distanceSquared > searchRadius ** 2 ||
        strokeRadius < MIN_CENTERLINE_RADIUS ||
        !isLocalMaximum(map, x, y)
      ) {
        continue
      }
      candidates.push({
        point: [x, y],
        distanceSquared,
        strokeRadius,
        isJunction: isRasterFeatureCandidate(map, x, y),
      })
    }
  }
  return candidates
}

function estimateLineTangent(map: CenterlineMap, point: CropPoint): LineTangent | null {
  const neighborhood = findCenterlineCandidates(map, point, 6).filter(
    (candidate) => !candidate.isJunction
  )
  if (neighborhood.length < 3) return null

  const meanX =
    neighborhood.reduce((sum, candidate) => sum + candidate.point[0], 0) / neighborhood.length
  const meanY =
    neighborhood.reduce((sum, candidate) => sum + candidate.point[1], 0) / neighborhood.length
  let xx = 0
  let xy = 0
  let yy = 0
  neighborhood.forEach((candidate) => {
    const x = candidate.point[0] - meanX
    const y = candidate.point[1] - meanY
    xx += x * x
    xy += x * y
    yy += y * y
  })
  const trace = xx + yy
  if (trace === 0) return null
  const determinant = xx * yy - xy * xy
  const discriminant = Math.sqrt(Math.max(0, trace * trace - 4 * determinant))
  const largest = (trace + discriminant) / 2
  const smallest = (trace - discriminant) / 2
  const confidence = (largest - smallest) / trace
  if (confidence < 0.72) return null

  const x =
    xy === 0 ?
      xx >= yy ?
        1
      : 0
    : largest - yy
  const y =
    xy === 0 ?
      xx >= yy ?
        0
      : 1
    : xy
  const length = Math.hypot(x, y)
  return length ? { x: x / length, y: y / length, confidence } : null
}

function isRasterFeatureCandidate(map: CenterlineMap, x: number, y: number): boolean {
  const directions: number[] = []
  for (let directionY = -1; directionY <= 1; directionY += 1) {
    for (let directionX = -1; directionX <= 1; directionX += 1) {
      if (directionX === 0 && directionY === 0) continue
      const neighborX = x + directionX
      const neighborY = y + directionY
      if (
        neighborX >= 0 &&
        neighborX < map.width &&
        neighborY >= 0 &&
        neighborY < map.height &&
        map.distances[neighborY * map.width + neighborX] >= MIN_CENTERLINE_RADIUS &&
        isLocalMaximum(map, neighborX, neighborY)
      ) {
        directions.push((directionY + 1) * 3 + directionX + 1)
      }
    }
  }
  if (directions.length >= 3) return true
  if (directions.length !== 2) return false

  const [first, second] = directions
  const firstX = (first % 3) - 1
  const firstY = Math.floor(first / 3) - 1
  const secondX = (second % 3) - 1
  const secondY = Math.floor(second / 3) - 1
  return firstX + secondX !== 0 || firstY + secondY !== 0
}

function findRasterFeatureSnap(
  map: CenterlineMap,
  point: CropPoint,
  searchRadius: number
): CropPoint | null {
  const minX = Math.max(0, Math.floor(point[0] - searchRadius))
  const maxX = Math.min(map.width - 1, Math.ceil(point[0] + searchRadius))
  const minY = Math.max(0, Math.floor(point[1] - searchRadius))
  const maxY = Math.min(map.height - 1, Math.ceil(point[1] + searchRadius))
  let best: CropPoint | null = null
  let bestDistanceSquared = Number.POSITIVE_INFINITY

  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const distanceSquared = (x - point[0]) ** 2 + (y - point[1]) ** 2
      if (
        distanceSquared > searchRadius ** 2 ||
        map.distances[y * map.width + x] < MIN_CENTERLINE_RADIUS ||
        !isLocalMaximum(map, x, y) ||
        !isRasterFeatureCandidate(map, x, y)
      ) {
        continue
      }
      if (distanceSquared < bestDistanceSquared) {
        best = [x, y]
        bestDistanceSquared = distanceSquared
      }
    }
  }
  return best
}

export function alignToPolygonAxis(
  point: CropPoint,
  polygonPoints: CropPoint[],
  excludedIndex: number | null,
  tolerance: number = 8
): CropPoint | null {
  let best: CropPoint | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  polygonPoints.forEach((candidate, index) => {
    if (index === excludedIndex) return
    if (Math.abs(candidate[0] - point[0]) <= tolerance) {
      const aligned: CropPoint = [candidate[0], point[1]]
      const distance = Math.abs(candidate[0] - point[0])
      if (distance < bestDistance) {
        best = aligned
        bestDistance = distance
      }
    }
    if (Math.abs(candidate[1] - point[1]) <= tolerance) {
      const aligned: CropPoint = [point[0], candidate[1]]
      const distance = Math.abs(candidate[1] - point[1])
      if (distance < bestDistance) {
        best = aligned
        bestDistance = distance
      }
    }
  })
  return best
}

/** Return the closest nearby thick-stroke center, otherwise preserve the original point. */
export function snapToCenterline(
  map: CenterlineMap,
  point: CropPoint,
  searchRadius: number = 15
): CropPoint {
  return findCenterlineCandidate(map, point, searchRadius) ?? point
}

/** Resolve smart snapping in priority order: nearby feature, centerline, then polygon axis. */
export function smartSnap(
  map: CenterlineMap,
  point: CropPoint,
  polygonPoints: CropPoint[],
  excludedIndex: number | null,
  searchRadius: number = 15,
  orthogonalFirst: boolean = false,
  axisTolerance: number = 8
): CropPoint {
  const axisAlignment = alignToPolygonAxis(
    point,
    polygonPoints,
    excludedIndex,
    Math.min(axisTolerance, searchRadius)
  )
  if (orthogonalFirst && axisAlignment) return axisAlignment
  return (
    preferNearbyFeature(
      findRasterFeatureSnap(map, point, searchRadius),
      findCenterlineCandidate(map, point, searchRadius),
      point,
      searchRadius
    ) ??
    axisAlignment ??
    point
  )
}

export function getSmartSnapContinuation(
  map: CenterlineMap,
  point: CropPoint
): SmartSnapContinuation | null {
  const candidate = findCenterlineCandidate(map, point)
  if (!candidate) return null
  const tangent = estimateLineTangent(map, candidate)
  return tangent ? { point: candidate, tangent } : null
}

function cursorFollowsContinuation(point: CropPoint, continuation: SmartSnapContinuation): boolean {
  const x = point[0] - continuation.point[0]
  const y = point[1] - continuation.point[1]
  const length = Math.hypot(x, y)
  if (length < 8) return true
  return Math.abs((x * continuation.tangent.x + y * continuation.tangent.y) / length) >= 0.75
}

interface InkContinuationCandidate {
  point: CropPoint
  offAxis: number
  score: number
}

function findInkContinuationCandidate(
  map: CenterlineMap,
  point: CropPoint,
  continuation: SmartSnapContinuation,
  searchRadius: number
): InkContinuationCandidate | null {
  const minX = Math.max(0, Math.floor(point[0] - searchRadius))
  const maxX = Math.min(map.width - 1, Math.ceil(point[0] + searchRadius))
  const minY = Math.max(0, Math.floor(point[1] - searchRadius))
  const maxY = Math.min(map.height - 1, Math.ceil(point[1] + searchRadius))
  const cursorProjection =
    (point[0] - continuation.point[0]) * continuation.tangent.x +
    (point[1] - continuation.point[1]) * continuation.tangent.y
  let best: InkContinuationCandidate | null = null

  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      if (!map.ink[y * map.width + x]) continue
      const cursorDistanceSquared = (x - point[0]) ** 2 + (y - point[1]) ** 2
      if (cursorDistanceSquared > searchRadius ** 2) continue

      const offsetX = x - continuation.point[0]
      const offsetY = y - continuation.point[1]
      const projection = offsetX * continuation.tangent.x + offsetY * continuation.tangent.y
      if (cursorProjection * projection < 0) continue
      const offAxis = Math.abs(offsetX * continuation.tangent.y - offsetY * continuation.tangent.x)
      if (offAxis > 5) continue

      const score = cursorDistanceSquared + offAxis ** 2 * 6
      if (!best || score < best.score) best = { point: [x, y], offAxis, score }
    }
  }
  return best
}

function inkJunctionBranchCount(map: CenterlineMap, x: number, y: number): number {
  const localStrokeRadius = map.distances[y * map.width + x]
  const probeRadius = Math.max(
    JUNCTION_PROBE_RADIUS,
    Math.min(18, Math.ceil(localStrokeRadius * 2.5))
  )
  const ring = Array.from({ length: JUNCTION_ANGLE_SAMPLES }, (_, index) => {
    const angle = (index / JUNCTION_ANGLE_SAMPLES) * Math.PI * 2
    const probeX = Math.round(x + Math.cos(angle) * probeRadius)
    const probeY = Math.round(y + Math.sin(angle) * probeRadius)
    for (let offsetY = -1; offsetY <= 1; offsetY += 1) {
      for (let offsetX = -1; offsetX <= 1; offsetX += 1) {
        const sampleX = probeX + offsetX
        const sampleY = probeY + offsetY
        if (
          sampleX >= 0 &&
          sampleX < map.width &&
          sampleY >= 0 &&
          sampleY < map.height &&
          map.ink[sampleY * map.width + sampleX]
        ) {
          return true
        }
      }
    }
    return false
  })
  const firstGap = ring.findIndex((sample) => !sample)
  if (firstGap === -1) return 0

  let branches = 0
  let clusterLength = 0
  for (let offset = 1; offset <= JUNCTION_ANGLE_SAMPLES; offset += 1) {
    const sample = ring[(firstGap + offset) % JUNCTION_ANGLE_SAMPLES]
    if (sample) {
      clusterLength += 1
    } else {
      if (clusterLength >= JUNCTION_MIN_CLUSTER_SAMPLES) branches += 1
      clusterLength = 0
    }
  }
  return branches
}

function findInkJunction(
  map: CenterlineMap,
  point: CropPoint,
  searchRadius: number
): CropPoint | null {
  const minX = Math.max(0, Math.floor(point[0] - searchRadius))
  const maxX = Math.min(map.width - 1, Math.ceil(point[0] + searchRadius))
  const minY = Math.max(0, Math.floor(point[1] - searchRadius))
  const maxY = Math.min(map.height - 1, Math.ceil(point[1] + searchRadius))
  const candidates: Array<{ x: number; y: number; branches: number; clearance: number }> = []

  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const distanceSquared = (x - point[0]) ** 2 + (y - point[1]) ** 2
      const branches = map.ink[y * map.width + x] ? inkJunctionBranchCount(map, x, y) : 0
      if (distanceSquared > searchRadius ** 2 || branches < 3) {
        continue
      }
      candidates.push({ x, y, branches, clearance: map.distances[y * map.width + x] })
    }
  }
  if (!candidates.length) return null

  const candidateByCoordinate = new Map(
    candidates.map((candidate) => [`${candidate.x},${candidate.y}`, candidate])
  )
  const clusters: (typeof candidates)[] = []
  const visited = new Set<string>()

  candidates.forEach((candidate) => {
    const key = `${candidate.x},${candidate.y}`
    if (visited.has(key)) return
    const cluster: (typeof candidates)[number][] = []
    const queue = [candidate]
    visited.add(key)
    while (queue.length) {
      const current = queue.pop()!
      cluster.push(current)
      for (let offsetY = -1; offsetY <= 1; offsetY += 1) {
        for (let offsetX = -1; offsetX <= 1; offsetX += 1) {
          if (offsetX === 0 && offsetY === 0) continue
          const neighborKey = `${current.x + offsetX},${current.y + offsetY}`
          const neighbor = candidateByCoordinate.get(neighborKey)
          if (neighbor && !visited.has(neighborKey)) {
            visited.add(neighborKey)
            queue.push(neighbor)
          }
        }
      }
    }
    clusters.push(cluster)
  })

  const scoreCluster = (cluster: (typeof candidates)[number][]) => {
    const weighted = cluster.reduce(
      (total, candidate) => {
        const weight = candidate.branches ** 2 * (1 + candidate.clearance)
        return {
          x: total.x + candidate.x * weight,
          y: total.y + candidate.y * weight,
          weight: total.weight + weight,
        }
      },
      { x: 0, y: 0, weight: 0 }
    )
    const center = { x: weighted.x / weighted.weight, y: weighted.y / weighted.weight }
    const cursorDistanceSquared = (center.x - point[0]) ** 2 + (center.y - point[1]) ** 2
    return {
      center,
      score: weighted.weight / (1 + cursorDistanceSquared / searchRadius ** 2),
    }
  }
  const cluster = clusters.reduce((best, candidate) =>
    scoreCluster(candidate).score > scoreCluster(best).score ? candidate : best
  )
  const maximumRadius = Math.max(...cluster.map((candidate) => candidate.clearance))
  const coreCandidates = cluster.filter((candidate) => candidate.clearance >= maximumRadius * 0.7)
  const center = scoreCluster(coreCandidates).center
  const medoid = coreCandidates.reduce((best, candidate) => {
    const bestDistance = (best.x - center.x) ** 2 + (best.y - center.y) ** 2
    const candidateDistance = (candidate.x - center.x) ** 2 + (candidate.y - center.y) ** 2
    return candidateDistance < bestDistance ? candidate : best
  })
  const captureRadius = Math.min(
    searchRadius,
    Math.max(JUNCTION_CAPTURE_RADIUS, Math.min(MAX_JUNCTION_CAPTURE_RADIUS, maximumRadius * 3))
  )
  if (Math.hypot(medoid.x - point[0], medoid.y - point[1]) > captureRadius) return null
  return [medoid.x, medoid.y] as CropPoint
}

/**
 * Snap to the most continuous nearby ridge when a stable incoming line direction is known.
 * Junctions intentionally lose their normal priority, preventing an endpoint from locking
 * to a crossing while the pointer continues along the incoming stroke.
 */
export function smartSnapWithContinuation(
  map: CenterlineMap,
  point: CropPoint,
  continuation: SmartSnapContinuation | null,
  searchRadius: number = 15
): SmartSnapResult {
  if (continuation && cursorFollowsContinuation(point, continuation)) {
    const junction = findInkJunction(map, point, MAX_JUNCTION_CAPTURE_RADIUS)
    const cursorProjection =
      (point[0] - continuation.point[0]) * continuation.tangent.x +
      (point[1] - continuation.point[1]) * continuation.tangent.y
    const direction = Math.sign(cursorProjection) || 1
    const junctionProgress =
      junction ?
        ((junction[0] - continuation.point[0]) * continuation.tangent.x +
          (junction[1] - continuation.point[1]) * continuation.tangent.y) *
        direction
      : 0
    const cursorProgress = cursorProjection * direction
    if (
      junction &&
      junctionProgress - cursorProgress <= JUNCTION_CAPTURE_RADIUS &&
      junctionProgress - cursorProgress >= -JUNCTION_EXIT_PROGRESS
    ) {
      return {
        point: junction,
        continuation,
        isJunction: true,
        usedContinuation: false,
        mode: "junction",
      }
    }

    const guidedCandidate = findCenterlineCandidates(map, point, searchRadius)
      .filter((candidate) => !candidate.isJunction)
      .map((candidate) => {
        const offsetX = candidate.point[0] - continuation.point[0]
        const offsetY = candidate.point[1] - continuation.point[1]
        const offAxis = Math.abs(
          offsetX * continuation.tangent.y - offsetY * continuation.tangent.x
        )
        const tangent = estimateLineTangent(map, candidate.point)
        const tangentPenalty =
          tangent ?
            (1 -
              Math.abs(tangent.x * continuation.tangent.x + tangent.y * continuation.tangent.y)) *
            searchRadius ** 2
          : searchRadius ** 2
        return {
          candidate,
          score: candidate.distanceSquared + offAxis ** 2 * 3 + tangentPenalty * 2,
          tangent,
        }
      })
      .sort((first, second) => first.score - second.score)[0]
    const inkCandidate = findInkContinuationCandidate(map, point, continuation, searchRadius)

    const guidedOffAxis =
      guidedCandidate ?
        Math.abs(
          (guidedCandidate.candidate.point[0] - continuation.point[0]) * continuation.tangent.y -
            (guidedCandidate.candidate.point[1] - continuation.point[1]) * continuation.tangent.x
        )
      : Number.POSITIVE_INFINITY

    if (inkCandidate && inkCandidate.offAxis + 0.25 < guidedOffAxis) {
      return {
        point: inkCandidate.point,
        continuation,
        isJunction: false,
        usedContinuation: true,
        mode: "continuation",
      }
    }

    if (guidedCandidate) {
      return {
        point: guidedCandidate.candidate.point,
        continuation:
          guidedCandidate.tangent ?
            { point: guidedCandidate.candidate.point, tangent: guidedCandidate.tangent }
          : continuation,
        isJunction: false,
        usedContinuation: true,
        mode: "continuation",
      }
    }
  }

  const feature = findRasterFeatureSnap(map, point, searchRadius)
  const ridge = findCenterlineCandidate(map, point, searchRadius)
  if (!continuation) {
    const junction = findInkJunction(map, point, searchRadius)
    const ridgeDistance = ridge ? pointDistance(ridge, point) : Number.POSITIVE_INFINITY
    const slack = Math.min(FEATURE_OVER_RIDGE_SLACK_PX, searchRadius * 0.25)
    if (junction && pointDistance(junction, point) <= ridgeDistance + slack) {
      return {
        point: junction,
        continuation: null,
        isJunction: true,
        usedContinuation: false,
        mode: "junction",
      }
    }
  }

  const centerline = preferNearbyFeature(feature, ridge, point, searchRadius)
  if (!centerline) {
    return {
      point,
      continuation: null,
      isJunction: false,
      usedContinuation: false,
      mode: "free",
    }
  }
  const isJunction = feature !== null && centerline === feature
  const tangent = isJunction ? null : estimateLineTangent(map, centerline)
  return {
    point: centerline,
    continuation: tangent ? { point: centerline, tangent } : null,
    isJunction,
    usedContinuation: false,
    mode: isJunction ? "junction" : "scan",
  }
}
