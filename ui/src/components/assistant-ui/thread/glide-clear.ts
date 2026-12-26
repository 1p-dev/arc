/**
 * Keeps a gliding piece of the thread off the one under it (row-glide.ts). Pure sums over the pieces' places, top to
 * bottom, so the rule "new text is never covered or cut" can be tested without a layout.
 */

/** What stands under growing text gives way by at most this much: the room the thread keeps under its last row. */
export const GIVE_PX = 32;

/** A new piece waits for its room at most this long; a reply writing without a pause would keep it waiting for good. */
export const LONGEST_WAIT_MS = 400;

export type ClearPiece = {
  /** Its laid out place on screen. */
  top: number;
  height: number;
  /** How far below its place it is drawn. */
  x: number;
  /** Empty room in the layout between it and the next piece (ReplyRoom.tsx). */
  room: number;
  /** Not shown yet. */
  waiting: boolean;
  /** Part of a reply, which must be whole when it shows. A new message may come up from under the end of the view. */
  whole: boolean;
};

/**
 * The next piece that shows, and how much lower than it this one may be drawn before it takes the gap the two keep in
 * a finished reply: the room under the text, and the places of the pieces between them that are still waiting.
 */
function nextShown(pieces: readonly ClearPiece[], i: number): { at: number; space: number } | null {
  let at = i + 1;
  while (at < pieces.length && pieces[at].waiting) at += 1;
  if (at >= pieces.length) return null;
  const endOf = (piece: ClearPiece) => piece.top + piece.height;
  const last = pieces[at - 1];
  return { at, space: Math.max(0, endOf(last) - endOf(pieces[i])) + last.room };
}

/**
 * Growth beyond what the pieces below may give way for. A piece still above its place comes down sooner, and the rows
 * above rise by the rest at once. Changes `x` in place.
 */
export function limitOverlap(pieces: ClearPiece[]): void {
  for (let i = pieces.length - 2; i >= 0; i -= 1) {
    if (pieces[i].waiting) continue;
    const next = nextShown(pieces, i);
    if (!next) continue;
    let excess = pieces[i].x - pieces[next.at].x - next.space - GIVE_PX;
    if (excess <= 0) continue;
    const down = Math.min(excess, Math.max(0, -pieces[next.at].x));
    for (let j = next.at; down > 0 && j < pieces.length; j += 1) pieces[j].x += Math.min(down, Math.max(0, -pieces[j].x));
    excess -= down;
    // The waiting pieces between rise with the rows above, so they come in where those have made their room.
    for (let j = 0; excess > 0 && j < next.at; j += 1) pieces[j].x -= excess;
  }
}

/** Where each piece is drawn this frame: at its `x`, or lower when the one above it would otherwise lie over it. */
export function drawnOffsets(pieces: readonly ClearPiece[]): number[] {
  const xs = pieces.map((piece) => piece.x);
  for (let i = 0; i < pieces.length - 1; i += 1) {
    if (pieces[i].waiting) continue;
    const next = nextShown(pieces, i);
    if (!next) continue;
    const over = xs[i] - xs[next.at] - next.space;
    if (over > 0) xs[next.at] += Math.min(over, GIVE_PX);
  }
  return xs;
}

/**
 * Which waiting pieces have their room now: drawn at its offset, the piece lies over nothing shown below it and, in a
 * reply, ends above `bottom`, the end of the view. Compared by offset, not by edge, since pieces can stand side by side (an avatar
 * and the name beside it).
 */
export function haveRoom(pieces: readonly ClearPiece[], xs: readonly number[], bottom: number): boolean[] {
  const ready = pieces.map(() => false);
  /** The most a piece here may be below its place. */
  let most = Infinity;
  for (let i = pieces.length - 1; i >= 0; i -= 1) {
    const piece = pieces[i];
    most += piece.room;
    if (piece.waiting) {
      ready[i] = xs[i] <= most + 0.01 && (!piece.whole || piece.top + piece.height + xs[i] <= bottom + 0.01);
      if (!ready[i]) continue;
    }
    most = Math.min(most, xs[i]);
  }
  return ready;
}
