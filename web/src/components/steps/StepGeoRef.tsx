import { CheckCircle, Globe, RotateCcw, SkipForward } from "lucide-react"

import type { CenterlineSnapStatus } from "../../hooks/useCenterlineSnap"
import type { GeoRefCalibration, GeoRefDraft, ScaleCalibration } from "../../types/workflow"
import type { Dimensions } from "../../utils/coordinateUtils"
import type { Point } from "../../utils/point"
import { type OverlayPointDragEvent } from "../DraggableOverlayPoint"
import { SmartSnappingPanel } from "../SmartSnappingPanel"
import { TwoPointOverlay } from "../TwoPointOverlay"

const CRS_OPTIONS = [
  { value: "", label: "Kein CRS / lokal" },
  { value: "GK3", label: "Gauss-Krüger Zone 3 (DHDN)" },
  { value: "GK4", label: "Gauss-Krüger Zone 4 (DHDN)" },
  { value: "UTM32N", label: "ETRS89 / UTM Zone 32N" },
  { value: "UTM33N", label: "ETRS89 / UTM Zone 33N" },
  { value: "lokal", label: "Lokales Koordinatensystem" },
]

interface StepGeoRefProps {
  point1: Point | null
  point2: Point | null
  previewPoint: Point | null
  pixelDistance: number | null
  viewerScale: number
  position: { x: number; y: number }
  imageDimensions: Dimensions
  scaleCalibration: ScaleCalibration | null
  existingCalib: GeoRefCalibration | null
  draft: GeoRefDraft
  onDraftChange: (draft: GeoRefDraft) => void
  onConfirm: (calib: GeoRefCalibration) => void
  onReset: () => void
  onSkip: () => void
  smartSnapEnabled: boolean
  smartSnapActive: boolean
  smartSnapTemporarilyToggled: boolean
  snapStatus: CenterlineSnapStatus
  onSmartSnapEnabledChange: (enabled: boolean) => void
  onMovePoint?: (index: 0 | 1, event: OverlayPointDragEvent) => void
  onMovePointEnd?: () => void
}

