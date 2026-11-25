import { describe, expect, it } from "vitest"

import { isWorkflowStepAccessible, WORKFLOW_STEPS } from "./workflow"

describe("workflow requirements", () => {
  it("marks the core inputs and optional enhancements explicitly", () => {
    expect(WORKFLOW_STEPS.find((step) => step.id === 2)?.requirement).toBe("required")
    expect(WORKFLOW_STEPS.find((step) => step.id === 3)?.requirement).toBe("optional")
    expect(WORKFLOW_STEPS.find((step) => step.id === 4)?.requirement).toBe("required")
    expect(WORKFLOW_STEPS.find((step) => step.id === 6)?.requirement).toBe("conditional")
  })

  it("blocks dependent stages until scale and bridge axis are complete", () => {
    expect(
      isWorkflowStepAccessible(4, {
        hasImage: true,
        hasScaleCalibration: false,
        hasBridgeAxis: false,
      })
    ).toBe(false)
    expect(
      isWorkflowStepAccessible(8, {
        hasImage: true,
        hasScaleCalibration: true,
        hasBridgeAxis: false,
      })
    ).toBe(false)
  })

  it("keeps optional stages and export available after core inputs are complete", () => {
    const completeCoreInputs = {
      hasImage: true,
      hasScaleCalibration: true,
      hasBridgeAxis: true,
    }

    expect(isWorkflowStepAccessible(3, completeCoreInputs)).toBe(true)
    expect(isWorkflowStepAccessible(5, completeCoreInputs)).toBe(true)
    expect(isWorkflowStepAccessible(7, completeCoreInputs)).toBe(true)
    expect(isWorkflowStepAccessible(8, completeCoreInputs)).toBe(true)
  })
})
