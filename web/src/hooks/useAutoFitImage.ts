import { type RefObject, useEffect } from "react"

import { IMAGE_CONFIG } from "../constants"
import type { Dimensions } from "../utils/coordinateUtils"
import { Point } from "../utils/point"

interface UseAutoFitImageProps {
  imageUrl: string | null
  containerRef: RefObject<HTMLDivElement | null>
  setScale: (scale: number) => void
  setPosition: (position: Point) => void
  setImageDimensions: (dimensions: Dimensions) => void
}

export function useAutoFitImage({
  imageUrl,
  containerRef,
  setScale,
  setPosition,
  setImageDimensions,
}: UseAutoFitImageProps) {
  useEffect(() => {
    if (!imageUrl || !containerRef.current) return

    const container = containerRef.current
    const image = new Image()
    image.onload = () => {
      const rect = container.getBoundingClientRect()
      const scaleX = (rect.width - IMAGE_CONFIG.AUTO_FIT_MARGIN) / image.width
      const scaleY = (rect.height - IMAGE_CONFIG.AUTO_FIT_MARGIN) / image.height
      setScale(Math.min(scaleX, scaleY, 1))
      setPosition(new Point(0, 0))
      setImageDimensions({ width: image.width, height: image.height })
    }
    image.src = imageUrl
  }, [containerRef, imageUrl, setImageDimensions, setPosition, setScale])
}
