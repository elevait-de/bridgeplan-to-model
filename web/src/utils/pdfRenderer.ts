import type * as pdfjsLib from "pdfjs-dist"

import type { CropRect } from "../types/workflow"

import {
  buildCenterlineMap,
  type SmartSnapResult,
  smartSnapWithContinuation,
} from "./centerlineSnap"
import { calculateImageInViewport, type Dimensions } from "./coordinateUtils"
import type { CropPoint } from "./crossSectionPolygon"
import { Point } from "./point"

export const DEFAULT_OVERVIEW_PDF_SCALE = 2.5
export const MAX_OVERVIEW_EDGE_PX = 4096
export const MAX_OVERVIEW_PIXELS = 12_000_000

export const MAX_DETAIL_CANVAS_EDGE_PX = 6144
export const MAX_DETAIL_CANVAS_PIXELS = 24_000_000
export const DETAIL_OVERSCAN_FRACTION = 0.25
export const DETAIL_ACTIVATION_RATIO = 1.05

export const MAX_CROP_EDGE_PX = 4096
export const MAX_CROP_PIXELS = 12_000_000
const TARGET_CROP_DPI = 300
const PDF_POINTS_PER_INCH = 72
const TARGET_CROP_MIN_LONG_EDGE_PX = 1600
const MAX_CROP_PDF_SCALE = 8

export interface PdfPageSource {
  doc: pdfjsLib.PDFDocumentProxy
  pageNumber: number
  /** PDF.js viewport scale that produced the logical imageDimensions space. */
  baseScale: number
}

export interface PdfDetailPatch {
  /** Left position in logical imageDimensions units. */
  x: number
  /** Top position in logical imageDimensions units. */
  y: number
  /** Width in logical imageDimensions units (matches canvasWidth / pixelRatio). */
  width: number
  /** Height in logical imageDimensions units (matches canvasHeight / pixelRatio). */
  height: number
  /** Rendered canvas pixels per logical imageDimensions unit. */
  pixelRatio: number
  /** Backing canvas width in pixels. */
  canvasWidth: number
  /** Backing canvas height in pixels. */
  canvasHeight: number
}

export interface PdfDetailSnapshot {
  patch: PdfDetailPatch
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
}

/**
 * Choose a safe overview PDF scale that keeps small/medium sheets crisp (~180 DPI)
 * while bounding large A0 / roll plans to <= 4096 px edge and <= 12 MP.
 */
export function computePdfBaseScale(unitDimensions: Dimensions): number {
  const unitWidth = Math.max(unitDimensions.width, 1)
  const unitHeight = Math.max(unitDimensions.height, 1)
  const maxByEdge = MAX_OVERVIEW_EDGE_PX / Math.max(unitWidth, unitHeight)
  const maxByArea = Math.sqrt(MAX_OVERVIEW_PIXELS / (unitWidth * unitHeight))
  return Math.max(0.2, Math.min(DEFAULT_OVERVIEW_PDF_SCALE, maxByEdge, maxByArea))
}

/**
 * Compute the viewport-clipped high-DPI patch to render when zoomed in past the
 * base overview's native screen density. Returns null when the overview is already sharp.
 */
