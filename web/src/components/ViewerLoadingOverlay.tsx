import { Loader2 } from "lucide-react"

interface ViewerLoadingOverlayProps {
  message: string
  progress?: number | null
}

export function ViewerLoadingOverlay({ message, progress = null }: ViewerLoadingOverlayProps) {
  return (
    <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-[var(--color-surface-muted)]/85 text-[var(--color-text)]">
      <Loader2 className="h-10 w-10 animate-spin text-[var(--color-primary-600)]" />
      <p className="text-sm font-medium">{message}</p>
      {progress !== null && (
        <div
          className="h-2 w-56 overflow-hidden rounded-full bg-[var(--color-surface-subtle)]"
          aria-label={`${message}: ${progress}%`}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress}
        >
          <div
            className="h-full rounded-full bg-[var(--color-primary-600)] transition-[width] duration-150"
            style={{ width: `${progress}%` }}
          />
        </div>
      )}
    </div>
  )
}
