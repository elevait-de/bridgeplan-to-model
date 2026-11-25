import type {
  CropRect,
  CrossSectionClosureLine,
  CrossSectionDetectionResponse,
  CrossSectionFeature,
  CrossSectionFeatureCollection,
  CrossSectionPromptPoint,
} from "../../types/workflow"

export type CropWorkflowState = "selecting" | "ready" | "detecting" | "reviewing" | "refining"

export function getCropWorkflowState({
  hasCrop,
  hasResult,
  isDetecting,
  isRefining,
}: {
  hasCrop: boolean
  hasResult: boolean
  isDetecting: boolean
  isRefining: boolean
}): CropWorkflowState {
  if (isRefining) return "refining"
  if (isDetecting) return "detecting"
  if (hasResult) return "reviewing"
  return hasCrop ? "ready" : "selecting"
}

export function getDetectPromptPayload(
  promptPoints: CrossSectionPromptPoint[],
  scale: number = 1
): string {
  const scaled =
    scale === 1 ? promptPoints : (
      promptPoints.map((point) => ({
        ...point,
        x: point.x * scale,
        y: point.y * scale,
      }))
    )
  return JSON.stringify(scaled)
}

/** The line extractor selects enclosed regions from a foreground seed. SAM uses the crop box. */
export function detectionNeedsForegroundPoint(approach: "line" | "sam"): boolean {
  return approach === "line"
}

export function getDetectClosurePayload(
  closureLines: CrossSectionClosureLine[],
  scale: number = 1
): string | null {
  if (!closureLines.length) return null
  const scaled =
    scale === 1 ? closureLines : (
      closureLines.map((line) => ({
        start: { x: line.start.x * scale, y: line.start.y * scale },
        end: { x: line.end.x * scale, y: line.end.y * scale },
      }))
    )
  return JSON.stringify(scaled)
}

export function scaleRing(ring: [number, number][], factor: number): [number, number][] {
  if (factor === 1) return ring
  return ring.map(([x, y]) => [x * factor, y * factor])
}

function scaleFeature(
  feature: CrossSectionFeature,
  factor: number,
  cropScale?: number
): CrossSectionFeature {
  if (factor === 1 && (cropScale === undefined || cropScale === 1)) {
    return feature
  }
  const scaledCenter: [number, number] | undefined =
    feature.properties.center ?
      [feature.properties.center[0] * factor, feature.properties.center[1] * factor]
    : undefined

  return {
    ...feature,
    geometry: {
      ...feature.geometry,
      coordinates: feature.geometry.coordinates.map((ring) => scaleRing(ring, factor)),
    },
    properties: {
      ...feature.properties,
      ...(scaledCenter ? { center: scaledCenter } : {}),
      ...(cropScale !== undefined && cropScale > 1 ? { crop_scale: cropScale } : {}),
    },
  }
}

export function scaleFeatureCollection(
  collection: CrossSectionFeatureCollection,
  factor: number,
  cropScale?: number
): CrossSectionFeatureCollection {
  if (factor === 1 && (cropScale === undefined || cropScale === 1)) {
    return collection
  }
  return {
    ...collection,
    features: collection.features.map((feature) => scaleFeature(feature, factor, cropScale)),
  }
}

export function scaleDetectionResponse(
  response: CrossSectionDetectionResponse,
  factor: number,
  cropScale?: number
): CrossSectionDetectionResponse {
  if (factor === 1 && (cropScale === undefined || cropScale === 1)) {
    return response
  }
  return {
    ...response,
    features: response.features.map((feature) => scaleFeature(feature, factor, cropScale)),
    ...(response.alternatives ?
      {
        alternatives: {
          ...(response.alternatives.contour ?
            {
              contour: scaleFeatureCollection(response.alternatives.contour, factor, cropScale),
            }
          : {}),
          ...(response.alternatives["template-aligned"] ?
            {
              "template-aligned": scaleFeatureCollection(
                response.alternatives["template-aligned"],
                factor,
                cropScale
              ),
            }
          : {}),
          ...(response.alternatives.raw ?
            {
              raw: scaleFeatureCollection(response.alternatives.raw, factor, cropScale),
            }
          : {}),
        },
      }
    : {}),
  }
}

function shiftCropLocalPoint(
  point: { x: number; y: number },
  oldRect: CropRect,
  newRect: CropRect
): { x: number; y: number } | null {
  const x = point.x + (oldRect.x - newRect.x)
  const y = point.y + (oldRect.y - newRect.y)
  if (x < 0 || y < 0 || x > newRect.width || y > newRect.height) return null
  return { x, y }
}

/** Keep crop-local points on the same plan pixels after the orange box moves. */
export function remapCropLocalPoints<T extends { x: number; y: number }>(
  points: T[],
  oldRect: CropRect,
  newRect: CropRect
): T[] {
  return points.flatMap((point) => {
    const shifted = shiftCropLocalPoint(point, oldRect, newRect)
    return shifted ? [{ ...point, x: shifted.x, y: shifted.y }] : []
  })
}

/** Drop a closure line when either endpoint leaves the resized crop. */
export function remapClosureLines(
  lines: CrossSectionClosureLine[],
  oldRect: CropRect,
  newRect: CropRect
): CrossSectionClosureLine[] {
  return lines.flatMap((line) => {
    const start = shiftCropLocalPoint(line.start, oldRect, newRect)
    const end = shiftCropLocalPoint(line.end, oldRect, newRect)
    return start && end ? [{ start, end }] : []
  })
}

/** Decode JSON responses without surfacing a raw SyntaxError on non-JSON server errors. */
export async function readApiJsonPayload<T>(response: Response, fallbackError: string): Promise<T> {
  const raw = await response.text()
  let parsed: unknown = null
  if (raw.trim().length > 0) {
    try {
      parsed = JSON.parse(raw)
    } catch {
      const snippet = raw.trim().slice(0, 200)
      throw new Error(
        response.ok ? fallbackError : `${fallbackError} (HTTP ${response.status}: ${snippet})`
      )
    }
  }
  if (!response.ok) {
    const detail =
      (
        parsed &&
        typeof parsed === "object" &&
        "detail" in parsed &&
        typeof (parsed as { detail?: unknown }).detail === "string"
      ) ?
        (parsed as { detail: string }).detail
      : null
    throw new Error(detail ?? `${fallbackError} (HTTP ${response.status})`)
  }
  if (parsed === null) {
    throw new Error(fallbackError)
  }
  return parsed as T
}
