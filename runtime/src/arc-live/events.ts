/**
 * "Something in an arc changed", as an in-process event. The gateway turns it
 * into `arc.changed` for every operator connection that may read
 * (`gateway/server/arc-events.ts`), and a page showing an arc live (Pulse)
 * patches what it holds or reads `arc.tree`, `arc.waiting` or `journal.query`
 * again.
 *
 * Three things change, and the payload says which:
 * - `journal`: an entry was written (`journal/service.ts`), with the entry;
 * - `session`: a session's row changed in a way the tree shows: its status
 *   line, or its run started or ended (`agents/session-status-line.ts`,
 *   `gateway/session-lifecycle-state.ts`), or a question it asked the
 *   operator was asked, answered, cancelled or expired
 *   (`channels/operator/question.ts`);
 * - `division`: a session was placed in a division or moved between them
 *   (`sessions/arc-team-store.ts`, `sessions/arc-move-store.ts`);
 * - `inbox`: an operator inbox entry that is not a chat's question (a notice,
 *   a nudge, or anything from no chat) was created, updated, closed, expired
 *   or released (`channels/operator/question.ts`), so an open Inbox list
 *   reads again. It names the chat it came from, when there is one, and says
 *   nothing about that chat's arc.
 *
 * The shape of `teams/events.ts`: a set of listeners, and a listener that
 * throws never stops the others or the writer.
 */

import type { JournalKind, JournalStatus } from "../journal/fields.js";

export const ARC_CHANGED_EVENT = "arc.changed";

export type ArcChangedEntry = {
  /** Absent on the runtime's own task row, whose write does not hand its id back. */
  id?: number;
  at: number;
  kind: JournalKind;
  status: JournalStatus;
  taskId: string | null;
  note: string;
  /** The entry's headline (`shared/headline.ts`); absent when it has none. */
  headline?: string;
  /** The runtime's own task row (`journal/lifecycle-events.ts`), which reads leave out by default. */
  runtime: boolean;
};

export type ArcChange =
  | {
      what: "journal";
      sessionKey: string;
      rootKey: string;
      divisionIds: string[];
      entry: ArcChangedEntry;
    }
  | { what: "session"; sessionKey: string; reason: "status-line" | "run" | "question" }
  | { what: "division"; sessionKey: string; divisionIds: string[]; reason: "placed" | "moved" | "renamed" }
  | { what: "inbox"; reason: "question"; sessionKey?: string };

/** What the browser receives: the change and when it was announced. */
export type ArcChangedPayload = ArcChange & { ts: number };

type ArcListener = (change: ArcChangedPayload) => void;

const LISTENERS = new Set<ArcListener>();

export function onArcChanged(listener: ArcListener): () => void {
  LISTENERS.add(listener);
  return () => {
    LISTENERS.delete(listener);
  };
}

/** Announce a change. Never throws: a listener's failure is its own. */
export function emitArcChanged(change: ArcChange, now: number = Date.now()): void {
  if (LISTENERS.size === 0) {
    return;
  }
  const payload: ArcChangedPayload = { ...change, ts: now };
  for (const listener of LISTENERS) {
    try {
      listener(payload);
    } catch {
      /* a listener's failure is its own */
    }
  }
}
