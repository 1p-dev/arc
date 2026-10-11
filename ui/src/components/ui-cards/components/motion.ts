/**
 * The motion constants the card components share, as the demo set them
 * (planning/ui-cards/MOTION-AND-SURFACES.md): one ease-out curve, critically
 * damped springs, and reduced motion read from the user's setting so every
 * move can become instant.
 */
import { useEffect, useState, type RefObject } from "react";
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

/**
 * Calls `then` once what is animating on the element, or with `subtree` on it and inside it, has finished; at once when
 * nothing is, or in a browser without Web Animations. `transitions` keeps only its CSS transitions. The scrim's
 * backdrop blur waits on it (DECISIONS 87): the blur arrives once the fan's cards have landed, and they move back once
 * it has left. The read brings the style up to date, so a transition the last change started is among what it waits on.
 */
export function afterAnimations(el: Element | null, then: () => void, { subtree = false, transitions = false } = {}): void {
  let running = el?.getAnimations?.({ subtree }) ?? [];
  if (transitions) running = running.filter((animation) => "transitionProperty" in animation);
  if (running.length === 0) then();
  else void Promise.allSettled(running.map((animation) => animation.finished)).then(then);
}

/** Whether the user asked for reduced motion; false when the setting cannot be read. */
export function useReduce(): boolean {
  return useReducedMotion() === true;
}

/**
 * Whether a loop may run (dev-skill ui-motion, idle rules): `enabled` (the state is live) while the element is on screen
 * and the document is visible. The busy pill's pulse (Badge) and a status card's turning phase (Stepper) share it.
 */
export function useOnScreen(ref: RefObject<HTMLElement>, enabled: boolean): boolean {
  const [onScreen, setOnScreen] = useState(true);
  const [visible, setVisible] = useState(() => (typeof document === "undefined" ? true : document.visibilityState !== "hidden"));
  useEffect(() => {
    if (!enabled) return;
    const onVisibility = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onVisibility);
    const el = ref.current;
    let observer: IntersectionObserver | undefined;
    if (el && "IntersectionObserver" in window) {
      observer = new IntersectionObserver((entries) => setOnScreen(entries.some((entry) => entry.isIntersecting)), { threshold: 0.1 });
      observer.observe(el);
    }
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      observer?.disconnect();
    };
  }, [ref, enabled]);
  return enabled && onScreen && visible;
}
