import { type RefObject, useEffect, useRef } from "react"

import type { Dimensions } from "../utils/coordinateUtils"
import {
  computePdfDetailPatch,
  isDetailPatchSufficient,
  type PdfDetailPatch,
  type PdfDetailSnapshot,
  type PdfPageSource,
  startPdfRegionRender,
} from "../utils/pdfRenderer"

interface UsePdfViewportDetailProps {
  pdfSource: PdfPageSource | null
  containerRef: RefObject<HTMLDivElement | null>
  detailCanvasRef: RefObject<HTMLCanvasElement | null>
  imageDimensions: Dimensions
  scale: number
  position: { x: number; y: number }
  isDragging: boolean
  enabled?: boolean
  settleDelayMs?: number
}

function applySnapshotToDisplayCanvas(
  displayCanvas: HTMLCanvasElement,
  patch: PdfDetailPatch,
  sourceCanvas: HTMLCanvasElement
): void {
  displayCanvas.width = patch.canvasWidth
  displayCanvas.height = patch.canvasHeight
  displayCanvas.style.left = `${patch.x}px`
  displayCanvas.style.top = `${patch.y}px`
  displayCanvas.style.width = `${patch.width}px`
  displayCanvas.style.height = `${patch.height}px`
  displayCanvas.style.display = "block"
  const displayCtx = displayCanvas.getContext("2d")
  displayCtx?.drawImage(sourceCanvas, 0, 0)
}

function hideDisplayCanvas(displayCanvas: HTMLCanvasElement | null): void {
  if (!displayCanvas) return
  displayCanvas.style.display = "none"
  displayCanvas.width = 1
  displayCanvas.height = 1
}

/**
 * Renders a crisp, viewport-clipped PDF detail layer onto `detailCanvasRef` after
 * pan/zoom gestures settle, while keeping pan/zoom at 60 fps via CSS transforms.
 */
export function usePdfViewportDetail({
  pdfSource,
  containerRef,
  detailCanvasRef,
  imageDimensions,
  scale,
  position,
  isDragging,
  enabled = true,
  settleDelayMs = 90,
}: UsePdfViewportDetailProps): RefObject<PdfDetailSnapshot | null> {
  const detailSnapshotRef = useRef<PdfDetailSnapshot | null>(null)
  const activeTaskCancelRef = useRef<(() => void) | null>(null)

  // Clear cached snapshot whenever the underlying PDF page changes or is removed.
  useEffect(() => {
    activeTaskCancelRef.current?.()
    activeTaskCancelRef.current = null
    detailSnapshotRef.current = null
    hideDisplayCanvas(detailCanvasRef.current)
  }, [pdfSource, detailCanvasRef])

  useEffect(() => {
    if (!enabled || !pdfSource) {
      activeTaskCancelRef.current?.()
      activeTaskCancelRef.current = null
      if (!pdfSource) {
        detailSnapshotRef.current = null
        hideDisplayCanvas(detailCanvasRef.current)
      }
      return
    }

    if (isDragging) {
      // Keep the existing detail patch visible during drag so small pans stay sharp;
      // defer new renders until drag completes.
      return
    }

    const container = containerRef.current
    const displayCanvas = detailCanvasRef.current
    if (!container || !displayCanvas || imageDimensions.width <= 0 || imageDimensions.height <= 0) {
      return
    }

    let cancelled = false
    let timerId: number | null = null

    const scheduleOrUpdate = (immediate: boolean) => {
      if (timerId !== null) {
        window.clearTimeout(timerId)
        timerId = null
      }

      const rect = container.getBoundingClientRect()
      const containerDimensions = { width: rect.width, height: rect.height }
      const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1
      const targetPatch = computePdfDetailPatch(
        containerDimensions,
        imageDimensions,
        scale,
        position,
        dpr
      )

      if (!targetPatch) {
        activeTaskCancelRef.current?.()
        activeTaskCancelRef.current = null
        detailSnapshotRef.current = null
        hideDisplayCanvas(detailCanvasRef.current)
        return
      }

      const existing = detailSnapshotRef.current
      if (
        existing &&
        isDetailPatchSufficient(
          existing.patch,
          targetPatch,
          containerDimensions,
          imageDimensions,
          scale,
          position
        )
      ) {
        if (displayCanvas.style.display === "none") {
          applySnapshotToDisplayCanvas(displayCanvas, existing.patch, existing.canvas)
        }
        return
      }

      const runRender = async () => {
        timerId = null
        if (cancelled) return

        const liveContainer = containerRef.current
        const liveDisplayCanvas = detailCanvasRef.current
        if (!liveContainer || !liveDisplayCanvas) return

        const liveRect = liveContainer.getBoundingClientRect()
        const liveDpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1
        const patch = computePdfDetailPatch(
          { width: liveRect.width, height: liveRect.height },
          imageDimensions,
          scale,
          position,
          liveDpr
        )
        if (!patch) {
          detailSnapshotRef.current = null
          hideDisplayCanvas(liveDisplayCanvas)
          return
        }

        activeTaskCancelRef.current?.()
        activeTaskCancelRef.current = null

        const stagingCanvas = document.createElement("canvas")
        const stagingCtx = stagingCanvas.getContext("2d", { willReadFrequently: true })
        if (!stagingCtx) return

        let localCancelled = false
        let renderTask: Awaited<ReturnType<typeof startPdfRegionRender>> | null = null
        const cancelCurrent = () => {
          localCancelled = true
          renderTask?.cancel()
        }
        activeTaskCancelRef.current = cancelCurrent

        try {
          renderTask = await startPdfRegionRender(pdfSource, patch, stagingCanvas, stagingCtx)
          if (cancelled || localCancelled) {
            renderTask.cancel()
            return
          }
          await renderTask.promise
          if (cancelled || localCancelled) return

          const targetDisplay = detailCanvasRef.current
          if (!targetDisplay) return
          applySnapshotToDisplayCanvas(targetDisplay, patch, stagingCanvas)
          detailSnapshotRef.current = {
            patch,
            canvas: stagingCanvas,
            ctx: stagingCtx,
          }
        } catch {
          // Cancelled RenderTasks reject their promise; ignore benign aborts.
        } finally {
          if (activeTaskCancelRef.current === cancelCurrent) {
            activeTaskCancelRef.current = null
          }
        }
      }

      if (immediate) {
        void runRender()
      } else {
        timerId = window.setTimeout(() => {
          void runRender()
        }, settleDelayMs)
      }
    }

    scheduleOrUpdate(false)

    const resizeObserver =
      typeof ResizeObserver !== "undefined" ?
        new ResizeObserver(() => {
          scheduleOrUpdate(false)
        })
      : null
    resizeObserver?.observe(container)

    return () => {
      cancelled = true
      if (timerId !== null) {
        window.clearTimeout(timerId)
      }
      resizeObserver?.disconnect()
      activeTaskCancelRef.current?.()
      activeTaskCancelRef.current = null
    }
  }, [
    containerRef,
    detailCanvasRef,
    enabled,
    imageDimensions,
    isDragging,
    pdfSource,
    position,
    scale,
    settleDelayMs,
  ])

  return detailSnapshotRef
}
