/**
 * Whether this device keeps up with motion that the main thread draws frame by frame: 60 frames a second, or no motion.
 *
 * Whoever draws such a move says how long each of its frames took. When too many of the latest came late, moves are
 * placed at once, as with reduced motion, and tried again after a while. One long frame from something else changes
 * nothing. Kept for the page and not for a chat, since it is the device that is slow.
 */
import { prefersReducedMotion } from "./reduced-motion";

/** A frame that missed its turn at 60 a second, with room for a timer that is a little off. */
const LATE_MS = 25;
/** This many late frames among the latest so many: the eye sees a stutter, not a hitch. */
const LATE_FRAMES = 4;
const LATEST = 30;
/** How long moves are placed at once before the next try. It doubles each time a try fails, up to the longest. */
const FIRST_REST_MS = 10_000;
const LONGEST_REST_MS = 160_000;
/** This many frames of motion with no more than a hitch, and an earlier failure is forgotten. */
const KEPT_UP_FRAMES = 240;

let latest: boolean[] = [];
let kept = 0;
let rest = FIRST_REST_MS;
let atOnceUntil = 0;

/** A frame of a move took `ms`. True when that was one late frame too many: the move is to end where it is going. */
export function noteMotionFrame(ms: number, now = performance.now()): boolean {
  latest.push(ms > LATE_MS);
  if (latest.length > LATEST) latest.shift();
  kept += 1;
  if (kept >= KEPT_UP_FRAMES) rest = FIRST_REST_MS;
  if (latest.filter(Boolean).length < LATE_FRAMES) return false;
  latest = [];
  kept = 0;
  atOnceUntil = now + rest;
  rest = Math.min(rest * 2, LONGEST_REST_MS);
  return true;
}

/** Moves are placed at once: the person asked for less motion, or the device can't keep up just now. */
export const placesAtOnce = (now = performance.now()): boolean => prefersReducedMotion() || now < atOnceUntil;
