/**
 * The movement of a thread row that the layout has just put somewhere else (row-glide.ts): it is drawn where it was and
 * eases to where it is. `x` is how far below its place the row is drawn, in pixels, and `v` its speed.
 *
 * A critically damped spring, not a transition: a streaming reply moves the rows again before the last move has ended,
 * and the spring carries its speed into the next one where a transition would start again from rest and stutter.
 */

/** 95% of the way in about 240 ms; the last pixels of a tall move take until about 400 ms, so no move ends in a stop. */
const OMEGA = 20;

/** Nearer than this and slower than this, a row is in its place. */
const REST_PX = 0.3;
const REST_PX_PER_S = 6;

/** A frame longer than this moves the row as far as this one would, so a slow frame is not a leap. */
const MAX_FRAME_S = 0.05;

export type Glide = { x: number; v: number };

/** How much of a move from rest is still to go after `seconds`: 1 at its start, 0 at its end. */
export const moveLeft = (seconds: number): number => (1 + OMEGA * seconds) * Math.exp(-OMEGA * seconds);

export const atRest = (glide: Glide): boolean => glide.x === 0 && glide.v === 0;

/**
 * The layout moved the row by `-px`, so it is drawn `px` further from its place. The speed is kept, up to the speed that
 * reaches the place without passing it: a move that turns back would otherwise overshoot.
 */
export function pushGlide(glide: Glide, px: number): Glide {
  const x = glide.x + px;
  const fastest = -OMEGA * x;
  const towards = x > 0 ? Math.max(glide.v, fastest) : x < 0 ? Math.min(glide.v, fastest) : 0;
  return { x, v: towards };
}

/** The spring after `seconds`, solved exactly, so the path does not depend on the frame rate. */
export function stepGlide(glide: Glide, seconds: number): Glide {
  if (atRest(glide)) return glide;
  const dt = Math.min(Math.max(seconds, 0), MAX_FRAME_S);
  const decay = Math.exp(-OMEGA * dt);
  const k = glide.v + OMEGA * glide.x;
  const x = (glide.x + k * dt) * decay;
  const v = (glide.v - OMEGA * k * dt) * decay;
  return Math.abs(x) < REST_PX && Math.abs(v) < REST_PX_PER_S ? { x: 0, v: 0 } : { x, v };
}
