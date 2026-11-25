import { useCallback, useLayoutEffect, useRef, useState } from "react"

import { ZOOM_CONFIG } from "../constants"
import type { Dimensions } from "../utils/coordinateUtils"
import { calculateImageInViewport } from "../utils/coordinateUtils"
import { Point } from "../utils/point"
import { applyViewerTransform } from "../utils/viewerTransform"

interface UseImageZoomProps {
  containerRef: React.RefObject<HTMLDivElement | null>
  imageDimensions: Dimensions
  position: Point
  setPosition: React.Dispatch<React.SetStateAction<Point>>
  debugMode: boolean
  /**
   * When set, wheel/continuous zoom writes CSS vars on this host and defers React
   * state until the gesture settles (much cheaper than re-rendering overlays).
   */
  liveTransform?: boolean
  /** Debounce for syncing React scale/position after live zoom (ms). */
  liveCommitDelayMs?: number
  /** Optional upper zoom bound override (defaults to ZOOM_CONFIG.MAX_SCALE). */
  maxScale?: number
}

interface UseImageZoomReturn {
  scale: number
  setScale: React.Dispatch<React.SetStateAction<number>>
  scaleRef: React.MutableRefObject<number>
  positionRef: React.MutableRefObject<Point>
  zoomToPoint: (
    zoomFactor: number,
    pointX: number,
    pointY: number,
    options?: { commit?: boolean }
  ) => void
  handleZoomIn: () => void
  handleZoomOut: () => void
  handleReset: () => void
  handleZoomChange: (newScale: number) => void
  /** Mark an external live pan/zoom gesture so React props cannot clobber the DOM. */
  beginLiveTransform: () => void
  /** Push current refs into React state and clear the live-gesture guard. */
  commitLiveTransform: () => void
  syncTransformToHost: () => void
}

