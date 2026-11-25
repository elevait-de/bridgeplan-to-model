import { describe, expect, it } from "vitest"

import {
  buildCenterlineMap,
  smartSnap,
  smartSnapWithContinuation,
  zoomSnapRadius,
} from "./centerlineSnap"
import type { CropPoint } from "./crossSectionPolygon"

function raster(
  width: number,
  height: number,
  blackPixels: ReadonlyArray<readonly [number, number]>
) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255)
  blackPixels.forEach(([x, y]) => {
    const index = (y * width + x) * 4
    data[index] = 0
    data[index + 1] = 0
    data[index + 2] = 0
  })
  return data
}

describe("smartSnap", () => {
  it("finds the center of a nearby thick scan line", () => {
    const blackPixels: [number, number][] = []
    for (let y = 2; y <= 6; y += 1) {
      for (let x = 2; x <= 6; x += 1) blackPixels.push([x, y])
    }

    const map = buildCenterlineMap(raster(9, 9, blackPixels), 9, 9)

    expect(smartSnap(map, [5, 4], [], null)).toEqual([4, 4])
  })

  it("uses the first placed endpoint for orthogonal alignment", () => {
    const map = buildCenterlineMap(raster(30, 30, []), 30, 30)

    expect(smartSnap(map, [14, 20], [[10, 5]], null, 15, true)).toEqual([10, 20])
  })

  it("preserves a free point when no scan feature or alignment exists", () => {
    const map = buildCenterlineMap(raster(30, 30, []), 30, 30)

    expect(smartSnap(map, [14, 20], [], null)).toEqual([14, 20])
  })

  it("prefers the incoming line over a nearby parallel line", () => {
    const blackPixels: [number, number][] = []
    for (const y of [8, 9, 10, 11, 12, 20, 21, 22, 23, 24]) {
      for (let x = 5; x <= 55; x += 1) blackPixels.push([x, y])
    }
    const map = buildCenterlineMap(raster(60, 40, blackPixels), 60, 40)

    const result = smartSnapWithContinuation(map, [40, 21], {
      point: [10, 10],
      tangent: { x: 1, y: 0, confidence: 1 },
    })

    expect(result.point[1]).toBe(10)
    expect(result.mode).toBe("continuation")
  })

  it("captures the crossing center when the cursor reaches it", () => {
    const blackPixels: [number, number][] = []
    for (let y = 25; y <= 29; y += 1) {
      for (let x = 5; x <= 55; x += 1) blackPixels.push([x, y])
    }
    for (let y = 5; y <= 55; y += 1) {
      for (let x = 30; x <= 34; x += 1) blackPixels.push([x, y])
    }
    const map = buildCenterlineMap(raster(60, 60, blackPixels), 60, 60)

    const continuation = { point: [20, 27] as CropPoint, tangent: { x: 1, y: 0, confidence: 1 } }
    for (const cursor of [
      [33, 27],
      [35, 27],
      [31, 26],
      [34, 28],
    ] as CropPoint[]) {
      const result = smartSnapWithContinuation(map, cursor, continuation)
      expect(result.point).toEqual([32, 27])
      expect(result.isJunction).toBe(true)
      expect(result.mode).toBe("junction")
    }

    const continued = smartSnapWithContinuation(map, [45, 27], continuation)
    expect(continued.usedContinuation).toBe(true)
    expect(continued.point[1]).toBe(27)
  })

  it("captures a crossing with a non-cardinal scan line", () => {
    const blackPixels: [number, number][] = []
    for (let y = 28; y <= 32; y += 1) {
      for (let x = 5; x <= 55; x += 1) blackPixels.push([x, y])
    }
    for (let x = 18; x <= 42; x += 1) {
      const centerY = (x - 30) * 2 + 30
      for (let offsetX = -1; offsetX <= 1; offsetX += 1) {
        for (let offsetY = -1; offsetY <= 1; offsetY += 1) {
          blackPixels.push([x + offsetX, centerY + offsetY])
        }
      }
    }
    const map = buildCenterlineMap(raster(60, 60, blackPixels), 60, 60)

    const result = smartSnapWithContinuation(map, [31, 30], {
      point: [10, 30],
      tangent: { x: 1, y: 0, confidence: 1 },
    })

    expect(result.point).toEqual([30, 30])
    expect(result.mode).toBe("junction")
  })

  it("captures a crossing center without line continuation", () => {
    const blackPixels: [number, number][] = []
    for (let y = 28; y <= 32; y += 1) {
      for (let x = 5; x <= 55; x += 1) blackPixels.push([x, y])
    }
    for (let y = 5; y <= 55; y += 1) {
      for (let x = 28; x <= 32; x += 1) blackPixels.push([x, y])
    }
    const map = buildCenterlineMap(raster(60, 60, blackPixels), 60, 60)

    const result = smartSnapWithContinuation(map, [31, 30], null)

    expect(result.point).toEqual([30, 30])
    expect(result.mode).toBe("junction")
  })

  it("keeps a cursor on the stroke instead of jumping to a distant crossing", () => {
    const blackPixels: [number, number][] = []
    for (let y = 34; y <= 46; y += 1) {
      for (let x = 5; x <= 75; x += 1) blackPixels.push([x, y])
    }
    for (let y = 5; y <= 75; y += 1) {
      for (let x = 34; x <= 46; x += 1) blackPixels.push([x, y])
    }
    const map = buildCenterlineMap(raster(80, 80, blackPixels), 80, 80)

    const onTheCrossing = smartSnapWithContinuation(map, [41, 40], null)
    expect(onTheCrossing.point).toEqual([40, 40])
    expect(onTheCrossing.mode).toBe("junction")

    const alongTheArm = smartSnapWithContinuation(map, [58, 40], null)
    expect(alongTheArm.mode).not.toBe("junction")
    expect(alongTheArm.point[1]).toBe(40)
    expect(Math.abs(alongTheArm.point[0] - 58)).toBeLessThanOrEqual(2)
  })

  it("keeps following thin ink after a crossing loses its centerline ridge", () => {
    const blackPixels: [number, number][] = []
    for (let x = 5; x <= 55; x += 1) blackPixels.push([x, Math.round(x * 0.5 + 5)])
    for (let y = 5; y <= 55; y += 1) {
      for (let x = 30; x <= 34; x += 1) blackPixels.push([x, y])
    }
    const map = buildCenterlineMap(raster(60, 60, blackPixels), 60, 60)
    const tangentLength = Math.hypot(1, 0.5)

    const result = smartSnapWithContinuation(map, [42, 26], {
      point: [10, 10],
      tangent: { x: 1 / tangentLength, y: 0.5 / tangentLength, confidence: 1 },
    })

    expect(result.point).toEqual([42, 26])
    expect(result.usedContinuation).toBe(true)
    expect(result.mode).toBe("continuation")
  })

  it("falls back to the normal centerline snap without a continuation", () => {
    const blackPixels: [number, number][] = []
    for (let y = 8; y <= 12; y += 1) {
      for (let x = 5; x <= 25; x += 1) blackPixels.push([x, y])
    }
    const map = buildCenterlineMap(raster(30, 20, blackPixels), 30, 20)

    const result = smartSnapWithContinuation(map, [15, 11], null)
    expect(result.point).toEqual([15, 10])
    expect(result.mode).toBe("scan")
  })

  it("shrinks the snap radius as the viewer zooms in", () => {
    expect(zoomSnapRadius(1)).toBe(14)
    expect(zoomSnapRadius(4)).toBe(4)
    expect(zoomSnapRadius(0.5)).toBe(15)
  })
})
