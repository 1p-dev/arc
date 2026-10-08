/**
 * The measured Button's arithmetic (Button.tsx, the demo's Btn of 2026-10-08):
 * the pill's width in whole pixels, the width move written as a whole pixel
 * every frame and snapped once within a pixel, and the roll's whole-pixel
 * offsets. Kept apart from the component so it can be tested frame by frame.
 */
import { animate } from "framer-motion";

/** The padding either side of the label window: the pill's own, as a plain length (12 px small, 14 px otherwise). */
export function pillPadding(size: "sm" | "md" | undefined): number {
  return size === "sm" ? 12 : 14;
}

/** The pill's width for its label: the label rounded up to a whole pixel, and the padding either side. */
export function pillWidth(label: number, padding: number): number {
  return Math.ceil(label - 0.01) + 2 * padding;
}

/** One frame of a width move: a whole pixel, and the target itself once within a pixel of it. */
export function widthFrame(value: number, to: number): number {
  return Math.abs(to - value) < 1 ? to : Math.round(value);
}

/**
 * Moves the pill's width from one whole pixel count to another on the main
 * thread, writing one whole pixel every frame (`widthFrame`), so the last frame
 * is the settled width. Returns a stop function that lands on the end. With
 * `instant` it only writes the end.
 */
export function animatePillWidth(el: HTMLElement, from: number, to: number, instant: boolean): () => void {
  if (instant || from === to) {
    el.style.width = `${to}px`;
    return () => {};
  }
  const controls = animate(from, to, {
    type: "spring",
    visualDuration: 0.28,
    bounce: 0,
    onUpdate: (value) => {
      el.style.width = `${widthFrame(value, to)}px`;
    },
    onComplete: () => {
      el.style.width = `${to}px`;
    },
  });
  return () => {
    controls.stop();
    el.style.width = `${to}px`;
  };
}

/** The roll's offset for the incoming label, a whole pixel from 20 down to 0; the outgoing one sits 20 px above it. */
export function rollFrame(value: number): number {
  return Math.round(value);
}
