/**
 * The lock pool's rules, as pure functions over one resource's rows. The
 * store runs them inside its write transaction and writes what they return,
 * so two changes at once cannot each pass a check the other breaks.
 *
 * - An exclusive claim is held alone. A shared claim (a seat) is held beside
 *   other shared claims, up to the smallest seat count any of them states;
 *   none stated is no limit.
 * - Waiters are served first in, first out. A waiter that cannot be admitted
 *   holds back every waiter behind it, so nobody jumps the queue.
 * - Only a release (a holder's own, the operator's break), a time-out or a
 *   new seat count (a renewal's, or a harness agent's changed setting) moves
 *   the queue, and the rows it changes carry the notice that wakes their
 *   sessions.
 */

import type { LockEndReason, LockKind, LockNotice, LockRow } from "./types.js";

export type LockCandidate = { kind: LockKind; seats?: number };

/** The seat limit holders and a candidate agree on: the smallest stated, or none. */
function seatLimit(rows: readonly LockCandidate[]): number | undefined {
  let limit: number | undefined;
  for (const row of rows) {
    if (row.kind === "shared" && row.seats !== undefined) {
      limit = limit === undefined ? row.seats : Math.min(limit, row.seats);
    }
  }
  return limit;
}

/**
 * Whether `candidate` may hold the resource beside `holders`.
 * Optional `resourceCeiling` (e.g. a machine's configured `seatLimit`) clamps
 * shared claims without altering behavior when unset (`undefined`).
 */
export function admits(holders: readonly LockCandidate[], candidate: LockCandidate, resourceCeiling?: number): boolean {
  if (holders.length === 0) {
    return true;
  }
  if (candidate.kind === "exclusive" || holders.some((row) => row.kind === "exclusive")) {
    return false;
  }
  const declared = seatLimit([...holders, candidate]);
  const effective =
    resourceCeiling === undefined
      ? declared
      : declared === undefined
        ? resourceCeiling
        : Math.min(declared, resourceCeiling);
  return effective === undefined || holders.length < effective;
}

function end(row: LockRow, reason: LockEndReason, now: number, notice?: LockNotice, note?: string): LockRow {
  return {
    ...row,
    state: "ended",
    endReason: reason,
    endedAt: now,
    updatedAt: now,
    ...(note ? { endNote: note } : {}),
    notice,
  };
}

/**
 * Time out what is due, then serve the queue. `rows` are the resource's held
 * and waiting rows in queue order. Returns only the rows that changed. A
 * waiter promoted here is told it holds the lock, except `quietId`: the claim
 * being made right now, whose own tool result says so.
 */
export function settleResource(
  rows: readonly LockRow[],
  now: number,
  quietId?: string,
  resourceCeiling?: number,
): LockRow[] {
  const changed: LockRow[] = [];
  const holders: LockRow[] = [];
  const waiters: LockRow[] = [];
  for (const row of rows) {
    if (row.state === "held" && row.expiresAt <= now) {
      changed.push(end(row, "expired", now, "expired"));
    } else if (row.state === "waiting" && row.expiresAt <= now) {
      changed.push(end(row, "wait-expired", now, "wait-expired"));
    } else if (row.state === "held") {
      holders.push(row);
    } else if (row.state === "waiting") {
      waiters.push(row);
    }
  }
  for (const waiter of waiters) {
    if (!admits(holders, waiter, resourceCeiling)) {
      break;
    }
    const granted: LockRow = {
      ...waiter,
      state: "held",
      grantedAt: now,
      expiresAt: now + waiter.ttlMs,
      updatedAt: now,
      notice: waiter.id === quietId ? undefined : "granted",
    };
    holders.push(granted);
    changed.push(granted);
  }
  return changed;
}

/** A holder's or waiter's own release: no notice, since the session asked for it. */
export function releaseRow(row: LockRow, now: number): LockRow {
  return end(row, row.state === "held" ? "released" : "left", now);
}

/** The operator's break: a release with a reason, and the holder is told. */
export function breakRow(row: LockRow, now: number, note: string): LockRow {
  return end(row, "broken", now, "broken", note);
}

/** The queue position of a waiter (1 is next), or undefined when it is not waiting. */
export function queuePosition(rows: readonly LockRow[], id: string): number | undefined {
  const waiting = rows.filter((row) => row.state === "waiting");
  const index = waiting.findIndex((row) => row.id === id);
  return index < 0 ? undefined : index + 1;
}
