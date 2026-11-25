import * as THREE from "three"
import { describe, expect, it } from "vitest"

import { removePoints, sanitizeProfileRing } from "./crossSectionPolygon"

describe("sanitizeProfileRing", () => {
  it("removes closing duplicates and collinear vertices", () => {
    const result = sanitizeProfileRing(
      [
        [0, 0],
        [1, 0],
        [2, 0],
        [2, 2],
        [0, 2],
        [0, 0],
        [0, 0],
      ],
      1
    )

    expect(result.error).toBeUndefined()
    expect(result.points).toHaveLength(4)
    expect(result.removedVertices).toBe(3)
  })

  it("simplifies a dense traced rectangle into a triangulation-safe ring", () => {
    const points: [number, number][] = []
    for (let coordinate = 0; coordinate <= 100; coordinate += 1) points.push([coordinate, 0])
    for (let coordinate = 1; coordinate <= 100; coordinate += 1) points.push([100, coordinate])
    for (let coordinate = 99; coordinate >= 0; coordinate -= 1) points.push([coordinate, 100])
    for (let coordinate = 99; coordinate >= 1; coordinate -= 1) points.push([0, coordinate])
    points.push(points[0])

    const result = sanitizeProfileRing(points, 1)

    expect(result.error).toBeUndefined()
    expect(result.points).toHaveLength(4)
    expect(
      THREE.ShapeUtils.triangulateShape(
        result.points.map(([x, y]) => new THREE.Vector2(x, y)),
        []
      )
    ).toHaveLength(2)
  })

  it("normalizes clockwise rings for preview and IFC", () => {
    const result = sanitizeProfileRing(
      [
        [0, 0],
        [0, 2],
        [2, 2],
        [2, 0],
      ],
      1
    )
    const area = result.points.reduce((sum, point, index) => {
      const next = result.points[(index + 1) % result.points.length]
      return sum + point[0] * next[1] - next[0] * point[1]
    }, 0)

    expect(result.error).toBeUndefined()
    expect(area).toBeGreaterThan(0)
  })

  it("rejects degenerate and self-intersecting profiles", () => {
    expect(
      sanitizeProfileRing(
        [
          [0, 0],
          [1, 0],
          [2, 0],
        ],
        1
      ).error
    ).toBeTruthy()
    expect(
      sanitizeProfileRing(
        [
          [0, 0],
          [2, 2],
          [0, 2],
          [2, 0],
        ],
        0.01
      ).error
    ).toBeTruthy()
  })
})

describe("removePoints", () => {
  it("deletes a vertex selection atomically without collapsing the polygon", () => {
    const square: [number, number][] = [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ]

    expect(removePoints(square, new Set([1, 2]))).toEqual(square)
    expect(removePoints([...square, [2, 5]], new Set([1, 4]))).toEqual([
      [0, 0],
      [4, 4],
      [0, 4],
    ])
  })
})
