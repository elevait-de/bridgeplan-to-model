import { Check } from "lucide-react"

import { WORKFLOW_STEPS, type WorkflowStep } from "../types/workflow"

interface WorkflowStepperProps {
  currentStep: WorkflowStep
  completedUpTo: WorkflowStep
  isStepAccessible: (step: WorkflowStep) => boolean
  onStepClick: (step: WorkflowStep) => void
}

const REQUIREMENT_LABELS = {
  optional: "Optional",
  conditional: "Für Polygon-Export",
}

export function WorkflowStepper({
  currentStep,
  completedUpTo,
  isStepAccessible,
  onStepClick,
}: WorkflowStepperProps) {
  return (
    <div className="bg-[#fffefa] border-b border-[#d9d2c7] px-4 py-3 shadow-sm">
      <nav aria-label="Workflow-Schritte">
        <ol className="flex items-center justify-center gap-0">
          {WORKFLOW_STEPS.map((step, index) => {
            const isCompleted = step.id < currentStep && step.id <= completedUpTo
            const isCurrent = step.id === currentStep
            const isLast = index === WORKFLOW_STEPS.length - 1
            const isAccessible = isStepAccessible(step.id)
            const requirementLabel =
              step.requirement === "required" ?
                undefined
              : (step.requirementDescription ?? REQUIREMENT_LABELS[step.requirement])

            return (
              <li key={step.id} className="flex items-center">
                <button
                  onClick={() => onStepClick(step.id)}
                  disabled={!isAccessible}
                  title={
                    requirementLabel ?
                      `${step.description} · ${requirementLabel}`
                    : step.description
                  }
                  className={[
                    "flex flex-col items-center gap-1 px-3 py-1 rounded-lg transition-colors disabled:cursor-not-allowed disabled:opacity-40",
                    !isCurrent && isAccessible ?
                      "cursor-pointer hover:bg-[#f7f3ea]"
                    : "cursor-default",
                  ].join(" ")}
                >
                  <div
                    className={[
                      "w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold transition-colors",
                      isCompleted ? "bg-[#39764d] text-white"
                      : isCurrent ? "bg-[#1769aa] text-white ring-4 ring-[#cfe8f7]"
                      : "bg-[#ece6dc] text-[#56606a]",
                    ].join(" ")}
                  >
                    {isCompleted ?
                      <Check className="w-3.5 h-3.5" />
                    : step.id}
                  </div>
                  <span
                    className={[
                      "text-xs font-medium whitespace-nowrap",
                      isCurrent ? "text-[#145a88]"
                      : isCompleted ? "text-[#2f6742]"
                      : "text-[#56606a]",
                    ].join(" ")}
                  >
                    {step.label}
                  </span>
                  {requirementLabel && (
                    <span
                      className={[
                        "rounded-full px-1.5 py-0.5 text-[10px] leading-none font-medium",
                        step.requirement === "optional" ?
                          "bg-gray-100 text-gray-500"
                        : "bg-violet-100 text-violet-700",
                      ].join(" ")}
                    >
                      {requirementLabel}
                    </span>
                  )}
                </button>

                {!isLast && (
                  <div
                    className={[
                      "h-0.5 w-6 mx-1 rounded",
                      step.id < currentStep ? "bg-[#70a57c]" : "bg-[#ded7cd]",
                    ].join(" ")}
                  />
                )}
              </li>
            )
          })}
        </ol>
      </nav>
    </div>
  )
}
