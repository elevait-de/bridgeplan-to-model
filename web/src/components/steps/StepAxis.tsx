import { useEffect } from "react"
import { ArrowRight, CheckCircle, Info, RotateCcw, Ruler } from "lucide-react"

import type { CenterlineSnapStatus } from "../../hooks/useCenterlineSnap"
import type { BridgeAxis } from "../../types/workflow"
import type { Dimensions } from "../../utils/coordinateUtils"
import type { Point } from "../../utils/point"
import { pointsNearlyEqual } from "../../utils/point"
import { type OverlayPointDragEvent } from "../DraggableOverlayPoint"
import { SmartSnappingPanel } from "../SmartSnappingPanel"
import { TwoPointOverlay } from "../TwoPointOverlay"

interface StepAxisProps {
  point1: Point | null
  point2: Point | null
  previewPoint: Point | null
  pixelDistance: number | null
  viewerScale: number
  position: { x: number; y: number }
  imageDimensions: Dimensions
  pxPerMeter: number
  existingAxis: BridgeAxis | null
  onConfirm: (axis: BridgeAxis) => void
  onReset: () => void
  onNext: () => void
  smartSnapEnabled: boolean
  smartSnapActive: boolean
  smartSnapTemporarilyToggled: boolean
  snapStatus: CenterlineSnapStatus
  onSmartSnapEnabledChange: (enabled: boolean) => void
  onMovePoint?: (index: 0 | 1, event: OverlayPointDragEvent) => void
  onMovePointEnd?: () => void
}

