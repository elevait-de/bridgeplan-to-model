import { RotateCcw, ZoomIn, ZoomOut } from "lucide-react"

import { ZOOM_CONFIG } from "../constants"

interface ViewerControlsProps {
  scale: number
  maxScale?: number
  fileName: string | null
  onZoomIn: () => void
  onZoomOut: () => void
  onReset: () => void
}

export function ViewerControls({
  scale,
  maxScale = ZOOM_CONFIG.MAX_SCALE,
  fileName,
  onZoomIn,
  onZoomOut,
  onReset,
}: ViewerControlsProps) {
  return (
    <div className="absolute bottom-4 right-4 z-10 flex items-center gap-2 bg-white/90 backdrop-blur-sm border border-gray-200 rounded-xl px-3 py-2 shadow-sm">
      {fileName && <span className="text-xs text-gray-500 max-w-48 truncate mr-1">{fileName}</span>}
      <span className="text-xs font-mono text-gray-600 w-12 text-right">
        {Math.round(scale * 100)}%
      </span>
      <button
        onClick={onZoomOut}
        disabled={scale <= ZOOM_CONFIG.MIN_SCALE}
        className="p-1 rounded hover:bg-gray-100 disabled:opacity-40 transition-colors"
        title="Verkleinern"
      >
        <ZoomOut className="w-4 h-4 text-gray-600" />
      </button>
      <button
        onClick={onZoomIn}
        disabled={scale >= maxScale}
        className="p-1 rounded hover:bg-gray-100 disabled:opacity-40 transition-colors"
        title="Vergrößern"
      >
        <ZoomIn className="w-4 h-4 text-gray-600" />
      </button>
      <button
        onClick={onReset}
        className="p-1 rounded hover:bg-gray-100 transition-colors"
        title="Ansicht zurücksetzen"
      >
        <RotateCcw className="w-4 h-4 text-gray-600" />
      </button>
    </div>
  )
}
