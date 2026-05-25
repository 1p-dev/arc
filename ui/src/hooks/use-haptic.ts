/**
 * Thin wrapper over the Web Vibration API. Gives the bottom-tab and other
 * touch surfaces a soft buzz on tap so the UI feels native on Android. iOS
 * Safari does not support `navigator.vibrate` — it silently no-ops, which is
 * the desired fallback (no errors, no warnings).
 *
 * Usage:
 *   const haptic = useHaptic();
 *   <button onClick={() => { haptic("light"); doThing(); }}>tap</button>
 */

type HapticStrength = "light" | "medium" | "heavy";

const HAPTIC_PATTERN: Record<HapticStrength, number> = {
  light: 8,
  medium: 16,
  heavy: 32,
};

export function useHaptic() {
  return (strength: HapticStrength = "light") => {
    if (typeof navigator === "undefined") return;
    const vibrate = navigator.vibrate?.bind(navigator);
    if (typeof vibrate !== "function") return;
    try {
      vibrate(HAPTIC_PATTERN[strength]);
    } catch {
      // Some browsers throw when called from a non-user-gesture context.
      // Silently ignore; the caller still works.
    }
  };
}
