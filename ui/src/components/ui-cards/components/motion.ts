/**
 * The motion constants the card components share, as the demo set them
 * (planning/ui-cards/MOTION-AND-SURFACES.md): one ease-out curve, critically
 * damped springs, and reduced motion read from the user's setting so every
 * move can become instant.
 */
import { useReducedMotion } from "framer-motion";

export const EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];

/** A layout or content move: about 300 ms, no bounce. */
export const SPRING = { type: "spring", visualDuration: 0.3, bounce: 0 } as const;

/** The segmented thumb and the measured button: a touch quicker. */
export const SPRING_QUICK = { type: "spring", visualDuration: 0.25, bounce: 0 } as const;

/** The card stack opening to the fan and back: one 270 ms move, no stagger (DEMO-LOG). */
export const SPRING_DECK = { type: "spring", visualDuration: 0.27, bounce: 0 } as const;

/** A choice row's detail unfolding under it and folding away (DECISIONS 67): the demo's 270 ms move, bounce 0. */
export const SPRING_DETAIL = { type: "spring", visualDuration: 0.27, bounce: 0 } as const;

/** A measured body's height (the step form's recipe). */
export const SPRING_BODY = { type: "spring", visualDuration: 0.4, bounce: 0 } as const;

/** A form step sliding in the direction of travel. */
export const SPRING_STEP = { type: "spring", visualDuration: 0.45, bounce: 0 } as const;

/** Whether the user asked for reduced motion; false when the setting cannot be read. */
export function useReduce(): boolean {
  return useReducedMotion() === true;
}
