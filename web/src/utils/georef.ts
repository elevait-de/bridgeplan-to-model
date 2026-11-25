import type { GeoRefCalibration } from "../types/workflow"

/** Rotation from the Y-flipped sheet frame into world XY, in radians. */
export function sheetToWorldRotationRad(calib: GeoRefCalibration): number | null {
  const dpx = calib.point2.pixel.x - calib.point1.pixel.x
  const dpyIfc = -(calib.point2.pixel.y - calib.point1.pixel.y)
  const dWorldX = calib.point2.world.x - calib.point1.world.x
  const dWorldY = calib.point2.world.y - calib.point1.world.y
  if (dpx * dpx + dpyIfc * dpyIfc <= 0 || dWorldX * dWorldX + dWorldY * dWorldY <= 0) {
    return null
  }
  return Math.atan2(dWorldY, dWorldX) - Math.atan2(dpyIfc, dpx)
}

/** Map one plan pixel into world XY with the georef rotation and a metre scale. */
export function pixelToWorld(
  calib: GeoRefCalibration,
  pixel: { x: number; y: number },
  metersPerPixel: number
): { x: number; y: number } | null {
  const theta = sheetToWorldRotationRad(calib)
  if (theta === null) return null
  const dx = pixel.x - calib.point1.pixel.x
  const dyIfc = -(pixel.y - calib.point1.pixel.y)
  const cos = Math.cos(theta)
  const sin = Math.sin(theta)
  return {
    x: calib.point1.world.x + metersPerPixel * (cos * dx - sin * dyIfc),
    y: calib.point1.world.y + metersPerPixel * (sin * dx + cos * dyIfc),
  }
}

/**
 * Bridge-axis endpoints in world XY.
 * Scale comes from the deliberate pixel calibration when it is present,
 * otherwise from the georef reference segment.
 */
export function bridgeEndpointsInWorld(
  calib: GeoRefCalibration,
  start: { x: number; y: number },
  end: { x: number; y: number },
  pxPerMeter: number | null
): { start: { x: number; y: number }; end: { x: number; y: number } } | null {
  const dpx = calib.point2.pixel.x - calib.point1.pixel.x
  const dpyIfc = -(calib.point2.pixel.y - calib.point1.pixel.y)
  const dPixel = Math.hypot(dpx, dpyIfc)
  const dWorld = Math.hypot(
    calib.point2.world.x - calib.point1.world.x,
    calib.point2.world.y - calib.point1.world.y
  )
  if (dPixel <= 0 || dWorld <= 0) return null
  const metersPerPixel = pxPerMeter !== null && pxPerMeter > 0 ? 1 / pxPerMeter : dWorld / dPixel
  const worldStart = pixelToWorld(calib, start, metersPerPixel)
  const worldEnd = pixelToWorld(calib, end, metersPerPixel)
  if (worldStart === null || worldEnd === null) return null
  return { start: worldStart, end: worldEnd }
}

/**
 * Shear of the abutment relative to a square end, from the sheet axes only.
 * Georeferencing must not affect this: it places the finished solid, it does
 * not change the angle between the bridge axis and the street.
 * A null road angle is sheet horizontal. The rate is dy/dx in bridge-local
 * coordinates and is 0 when the bridge is perpendicular to the street.
 */
export function sheetShearRate(
  bridgeStart: { x: number; y: number },
  bridgeEnd: { x: number; y: number },
  roadAngleRad: number | null
): number {
  const dx = bridgeEnd.x - bridgeStart.x
  const dy = -(bridgeEnd.y - bridgeStart.y)
  const mag = Math.hypot(dx, dy)
  if (mag < 1e-9) return 0
  const dirX = dx / mag
  const dirY = dy / mag
  const road = roadAngleRad ?? 0
  const roadX = Math.cos(road)
  const roadY = Math.sin(road)
  const localX = roadX * dirY - roadY * dirX
  const localY = roadX * dirX + roadY * dirY
  return Math.abs(localX) > 1e-9 ? localY / localX : 0
}