export function useImageZoom({
  containerRef,
  imageDimensions,
  position,
  setPosition,
  debugMode,
  liveTransform = false,
  liveCommitDelayMs = 80,
  maxScale = ZOOM_CONFIG.MAX_SCALE,
}: UseImageZoomProps): UseImageZoomReturn {
  const [scale, setScale] = useState(1)
  const scaleRef = useRef(scale)
  const positionRef = useRef(position)
  const liveCommitTimerRef = useRef<number | null>(null)
  const liveGestureRef = useRef(false)

  useLayoutEffect(() => {
    // While a DOM-driven gesture is in progress, React scale/position are stale —
    // do not overwrite refs or CSS vars (mouse-move previews still re-render).
    if (liveGestureRef.current) return
    scaleRef.current = scale
    positionRef.current = position
    if (liveTransform) {
      applyViewerTransform(containerRef.current, position, scale)
    }
  }, [scale, position, liveTransform, containerRef])

  const clearLiveCommitTimer = useCallback(() => {
    if (liveCommitTimerRef.current !== null) {
      window.clearTimeout(liveCommitTimerRef.current)
      liveCommitTimerRef.current = null
    }
  }, [])

  const beginLiveTransform = useCallback(() => {
    if (!liveTransform) return
    liveGestureRef.current = true
  }, [liveTransform])

  const syncTransformToHost = useCallback(() => {
    applyViewerTransform(containerRef.current, positionRef.current, scaleRef.current)
  }, [containerRef])

  const commitLiveTransform = useCallback(() => {
    clearLiveCommitTimer()
    liveGestureRef.current = false
    setScale(scaleRef.current)
    setPosition(positionRef.current)
    syncTransformToHost()
  }, [clearLiveCommitTimer, setPosition, syncTransformToHost])

  const scheduleLiveCommit = useCallback(() => {
    if (!liveTransform) return
    clearLiveCommitTimer()
    liveCommitTimerRef.current = window.setTimeout(() => {
      liveCommitTimerRef.current = null
      liveGestureRef.current = false
      setScale(scaleRef.current)
      setPosition(positionRef.current)
    }, liveCommitDelayMs)
  }, [clearLiveCommitTimer, liveCommitDelayMs, liveTransform, setPosition])

  const getViewportCenter = useCallback((): { x: number; y: number } | null => {
    if (!containerRef.current) return null
    const containerRect = containerRef.current.getBoundingClientRect()
    return {
      x: containerRect.width / 2,
      y: containerRect.height / 2,
    }
  }, [containerRef])

  const zoomToPoint = useCallback(
    (zoomFactor: number, pointX: number, pointY: number, options?: { commit?: boolean }) => {
      if (!containerRef.current || imageDimensions.width === 0) return

      const containerRect = containerRef.current.getBoundingClientRect()
      const viewportCenterX = containerRect.width / 2
      const viewportCenterY = containerRect.height / 2

      const currentScale = scaleRef.current
      const currentPosition = positionRef.current

      const newScale = Math.max(
        ZOOM_CONFIG.MIN_SCALE,
        Math.min(maxScale, currentScale * zoomFactor)
      )
      if (newScale === currentScale) return

      const { leftInViewport, topInViewport } = calculateImageInViewport(
        { width: containerRect.width, height: containerRect.height },
        imageDimensions,
        currentScale,
        currentPosition
      )

      const imagePointX = (pointX - leftInViewport) / currentScale
      const imagePointY = (pointY - topInViewport) / currentScale

      const newScaledImageWidth = imageDimensions.width * newScale
      const newScaledImageHeight = imageDimensions.height * newScale

      const newImageLeftInViewport = pointX - imagePointX * newScale
      const newImageTopInViewport = pointY - imagePointY * newScale

      const newImageCenterX = newImageLeftInViewport + newScaledImageWidth / 2
      const newImageCenterY = newImageTopInViewport + newScaledImageHeight / 2

      const newX = newImageCenterX - viewportCenterX
      const newY = newImageCenterY - viewportCenterY

      if (debugMode) {
        console.log("🔍 Zoom Debug:", {
          zoomFactor,
          pointX,
          pointY,
          currentPosition,
          currentScale,
          imagePointX,
          imagePointY,
          newX,
          newY,
          newScale,
          scaleChange: newScale / currentScale,
        })
      }

      const nextPosition = new Point(newX, newY)
      scaleRef.current = newScale
      positionRef.current = nextPosition

      if (liveTransform) {
        beginLiveTransform()
        applyViewerTransform(containerRef.current, nextPosition, newScale)
        if (options?.commit) {
          commitLiveTransform()
        } else {
          scheduleLiveCommit()
        }
        return
      }

      setScale(newScale)
      setPosition(nextPosition)
    },
    [
      containerRef,
      imageDimensions,
      setPosition,
      debugMode,
      liveTransform,
      maxScale,
      beginLiveTransform,
      commitLiveTransform,
      scheduleLiveCommit,
    ]
  )

  const handleZoomIn = useCallback(() => {
    const center = getViewportCenter()
    if (!center) return

    if (debugMode) {
      const containerRect = containerRef.current!.getBoundingClientRect()
      console.log("🔍 Zoom In Debug:", {
        viewportCenter: center,
        viewport: {
          width: containerRect.width,
          height: containerRect.height,
          left: containerRect.left,
          top: containerRect.top,
        },
        currentScale: scale,
        currentPosition: position,
        zoomFactor: ZOOM_CONFIG.ZOOM_STEP,
      })
    }

    zoomToPoint(ZOOM_CONFIG.ZOOM_STEP, center.x, center.y, { commit: true })
  }, [getViewportCenter, containerRef, debugMode, position, scale, zoomToPoint])

  const handleZoomOut = useCallback(() => {
    const center = getViewportCenter()
    if (!center) return

    if (debugMode) {
      const containerRect = containerRef.current!.getBoundingClientRect()
      console.log("🔍 Zoom Out Debug:", {
        viewportCenter: center,
        viewport: {
          width: containerRect.width,
          height: containerRect.height,
          left: containerRect.left,
          top: containerRect.top,
        },
        currentScale: scale,
        currentPosition: position,
        zoomFactor: 1 / ZOOM_CONFIG.ZOOM_STEP,
      })
    }

    zoomToPoint(1 / ZOOM_CONFIG.ZOOM_STEP, center.x, center.y, { commit: true })
  }, [getViewportCenter, containerRef, debugMode, position, scale, zoomToPoint])

  const handleReset = useCallback(() => {
    clearLiveCommitTimer()
    liveGestureRef.current = false
    scaleRef.current = 1
    positionRef.current = new Point(0, 0)
    setScale(1)
    setPosition(new Point(0, 0))
    if (liveTransform) {
      applyViewerTransform(containerRef.current, positionRef.current, 1)
    }
  }, [clearLiveCommitTimer, containerRef, liveTransform, setPosition])

  const handleZoomChange = useCallback(
    (newScale: number) => {
      if (!isNaN(newScale) && imageDimensions.width > 0) {
        const center = getViewportCenter()
        if (!center) return

        zoomToPoint(newScale / scaleRef.current, center.x, center.y, { commit: true })
      }
    },
    [getViewportCenter, imageDimensions.width, zoomToPoint]
  )

  useLayoutEffect(() => {
    return () => clearLiveCommitTimer()
  }, [clearLiveCommitTimer])

  return {
    scale,
    setScale,
    scaleRef,
    positionRef,
    zoomToPoint,
    handleZoomIn,
    handleZoomOut,
    handleReset,
    handleZoomChange,
    beginLiveTransform,
    syncTransformToHost,
    commitLiveTransform,
  }
}
