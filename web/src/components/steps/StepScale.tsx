import { ArrowRight, CheckCircle, Info, RotateCcw } from "lucide-react"

import type { CenterlineSnapStatus } from "../../hooks/useCenterlineSnap"
import type { ScaleCalibration } from "../../types/workflow"
import type { Dimensions } from "../../utils/coordinateUtils"
import type { Point } from "../../utils/point"
import { pointsNearlyEqual } from "../../utils/point"
import { type OverlayPointDragEvent } from "../DraggableOverlayPoint"
import { SmartSnappingPanel } from "../SmartSnappingPanel"
import { TwoPointOverlay } from "../TwoPointOverlay"

interface StepScaleProps {
  point1: Point | null
  point2: Point | null
  previewPoint: Point | null
  pixelDistance: number | null
  viewerScale: number
  position: { x: number; y: number }
  imageDimensions: Dimensions
  existingCalibration: ScaleCalibration | null
  realDistanceInput: string
  onRealDistanceInputChange: (value: string) => void
  onConfirm: (calibration: ScaleCalibration) => void
  onReset: () => void
  onNext: () => void
  smartSnapEnabled: boolean
  smartSnapActive: boolean
  smartSnapTemporarilyToggled: boolean
  snapStatus: CenterlineSnapStatus
  onSmartSnapEnabledChange: (enabled: boolean) => void
  /** Step number shown in the badge (default: 2) */
  stepNumber?: number
  /** Panel title (default: 'Maßstab kalibrieren') */
  stepLabel?: string
  /** When provided, shows a skip button in the footer */
  onSkip?: () => void
  onMovePoint?: (index: 0 | 1, event: OverlayPointDragEvent) => void
  onMovePointEnd?: () => void
}

