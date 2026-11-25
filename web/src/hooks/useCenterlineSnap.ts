import { useEffect, useState } from "react"

import type { CropRect } from "../types/workflow"
import {
  alignToPolygonAxis,
  buildCenterlineMap,
  type CenterlineMap,
  smartSnap,
  type SmartSnapContinuation,
  type SmartSnapResult,
  smartSnapWithContinuation,
} from "../utils/centerlineSnap"
import type { CropPoint } from "../utils/crossSectionPolygon"
import { type PdfPageSource, renderPdfCropCanvas } from "../utils/pdfRenderer"

export type CenterlineSnapStatus = "idle" | "building" | "ready" | "unavailable"

interface SnapMapState {
  map: CenterlineMap
  scale: number
}

export function useCenterlineSnap(
  imageUrl: string,
  rect: CropRect | null,
  pdfSource?: PdfPageSource | null
) {
  const [snapState, setSnapState] = useState<SnapMapState | null>(null)
  const [status, setStatus] = useState<CenterlineSnapStatus>("idle")

  useEffect(() => {
    if (!rect) {
      setSnapState(null)
      setStatus("idle")
      return
    }

    let cancelled = false
    setStatus("building")

    if (pdfSource) {
      void renderPdfCropCanvas(pdfSource, rect, { willReadFrequently: true })
        .then(({ canvas, ctx, scale }) => {
          if (cancelled) return
          const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
          if (cancelled) return
          setSnapState({
            map: buildCenterlineMap(imageData.data, canvas.width, canvas.height),
            scale,
          })
          setStatus("ready")
        })
        .catch(() => {
          if (!cancelled) {
            setSnapState(null)
            setStatus("unavailable")
          }
        })

      return () => {
        cancelled = true
      }
    }

    const image = new Image()
    image.onload = () => {
      try {
        const canvas = document.createElement("canvas")
        canvas.width = Math.round(rect.width)
        canvas.height = Math.round(rect.height)
        const context = canvas.getContext("2d", { willReadFrequently: true })
        if (!context) throw new Error("Canvas context unavailable")
        context.drawImage(
          image,
          rect.x,
          rect.y,
          rect.width,
          rect.height,
          0,
          0,
          rect.width,
          rect.height
        )
        const imageData = context.getImageData(0, 0, canvas.width, canvas.height)
        if (cancelled) return
        setSnapState({
          map: buildCenterlineMap(imageData.data, canvas.width, canvas.height),
          scale: 1,
        })
        setStatus("ready")
      } catch {
        if (!cancelled) {
          setSnapState(null)
          setStatus("unavailable")
        }
      }
    }
    image.onerror = () => {
      if (!cancelled) {
        setSnapState(null)
        setStatus("unavailable")
      }
    }
    image.src = imageUrl

    return () => {
      cancelled = true
    }
  }, [imageUrl, pdfSource, rect])

  const resolutionScale = snapState?.scale ?? 1

  return {
    status,
    scale: resolutionScale,
    snapPoint: (
      point: CropPoint,
      polygonPoints: CropPoint[],
      excludedIndex: number | null,
      orthogonalFirst: boolean,
      searchRadius: number = 15
    ): CropPoint => {
      if (!snapState) {
        return orthogonalFirst ?
            (alignToPolygonAxis(point, polygonPoints, excludedIndex, Math.min(8, searchRadius)) ??
              point)
          : point
      }
      const { map, scale } = snapState
      if (scale === 1) {
        return smartSnap(map, point, polygonPoints, excludedIndex, searchRadius, orthogonalFirst)
      }
      const scaledPoint: CropPoint = [point[0] * scale, point[1] * scale]
      const scaledPolygon: CropPoint[] = polygonPoints.map(([x, y]) => [x * scale, y * scale])
      const snapped = smartSnap(
        map,
        scaledPoint,
        scaledPolygon,
        excludedIndex,
        Math.max(4, searchRadius * scale),
        orthogonalFirst,
        8 * scale
      )
      return [snapped[0] / scale, snapped[1] / scale]
    },
    snapPointWithContinuation: (
      point: CropPoint,
      polygonPoints: CropPoint[],
      excludedIndex: number | null,
      orthogonalFirst: boolean,
      continuation: SmartSnapContinuation | null,
      searchRadius: number = 15
    ): SmartSnapResult => {
      const axisAlignment = alignToPolygonAxis(
        point,
        polygonPoints,
        excludedIndex,
        Math.min(8, searchRadius)
      )
      if (orthogonalFirst && axisAlignment) {
        return {
          point: axisAlignment,
          continuation: null,
          isJunction: false,
          usedContinuation: false,
          mode: "orthogonal" as const,
        }
      }
      if (!snapState) {
        return {
          point,
          continuation: null,
          isJunction: false,
          usedContinuation: false,
          mode: "free" as const,
        }
      }
      const { map, scale } = snapState
      if (scale === 1) {
        return smartSnapWithContinuation(map, point, continuation, searchRadius)
      }
      const scaledContinuation: SmartSnapContinuation | null =
        continuation ?
          {
            point: [continuation.point[0] * scale, continuation.point[1] * scale],
            tangent: continuation.tangent,
          }
        : null
      const result = smartSnapWithContinuation(
        map,
        [point[0] * scale, point[1] * scale],
        scaledContinuation,
        Math.max(4, searchRadius * scale)
      )
      return {
        ...result,
        point: [result.point[0] / scale, result.point[1] / scale],
        continuation:
          result.continuation ?
            {
              point: [result.continuation.point[0] / scale, result.continuation.point[1] / scale],
              tangent: result.continuation.tangent,
            }
          : null,
      }
    },
  }
}