export function computePdfDetailPatch(
  containerDimensions: Dimensions,
  imageDimensions: Dimensions,
  scale: number,
  position: { x: number; y: number },
  devicePixelRatio: number = 1
): PdfDetailPatch | null {
  if (
    containerDimensions.width <= 0 ||
    containerDimensions.height <= 0 ||
    imageDimensions.width <= 0 ||
    imageDimensions.height <= 0 ||
    scale <= 0
  ) {
    return null
  }

  const dpr = Math.min(Math.max(devicePixelRatio || 1, 1), 3)
  const desiredPixelRatio = scale * dpr
  if (desiredPixelRatio <= DETAIL_ACTIVATION_RATIO) {
    return null
  }

  const { leftInViewport, topInViewport } = calculateImageInViewport(
    containerDimensions,
    imageDimensions,
    scale,
    new Point(position.x, position.y)
  )

  const visLeft = (0 - leftInViewport) / scale
  const visTop = (0 - topInViewport) / scale
  const visRight = (containerDimensions.width - leftInViewport) / scale
  const visBottom = (containerDimensions.height - topInViewport) / scale

  if (
    visRight <= 0 ||
    visBottom <= 0 ||
    visLeft >= imageDimensions.width ||
    visTop >= imageDimensions.height
  ) {
    return null
  }

  const clampedVisLeft = Math.max(0, visLeft)
  const clampedVisTop = Math.max(0, visTop)
  const clampedVisRight = Math.min(imageDimensions.width, visRight)
  const clampedVisBottom = Math.min(imageDimensions.height, visBottom)

  const rawPadX = (visRight - visLeft) * DETAIL_OVERSCAN_FRACTION
  const rawPadY = (visBottom - visTop) * DETAIL_OVERSCAN_FRACTION

  // Preserve 1:1 physical screen sharpness on the visible area before spending canvas budget on overscan.
  const maxLogicalSpanAtFullDpr = MAX_DETAIL_CANVAS_EDGE_PX / desiredPixelRatio
  const availPadX = Math.max(0, (maxLogicalSpanAtFullDpr - (clampedVisRight - clampedVisLeft)) / 2)
  const availPadY = Math.max(0, (maxLogicalSpanAtFullDpr - (clampedVisBottom - clampedVisTop)) / 2)
  const padX = Math.min(rawPadX, availPadX)
  const padY = Math.min(rawPadY, availPadY)

  const x = Math.max(0, Math.floor(clampedVisLeft - padX))
  const y = Math.max(0, Math.floor(clampedVisTop - padY))
  const right = Math.min(imageDimensions.width, Math.ceil(clampedVisRight + padX))
  const bottom = Math.min(imageDimensions.height, Math.ceil(clampedVisBottom + padY))

  const rawWidth = right - x
  const rawHeight = bottom - y
  if (rawWidth <= 0 || rawHeight <= 0) {
    return null
  }

  const maxByEdge = MAX_DETAIL_CANVAS_EDGE_PX / Math.max(rawWidth, rawHeight)
  const maxByArea = Math.sqrt(MAX_DETAIL_CANVAS_PIXELS / (rawWidth * rawHeight))
  const pixelRatio = Math.min(desiredPixelRatio, maxByEdge, maxByArea)
  if (pixelRatio <= DETAIL_ACTIVATION_RATIO) {
    return null
  }

  const canvasWidth = Math.max(1, Math.round(rawWidth * pixelRatio))
  const canvasHeight = Math.max(1, Math.round(rawHeight * pixelRatio))

  return {
    x,
    y,
    width: canvasWidth / pixelRatio,
    height: canvasHeight / pixelRatio,
    pixelRatio,
    canvasWidth,
    canvasHeight,
  }
}

/**
 * Returns true if an existing rendered detail patch already covers the visible viewport
 * at a close enough pixel density, avoiding redundant PDF.js renders during small pans.
 */
export function isDetailPatchSufficient(
  existing: PdfDetailPatch,
  target: PdfDetailPatch,
  containerDimensions: Dimensions,
  imageDimensions: Dimensions,
  scale: number,
  position: { x: number; y: number }
): boolean {
  if (
    existing.pixelRatio < target.pixelRatio * 0.9 ||
    existing.pixelRatio > target.pixelRatio * 1.35
  ) {
    return false
  }

  const { leftInViewport, topInViewport } = calculateImageInViewport(
    containerDimensions,
    imageDimensions,
    scale,
    new Point(position.x, position.y)
  )
  const clampedVisLeft = Math.max(0, (0 - leftInViewport) / scale)
  const clampedVisTop = Math.max(0, (0 - topInViewport) / scale)
  const clampedVisRight = Math.min(
    imageDimensions.width,
    (containerDimensions.width - leftInViewport) / scale
  )
  const clampedVisBottom = Math.min(
    imageDimensions.height,
    (containerDimensions.height - topInViewport) / scale
  )

  const epsilon = 0.5
  return (
    existing.x <= clampedVisLeft + epsilon &&
    existing.y <= clampedVisTop + epsilon &&
    existing.x + existing.width >= clampedVisRight - epsilon &&
    existing.y + existing.height >= clampedVisBottom - epsilon
  )
}

/**
 * Compute an integer magnification factor >= 1 for rendering a cross-section crop
 * directly from a PDF page so CrossSectAI receives ~300+ DPI input with zero aspect drift.
 */
export function computePdfCropScale(rect: CropRect, baseScale: number): number {
  const safeBaseScale = Math.max(baseScale, 0.1)
  const maxRectEdge = Math.max(rect.width, rect.height, 1)
  const rectArea = Math.max(rect.width * rect.height, 1)

  const minScaleForDpi = TARGET_CROP_DPI / PDF_POINTS_PER_INCH / safeBaseScale
  const scaleForDetail = Math.min(
    TARGET_CROP_MIN_LONG_EDGE_PX / maxRectEdge,
    MAX_CROP_PDF_SCALE / safeBaseScale
  )
  const desired = Math.max(1, Math.ceil(Math.max(minScaleForDpi, scaleForDetail)))

  const maxByEdge = Math.floor(MAX_CROP_EDGE_PX / maxRectEdge)
  const maxByArea = Math.floor(Math.sqrt(MAX_CROP_PIXELS / rectArea))
  return Math.max(1, Math.min(desired, maxByEdge, maxByArea))
}

export function canvasToBlob(canvas: HTMLCanvasElement, mimeType = "image/png"): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error("Canvas-Export fehlgeschlagen."))
    }, mimeType)
  })
}

/**
 * Render the overview bitmap for a PDF page and return its Blob, logical dimensions, and baseScale.
 */
