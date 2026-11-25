import { describe, expect, it } from "vitest"

import type { GeoRefCalibration } from "../types/workflow"

import { bridgeEndpointsInWorld, sheetShearRate } from "./georef"

const DEG = Math.PI / 180

/** Sheet +X maps to 30° in world. Reference pixel (0, 0) sits at the world origin. */
function rotatedSheet(thetaDeg: number): GeoRefCalibration {
  const theta = thetaDeg * DEG
  return {
    point1: { pixel: { x: 0, y: 0 }, world: { x: 0, y: 0, z: 0 } },
    point2: {
      pixel: { x: 100, y: 0 },
      world: { x: 100 * Math.cos(theta), y: 100 * Math.sin(theta), z: 0 },
    },
  }
}

describe("sheetShearRate", () => {
  it("cuts a 70° bridge over a horizontal street at 20°", () => {
    // Image Y grows downward, so sheet-up is a negative pixel step.
    const end = { x: Math.cos(70 * DEG), y: -Math.sin(70 * DEG) }
    expect(sheetShearRate({ x: 0, y: 0 }, end, null)).toBeCloseTo(Math.tan(20 * DEG))
  })

  it("stays square when the bridge is perpendicular to the horizontal street", () => {
    expect(sheetShearRate({ x: 0, y: 0 }, { x: 0, y: -10 }, null)).toBeCloseTo(0)
  })
})

describe("bridgeEndpointsInWorld", () => {
  it("uses the pixel scale and the georef rotation", () => {
    const calib = rotatedSheet(90)
    const world = bridgeEndpointsInWorld(calib, { x: 0, y: 0 }, { x: 0, y: -50 }, 10)
    expect(world).not.toBeNull()
    // 50 px up the page at 10 px/m is 5 m. Sheet up rotates to world west.
    expect(world?.start).toEqual({ x: 0, y: 0 })
    expect(world?.end.x).toBeCloseTo(-5)
    expect(world?.end.y).toBeCloseTo(0)
  })
})
