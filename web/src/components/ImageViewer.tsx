import React from "react"

import { TransformedElement } from "./TransformedElement"

interface ImageViewerProps {
  imageUrl: string
  scale: number
  position: { x: number; y: number }
  isDragging: boolean
  /** When true, skip idle ease-out so continuous zoom/pan stays on direct transforms. */
  isZooming?: boolean
  imageDimensions: { width: number; height: number }
  cursor?: string
  onImageLoad?: () => void
  /** Optional high-DPI viewport detail canvas positioned inside the same transform space. */
  detailCanvasRef?: React.RefObject<HTMLCanvasElement | null>
}

const ImageViewer: React.FC<ImageViewerProps> = ({
  imageUrl,
  scale,
  position,
  isDragging,
  isZooming = false,
  imageDimensions,
  cursor,
  onImageLoad,
  detailCanvasRef,
}) => {
  return (
    <TransformedElement
      scale={scale}
      position={position}
      dimensions={imageDimensions}
      promoteLayer={isDragging && !detailCanvasRef}
      transition={isZooming || isDragging ? "none" : "transform 0.1s ease-out"}
      style={{
        cursor: isDragging ? "grabbing" : (cursor ?? "grab"),
      }}
    >
      <img
        src={imageUrl}
        alt="Plan document"
        className="select-none"
        style={{
          width: "100%",
          height: "100%",
          display: "block",
        }}
        draggable={false}
        onLoad={onImageLoad}
      />
      {detailCanvasRef && (
        <canvas
          ref={detailCanvasRef}
          aria-hidden="true"
          className="pointer-events-none absolute select-none"
          style={{ display: "none" }}
        />
      )}
    </TransformedElement>
  )
}

export default ImageViewer
