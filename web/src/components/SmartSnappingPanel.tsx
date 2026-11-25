import { Magnet, Sparkles } from "lucide-react"

import type { CenterlineSnapStatus } from "../hooks/useCenterlineSnap"

interface SmartSnappingPanelProps {
  snapEnabled: boolean
  orthogonalSnapEnabled?: boolean
  snapStatus: CenterlineSnapStatus
  onSnapEnabledChange: (enabled: boolean) => void
  onOrthogonalSnapEnabledChange?: (enabled: boolean) => void
  showOrthogonal?: boolean
  isActive?: boolean
  isTemporarilyToggled?: boolean
  temporaryModifierLabel?: string
  className?: string
}

export function SmartSnappingPanel({
  snapEnabled,
  orthogonalSnapEnabled,
  snapStatus,
  onSnapEnabledChange,
  onOrthogonalSnapEnabledChange,
  showOrthogonal = true,
  isActive,
  isTemporarilyToggled = false,
  temporaryModifierLabel = "Shift",
  className = "",
}: SmartSnappingPanelProps) {
  const scanSnapAvailable = snapStatus === "ready"
  const statusText =
    snapStatus === "building" ? "Scan wird analysiert…"
    : snapStatus === "unavailable" ? "Scan-Erkennung nicht verfügbar"
    : snapStatus === "ready" ? "Scan-Kanten bereit"
    : "Wird vorbereitet…"

  return (
    <section
      className={`rounded-lg border border-sky-200 bg-sky-50/80 p-2.5 text-xs text-sky-950 ${className}`}
      aria-label="Smart Snapping"
    >
      <div className="flex items-center gap-2">
        <span className="flex h-6 w-6 items-center justify-center rounded-md bg-sky-600 text-white">
          <Magnet className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0">
          <h4 className="font-semibold">Smart Snapping</h4>
          <p className="text-[11px] text-sky-700">{statusText}</p>
        </div>
        {isActive !== undefined && (
          <span
            className={[
              "rounded-full px-1.5 py-0.5 text-[10px] font-semibold",
              isActive ? "bg-emerald-100 text-emerald-800" : "bg-slate-200 text-slate-600",
            ].join(" ")}
          >
            {isActive ? "Aktiv" : "Pausiert"}
            {isTemporarilyToggled ? ` · ${temporaryModifierLabel}` : ""}
          </span>
        )}
        <Sparkles className="ml-auto h-3.5 w-3.5 text-sky-500" aria-hidden="true" />
      </div>

      <div className="mt-2 space-y-1.5">
        <label className="flex cursor-pointer items-center gap-2">
          <input
            type="checkbox"
            checked={snapEnabled}
            onChange={(event) => onSnapEnabledChange(event.target.checked)}
            disabled={!scanSnapAvailable}
          />
          An Scan-Kanten einrasten
        </label>
        {showOrthogonal && (
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={orthogonalSnapEnabled ?? false}
              onChange={(event) => onOrthogonalSnapEnabledChange?.(event.target.checked)}
            />
            Rechtwinklig ausrichten
          </label>
        )}
      </div>

      <p className="mt-2 text-[11px] leading-snug text-sky-800">
        Rastet am nächsten erkannten Scan-Punkt oder Kreuzungszentrum ein.
        {showOrthogonal ?
          " Shift für einmaliges Einrasten; Ctrl richtet rechtwinklig aus."
        : " Shift schaltet Smart Snapping vorübergehend ein oder aus."}
      </p>
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-sky-800">
        <span className="flex items-center gap-1">
          <i className="h-2 w-2 rounded-full border-2 border-sky-500" />
          Scan-Punkt
        </span>
        <span className="flex items-center gap-1">
          <i className="h-2 w-2 rotate-45 border-2 border-amber-500" />
          Kreuzung
        </span>
      </div>
    </section>
  )
}
