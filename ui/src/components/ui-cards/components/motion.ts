/**
 * The motion constants the card components share, as the demo set them
 * (private-repo/1p/plans/ui-cards/sections/06-look-and-motion.md): one ease-out curve, critically
 * damped springs, and reduced motion read from the user's setting so every
 * move can become instant.
 *
 * No card calls Motion's `animate` (private-repo/1p/plans/ui-cards/): it brings
 * its subject and sequence layers into the cards chunk, and Motion's core is
 * already loaded by the chat page. A move the compositor can draw runs on the
 * Web Animations API; a number the main thread must write every frame runs on
 * `tween`, Motion's own value animation without those layers.
 */
import { useEffect, useState, type RefObject } from "react";
import { animateSingleValue, createGeneratorEasing, generateLinearEasing, spring, supportsLinearEasing, useReducedMotion, type ValueAnimationTransition } from "framer-motion";

export const EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];

/** The ease-out curve as Web Animations easing, as Motion hands it to the browser. */
export const EASE_CSS = `cubic-bezier(${EASE.join(", ")})`;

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
 * A spring as Web Animations timing, converted as Motion converts one for the browser: the time it takes to settle and
 * its curve as `linear()`; ease-out over 300 ms where `linear()` is not supported, as Motion falls back.
 */
export function springTiming(transition: { visualDuration: number; bounce: number }): KeyframeAnimationOptions {
  if (!supportsLinearEasing()) return { duration: 300, easing: "ease-out" };
  const { ease, duration } = createGeneratorEasing(transition, 100, spring);
  return { duration: duration * 1000, easing: generateLinearEasing(ease, duration * 1000) };
}

/**
 * A Web Animation timed from the moment it was asked for, as Motion times the moves it hands to the browser (its start
 * time set to the call, not left to the first frame drawn): the first frame is already a frame in, and the move ends
 * when Motion's ended.
 */
export function fromNow(move: Animation): Animation {
  move.startTime = performance.now();
  return move;
}

/**
 * A number moved on the main thread, for what the compositor cannot draw: a height or a width written as whole pixels
 * every frame, a label's roll, the viewer's pose. It is what `animate(from, to, options)` ran beneath its subject and
 * sequence layers: Motion's value animation on Motion's frame loop, the same frames; `stop()` leaves it where it is,
 * and `onComplete` runs once it has finished, in a microtask after its last frame, as `animate` called it.
 */
export function tween(from: number, to: number, { onComplete, ...transition }: ValueAnimationTransition<number>): { stop: () => void } {
  const animation = animateSingleValue(from, to, transition);
  // Motion skips a move with nothing to run (no animation, its end written in the next frame), and `animate` then
  // called `onComplete` at once.
  const running = animation ? [animation.finished] : [];
  if (onComplete) void Promise.all(running).then(onComplete);
  return { stop: () => animation?.stop() };
}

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
