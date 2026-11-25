import { useEffect } from "react"
import { ArrowRight, CheckCircle, Info, RotateCcw, Ruler, SkipForward } from "lucide-react"

import type { CenterlineSnapStatus } from "../../hooks/useCenterlineSnap"
import type { RoadAxis } from "../../types/workflow"
import type { Dimensions } from "../../utils/coordinateUtils"
import type { Point } from "../../utils/point"
import { pointsNearlyEqual } from "../../utils/point"
import { type OverlayPointDragEvent } from "../DraggableOverlayPoint"
import { SmartSnappingPanel } from "../SmartSnappingPanel"
import { TwoPointOverlay } from "../TwoPointOverlay"

interface StepRoadAxisProps {
  point1: Point | null
  point2: Point | null
  previewPoint: Point | null
  pixelDistance: number | null
  viewerScale: number
  position: { x: number; y: number }
  imageDimensions: Dimensions
  existingRoadAxis: RoadAxis | null
  onConfirm: (axis: RoadAxis) => void
  onReset: () => void
  onSkip: () => void
  onNext: () => void
  smartSnapEnabled: boolean
  smartSnapActive: boolean
  smartSnapTemporarilyToggled: boolean
  snapStatus: CenterlineSnapStatus
  onSmartSnapEnabledChange: (enabled: boolean) => void
  onMovePoint?: (index: 0 | 1, event: OverlayPointDragEvent) => void
  onMovePointEnd?: () => void
}