export function StepScale({
  point1,
  point2,
  previewPoint,
  pixelDistance,
  viewerScale,
  position,
  imageDimensions,
  existingCalibration,
  realDistanceInput,
  onRealDistanceInputChange,
  onConfirm,
  onReset,
  onNext,
  smartSnapEnabled,
  smartSnapActive,
  smartSnapTemporarilyToggled,
  snapStatus,
  onSmartSnapEnabledChange,
  stepNumber = 2,
  stepLabel = "Maßstab kalibrieren",
  onSkip,
  onMovePoint,
  onMovePointEnd,
}: StepScaleProps) {
  const realDistanceM = parseFloat(realDistanceInput)
  const isValidDistance = !isNaN(realDistanceM) && realDistanceM > 0

  const handleConfirm = () => {
    if (!point1 || !point2 || !pixelDistance || !isValidDistance) return
    onConfirm({
      point1: { x: point1.x, y: point1.y },
      point2: { x: point2.x, y: point2.y },
      realDistanceM,
      pxPerMeter: pixelDistance / realDistanceM,
    })
  }

  const bothPointsSet = point1 !== null && point2 !== null
  const pointsMatchCalibration =
    !!existingCalibration &&
    pointsNearlyEqual(point1, existingCalibration.point1) &&
    pointsNearlyEqual(point2, existingCalibration.point2)

  return (
    <>
      {/* SVG overlay on the image */}
      <TwoPointOverlay
        point1={point1}
        point2={point2}
        previewPoint={previewPoint}
        viewerScale={viewerScale}
        position={position}
        imageDimensions={imageDimensions}
        color="#2563eb"
        onMovePoint={onMovePoint}
        onMovePointEnd={onMovePointEnd}
      />

      {/* Instruction / control panel — floats above the viewer */}
      <div
        data-viewer-overlay
        className="absolute bottom-16 left-4 z-10 w-80"
        onMouseDown={(e) => e.stopPropagation()}
        onMouseMove={(e) => e.stopPropagation()}
        onMouseUp={(e) => e.stopPropagation()}
      >
        <div className="bg-white/95 backdrop-blur-sm border border-blue-200 rounded-xl shadow-lg p-4">
          {/* Header */}
          <div className="flex items-center gap-2 mb-3">
            <div className="w-6 h-6 rounded-full bg-blue-600 text-white flex items-center justify-center text-xs font-bold shrink-0">
              {stepNumber}
            </div>
            <h3 className="font-semibold text-gray-800">{stepLabel}</h3>
            {onSkip && (
              <span className="ml-auto rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-medium text-gray-500">
                Optional
              </span>
            )}
          </div>

          {/* Existing calibration banner */}
          {existingCalibration && !bothPointsSet && (
            <div className="flex items-start gap-2 p-2 bg-green-50 border border-green-200 rounded-lg mb-3 text-sm text-green-800">
              <CheckCircle className="w-4 h-4 mt-0.5 shrink-0 text-green-600" />
              <div>
                <span className="font-medium">Kalibriert: </span>
                {existingCalibration.pxPerMeter.toFixed(1)} px/m &nbsp;(
                {existingCalibration.realDistanceM} m)
              </div>
            </div>
          )}

          {/* Step-by-step instructions */}
          {!bothPointsSet && (
            <div className="space-y-2 mb-3">
              <Instruction
                done={point1 !== null}
                active={point1 === null}
                number={1}
                text="Klicke auf Punkt 1 einer bekannten Strecke (z. B. Maßkette)"
              />
              <Instruction
                done={false}
                active={point1 !== null}
                number={2}
                text="Klicke auf Punkt 2 dieser Strecke"
              />
            </div>
          )}
          <div className="mb-3">
            <SmartSnappingPanel
              snapEnabled={smartSnapEnabled}
              isActive={smartSnapActive}
              isTemporarilyToggled={smartSnapTemporarilyToggled}
              snapStatus={snapStatus}
              onSnapEnabledChange={onSmartSnapEnabledChange}
              showOrthogonal={false}
            />
          </div>

          {/* Distance entry — shown when both points are set */}
          {bothPointsSet && (
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault()
                handleConfirm()
              }}
            >
              <div className="flex items-center gap-2 text-sm text-gray-600">
                <Info className="w-4 h-4 shrink-0 text-blue-500" />
                <span>
                  Gemessene Pixellänge:{" "}
                  <span className="font-mono font-semibold text-gray-800">
                    {pixelDistance?.toFixed(1)} px
                  </span>
                </span>
              </div>

              <div className="flex items-center gap-2">
                <label className="text-sm font-medium text-gray-700 shrink-0 w-36">
                  Reale Länge:
                </label>
                <div className="flex items-center gap-1 flex-1">
                  <input
                    type="number"
                    min="0.001"
                    step="0.001"
                    value={realDistanceInput}
                    onChange={(e) => onRealDistanceInputChange(e.target.value)}
                    placeholder="z. B. 12.5"
                    className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm w-full focus:outline-none focus:ring-2 focus:ring-blue-400"
                    autoFocus
                  />
                  <span className="text-sm text-gray-500 shrink-0">m</span>
                </div>
              </div>

              {isValidDistance && pixelDistance && (
                <p className="text-xs text-gray-500 pl-1">
                  → Maßstab:{" "}
                  <span className="font-mono font-medium text-blue-700">
                    {(pixelDistance / realDistanceM).toFixed(2)} px/m
                  </span>
                </p>
              )}

              <div className="flex gap-2 pt-1">
                <button
                  type="submit"
                  disabled={!isValidDistance}
                  className="btn-primary flex items-center gap-2 flex-1 justify-center disabled:opacity-40"
                >
                  <CheckCircle className="w-4 h-4" />
                  Bestätigen
                </button>
              </div>
            </form>
          )}

          {/* Footer actions */}
          <div className="flex items-center justify-between mt-3 pt-3 border-t border-gray-100">
            <button
              onClick={() => {
                onReset()
                onRealDistanceInputChange("")
              }}
              className="text-xs text-gray-400 hover:text-gray-600 flex items-center gap-1 transition-colors"
            >
              <RotateCcw className="w-3 h-3" />
              Zurücksetzen
            </button>

            <div className="flex items-center gap-3">
              {onSkip && (
                <button
                  onClick={onSkip}
                  className="flex items-center gap-1 text-xs text-gray-400 hover:text-gray-600 transition-colors"
                >
                  Überspringen
                  <ArrowRight className="w-3 h-3" />
                </button>
              )}
              {existingCalibration && (!bothPointsSet || pointsMatchCalibration) && (
                <button
                  onClick={onNext}
                  className="flex items-center gap-1.5 text-sm font-medium text-blue-600 hover:text-blue-800 transition-colors"
                >
                  Weiter
                  <ArrowRight className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  )
}

function Instruction({
  done,
  active,
  number,
  text,
}: {
  done: boolean
  active: boolean
  number: number
  text: string
}) {
  return (
    <div
      className={[
        "flex items-start gap-2 text-sm rounded-lg px-3 py-2",
        done ? "text-green-700 bg-green-50"
        : active ? "text-blue-800 bg-blue-50 font-medium"
        : "text-gray-400",
      ].join(" ")}
    >
      <span
        className={[
          "w-5 h-5 rounded-full flex items-center justify-center text-xs font-bold shrink-0 mt-0.5",
          done ? "bg-green-500 text-white"
          : active ? "bg-blue-600 text-white"
          : "bg-gray-200 text-gray-400",
        ].join(" ")}
      >
        {done ? "✓" : number}
      </span>
      {text}
    </div>
  )
}
