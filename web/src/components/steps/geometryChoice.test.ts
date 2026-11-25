import { describe, expect, it } from "vitest"

import type { CrossSectionDetectionResponse } from "../../types/workflow"

import {
  getGeometryCandidate,
  getRecommendedGeometryChoice,
  getRetainedGeometryChoice,
} from "./geometryChoice"

const template: CrossSectionDetectionResponse = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [0, 0],
          ],
        ],
      },
      properties: {},
    },
  ],
}

const contour: CrossSectionDetectionResponse = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [0, 0],
          ],
        ],
      },
      properties: { candidate: "contour" },
    },
  ],
}

const templateAligned: CrossSectionDetectionResponse = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [0, 0],
          ],
        ],
      },
      properties: { candidate: "template-aligned" },
    },
  ],
}

describe("getGeometryCandidate", () => {
  it("defaults to the IFC-oriented template collection", () => {
    expect(getGeometryCandidate(template, "template")).toBe(template)
  })

  it("returns the exact-outline alternative when selected", () => {
    const response: CrossSectionDetectionResponse = {
      ...template,
      alternatives: { contour },
    }

    expect(getGeometryCandidate(response, "contour")).toBe(contour)
  })

  it("does not invent a contour when detection did not return one", () => {
    expect(getGeometryCandidate(template, "contour")).toBeNull()
  })

  it("returns the sparse drawing alternative when selected", () => {
    const response: CrossSectionDetectionResponse = {
      ...template,
      alternatives: { "template-aligned": templateAligned },
    }

    expect(getGeometryCandidate(response, "template-aligned")).toBe(templateAligned)
  })

  it("keeps an exact-outline choice when refinement returns a contour", () => {
    const refinedResponse: CrossSectionDetectionResponse = {
      ...template,
      alternatives: { contour },
    }

    expect(getRetainedGeometryChoice(refinedResponse, "contour")).toBe("contour")
  })

  it("falls back to the template when refinement cannot return a contour", () => {
    expect(getRetainedGeometryChoice(template, "contour")).toBe("template")
  })

  it("keeps a sparse drawing selection when refinement returns one", () => {
    const refinedResponse: CrossSectionDetectionResponse = {
      ...template,
      alternatives: { "template-aligned": templateAligned },
    }

    expect(getRetainedGeometryChoice(refinedResponse, "template-aligned")).toBe("template-aligned")
  })
})

describe("getRecommendedGeometryChoice", () => {
  it("prefers Smart Alignment when the backend returned it", () => {
    const response: CrossSectionDetectionResponse = {
      ...template,
      alternatives: { "template-aligned": templateAligned },
    }

    expect(getRecommendedGeometryChoice(response)).toBe("template-aligned")
  })

  it("prefers a clean Smart Kontur when alignment exceeds its vertex budget", () => {
    const response: CrossSectionDetectionResponse = {
      ...template,
      alternatives: {
        contour: {
          ...contour,
          features: [
            {
              ...contour.features[0],
              properties: {
                candidate: "contour",
                fit_diagnostics: { cap_satisfied: true, exported_vertex_count: 6 },
              },
            },
          ],
        },
        "template-aligned": {
          ...templateAligned,
          features: [
            {
              ...templateAligned.features[0],
              properties: {
                candidate: "template-aligned",
                fit_diagnostics: { cap_satisfied: false, exported_vertex_count: 8 },
              },
            },
          ],
        },
      },
    }

    expect(getRecommendedGeometryChoice(response)).toBe("contour")
  })

  it("prefers a clean Smart Kontur when alignment adds editable vertices", () => {
    const response: CrossSectionDetectionResponse = {
      ...template,
      alternatives: {
        contour: {
          ...contour,
          features: [
            {
              ...contour.features[0],
              properties: {
                candidate: "contour",
                fit_diagnostics: { cap_satisfied: true, exported_vertex_count: 6 },
              },
            },
          ],
        },
        "template-aligned": {
          ...templateAligned,
          features: [
            {
              ...templateAligned.features[0],
              properties: {
                candidate: "template-aligned",
                fit_diagnostics: { cap_satisfied: true, exported_vertex_count: 8 },
              },
            },
          ],
        },
      },
    }

    expect(getRecommendedGeometryChoice(response)).toBe("contour")
  })

  it("keeps Smart Kontur as the default when both candidates are clean", () => {
    const response: CrossSectionDetectionResponse = {
      ...template,
      alternatives: {
        contour: {
          ...contour,
          features: [
            {
              ...contour.features[0],
              properties: {
                candidate: "contour",
                fit_diagnostics: { cap_satisfied: true, exported_vertex_count: 8 },
              },
            },
          ],
        },
        "template-aligned": {
          ...templateAligned,
          features: [
            {
              ...templateAligned.features[0],
              properties: {
                candidate: "template-aligned",
                fit_diagnostics: { cap_satisfied: true, exported_vertex_count: 6 },
              },
            },
          ],
        },
      },
    }

    expect(getRecommendedGeometryChoice(response)).toBe("contour")
  })

  it("uses the cleaned drawing contour when Smart Alignment is unavailable", () => {
    const response: CrossSectionDetectionResponse = {
      ...template,
      alternatives: { contour },
    }

    expect(getRecommendedGeometryChoice(response)).toBe("contour")
  })

  it("defaults a credible SAM detection to the strict template", () => {
    const response: CrossSectionDetectionResponse = {
      ...template,
      alternatives: { contour },
      detection_summary: {
        topology: "single-closed",
        region_count: 1,
        extraction_method: "sam",
        template_fit: "credible",
        recommended_candidate: "template",
        recommended_action: "accept-template",
      },
    }

    expect(getRecommendedGeometryChoice(response)).toBe("template")
  })

  it("keeps Smart Kontur for a line detection with a credible template", () => {
    const response: CrossSectionDetectionResponse = {
      ...template,
      alternatives: { contour },
      detection_summary: {
        topology: "single-closed",
        region_count: 1,
        extraction_method: "line-drawing",
        template_fit: "credible",
        recommended_candidate: "template",
        recommended_action: "accept-template",
      },
    }

    expect(getRecommendedGeometryChoice(response)).toBe("contour")
  })

  it("honors a safe contour recommendation for a template mismatch", () => {
    const response: CrossSectionDetectionResponse = {
      ...template,
      alternatives: { contour },
      detection_summary: {
        topology: "single-closed",
        region_count: 1,
        extraction_method: "sam-fallback",
        template_fit: "mismatch",
        recommended_candidate: "contour",
        recommended_action: "accept-contour",
      },
    }

    expect(getRecommendedGeometryChoice(response)).toBe("contour")
  })

  it("uses the strict template when no detected drawing candidate is available", () => {
    expect(getRecommendedGeometryChoice(template)).toBe("template")
  })
})
