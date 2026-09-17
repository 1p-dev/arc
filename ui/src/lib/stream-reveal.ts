/**
 * How fast streamed reply text is revealed on screen.
 *
 * The gateway delivers a reply's text in steps (about every 150 ms), so the UI
 * types the new characters out between deliveries rather than jumping. The
 * old rule was a fixed 3 characters a frame, about 180 a second, with no way
 * to catch up: any model that wrote faster left the screen further and
 * further behind, and at the end of the run the whole remainder landed at
 * once ("slowly streaming, then suddenly finishing all in one go").
 *
 * The rule here reveals a share of the backlog each frame, measured in time
 * rather than frames. A small backlog is typed at the old gentle pace; a large
 * one is typed faster, so the screen trails the model by a bounded fraction of
 * a second however fast it writes, and the end of a run has almost nothing
 * left to jump.
 */

/** The slowest reveal: what the old fixed rate gave at 60 fps. */
export const REVEAL_MIN_CHARS_PER_SECOND = 180;

/**
 * The backlog is revealed over about this long. Two delivery intervals, so the
 * motion stays continuous between deliveries instead of finishing early and
 * waiting for the next one.
 */
export const REVEAL_CATCH_UP_MS = 300;

/**
 * A frame longer than this counts as this long. A background tab gets no
 * frames at all; on return the backlog eases in over a few frames rather than
 * landing in one.
 */
export const REVEAL_MAX_FRAME_MS = 100;

/** Used for the first frame of a burst, which has no previous frame to measure from. */
export const REVEAL_DEFAULT_FRAME_MS = 1000 / 60;

/**
 * The number of characters to show after a frame that took `elapsedMs`, given
 * `shown` on screen and `target` received. Never shrinks, never passes the
 * target, and always advances by at least one character while behind.
 */
export function nextRevealLength(shown: number, target: number, elapsedMs: number): number {
  if (shown >= target) return target;
  const measured = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : REVEAL_DEFAULT_FRAME_MS;
  const frameMs = Math.min(measured, REVEAL_MAX_FRAME_MS);
  const backlog = target - shown;
  const gentle = (REVEAL_MIN_CHARS_PER_SECOND * frameMs) / 1000;
  const catchUp = (backlog * frameMs) / REVEAL_CATCH_UP_MS;
  const step = Math.max(1, Math.ceil(Math.max(gentle, catchUp)));
  return Math.min(target, shown + step);
}