export function StepGeoRef({
  point1,
  point2,
  previewPoint,
  viewerScale,
  position,
  imageDimensions,
  scaleCalibration,
  existingCalib,
  draft,
  onDraftChange,
  onConfirm,
  onReset,
  onSkip,
  smartSnapEnabled,
  smartSnapActive,
  smartSnapTemporarilyToggled,
  snapStatus,
  onSmartSnapEnabledChange,
  onMovePoint,
  onMovePointEnd,
}: StepGeoRefProps) {
  const { p1x, p1y, p1z, p2x, p2y, p2z, crs } = draft

  const bothPointsSet = point1 !== null && point2 !== null
  const allCoordsSet =
    p1x !== "" && p1y !== "" && p1z !== "" && p2x !== "" && p2y !== "" && p2z !== ""

  const canConfirm = bothPointsSet && allCoordsSet

  // Scale cross-check: compare pixel-derived scale vs Step-2 scale
  const georefScale: number | null = (() => {
    if (!bothPointsSet || !point1 || !point2) return null
    const dpx = point2.x - point1.x
    const dpy = -(point2.y - point1.y) // Y-flip
    const dPixel = Math.sqrt(dpx * dpx + dpy * dpy)
    if (dPixel === 0) return null
    const wx1 = parseFloat(p1x)
    const wy1 = parseFloat(p1y)
    const wx2 = parseFloat(p2x)
    const wy2 = parseFloat(p2y)
    if (isNaN(wx1) || isNaN(wy1) || isNaN(wx2) || isNaN(wy2)) return null
    const dWorld = Math.sqrt((wx2 - wx1) ** 2 + (wy2 - wy1) ** 2)
    return dWorld > 0 ? dPixel / dWorld : null
  })()

  const scaleDeviation: number | null =
    georefScale !== null && scaleCalibration ?
      Math.abs(georefScale - scaleCalibration.pxPerMeter) / scaleCalibration.pxPerMeter
    : null

  const handleConfirm = () => {
    if (!point1 || !point2) return
    onConfirm({
      point1: {
        pixel: { x: point1.x, y: point1.y },
        world: { x: parseFloat(p1x), y: parseFloat(p1y), z: parseFloat(p1z) },
      },
      point2: {
        pixel: { x: point2.x, y: point2.y },
        world: { x: parseFloat(p2x), y: parseFloat(p2y), z: parseFloat(p2z) },
      },
      crs: crs || undefined,
    })
  }

  return (
    <>
      <TwoPointOverlay
        point1={point1}
        point2={point2}
        previewPoint={previewPoint}
        viewerScale={viewerScale}
        position={position}
        imageDimensions={imageDimensions}
        color="#7c3aed"
        showLine={false}
        onMovePoint={onMovePoint}
        onMovePointEnd={onMovePointEnd}
      />

      {/* Floating panel — same pattern as StepAxis/StepRoadAxis */}
      <div
        data-viewer-overlay
        className="absolute bottom-16 left-4 z-10 w-96 max-h-[calc(100vh-12rem)] overflow-y-auto overscroll-contain"
        onMouseDown={(e) => e.stopPropagation()}
        onMouseMove={(e) => e.stopPropagation()}
        onMouseUp={(e) => e.stopPropagation()}
      >
        <form
          className="bg-white/95 backdrop-blur-sm border border-violet-200 rounded-xl shadow-lg p-4 space-y-3"
          onSubmit={(event) => {
            event.preventDefault()
            handleConfirm()
          }}
        >
          {/* Header */}
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 rounded-full bg-violet-600 text-white flex items-center justify-center text-xs font-bold shrink-0">
              7
            </div>
            <h3 className="font-semibold text-gray-800">Georeferenzierung</h3>
            <span className="ml-auto rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-medium text-gray-500">
              Optional
            </span>
          </div>

          <p className="text-xs text-gray-500">
            Zwei bekannte Punkte auf dem Plan anklicken und Weltkoordinaten eingeben. Z = Unterkante
            Brückenoberbau.
          </p>
          <SmartSnappingPanel
            snapEnabled={smartSnapEnabled}
            isActive={smartSnapActive}
            isTemporarilyToggled={smartSnapTemporarilyToggled}
            snapStatus={snapStatus}
            onSnapEnabledChange={onSmartSnapEnabledChange}
            showOrthogonal={false}
          />

          {/* Point 1 */}
          <div
            className={[
              "rounded-lg border p-3 space-y-2",
              point1 ? "bg-violet-50 border-violet-200" : "bg-gray-50 border-gray-200",
            ].join(" ")}
          >
            <div className="flex items-center gap-2">
              <div className="w-4 h-4 rounded-full bg-violet-600 text-white text-[10px] font-bold flex items-center justify-center shrink-0">
                1
              </div>
              <p className="text-xs font-medium text-gray-800">
                {point1 ?
                  `Punkt 1: (${point1.x.toFixed(0)} / ${point1.y.toFixed(0)} px)`
                : "Referenzpunkt 1 anklicken"}
              </p>
              {point1 && <CheckCircle className="w-3.5 h-3.5 text-violet-500 ml-auto shrink-0" />}
            </div>
            {point1 && (
              <div className="grid grid-cols-3 gap-1.5">
                {[
                  { label: "X", value: p1x, key: "p1x" as const, ph: "500000" },
                  { label: "Y", value: p1y, key: "p1y" as const, ph: "5700000" },
                  { label: "Z", value: p1z, key: "p1z" as const, ph: "100.0" },
                ].map(({ label, value, key, ph }) => (
                  <div key={label}>
                    <label className="block text-[10px] text-gray-500 mb-0.5">{label} (m)</label>
                    <input
                      type="number"
                      step="any"
                      value={value}
                      onChange={(e) => onDraftChange({ ...draft, [key]: e.target.value })}
                      placeholder={ph}
                      className="w-full px-1.5 py-1 text-xs border border-gray-200 rounded font-mono focus:outline-none focus:ring-1 focus:ring-violet-400"
                    />
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Point 2 */}
          <div
            className={[
              "rounded-lg border p-3 space-y-2",
              point2 ? "bg-violet-50 border-violet-200" : "bg-gray-50 border-gray-200",
            ].join(" ")}
          >
            <div className="flex items-center gap-2">
              <div className="w-4 h-4 rounded-full bg-violet-600 text-white text-[10px] font-bold flex items-center justify-center shrink-0">
                2
              </div>
              <p className="text-xs font-medium text-gray-800">
                {point2 ?
                  `Punkt 2: (${point2.x.toFixed(0)} / ${point2.y.toFixed(0)} px)`
                : "Referenzpunkt 2 anklicken"}
              </p>
              {point2 && <CheckCircle className="w-3.5 h-3.5 text-violet-500 ml-auto shrink-0" />}
            </div>
            {point2 && (
              <div className="grid grid-cols-3 gap-1.5">
                {[
                  { label: "X", value: p2x, key: "p2x" as const, ph: "500030" },
                  { label: "Y", value: p2y, key: "p2y" as const, ph: "5700020" },
                  { label: "Z", value: p2z, key: "p2z" as const, ph: "100.0" },
                ].map(({ label, value, key, ph }) => (
                  <div key={label}>
                    <label className="block text-[10px] text-gray-500 mb-0.5">{label} (m)</label>
                    <input
                      type="number"
                      step="any"
                      value={value}
                      onChange={(e) => onDraftChange({ ...draft, [key]: e.target.value })}
                      placeholder={ph}
                      className="w-full px-1.5 py-1 text-xs border border-gray-200 rounded font-mono focus:outline-none focus:ring-1 focus:ring-violet-400"
                    />
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Scale cross-check */}
          {georefScale !== null && scaleCalibration && (
            <div
              className={[
                "p-2 rounded-lg border text-xs",
                scaleDeviation !== null && scaleDeviation > 0.05 ?
                  "bg-orange-50 border-orange-200 text-orange-800"
                : "bg-green-50 border-green-200 text-green-800",
              ].join(" ")}
            >
              <p className="font-medium mb-0.5">Maßstab-Kontrolle</p>
              <p className="font-mono">
                Georef: {georefScale.toFixed(1)} px/m · Schritt 2:{" "}
                {scaleCalibration.pxPerMeter.toFixed(1)} px/m
              </p>
              {scaleDeviation !== null && (
                <p>
                  Abweichung: {(scaleDeviation * 100).toFixed(1)} %
                  {scaleDeviation > 0.05 ? " ⚠" : " ✓"}
                </p>
              )}
            </div>
          )}

          {/* CRS dropdown */}
          <div>
            <label className="flex items-center gap-1 text-xs text-gray-500 mb-1">
              <Globe className="w-3 h-3" />
              Koordinatensystem (optional)
            </label>
            <select
              value={crs}
              onChange={(e) => onDraftChange({ ...draft, crs: e.target.value })}
              className="w-full px-2 py-1 text-xs border border-gray-200 rounded focus:outline-none focus:ring-1 focus:ring-violet-400"
            >
              {CRS_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>

          {/* Actions */}
          <div className="flex gap-1.5">
            <button
              type="button"
              onClick={onReset}
              title="Punkte zurücksetzen"
              className="flex items-center gap-1 px-2 py-1.5 text-xs border border-gray-200 rounded-lg hover:bg-gray-50 text-gray-600"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Reset
            </button>
            <button
              type="button"
              onClick={onSkip}
              className="flex items-center gap-1 px-2 py-1.5 text-xs border border-gray-200 rounded-lg hover:bg-gray-50 text-gray-600"
            >
              <SkipForward className="w-3.5 h-3.5" />
              Überspringen
            </button>
            <button
              type="submit"
              disabled={!canConfirm}
              className="flex-1 flex items-center justify-center gap-1.5 py-1.5 px-3 rounded-lg text-white font-semibold text-xs transition-opacity disabled:opacity-40 bg-violet-600 hover:bg-violet-700"
            >
              <CheckCircle className="w-3.5 h-3.5" />
              Bestätigen
            </button>
          </div>

          {existingCalib && (
            <div className="flex items-center gap-1.5 p-2 bg-violet-50 border border-violet-200 rounded-lg text-violet-800 text-xs">
              <CheckCircle className="w-3.5 h-3.5 shrink-0" />
              <span>Georef gesetzt{existingCalib.crs ? ` · ${existingCalib.crs}` : ""}</span>
            </div>
          )}
        </form>
      </div>
    </>
  )
}
