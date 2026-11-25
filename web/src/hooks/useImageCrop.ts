import { useCallback } from "react"

import type { CropRect, CrossSectionFeatureCollection } from "../types/workflow"
import { getCropLocalRing } from "../utils/crossSectionPolygon"
import { canvasToBlob, type PdfPageSource, renderPdfCropCanvas } from "../utils/pdfRenderer"

/**
 * Client-side image crop using Canvas API (or direct high-DPI PDF region rendering
 * when a `PdfPageSource` is available).
 */
export function useImageCrop() {
  const cropToBlobWithScale = useCallback(
    async (
      imageUrl: string,
      rect: CropRect,
      pdfSource?: PdfPageSource | null
    ): Promise<{ blob: Blob; scale: number }> => {
      if (pdfSource) {
        const { canvas, scale } = await renderPdfCropCanvas(pdfSource, rect)
        const blob = await canvasToBlob(canvas, "image/png")
        return { blob, scale }
      }

      const img = new Image()
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve()
        img.onerror = () => reject(new Error("Bild konnte nicht geladen werden"))
        img.src = imageUrl
      })

      const canvas = document.createElement("canvas")
      canvas.width = Math.round(rect.width)
      canvas.height = Math.round(rect.height)
      const ctx = canvas.getContext("2d")
      if (!ctx) throw new Error("Canvas 2D context not available")

      // 9-arg form: draw only the selected crop region
      ctx.drawImage(img, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height)
      const blob = await canvasToBlob(canvas, "image/png")
      return { blob, scale: 1 }
    },
    []
  )

  const cropToBlob = useCallback(
    async (imageUrl: string, rect: CropRect, pdfSource?: PdfPageSource | null): Promise<Blob> => {
      const { blob } = await cropToBlobWithScale(imageUrl, rect, pdfSource)
      return blob
    },
    [cropToBlobWithScale]
  )

  const cropAndDownload = useCallback(
    async (
      imageUrl: string,
      rect: CropRect,
      downloadFileName: string,
      pdfSource?: PdfPageSource | null
    ): Promise<void> => {
      const blob = await cropToBlob(imageUrl, rect, pdfSource)
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement("a")
      anchor.href = url
      anchor.download = downloadFileName
      document.body.appendChild(anchor)
      anchor.click()
      document.body.removeChild(anchor)
      URL.revokeObjectURL(url)
    },
    [cropToBlob]
  )

  const cropWithDetectionToBlob = useCallback(
    async (
      imageUrl: string,
      rect: CropRect,
      detections: CrossSectionFeatureCollection,
      pdfSource?: PdfPageSource | null
    ): Promise<Blob> => {
      let canvas: HTMLCanvasElement
      let context: CanvasRenderingContext2D
      let scale = 1

      if (pdfSource) {
        const rendered = await renderPdfCropCanvas(pdfSource, rect)
        canvas = rendered.canvas
        context = rendered.ctx
        scale = rendered.scale
      } else {
        const image = new Image()
        await new Promise<void>((resolve, reject) => {
          image.onload = () => resolve()
          image.onerror = () => reject(new Error("Bild konnte nicht geladen werden"))
          image.src = imageUrl
        })

        canvas = document.createElement("canvas")
        canvas.width = Math.round(rect.width)
        canvas.height = Math.round(rect.height)
        const ctx = canvas.getContext("2d")
        if (!ctx) throw new Error("Canvas 2D context not available")
        context = ctx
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
      }

      for (const feature of detections.features) {
        const points = getCropLocalRing(feature)
        if (!points?.length) continue
        const color =
          typeof feature.properties.color === "string" ? feature.properties.color : "#22c55e"
        context.beginPath()
        points.forEach(([x, y], index) => {
          if (index === 0) context.moveTo(x * scale, y * scale)
          else context.lineTo(x * scale, y * scale)
        })
        context.closePath()
        context.fillStyle = color
        context.globalAlpha = 0.25
        context.fill()
        context.globalAlpha = 1
        context.strokeStyle = color
        context.lineWidth = 3 * scale
        context.stroke()
      }

      return canvasToBlob(canvas, "image/png")
    },
    []
  )

  return { cropAndDownload, cropToBlob, cropToBlobWithScale, cropWithDetectionToBlob }
}
