import { useEffect, useState } from "react"

/**
 * A persistent smart-snap preference with Shift as a temporary inversion.
 * The same convention is used by BridgePlan placement tools.
 */
export function useSmartSnapPreference(defaultEnabled = false) {
  const [enabled, setEnabled] = useState(defaultEnabled)
  const [shiftPressed, setShiftPressed] = useState(false)

  useEffect(() => {
    const updateShift = (event: KeyboardEvent) => {
      if (event.key === "Shift") setShiftPressed(event.type === "keydown")
    }
    const clearShift = () => setShiftPressed(false)

    window.addEventListener("keydown", updateShift)
    window.addEventListener("keyup", updateShift)
    window.addEventListener("blur", clearShift)
    return () => {
      window.removeEventListener("keydown", updateShift)
      window.removeEventListener("keyup", updateShift)
      window.removeEventListener("blur", clearShift)
    }
  }, [])

  return {
    enabled,
    setEnabled,
    isActive: enabled !== shiftPressed,
    isTemporarilyToggled: shiftPressed,
  }
}
