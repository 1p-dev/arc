/**
 * Which reply draws which footer, over the whole thread, and what each footer sums.
 *
 * A reply with something to read draws a footer of its own. A reply with nothing to read (a `tools_load`, a silent
 * wake, a message to a teammate) gives up its own footer row: its steps and usage fold into the nearest footer that
 * draws, provided nothing is drawn between them, and replies left with no such footer share one row, aggregated
 * (Frank, 25 Nov 2026: the empty cache lines aggregate where nothing is between them; a reply with words keeps its own).
 *
 * What is drawn between two replies: another reply with something to read, a reply still running (its progress line),
 * a notice the thread draws after a row (`hasNoticeAfter`), and any row that is not the agent's reply or a message
 * between agents: the operator's words, a card, a divider, another author's reply (`breakBefore`). The messages between
 * agents are not: folded behind a chip, they are no more drawn than the replies with nothing to read, so a fold crosses
 * them, and the turn an incoming message starts with them (Frank, 24 Nov 2026: team messages landing between replies
 * broke the grouping).
 *
 * The footer an earlier reply already draws is the first choice, so a footer on screen only ever gains its steps and
 * never loses its row or changes height when a later reply lands (the thread is pinned to its bottom). A reply that has
 * none before it waits for the next reply that draws: one with words, or the reply running now, whose row is on screen
 * already as its progress line, so no row of its own appears for a moment and goes again as the reply starts talking.
 */
import { agentTimerFromEntry, agentTimerOfRow, drawsNotice, hasNoticeAfter, timelineEntriesOf } from "./classify-row";
import type { LayoutRow, TurnReminder } from "./types";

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
  | "quiet"
  /** Anything else drawn: nothing folds across it. */
  | "break";

/** A row as the footers see it: what it is, and whether something is drawn just before it (another author's reply). */
export type FooterPiece = { row: LayoutRow; slot: Slot; breakBefore?: boolean };

/** The rows each footer sums, by the row that draws it, in the order the rows came. The drawing row is among them. */
export function footerOwners(pieces: readonly FooterPiece[]): Map<string, LayoutRow[]> {
  const carried = new Map<string, LayoutRow[]>();
  /** Replies with nothing to read that no footer before them took: the next one that draws takes them, else they share a row. */
  let waiting: LayoutRow[] = [];
  /** The footer on screen that a reply with nothing to read, coming now, folds into: none once something is drawn after it. */
  let before: string | null = null;
  const share = () => {
    // Own the collapsed bare row by its first silent reply so every team-chat card across the run stands below it and
    // joins one summed chip on that line, and later silent turns arriving live update the row in place without shifting.
    if (waiting.length > 0) carried.set(waiting[0].id, waiting);
    waiting = [];
  };
  const cut = () => {
    share();
    before = null;
  };
  for (const { row, slot, breakBefore } of pieces) {
    if (breakBefore) cut();
    if (slot === "break") {
      cut();
    } else if (slot === "body" || slot === "starting") {
      carried.set(row.id, [...waiting, row]);
      waiting = [];
      // A reply still running has no footer on screen yet, only its line: nothing folds back into it.
      before = slot === "body" && row.isRunning !== true ? row.id : null;
    } else if (slot === "silent") {
      if (before) carried.get(before)?.push(row);
      else waiting.push(row);
    }
    // A notice drawn after the row, whatever the row is: what comes next is on the other side of it.
    if (hasNoticeAfter(row)) cut();
  }
  share();
  return carried;
}

/**
 * Agent-set timer reminders folded into each footer owner, in chronological order. Each reminder attaches to the reply
 * it woke (`beforeRowId`), or trails the last reply before a visible break or the end of the thread.
 */
export function footerReminders(
  pieces: readonly FooterPiece[],
  owners: ReadonlyMap<string, readonly LayoutRow[]>,
): Map<string, TurnReminder[]> {
  const ownerOf = new Map<string, string>();
  for (const [ownerId, rows] of owners) {
    for (const row of rows) ownerOf.set(row.id, ownerId);
  }
  const byOwner = new Map<string, TurnReminder[]>();
  const attach = (ownerId: string, list: readonly TurnReminder[], beforeRowId?: string) => {
    if (list.length === 0) return;
    let bucket = byOwner.get(ownerId);
    if (!bucket) {
      bucket = [];
      byOwner.set(ownerId, bucket);
    }
    for (const item of list) {
      bucket.push(beforeRowId ? { ...item, beforeRowId } : item);
    }
  };

  let pending: TurnReminder[] = [];
  let lastOwner: string | null = null;
  const flushToLast = () => {
    if (lastOwner && pending.length > 0) attach(lastOwner, pending);
    pending = [];
  };
  const walkTimeline = (row: LayoutRow, placement: "before" | "after") => {
    const entries = timelineEntriesOf(row, placement);
    entries.forEach((entry, idx) => {
      if (drawsNotice(entry)) {
        flushToLast();
        lastOwner = null;
        return;
      }
      const reminder = agentTimerFromEntry(entry, `${row.id}:${placement}:${idx}`);
      if (reminder) pending.push(reminder);
    });
  };

  for (const { row, slot } of pieces) {
    walkTimeline(row, "before");
    const selfReminder = agentTimerOfRow(row);
    if (selfReminder) pending.push(selfReminder);

    if (slot === "break") {
      flushToLast();
      lastOwner = null;
    } else if (slot === "body" || slot === "starting" || slot === "silent") {
      const ownerId = ownerOf.get(row.id) ?? null;
      if (ownerId && pending.length > 0) {
        attach(ownerId, pending, row.id);
        pending = [];
      }
      lastOwner = ownerId;
    }

    walkTimeline(row, "after");
  }
  flushToLast();
  return byOwner;
}
