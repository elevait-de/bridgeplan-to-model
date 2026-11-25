import { describe, expect, it } from "vitest"

import { viewportToImageCoordinates } from "../../utils/coordinateUtils"
import { resizeCropRect } from "../../utils/cropRect"
import { getCropLocalRing } from "../../utils/crossSectionPolygon"
import { Point } from "../../utils/point"

import {
  detectionNeedsForegroundPoint,
  getCropWorkflowState,
  getDetectClosurePayload,
  getDetectPromptPayload,
  readApiJsonPayload,
  remapClosureLines,
  remapCropLocalPoints,
  scaleDetectionResponse,
} from "./cropWorkflow"

describe("getCropWorkflowState", () => {
  it("starts ready for required point placement after a crop is selected", () => {
    expect(
      getCropWorkflowState({
        hasCrop: true,
        hasResult: false,
        isDetecting: false,
        isRefining: false,
      })
    ).toBe("ready")
  })

  it("prioritizes explicit refinement over the prior result", () => {
    expect(
      getCropWorkflowState({
        hasCrop: true,
        hasResult: true,
        isDetecting: false,
        isRefining: true,
      })
    ).toBe("refining")
  })

  it("keeps a completed prompted run in compact review", () => {
    expect(
      getCropWorkflowState({
        hasCrop: true,
        hasResult: true,
        isDetecting: false,
        isRefining: false,
      })
    ).toBe("reviewing")
  })

  it("sends selected points on every detection run", () => {
    const points = [
      { x: 20, y: 30, label: 1 as const },
      { x: 40, y: 50, label: 0 as const },
    ]

    expect(getDetectPromptPayload(points)).toBe(JSON.stringify(points))
  })

  it("requires a foreground point for line detection and not for SAM", () => {
    expect(detectionNeedsForegroundPoint("line")).toBe(true)
    expect(detectionNeedsForegroundPoint("sam")).toBe(false)
  })
})

describe("crop box editing", () => {
  const oldRect = { x: 100, y: 200, width: 400, height: 150 }
  const newRect = { x: 140, y: 220, width: 200, height: 80 }

  it("keeps prompt points on the same plan pixels when the crop origin moves", () => {
    expect(remapCropLocalPoints([{ x: 50, y: 30, label: 1 as const }], oldRect, newRect)).toEqual([
      { x: 10, y: 10, label: 1 },
    ])
  })

  it("drops crop-local points that fall outside the resized box", () => {
    expect(remapCropLocalPoints([{ x: 10, y: 10, label: 1 as const }], oldRect, newRect)).toEqual(
      []
    )
  })

  it("drops a closure line when either endpoint leaves the box", () => {
    expect(
      remapClosureLines(
        [
          { start: { x: 50, y: 30 }, end: { x: 80, y: 40 } },
          { start: { x: 10, y: 10 }, end: { x: 80, y: 40 } },
        ],
        oldRect,
        newRect
      )
    ).toEqual([{ start: { x: 10, y: 10 }, end: { x: 40, y: 20 } }])
  })

  it("clamps a dragged edge to the image and keeps a minimum size", () => {
    const image = { width: 100, height: 80 }
    expect(
      resizeCropRect({ x: 10, y: 10, width: 40, height: 30 }, "e", { x: 70, y: 10 }, image)
    ).toEqual({ x: 10, y: 10, width: 60, height: 30 })
    expect(
      resizeCropRect({ x: 10, y: 10, width: 40, height: 30 }, "e", { x: 1000, y: 10 }, image)
    ).toEqual({ x: 10, y: 10, width: 90, height: 30 })
    expect(
      resizeCropRect({ x: 10, y: 10, width: 40, height: 30 }, "w", { x: 100, y: 10 }, image)
    ).toEqual({ x: 42, y: 10, width: 8, height: 30 })
  })
})

describe("readApiJsonPayload", () => {
  it("parses valid JSON responses", async () => {
    const response = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
    await expect(readApiJsonPayload<{ ok: boolean }>(response, "Fehler")).resolves.toEqual({
      ok: true,
    })
  })

  it("surfaces JSON detail errors", async () => {
    const response = new Response(JSON.stringify({ detail: "Kein Querschnitt erkannt." }), {
      status: 422,
      headers: { "Content-Type": "application/json" },
    })
    await expect(readApiJsonPayload(response, "Fehler")).rejects.toThrow(
      "Kein Querschnitt erkannt."
    )
  })

  it("turns plain-text 500 errors into readable messages instead of SyntaxError", async () => {
    const response = new Response("Internal Server Error", { status: 500 })
    await expect(readApiJsonPayload(response, "Erkennung fehlgeschlagen.")).rejects.toThrow(
      "Erkennung fehlgeschlagen. (HTTP 500: Internal Server Error)"
    )
  })
})

describe("high-DPI crop coordinate scaling", () => {
  it("scales prompt points and closure lines into rendered crop PNG pixel space", () => {
    expect(getDetectPromptPayload([{ x: 12.5, y: 8.25, label: 1 }], 4)).toBe(
      JSON.stringify([{ x: 50, y: 33, label: 1 }])
    )
    expect(getDetectClosurePayload([{ start: { x: 10, y: 20 }, end: { x: 30, y: 40 } }], 3)).toBe(
      JSON.stringify([{ start: { x: 30, y: 60 }, end: { x: 90, y: 120 } }])
    )
  })

  it("scales detected features, centers, and alternatives back to logical crop coordinates", () => {
    const highDpiResponse = {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          geometry: {
            type: "Polygon" as const,
            coordinates: [
              [
                [-40, -20],
                [40, -20],
                [40, 20],
                [-40, 20],
                [-40, -20],
              ] as [number, number][],
            ],
          },
          properties: {
            id: "f1",
            center: [200, 100] as [number, number],
          },
        },
      ],
      alternatives: {
        contour: {
          type: "FeatureCollection" as const,
          features: [
            {
              type: "Feature" as const,
              geometry: {
                type: "Polygon" as const,
                coordinates: [
                  [
                    [160, 80],
                    [240, 80],
                    [240, 120],
                    [160, 80],
                  ] as [number, number][],
                ],
              },
              properties: {},
            },
          ],
        },
      },
    }

    const scaled = scaleDetectionResponse(highDpiResponse, 1 / 4, 4)

    expect(scaled.features[0].properties.crop_scale).toBe(4)
    expect(scaled.features[0].properties.center).toEqual([50, 25])
    expect(getCropLocalRing(scaled.features[0])).toEqual([
      [40, 20],
      [60, 20],
      [60, 30],
      [40, 30],
    ])
    expect(getCropLocalRing(scaled.alternatives!.contour!.features[0])).toEqual([
      [40, 20],
      [60, 20],
      [60, 30],
    ])
  })

  it("preserves sub-pixel viewer coordinates when zoomed past 1x", () => {
    const pt = viewportToImageCoordinates(
      new Point(505, 403),
      { width: 1000, height: 800 },
      { width: 200, height: 160 },
      10,
      new Point(0, 0)
    )
    expect(pt.x).toBeCloseTo(100.5, 5)
    expect(pt.y).toBeCloseTo(80.3, 5)
  })
})
