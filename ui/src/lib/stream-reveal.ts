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

/** A word is held back at most this long once the model has stopped in the middle of it. */
export const HELD_WORD_MS = 250;

/** Longer than this without a break, it is no word to wait for (an address, a line of data). */
const LONGEST_WORD = 32;

/** After one of these a line may break: a space, or a letter of a script written without spaces. */
const WORD_END = /[\s\u0E00-\u0E7F\u3000-\u30FF\u3400-\u9FFF\uAC00-\uD7AF\uFF00-\uFFEF]/;

/** A new line holding only a list, heading or quote mark: drawn, it would be an empty bullet or turn the line above into a heading. */
const BARE_MARK = /\n\s*(?:[-*+]|\d{1,3}[.)]|#{1,6}|>)?[ \t]*$/;

/** A picture, or a link's address, that is still being written: drawn, it is lines of raw text that then collapse. */
const OPEN_PICTURE = /!\[[^\]\n]*(?:\](?:\([^)\n]*)?)?$/;
const OPEN_ADDRESS = /\]\([^)\s]*$/;

/**
 * How much of `shown` characters to draw so that the last word is whole. A word drawn by the letter starts at the end
 * of one line and hops to the next when it outgrows it.
 */
export function wholeWordsLength(target: string, shown: number): number {
  let end = Math.min(shown, target.length);
  if (end <= 0) return 0;
  const line = target.slice(target.lastIndexOf("\n", end - 1) + 1, end);
  const open = OPEN_PICTURE.exec(line) ?? OPEN_ADDRESS.exec(line);
  if (open) return trimMark(target, end - open[0].length);
  if (end === target.length || !WORD_END.test(target[end])) {
    const from = end;
    while (end > 0 && from - end <= LONGEST_WORD && !WORD_END.test(target[end - 1])) end -= 1;
    if (from - end > LONGEST_WORD) return from;
  }
  return trimMark(target, end);
}

function trimMark(target: string, end: number): number {
  // A reply can open with a mark, where no line break comes before it.
  const mark = BARE_MARK.exec(`${end <= 24 ? "\n" : ""}${target.slice(Math.max(0, end - 24), end)}`);
  return mark ? Math.max(0, end - mark[0].length) : end;
}
