/**
 * Which reply draws which footer in a turn, and what each footer sums.
 *
 * A reply with something to read draws a footer of its own. A reply with nothing to read (a `tools_load`, a silent
 * wake, a message to a teammate) gives up its own footer row: its steps and usage fold into the nearest footer that
 * draws, provided nothing is drawn between them, and replies left with no such footer share one row, aggregated
 * (Frank, 25 Nov 2026: the empty cache lines aggregate where nothing is between them; a reply with words keeps its own).
 *
 * What is drawn between two replies: another reply with something to read, a reply still running (its progress line),
 * and a notice the thread draws after a row (`hasNoticeAfter`). The messages between agents are not: folded behind a
 * chip, they are no more drawn than the replies with nothing to read.
 *
 * The footer an earlier reply already draws is the first choice, so a footer on screen only ever gains its steps and
 * never loses its row or changes height when a later reply lands (the thread is pinned to its bottom). A reply that has
 * none before it waits for the next reply that draws: one with words, or the reply running now, whose row is on screen
 * already as its progress line, so no row of its own appears for a moment and goes again as the reply starts talking.
 */
import { hasNoticeAfter } from "./classify-row";
import type { LayoutRow } from "./types";

/** What a piece of a turn is, to the footers. */
export type Slot =
  /** A reply with something to read: draws a footer. */
  | "body"
  /** A settled reply with nothing to read: folds into a footer. */
  | "silent"
  /** A reply with nothing to read that is running now: draws its progress line, and its footer once it has words. */
  | "starting"
  /** A message between agents. */
  | "team"
  /** A row drawn as nothing. */
  | "quiet";

/** The rows each footer sums, by the row that draws it, in the order the rows came. The drawing row is among them. */
export function footerOwners<P extends { row: LayoutRow }>(pieces: readonly P[], slotOf: (piece: P) => Slot): Map<string, LayoutRow[]> {
  const carried = new Map<string, LayoutRow[]>();
  /** Replies with nothing to read that no footer before them took: the next one that draws takes them, else they share a row. */
  let waiting: LayoutRow[] = [];
  /** The footer on screen that a reply with nothing to read, coming now, folds into: none once something is drawn after it. */
  let before: string | null = null;
  const share = () => {
    if (waiting.length > 0) carried.set(waiting[waiting.length - 1].id, waiting);
    waiting = [];
  };
  for (const piece of pieces) {
    const slot = slotOf(piece);
    const { row } = piece;
    if (slot === "body" || slot === "starting") {
      carried.set(row.id, [...waiting, row]);
      waiting = [];
      // A reply still running has no footer on screen yet, only its line: nothing folds back into it.
      before = slot === "body" && row.isRunning !== true ? row.id : null;
    } else if (slot === "silent") {
      if (before) carried.get(before)?.push(row);
      else waiting.push(row);
    }
    // A notice drawn after the row, whatever the row is: what comes next is on the other side of it.
    if (hasNoticeAfter(row)) {
      share();
      before = null;
    }
  }
  share();
  return carried;
}
