/**
 * TransformedElement - A container that applies pan/zoom transforms.
 *
 * Prefers CSS variables (--viewer-tx/ty/scale) from an ancestor host so pan/zoom
 * can update the DOM without React re-renders. Falls back to position/scale props.
 */

import React from "react"

interface TransformedElementProps {
  scale: number
  position: { x: number; y: number }
  dimensions: { width: number; height: number }
  transition?: string
  /** Promote a compositor layer only while actively navigating (avoid permanent will-change). */
  promoteLayer?: boolean
  className?: string
  style?: React.CSSProperties
  children: React.ReactNode
}

export const TransformedElement: React.FC<TransformedElementProps> = ({
  scale,
  position,
  dimensions,
  transition,
  promoteLayer = false,
  className = "",
  style = {},
  children,
}) => {
  return (
    // The wrapper fills the viewer. It must not be a hit target: a later,
    // non-interactive overlay (saved closure lines, a preview) would otherwise
    // swallow clicks meant for polygons underneath. Children opt in via `style`.
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
      <div
        className={className}
        style={{
          width: dimensions.width,
          height: dimensions.height,
          flexShrink: 0,
          transform: `translate(var(--viewer-tx, ${position.x}px), var(--viewer-ty, ${position.y}px)) scale(var(--viewer-scale, ${scale}))`,
          transformOrigin: "center center",
          ...(promoteLayer ? { willChange: "transform" as const } : null),
          transition: transition ?? "none",
          ...style,
        }}
      >
        {children}
      </div>
    </div>
  )
}
