import { describe, expect, it } from "vitest"

import { Point } from "../utils/point"

import { replaceTwoPointEndpoint } from "./useTwoPointTool"

describe("replaceTwoPointEndpoint", () => {
  const first = new Point(10, 20)
  const second = new Point(30, 40)

  it("replaces only the requested endpoint", () => {
    const replacement = new Point(50, 60)

    expect(replaceTwoPointEndpoint({ point1: first, point2: second }, 0, replacement)).toEqual({
      point1: replacement,
      point2: second,
    })
  })

  it("can update the second endpoint after it has been placed", () => {
    const replacement = new Point(70, 80)

    expect(replaceTwoPointEndpoint({ point1: first, point2: second }, 1, replacement)).toEqual({
      point1: first,
      point2: replacement,
    })
  })
})