export function StepAxis({
  point1,
  point2,
  previewPoint,
  pixelDistance,
  viewerScale,
  position,
  imageDimensions,
  pxPerMeter,
  existingAxis,
  onConfirm,
  onReset,
  onNext,
  smartSnapEnabled,
  smartSnapActive,
  smartSnapTemporarilyToggled,
  snapStatus,
  onSmartSnapEnabledChange,
  onMovePoint,
  onMovePointEnd,
}: StepAxisProps) {
  const bothPointsSet = point1 !== null && point2 !== null
  const pointsMatchAxis =
    !!existingAxis &&
    pointsNearlyEqual(point1, existingAxis.point1) &&
    pointsNearlyEqual(point2, existingAxis.point2)
  const lengthM = pixelDistance !== null ? pixelDistance / pxPerMeter : null

  const handleConfirm = () => {
    if (!point1 || !point2 || lengthM === null) return
    const dx = point2.x - point1.x
    const dy = -(point2.y - point1.y) // flip Y: image-Y is down, IFC-Y is up
    const angleRad = Math.atan2(dy, dx)
    onConfirm({
      point1: { x: point1.x, y: point1.y },
      point2: { x: point2.x, y: point2.y },
      lengthM,
      angleRad,
    })
  }

  useEffect(() => {
    if (!bothPointsSet || lengthM === null) return
    if (!point1 || !point2) return
    const confirmAxis = () => {
      const dx = point2.x - point1.x
      const dy = -(point2.y - point1.y)
      onConfirm({
        point1: { x: point1.x, y: point1.y },
        point2: { x: point2.x, y: point2.y },
        lengthM,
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
      confirmAxis()
    }
    window.addEventListener("keydown", handleEnter)
    return () => window.removeEventListener("keydown", handleEnter)
  }, [bothPointsSet, lengthM, point1, point2, onConfirm])

  return (
    <>
      {/* SVG overlay */}
      <TwoPointOverlay
        point1={point1}
        point2={point2}
        previewPoint={previewPoint}
        viewerScale={viewerScale}
        position={position}
        imageDimensions={imageDimensions}
        color="#16a34a"
        onMovePoint={onMovePoint}
        onMovePointEnd={onMovePointEnd}
      />

      {/* Control panel */}
      <div
        data-viewer-overlay
        className="absolute bottom-16 left-4 z-10 w-80"
        onMouseDown={(e) => e.stopPropagation()}
        onMouseMove={(e) => e.stopPropagation()}
        onMouseUp={(e) => e.stopPropagation()}
      >
        <div className="bg-white/95 backdrop-blur-sm border border-green-200 rounded-xl shadow-lg p-4">
          {/* Header */}
          <div className="flex items-center gap-2 mb-3">
            <div className="w-6 h-6 rounded-full bg-green-600 text-white flex items-center justify-center text-xs font-bold shrink-0">
              4
            </div>
            <h3 className="font-semibold text-gray-800">Brückenachse abgreifen</h3>
          </div>

          {/* Existing axis banner */}
          {existingAxis && !bothPointsSet && (
            <div className="flex items-start gap-2 p-2 bg-green-50 border border-green-200 rounded-lg mb-3 text-sm text-green-800">
              <CheckCircle className="w-4 h-4 mt-0.5 shrink-0 text-green-600" />
              <div>
                <span className="font-medium">Achse gesetzt: </span>
                {existingAxis.lengthM.toFixed(2)} m &nbsp;
                <span className="text-green-600 text-xs">
                  ({(existingAxis.angleRad * (180 / Math.PI)).toFixed(1)}°)
                </span>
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
                text="Klicke auf den Startpunkt der Brückenachse"
              />
              <Instruction
                done={false}
                active={point1 !== null}
                number={2}
                text="Klicke auf den Endpunkt der Brückenachse"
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
          {bothPointsSet && lengthM !== null && (
            <div className="space-y-3">
              <div className="p-3 bg-green-50 border border-green-200 rounded-lg">
                <div className="flex items-center gap-2 mb-1">
                  <Ruler className="w-4 h-4 text-green-600" />
                  <span className="text-sm font-semibold text-green-800">Brückenlänge</span>
                </div>
                <p className="text-2xl font-bold text-green-700 pl-6">
                  {lengthM.toFixed(2)} <span className="text-base font-medium">m</span>
                </p>
                <p className="text-xs text-green-600 pl-6 mt-1">
                  {pixelDistance?.toFixed(1)} px &nbsp;·&nbsp; Winkel:{" "}
                  {(
                    (Math.atan2(-(point2!.y - point1!.y), point2!.x - point1!.x) * 180) /
                    Math.PI
                  ).toFixed(1)}
                  °
                </p>
              </div>

              <div className="flex items-center gap-2 text-xs text-gray-500">
                <Info className="w-3.5 h-3.5 shrink-0" />
                <span>Maßstab: {pxPerMeter.toFixed(2)} px/m</span>
              </div>

              <button
                onClick={handleConfirm}
                className="btn-primary w-full flex items-center justify-center gap-2"
              >
                <CheckCircle className="w-4 h-4" />
                Achse bestätigen
              </button>
            </div>
          )}

          {/* Footer */}
          <div className="flex items-center justify-between mt-3 pt-3 border-t border-gray-100">
            <button
              onClick={onReset}
              className="text-xs text-gray-400 hover:text-gray-600 flex items-center gap-1 transition-colors"
            >
              <RotateCcw className="w-3 h-3" />
              Zurücksetzen
            </button>

            {existingAxis && (!bothPointsSet || pointsMatchAxis) && (
              <button
                onClick={onNext}
                className="flex items-center gap-1.5 text-sm font-medium text-green-600 hover:text-green-800 transition-colors"
              >
                Weiter zu Schritt 5
                <ArrowRight className="w-4 h-4" />
              </button>
            )}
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
        : active ? "text-green-800 bg-green-50 font-medium"
        : "text-gray-400",
      ].join(" ")}
    >
      <span
        className={[
          "w-5 h-5 rounded-full flex items-center justify-center text-xs font-bold shrink-0 mt-0.5",
          done ? "bg-green-500 text-white"
          : active ? "bg-green-600 text-white"
          : "bg-gray-200 text-gray-400",
        ].join(" ")}
      >
        {done ? "✓" : number}
      </span>
      {text}
    </div>
  )
}
