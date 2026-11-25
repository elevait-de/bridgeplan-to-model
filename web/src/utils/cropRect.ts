import type { CropRect } from "../types/workflow"

import type { Dimensions } from "./coordinateUtils"

export const MIN_CROP_EDGE = 8

export type CropHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w"

const HANDLE_EDGES: Record<
  CropHandle,
  { left?: boolean; right?: boolean; top?: boolean; bottom?: boolean }
> = {
  nw: { left: true, top: true },
  n: { top: true },
  ne: { right: true, top: true },
  e: { right: true },
  se: { right: true, bottom: true },
  s: { bottom: true },
  sw: { left: true, bottom: true },
  w: { left: true },
}

/**
 * Resize one edge or corner of a crop and keep it inside the plan image.
 */
export function resizeCropRect(
  rect: CropRect,
  handle: CropHandle,
  pointer: { x: number; y: number },
  image: Dimensions
): CropRect {
  const edges = HANDLE_EDGES[handle]
  let left = rect.x
  let top = rect.y
  let right = rect.x + rect.width
  let bottom = rect.y + rect.height
  const x = Math.min(image.width, Math.max(0, pointer.x))
  const y = Math.min(image.height, Math.max(0, pointer.y))
  if (edges.left) left = x
  if (edges.right) right = x
  if (edges.top) top = y
  if (edges.bottom) bottom = y

  if (right - left < MIN_CROP_EDGE) {
    if (edges.left && !edges.right) left = right - MIN_CROP_EDGE
    else right = left + MIN_CROP_EDGE
  }
  if (bottom - top < MIN_CROP_EDGE) {
    if (edges.top && !edges.bottom) top = bottom - MIN_CROP_EDGE
    else bottom = top + MIN_CROP_EDGE
  }
  if (left < 0) {
    right -= left
    left = 0
  }
  if (top < 0) {
    bottom -= top
    top = 0
  }
  if (right > image.width) {
    left -= right - image.width
    right = image.width
  }
  if (bottom > image.height) {
    top -= bottom - image.height
    bottom = image.height
  }
  left = Math.max(0, left)
  top = Math.max(0, top)
  right = Math.min(image.width, right)
  bottom = Math.min(image.height, bottom)
  if (image.width >= MIN_CROP_EDGE) {
    right = Math.max(left + MIN_CROP_EDGE, right)
    if (right > image.width) {
      right = image.width
      left = Math.max(0, right - MIN_CROP_EDGE)
    }
  }
  if (image.height >= MIN_CROP_EDGE) {
    bottom = Math.max(top + MIN_CROP_EDGE, bottom)
    if (bottom > image.height) {
      bottom = image.height
      top = Math.max(0, bottom - MIN_CROP_EDGE)
    }
  }

  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.max(1, Math.round(right) - Math.round(left)),
    height: Math.max(1, Math.round(bottom) - Math.round(top)),
  }
}

/** Keep a proposed box inside the plan image. */
export function clampCropRect(rect: CropRect, image: Dimensions): CropRect {
  const width = Math.max(1, Math.min(rect.width, image.width))
  const height = Math.max(1, Math.min(rect.height, image.height))
  const x = Math.min(Math.max(0, rect.x), Math.max(0, image.width - width))
  const y = Math.min(Math.max(0, rect.y), Math.max(0, image.height - height))
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  }
}
