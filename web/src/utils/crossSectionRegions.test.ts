import { describe, expect, it } from "vitest"

import type { CrossSectionFeature, CrossSectionFeatureCollection } from "../types/workflow"

import {
  getActiveCrossSectionFeatures,
  replaceFeaturesWithMergedFeature,
} from "./crossSectionPolygon"

function feature(id: string, disposition?: "keep" | "ignore"): CrossSectionFeature {
  return {
    type: "Feature",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [1, 0],
          [0, 1],
          [0, 0],
        ],
      ],
    },
    properties: { id, region_disposition: disposition },
  }
}

describe("cross-section region review", () => {
  it("excludes ignored regions from active export features", () => {
    const result: CrossSectionFeatureCollection = {
      type: "FeatureCollection",
      features: [feature("keep"), feature("ignore", "ignore")],
    }

    expect(
      getActiveCrossSectionFeatures(result).features.map(({ properties }) => properties.id)
    ).toEqual(["keep"])
  })

  it("replaces only selected regions during a touching union", () => {
    const result: CrossSectionFeatureCollection = {
      type: "FeatureCollection",
      features: [feature("first"), feature("unselected"), feature("third")],
    }
    const merged = {
      ...feature("merged"),
      properties: { id: "merged", region_merge: "touching-union" as const },
    }

    expect(
      replaceFeaturesWithMergedFeature(result, [0, 2], merged).features.map(
        ({ properties }) => properties.id
      )
    ).toEqual(["merged", "unselected"])
  })
})