export function StepRoadAxis({
  point1,
  point2,
  previewPoint,
  pixelDistance,
  viewerScale,
  position,
  imageDimensions,
  existingRoadAxis,
  onConfirm,
  onReset,
  onSkip,
  onNext,
  smartSnapEnabled,
  smartSnapActive,
  smartSnapTemporarilyToggled,
  snapStatus,
  onSmartSnapEnabledChange,
  onMovePoint,
  onMovePointEnd,
}: StepRoadAxisProps) {
  const bothPointsSet = point1 !== null && point2 !== null
  const pointsMatchRoad =
    !!existingRoadAxis &&
    pointsNearlyEqual(point1, existingRoadAxis.point1) &&
    pointsNearlyEqual(point2, existingRoadAxis.point2)

  const handleConfirm = () => {
    if (!point1 || !point2) return
    const dx = point2.x - point1.x
    const dy = -(point2.y - point1.y)
    const angleRad = Math.atan2(dy, dx)
    onConfirm({
      point1: { x: point1.x, y: point1.y },
      point2: { x: point2.x, y: point2.y },
      angleRad,
    })
  }

  useEffect(() => {
    if (!bothPointsSet || !point1 || !point2) return
    const confirmRoadAxis = () => {
      const dx = point2.x - point1.x
      const dy = -(point2.y - point1.y)
      onConfirm({
        point1: { x: point1.x, y: point1.y },
        point2: { x: point2.x, y: point2.y },
        angleRad: Math.atan2(dy, dx),
      })
    }
    const handleEnter = (event: KeyboardEvent) => {
      if (
        event.key !== "Enter" ||
        event.isComposing ||
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        event.target instanceof HTMLSelectElement
      ) {
        return
      }
      event.preventDefault()
      confirmRoadAxis()
    }
    window.addEventListener("keydown", handleEnter)
    return () => window.removeEventListener("keydown", handleEnter)
  }, [bothPointsSet, onConfirm, point1, point2])

  const skewDeg =
    existingRoadAxis ? Math.abs((existingRoadAxis.angleRad * 180) / Math.PI).toFixed(1) : null

  return (
    <>
      <TwoPointOverlay
        point1={point1}
        point2={point2}
        previewPoint={previewPoint}
        viewerScale={viewerScale}
        position={position}
        imageDimensions={imageDimensions}
        color="#d97706"
        onMovePoint={onMovePoint}
        onMovePointEnd={onMovePointEnd}
      />

      <div
        data-viewer-overlay
        className="absolute bottom-16 left-4 z-10 w-80"
        onMouseDown={(e) => e.stopPropagation()}
        onMouseMove={(e) => e.stopPropagation()}
        onMouseUp={(e) => e.stopPropagation()}
      >
        <div className="bg-[#fffefa] border border-[#e7bc55] rounded-xl shadow-lg p-4">
          {/* Header */}
          <div className="flex items-center gap-2 mb-3">
            <div className="w-6 h-6 rounded-full bg-amber-500 text-white flex items-center justify-center text-xs font-bold shrink-0">
              5
            </div>
            <h3 className="font-semibold text-[#1d2b36]">Straßenachse</h3>
            <span className="ml-auto rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-medium text-gray-500">
              Optional
            </span>
          </div>

          <p className="text-xs leading-relaxed text-[#465560] mb-3">
            Zeichne die Achse der gekreuzten Straße / des Gewässers für einen präzisen Schiefwinkel.
            Ohne Eingabe gilt: Straße = horizontal.
          </p>

          {/* Confirmed road axis banner */}
          {existingRoadAxis && !bothPointsSet && (
            <div className="flex items-start gap-2 p-2 bg-[#fff8e6] border border-[#efd091] rounded-lg mb-3 text-sm text-[#664c17]">
              <CheckCircle className="w-4 h-4 mt-0.5 shrink-0 text-[#b86f08]" />
              <div>
                <span className="font-medium">Straßenachse gesetzt: </span>
                <span className="text-[#875e17] text-xs">({skewDeg}° zur Horizontalen)</span>
              </div>
            </div>
          )}

          {/* Step instructions */}
          {!bothPointsSet && (
            <div className="space-y-2 mb-3">
              <Instruction
                done={point1 !== null}
                active={point1 === null}
                number={1}
                text="Klicke auf den Startpunkt der Straßenachse"
              />
              <Instruction
                done={false}
                active={point1 !== null}
                number={2}
                text="Klicke auf den Endpunkt der Straßenachse"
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

          {/* Result panel */}
          {bothPointsSet && pixelDistance !== null && (
            <div className="space-y-3">
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
                <div className="flex items-center gap-2 mb-1">
                  <Ruler className="w-4 h-4 text-amber-600" />
                  <span className="text-sm font-semibold text-amber-800">Straßenachse</span>
                </div>
                <p className="text-xs text-amber-700 pl-6">
                  Winkel:{" "}
                  {(
                    Math.atan2(-(point2!.y - point1!.y), point2!.x - point1!.x) *
                    (180 / Math.PI)
                  ).toFixed(1)}
                  °
                </p>
              </div>

              <div className="flex items-center gap-2 text-xs text-[#52616c]">
                <Info className="w-3.5 h-3.5 shrink-0" />
                <span>{pixelDistance.toFixed(1)} px</span>
              </div>

              <button
                onClick={handleConfirm}
                className="btn-primary w-full flex items-center justify-center gap-2"
              >
                <CheckCircle className="w-4 h-4" />
                Straßenachse bestätigen
              </button>
            </div>
          )}

          {/* Footer */}
          <div className="flex items-center justify-between mt-3 pt-3 border-t border-[#e5ddd1]">
            <button
              onClick={onReset}
              className="text-xs text-[#68717a] hover:text-[#1d2b36] flex items-center gap-1 transition-colors"
            >
              <RotateCcw className="w-3 h-3" />
              Zurücksetzen
            </button>

            <div className="flex items-center gap-3">
              {!existingRoadAxis && (
                <button
                  onClick={onSkip}
                  className="flex items-center gap-1 text-xs text-[#68717a] hover:text-[#1d2b36] transition-colors"
                >
                  <SkipForward className="w-3.5 h-3.5" />
                  Überspringen
                </button>
              )}

              {(existingRoadAxis || !bothPointsSet) &&
                !(bothPointsSet && existingRoadAxis && !pointsMatchRoad) && (
                <button
                  onClick={onNext}
                  className="flex items-center gap-1.5 text-sm font-semibold text-[#a85c00] hover:text-[#6f3b00] transition-colors"
                >
                  Weiter zu Schritt 6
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
        done ? "text-[#765515] bg-[#fff8e6]"
        : active ? "text-[#5e4210] bg-[#fff4d9] font-semibold"
        : "text-[#7b8790]",
      ].join(" ")}
    >
      <span
        className={[
          "w-5 h-5 rounded-full flex items-center justify-center text-xs font-bold shrink-0 mt-0.5",
          done ? "bg-amber-500 text-white"
          : active ? "bg-amber-600 text-white"
          : "bg-[#e6e9e8] text-[#6d7880]",
        ].join(" ")}
      >
        {done ? "✓" : number}
      </span>
      {text}
    </div>
  )
}
