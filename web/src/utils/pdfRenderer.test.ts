import { describe, expect, it } from "vitest"

import {
  computePdfBaseScale,
  computePdfCropScale,
  computePdfDetailPatch,
  DEFAULT_OVERVIEW_PDF_SCALE,
  isDetailPatchSufficient,
  MAX_CROP_EDGE_PX,
  MAX_DETAIL_CANVAS_EDGE_PX,
  MAX_OVERVIEW_EDGE_PX,
  MAX_OVERVIEW_PIXELS,
  snapPointOnDetailSnapshot,
} from "./pdfRenderer"

describe("computePdfBaseScale", () => {
  it("uses full overview scale for standard A4/A3 sheets", () => {
    expect(computePdfBaseScale({ width: 842, height: 595 })).toBe(DEFAULT_OVERVIEW_PDF_SCALE)
    expect(computePdfBaseScale({ width: 1191, height: 842 })).toBe(DEFAULT_OVERVIEW_PDF_SCALE)
  })

  it("caps large A0 and strip plans to safe overview dimensions and pixel count", () => {
    const a0 = { width: 3370, height: 2384 }
    const scaleA0 = computePdfBaseScale(a0)
    expect(a0.width * scaleA0).toBeLessThanOrEqual(MAX_OVERVIEW_EDGE_PX + 1e-6)
    expect(a0.width * scaleA0 * (a0.height * scaleA0)).toBeLessThanOrEqual(MAX_OVERVIEW_PIXELS + 1)

    const rollPlan = { width: 14000, height: 2384 }
    const scaleRoll = computePdfBaseScale(rollPlan)
    expect(rollPlan.width * scaleRoll).toBeLessThanOrEqual(MAX_OVERVIEW_EDGE_PX + 1e-6)
  })
})

describe("computePdfDetailPatch", () => {
  const container = { width: 1200, height: 800 }
  const image = { width: 4000, height: 3000 }

  it("returns null when zoomed out so the overview already has >= 1 px per screen pixel", () => {
    expect(computePdfDetailPatch(container, image, 0.4, { x: 0, y: 0 }, 1)).toBeNull()
    expect(computePdfDetailPatch(container, image, 0.5, { x: 0, y: 0 }, 2)).toBeNull()
  })

  it("renders only the visible viewport plus overscan at screen DPR when zoomed in", () => {
    const patch = computePdfDetailPatch(container, image, 4, { x: 0, y: 0 }, 2)
    expect(patch).not.toBeNull()
    // Visible region is 300x200 centered around (2000, 1500), plus 25% overscan -> ~450x300
    expect(patch!.x).toBeGreaterThan(1700)
    expect(patch!.y).toBeGreaterThan(1300)
    expect(patch!.width).toBeLessThan(500)
    expect(patch!.height).toBeLessThan(350)
    expect(patch!.pixelRatio).toBeCloseTo(8, 3)
    expect(patch!.canvasWidth).toBeLessThanOrEqual(MAX_DETAIL_CANVAS_EDGE_PX)
    expect(patch!.canvasHeight).toBeLessThanOrEqual(MAX_DETAIL_CANVAS_EDGE_PX)
  })

  it("reuses an existing patch for small pans inside the overscan margin", () => {
    const initial = computePdfDetailPatch(container, image, 4, { x: 0, y: 0 }, 1)!
    const slightPan = { x: 80, y: -40 }
    const targetAfterPan = computePdfDetailPatch(container, image, 4, slightPan, 1)!

    expect(isDetailPatchSufficient(initial, targetAfterPan, container, image, 4, slightPan)).toBe(
      true
    )

    const largePan = { x: 1200, y: 0 }
    const targetAfterLargePan = computePdfDetailPatch(container, image, 4, largePan, 1)!
    expect(
      isDetailPatchSufficient(initial, targetAfterLargePan, container, image, 4, largePan)
    ).toBe(false)
  })
})

describe("computePdfCropScale", () => {
  it("upscales small cross-section crops on large sheets by an integer factor", () => {
    const scale = computePdfCropScale({ x: 100, y: 100, width: 250, height: 140 }, 1.2)
    expect(Number.isInteger(scale)).toBe(true)
    expect(scale).toBeGreaterThanOrEqual(4)
    expect(250 * scale).toBeLessThanOrEqual(MAX_CROP_EDGE_PX)
  })

  it("clamps large crops so canvas limits are never exceeded", () => {
    const scale = computePdfCropScale({ x: 0, y: 0, width: 3000, height: 2000 }, 2)
    expect(scale).toBe(1)
  })
})

describe("snapPointOnDetailSnapshot", () => {
  it("snaps to sub-pixel logical line centers using high-DPI detail pixels", () => {
    const pixelRatio = 4
    const canvasWidth = 200
    const canvasHeight = 200
    const rgba = new Uint8ClampedArray(canvasWidth * canvasHeight * 4).fill(255)
    // Draw a horizontal stroke centered at detail y = 101 (logical y = 50 + 101/4 = 75.25)
    for (let y = 99; y <= 103; y += 1) {
      for (let x = 20; x <= 180; x += 1) {
        const idx = (y * canvasWidth + x) * 4
        rgba[idx] = 0
        rgba[idx + 1] = 0
        rgba[idx + 2] = 0
      }
    }

    const fakeCanvas = { width: canvasWidth, height: canvasHeight } as HTMLCanvasElement
    const fakeCtx = {
      getImageData: (sx: number, sy: number, sw: number, sh: number) => {
        const sub = new Uint8ClampedArray(sw * sh * 4)
        for (let row = 0; row < sh; row += 1) {
          const srcOffset = ((sy + row) * canvasWidth + sx) * 4
          sub.set(rgba.subarray(srcOffset, srcOffset + sw * 4), row * sw * 4)
        }
        return { data: sub, width: sw, height: sh } as ImageData
      },
    } as CanvasRenderingContext2D

    const result = snapPointOnDetailSnapshot(
      {
        patch: {
          x: 50,
          y: 50,
          width: 50,
          height: 50,
          pixelRatio,
          canvasWidth,
          canvasHeight,
        },
        canvas: fakeCanvas,
        ctx: fakeCtx,
      },
      [75, 75.6],
      4
    )

    expect(result).not.toBeNull()
    expect(result!.point[1]).toBeCloseTo(75.25, 5)
    expect(result!.mode).toBe("scan")
  })
})
