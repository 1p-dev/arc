/** The media query that says the person asked for less motion. */
export const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/**
 * Whether the person asked for less motion, read now. False where there is no window or no `matchMedia`. Imports
 * nothing, so the apps bundle (`runtime/assets/apps/org-chart.js`) takes it as it is, as it cannot take the cards'
 * `usePrefersReducedMotion`, which sits in a file that imports Motion.
 */
export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(REDUCED_MOTION_QUERY).matches;
}
