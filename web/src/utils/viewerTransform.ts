/**
 * Shared CSS variables for viewer pan/zoom.
 * Updating these on a host element moves all TransformedElement children
 * without React re-rendering.
 */

export const VIEWER_TX_VAR = "--viewer-tx"
export const VIEWER_TY_VAR = "--viewer-ty"
export const VIEWER_SCALE_VAR = "--viewer-scale"

export function applyViewerTransform(
  host: HTMLElement | null | undefined,
  position: { x: number; y: number },
  scale: number
): void {
  if (!host) return
  host.style.setProperty(VIEWER_TX_VAR, `${position.x}px`)
  host.style.setProperty(VIEWER_TY_VAR, `${position.y}px`)
  host.style.setProperty(VIEWER_SCALE_VAR, String(scale))
}
