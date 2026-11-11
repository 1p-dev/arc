/**
 * The installation's lock pool: claim, wait, release, break and status, and
 * the time-outs (private-repo/1p/plans/arc/sections/06-approvals-secrets-
 * and-locks.md, "Locks"; made like the repository's own `scripts/lock.sh`).
 *
 * Only a release (a session's own, or the operator's break) or a time-out
 * fires anything. Each change is written with the notices it owes in one
 * transaction (`store.ts`, `decide.ts`), and the notices are then delivered
 * through the session-input queue the timer's callbacks use (`notice.ts`).
 * A notice is cleared only once the queue accepts it, so one a restart cut
 * off is sent by the next boot, and its idempotency key lands it once.
 * Time-outs and the wakes themselves are the sweeper's (`sweeper.ts`).
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import { boardOf, mergeLockRows as merge, type LockBoardEntry } from "./board.js";
import { admits, breakRow, queuePosition, releaseRow, settleResource } from "./decide.js";
import { lockServiceState as state } from "./service-state.js";
import { changeResource, listActiveLockRows } from "./store.js";
import { afterLockChange as afterChange, sweepDueLocks as sweepDue } from "./sweeper.js";
import type { LockHolder, LockRow } from "./types.js";
import type { LockClaimInput } from "./validate.js";

export type { LockBoardEntry };

const log = createSubsystemLogger("locks");

export type LockClaimOutcome =
  | { status: "held"; claim: LockBoardEntry; renewed: boolean; board: LockBoardEntry[] }
  | { status: "queued"; claim: LockBoardEntry; position: number; board: LockBoardEntry[] }
  | { status: "busy"; board: LockBoardEntry[] };

/**
 * Take `input.resource` for `holder`. With `queue`, a session that cannot
 * have it now joins the back of the queue and is woken when it is its turn;
 * without, it is told who holds it. A session that already holds or waits
 * for it renews its own claim instead: nobody queues behind itself.
 */
export async function claimLock(
  holder: LockHolder,
  input: LockClaimInput,
  opts: { queue: boolean },
): Promise<LockClaimOutcome> {
  const now = state.deps.now();
  const id = state.deps.newId();
  const outcome = await changeResource<LockClaimOutcome>(input.resource, (rows) => {
    const settled = settleResource(rows, now);
    const current = merge(rows, settled);
    const own = current.find((row) => row.sessionKey === holder.sessionKey);
    if (own) {
      const renewed: LockRow = {
        ...own,
        reason: input.reason,
        task: input.task,
        wakeMode: input.wakeMode,
        ttlMs: input.ttlMs,
        expiresAt: now + (own.state === "held" ? input.ttlMs : input.waitMs),
        updatedAt: now,
      };
      const after = merge(current, [renewed]);
      const result: LockClaimOutcome =
        own.state === "held"
          ? {
              status: "held",
              claim: boardOf(after).find((e) => e.id === own.id)!,
              renewed: true,
              board: boardOf(after),
            }
          : {
              status: "queued",
              claim: boardOf(after).find((e) => e.id === own.id)!,
              position: queuePosition(after, own.id) ?? 1,
              board: boardOf(after),
            };
      return { write: { update: [...settled, renewed] }, result };
    }
    const holders = current.filter((row) => row.state === "held");
    const queueEmpty = !current.some((row) => row.state === "waiting");
    const free = queueEmpty && admits(holders, input);
    if (!free && !opts.queue) {
      return { write: { update: settled }, result: { status: "busy", board: boardOf(current) } };
    }
    const row: LockRow = {
      id,
      resource: input.resource,
      kind: input.kind,
      ...(input.seats === undefined ? {} : { seats: input.seats }),
      state: free ? "held" : "waiting",
      ...holder,
      ...(input.task ? { task: input.task } : {}),
      reason: input.reason,
      wakeMode: input.wakeMode,
      ttlMs: input.ttlMs,
      expiresAt: now + (free ? input.ttlMs : input.waitMs),
      ...(free ? { grantedAt: now } : {}),
      createdAt: now,
      updatedAt: now,
    };
    const after = [...current, row];
    const board = boardOf(after);
    const claim = board.find((entry) => entry.id === id)!;
    const result: LockClaimOutcome = free
      ? { status: "held", claim, renewed: false, board }
      : { status: "queued", claim, position: queuePosition(after, id) ?? 1, board };
    return { write: { insert: [row], update: settled }, result };
  });
  await afterChange();
  return outcome;
}

export type LockReleaseOutcome = { status: "released" | "left" | "not-held"; board: LockBoardEntry[] };

/** Give back `resource`, or leave its queue. The next waiter is served and woken. */
export async function releaseLock(sessionKey: string, resource: string): Promise<LockReleaseOutcome> {
  const now = state.deps.now();
  const outcome = await changeResource<LockReleaseOutcome>(resource, (rows) => {
    const own = rows.find((row) => row.sessionKey === sessionKey);
    if (!own) {
      const settled = settleResource(rows, now);
      return { write: { update: settled }, result: { status: "not-held", board: boardOf(merge(rows, settled)) } };
    }
    const released = releaseRow(own, now);
    const rest = rows.filter((row) => row.id !== own.id);
    const settled = settleResource(rest, now);
    return {
      write: { update: [released, ...settled] },
      result: {
        status: own.state === "held" ? "released" : "left",
        board: boardOf(merge(rest, settled)),
      },
    };
  });
  await afterChange();
  return outcome;
}

export type LockBreakOutcome = { status: "broken" | "not-held"; broken: LockBoardEntry[]; board: LockBoardEntry[] };

/**
 * The operator's break: release every holder of `resource`, or the one claim
 * `claimId` names, with a reason that is recorded and told to the holder. The
 * next waiter is served and woken. Who may break is the caller's to check.
 */
export async function breakLock(params: {
  resource: string;
  reason: string;
  claimId?: string;
}): Promise<LockBreakOutcome> {
  const now = state.deps.now();
  const outcome = await changeResource<LockBreakOutcome>(params.resource, (rows) => {
    const targets = rows.filter(
      (row) => row.state === "held" && (params.claimId === undefined || row.id === params.claimId),
    );
    const broken = targets.map((row) => breakRow(row, now, params.reason));
    const rest = rows.filter((row) => !targets.includes(row));
    const settled = settleResource(rest, now);
    return {
      write: { update: [...broken, ...settled] },
      result: {
        status: broken.length > 0 ? "broken" : "not-held",
        broken: boardOf(targets),
        board: boardOf(merge(rest, settled)),
      },
    };
  });
  if (outcome.status === "broken") {
    log.info(`evt=lock-broken resource=${params.resource} count=${outcome.broken.length}`);
  }
  await afterChange();
  return outcome;
}

/** Who holds and who waits, for one resource or the whole pool. Time-outs already due are settled first. */
export async function lockStatus(resource?: string): Promise<LockBoardEntry[]> {
  await sweepDue();
  const rows = listActiveLockRows(resource);
  const byResource = new Map<string, LockRow[]>();
  for (const row of rows) {
    byResource.set(row.resource, [...(byResource.get(row.resource) ?? []), row]);
  }
  return [...byResource.values()].flatMap(boardOf);
}
