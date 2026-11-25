/**
 * Application-wide constants
 */

// Zoom configuration
export const ZOOM_CONFIG = {
  MIN_SCALE: 0.05,
  MAX_SCALE: 5,
  BRIDGE_MAX_SCALE: 20,
  ZOOM_STEP: 1.2,
  WHEEL_ZOOM_STEP: 1.1,
  SLIDER_STEP: 0.1,
} as const

// Image display configuration
export const IMAGE_CONFIG = {
  AUTO_FIT_MARGIN: 40,
  SCROLL_BAR_MARGIN: 20,
} as const

// Geometry interaction configuration
export const GEOMETRY_CONFIG = {
  // Hit detection
  SEGMENT_PROXIMITY_THRESHOLD: 15, // pixels - max distance for clicking on line segments

  // Point rendering
  POINT_RADIUS: 4,
  POINT_RADIUS_TEMP: 3,
  POINT_STROKE_WIDTH: 1.5,
  POINT_STROKE_WIDTH_TEMP: 1,
  // Handle rendering (for curve control points)
  HANDLE_RADIUS: 4,

  // Keyboard movement (arrow keys)
  ARROW_KEY_DELTA_SMALL: 1, // Alt key - tiny nudge
  ARROW_KEY_DELTA_NORMAL: 10, // Default - standard movement
  ARROW_KEY_DELTA_LARGE: 100, // Ctrl key - large jump
} as const

// Accepted image file types
export const ACCEPTED_IMAGE_TYPES = {
  "image/*": [".png", ".jpg", ".jpeg", ".gif", ".bmp", ".tiff", ".webp"],
} as const
