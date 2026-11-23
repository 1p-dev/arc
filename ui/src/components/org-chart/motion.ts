/**
 * The org chart's motion (dev-skills/ui-motion): a node that arrives fades and grows from 95% over 200 ms, one that goes
 * fades over 150 ms (shorter and quieter than its entrance), and one that moves glides to its place over 200 ms, all on
 * transform and opacity with the house ease-out. None of it plays under `prefers-reduced-motion`. These are local
 * constants, not the cards' `motion.ts`: that file imports Motion, which the apps bundle does not carry.
 */
export const NODE_ENTER_MS = 200;
export const NODE_EXIT_MS = 150;
export const NODE_MOVE_MS = 200;
export const NODE_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

/** The person asked for less motion. */
export function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
