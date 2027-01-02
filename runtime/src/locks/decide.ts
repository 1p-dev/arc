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
 * - A claim granted from the queue gets its time when its session's turn starts
 *   (`startClaim`). If that has not happened `GRANT_START_LIMIT_MS` after the
 *   grant and somebody else can have the lock, it goes to them, and the session
 *   goes back to its place in the queue. Several shared grants that together
 *   keep somebody out go on together. With nobody else waiting it keeps it
 *   until another session claims the lock, queueing or not.
 * - Only a release (a holder's own, the operator's break), a time-out or a
 *   new seat count (a renewal's, or a harness agent's changed setting) moves
 *   the queue, and the rows it changes carry the notice that wakes their
 *   sessions.
 */

import type { LockEndReason, LockKind, LockNotice, LockRow } from "./types.js";

/** How long a granted claim waits for its session's turn to start before the lock goes to the next in line. */
export const GRANT_START_LIMIT_MS = 5 * 60 * 1000;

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
    startBy: undefined,
    waitUntil: undefined,
    endReason: reason,
    endedAt: now,
    updatedAt: now,
    ...(note ? { endNote: note } : {}),
    notice,
  };
}

/** The claim's session has started the turn it was granted for: its time begins now. */
export function startClaim(row: LockRow, now: number): LockRow {
  // `updatedAt` stays: a grant that cannot be delivered after all is told by it (`undelivered-grant.ts`).
  return { ...row, startBy: undefined, waitUntil: undefined, expiresAt: now + row.ttlMs };
}

function grant(waiter: LockRow, now: number, quiet: boolean): LockRow {
  return {
    ...waiter,
    state: "held",
    grantedAt: now,
    // Its own call is its turn, so its time runs at once.
    expiresAt: now + (quiet ? waiter.ttlMs : GRANT_START_LIMIT_MS),
    startBy: quiet ? undefined : now + GRANT_START_LIMIT_MS,
    waitUntil: quiet ? undefined : waiter.expiresAt,
    updatedAt: now,
    notice: quiet ? undefined : "granted",
  };
}

/**
 * Back to its place in the queue, which `createdAt` keeps, for as long as it said it would wait: a chat that is gone
 * then leaves the queue too, and is not granted the lock again and again.
 */
function passOver(row: LockRow, now: number): LockRow {
  return {
    ...row,
    state: "waiting",
    grantedAt: undefined,
    startBy: undefined,
    waitUntil: undefined,
    expiresAt: row.waitUntil ?? now,
    updatedAt: now,
    notice: undefined,
    passedOver: (row.passedOver ?? 0) + 1,
    passedOverAt: now,
  };
}

/** Whether a grant's session has had its time to start and has not. */
function startIsOverdue(row: LockRow, now: number): boolean {
  return row.state === "held" && row.startBy !== undefined && row.startBy <= now;
}

/**
 * Who is served in place of an overdue holder: whoever was passed over least recently, those never passed over first,
 * so two sessions that both wait for a place to run do not hand the lock to each other past everyone behind them.
 */
function nextAfterOverdue(waiters: readonly LockRow[]): LockRow | undefined {
  return waiters.toSorted((a, b) => (a.passedOverAt ?? 0) - (b.passedOverAt ?? 0))[0];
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
  const overdue: LockRow[] = [];
  for (const row of rows) {
    if (startIsOverdue(row, now)) {
      overdue.push(row);
    } else if (row.state === "held" && row.expiresAt <= now) {
      changed.push(end(row, "expired", now, "expired"));
    } else if (row.state === "waiting" && row.expiresAt <= now) {
      changed.push(end(row, "wait-expired", now, "wait-expired"));
    } else if (row.state === "held") {
      holders.push(row);
    } else if (row.state === "waiting") {
      waiters.push(row);
    }
  }
  // What is free goes down the queue first; an overdue grant still takes its place until somebody can have it.
  while (waiters.length > 0 && admits([...holders, ...overdue], waiters[0], resourceCeiling)) {
    const waiter = waiters.shift()!;
    const granted = grant(waiter, now, waiter.id === quietId);
    holders.push(granted);
    changed.push(granted);
  }
  while (overdue.length > 0) {
    const next = nextAfterOverdue(waiters);
    if (!next || !admits(holders, next, resourceCeiling)) {
      // Nobody else can have it: it stays its holders', and is looked at again after another limit.
      changed.push(...overdue.map((row) => ({ ...row, expiresAt: now + GRANT_START_LIMIT_MS })));
      break;
    }
    // In place of one, or of as many as stand in its way: two late shared holders would else keep each other in place.
    do {
      changed.push(passOver(overdue.shift()!, now));
    } while (!admits([...holders, ...overdue], next, resourceCeiling));
    waiters.splice(waiters.indexOf(next), 1);
    const granted = grant(next, now, next.id === quietId);
    holders.push(granted);
    changed.push(granted);
  }
  return changed;
}

/** Of the rows a settlement changed, the claims that were held and no longer are: timed out, or passed over. */
export function claimsLostIn(settled: readonly LockRow[]): Array<Pick<LockRow, "id" | "sessionKey" | "passedOver">> {
  return settled
    .filter((row) => (row.state === "ended" && row.endReason === "expired") || row.state === "waiting")
    .map((row) => ({
      id: row.id,
      sessionKey: row.sessionKey,
      // The grant it lost was the one before this pass.
      ...(row.state === "waiting" ? { passedOver: (row.passedOver ?? 1) - 1 } : { passedOver: row.passedOver }),
    }));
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