export async function renderPdfOverviewPage(
  doc: pdfjsLib.PDFDocumentProxy,
  pageNumber: number
): Promise<{ blob: Blob; dimensions: Dimensions; baseScale: number }> {
  const page = await doc.getPage(pageNumber)
  const unitViewport = page.getViewport({ scale: 1 })
  const baseScale = computePdfBaseScale({ width: unitViewport.width, height: unitViewport.height })
  const initialViewport = page.getViewport({ scale: baseScale })
  const width = Math.max(1, Math.round(initialViewport.width))
  const height = Math.max(1, Math.round(initialViewport.height))
  // Refine baseScale so viewport.width matches integer canvas width as closely as possible.
  const effectiveBaseScale = baseScale * (width / Math.max(initialViewport.width, 1))
  const viewport = page.getViewport({ scale: effectiveBaseScale })

  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("Canvas context not available")

  await page.render({ canvasContext: ctx, canvas, viewport }).promise
  const blob = await canvasToBlob(canvas, "image/png")
  return {
    blob,
    dimensions: { width, height },
    baseScale: effectiveBaseScale,
  }
}

/**
 * Start an asynchronous PDF sub-region render into a given canvas.
 * Caller can invoke `task.cancel()` to abort mid-flight.
 */
export async function startPdfRegionRender(
  pdfSource: PdfPageSource,
  region: { x: number; y: number; pixelRatio: number; canvasWidth: number; canvasHeight: number },
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D
): Promise<pdfjsLib.RenderTask> {
  const page = await pdfSource.doc.getPage(pdfSource.pageNumber)
  canvas.width = region.canvasWidth
  canvas.height = region.canvasHeight

  const viewport = page.getViewport({
    scale: pdfSource.baseScale * region.pixelRatio,
    offsetX: -region.x * region.pixelRatio,
    offsetY: -region.y * region.pixelRatio,
  })

  return page.render({ canvasContext: ctx, canvas, viewport })
}

/**
 * Render a crop rectangle from a PDF page onto a fresh high-DPI canvas at integer cropScale.
 */
export async function renderPdfCropCanvas(
  pdfSource: PdfPageSource,
  rect: CropRect,
  options?: { willReadFrequently?: boolean }
): Promise<{ canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; scale: number }> {
  const scale = computePdfCropScale(rect, pdfSource.baseScale)
  const canvasWidth = Math.max(1, Math.round(rect.width * scale))
  const canvasHeight = Math.max(1, Math.round(rect.height * scale))
  const canvas = document.createElement("canvas")
  const ctx = canvas.getContext(
    "2d",
    options?.willReadFrequently ? { willReadFrequently: true } : undefined
  )
  if (!ctx) throw new Error("Canvas 2D context not available")

  const task = await startPdfRegionRender(
    pdfSource,
    {
      x: rect.x,
      y: rect.y,
      pixelRatio: scale,
      canvasWidth,
      canvasHeight,
    },
    canvas,
    ctx
  )
  await task.promise
  return { canvas, ctx, scale }
}

/**
 * Perform sub-pixel centerline/junction snapping on a small local window around `point`
 * read from the settled high-DPI PDF detail canvas. Returns null if `point` lies outside
 * the rendered detail patch so callers can fall back to the overview map.
 */
export function snapPointOnDetailSnapshot(
  snapshot: PdfDetailSnapshot,
  point: CropPoint,
  viewerScale: number
): SmartSnapResult | null {
  const { patch, canvas, ctx } = snapshot
  const detailX = (point[0] - patch.x) * patch.pixelRatio
  const detailY = (point[1] - patch.y) * patch.pixelRatio

  if (detailX < 4 || detailY < 4 || detailX > canvas.width - 5 || detailY > canvas.height - 5) {
    return null
  }

  const detailSearchRadius = Math.max(
    5,
    Math.min(36, (14 / Math.max(viewerScale, 0.05)) * patch.pixelRatio)
  )
  const windowRadius = Math.ceil(Math.max(detailSearchRadius + 24, 64))

  const winX = Math.max(0, Math.floor(detailX - windowRadius))
  const winY = Math.max(0, Math.floor(detailY - windowRadius))
  const winRight = Math.min(canvas.width, Math.ceil(detailX + windowRadius))
  const winBottom = Math.min(canvas.height, Math.ceil(detailY + windowRadius))
  const winWidth = winRight - winX
  const winHeight = winBottom - winY
  if (winWidth < 8 || winHeight < 8) return null

  const imageData = ctx.getImageData(winX, winY, winWidth, winHeight)
  const localMap = buildCenterlineMap(imageData.data, winWidth, winHeight)
  const snapped = smartSnapWithContinuation(
    localMap,
    [detailX - winX, detailY - winY],
    null,
    detailSearchRadius
  )

  return {
    ...snapped,
    point: [
      patch.x + (winX + snapped.point[0]) / patch.pixelRatio,
      patch.y + (winY + snapped.point[1]) / patch.pixelRatio,
    ],
    continuation: null,
  }
}
