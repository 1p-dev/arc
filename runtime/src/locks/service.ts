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

import { registerHarnessSeatLockBackend } from "../acp/harness-seat.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveMachineSeatLimitForResource } from "../machines/seat-limit.js";
import { boardOf, mergeLockRows, type LockBoardEntry } from "./board.js";
import { admits, breakRow, claimsLostIn, queuePosition, releaseRow, settleResource, startClaim } from "./decide.js";
import { startSeatedGrants } from "./grant-start.js";
import {
  lockServiceState as state,
  registerLockNoticeSuppressor,
  subscribeLockResourceChange,
} from "./service-state.js";
import { changeResource, listActiveLockRows } from "./store.js";
import { afterLockChange, sweepDueLocks, type EndedHeldLockClaim } from "./sweeper.js";
import type { LockHolder, LockRow } from "./types.js";
import type { LockClaimInput } from "./validate.js";

export type { LockBoardEntry };

const log = createSubsystemLogger("locks");

export type LockClaimOutcome =
  | { status: "held"; claim: LockBoardEntry; renewed: boolean; board: LockBoardEntry[] }
  | { status: "queued"; claim: LockBoardEntry; position: number; board: LockBoardEntry[] }
  | { status: "busy"; board: LockBoardEntry[] }
  | { status: "kind-mismatch"; claim: LockBoardEntry; board: LockBoardEntry[] };

/** The board entry for `id`, which the caller has just put on the board. */
function entryOf(board: readonly LockBoardEntry[], id: string): LockBoardEntry {
  const entry = board.find((candidate) => candidate.id === id);
  if (!entry) {
    throw new Error(`lock claim ${id} is missing from its own board`);
  }
  return entry;
}

/**
 * Take `input.resource` for `holder`. With `queue`, a session that cannot
 * have it now joins the back of the queue and is woken when it is its turn;
 * without, it is told who holds it. A session that already holds or waits
 * for it renews its own claim instead, keeping the kind it was taken with
 * (another kind is refused): nobody queues behind itself. Seats it states
 * replace those it had, and a waiter they make room for is served; with none
 * stated it keeps its own.
 *
 * The caller's own row is settled quietly: promoted here, it is told by this
 * call's result, and timed out here, it is claiming again right now, so
 * neither owes it a wake.
 */
export async function claimLock(
  holder: LockHolder,
  input: LockClaimInput,
  opts: { queue: boolean },
): Promise<LockClaimOutcome> {
  const now = state.deps.now();
  const id = state.deps.newId();
  const { outcome, endedHeld } = await changeResource<{
    outcome: LockClaimOutcome;
    endedHeld: EndedHeldLockClaim[];
  }>(input.resource, (stored) => {
    const resourceCeiling = resolveMachineSeatLimitForResource(input.resource);
    const mine = stored.find((row) => row.sessionKey === holder.sessionKey)?.id;
    // Its own call is its turn: a grant it has not started yet starts here, and is never passed over by this call.
    const rows = stored.map((row) =>
      row.id === mine && row.state === "held" && row.startBy !== undefined ? startClaim(row, now) : row,
    );
    const started = rows.filter((row, index) => row !== stored[index]);
    const settled = settleResource(rows, now, mine, resourceCeiling).map((row) =>
      row.id === mine && row.state === "ended" ? { ...row, notice: undefined } : row,
    );
    const endedHeld = claimsLostIn(settled);
    const current = mergeLockRows(rows, settled);
    const own = current.find((row) => row.sessionKey === holder.sessionKey);
    if (own && own.kind !== input.kind) {
      const board = boardOf(current);
      return {
        write: { update: [...started, ...settled] },
        result: {
          outcome: { status: "kind-mismatch", claim: entryOf(board, own.id), board },
          endedHeld,
        },
      };
    }
    if (own) {
      const renewed: LockRow = {
        ...own,
        ...(input.seats === undefined ? {} : { seats: input.seats }),
        reason: input.reason,
        task: input.task,
        wakeMode: input.wakeMode,
        ttlMs: input.ttlMs,
        expiresAt: now + (own.state === "held" ? input.ttlMs : input.waitMs),
        updatedAt: now,
      };
      const restated = mergeLockRows(current, [renewed]);
      // The rows were settled above, so this serves only a waiter the new seat count makes room for.
      const served = settleResource(restated, now, own.id, resourceCeiling);
      const after = mergeLockRows(restated, served);
      const board = boardOf(after);
      const claim = entryOf(board, own.id);
      const result: LockClaimOutcome =
        claim.state === "held"
          ? { status: "held", claim, renewed: true, board }
          : { status: "queued", claim, position: queuePosition(after, own.id) ?? 1, board };
      return {
        write: { update: [...settled.filter((row) => row.id !== own.id), renewed, ...served] },
        result: { outcome: result, endedHeld },
      };
    }
    const holders = current.filter((row) => row.state === "held");
    const queueEmpty = !current.some((row) => row.state === "waiting");
    const free = queueEmpty && admits(holders, input, resourceCeiling);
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
    // Somebody wants it now, so a grant whose session has not started in its time goes on at once. A claim that does not
    // queue takes one only while nobody does: it never goes past a session in the queue.
    const joined = [...current, row];
    const served = free || !(opts.queue || queueEmpty) ? [] : settleResource(joined, now, id, resourceCeiling);
    const taken = served.find((changed) => changed.id === id);
    if (!free && !opts.queue && taken?.state !== "held") {
      return {
        write: { update: settled },
        result: { outcome: { status: "busy", board: boardOf(current) }, endedHeld },
      };
    }
    const after = mergeLockRows(joined, served);
    const board = boardOf(after);
    const claim = entryOf(board, id);
    const result: LockClaimOutcome =
      claim.state === "held"
        ? { status: "held", claim, renewed: false, board }
        : { status: "queued", claim, position: queuePosition(after, id) ?? 1, board };
    return {
      write: {
        insert: [taken ?? row],
        update: [...settled, ...served.filter((changed) => changed.id !== id)],
      },
      result: { outcome: result, endedHeld: [...endedHeld, ...claimsLostIn(served)] },
    };
  });
  await afterLockChange(endedHeld, [input.resource]);
  return outcome;
}

export type LockReleaseOutcome = { status: "released" | "left" | "not-held" | "refused"; board: LockBoardEntry[] };

/** Give back `resource`, or leave its queue. The next waiter is served and woken. */
export async function releaseLock(
  sessionKey: string,
  resource: string,
  opts?: { claimId?: string; heldOnly?: boolean; canRelease?: () => boolean },
): Promise<LockReleaseOutcome> {
  const now = state.deps.now();
  const { outcome, endedHeld } = await changeResource<{
    outcome: LockReleaseOutcome;
    endedHeld: EndedHeldLockClaim[];
  }>(resource, (rows) => {
    const resourceCeiling = resolveMachineSeatLimitForResource(resource);
    const own = rows.find(
      (row) =>
        row.sessionKey === sessionKey &&
        (opts?.claimId === undefined || row.id === opts.claimId) &&
        (!opts?.heldOnly || row.state === "held"),
    );
    if (!own || (opts?.canRelease && !opts.canRelease())) {
      const settled = settleResource(rows, now, undefined, resourceCeiling);
      return {
        write: { update: settled },
        result: {
          outcome: { status: own ? "refused" : "not-held", board: boardOf(mergeLockRows(rows, settled)) },
          endedHeld: claimsLostIn(settled),
        },
      };
    }
    const released = releaseRow(own, now);
    const rest = rows.filter((row) => row.id !== own.id);
    const settled = settleResource(rest, now, undefined, resourceCeiling);
    const endedHeld = [
      ...(own.state === "held" ? [{ id: own.id, sessionKey: own.sessionKey, passedOver: own.passedOver }] : []),
      ...claimsLostIn(settled),
    ];
    return {
      write: { update: [released, ...settled] },
      result: {
        outcome: {
          status: own.state === "held" ? "released" : "left",
          board: boardOf(mergeLockRows(rest, settled)),
        },
        endedHeld,
      },
    };
  });
  await afterLockChange(endedHeld, [resource]);
  return outcome;
}

/**
 * Leave every queue `sessionKey` waits in, as its own release of a wait does:
 * no notice to it, and the queue behind it is served. A halt does this
 * (`agents/session-branch-halt.ts`), so a grant cannot start a session its
 * manager stopped: on roll 52 a harness queued, ended its turn as the `lock`
 * description says, was killed between turns, and the grant started it
 * again. Its held claims stay until released or timed out. Returns the
 * resources it left.
 */
export async function leaveLockQueues(sessionKey: string): Promise<string[]> {
  return await endSessionClaims(sessionKey, (row) => row.state === "waiting");
}

/**
 * Give up every lock `sessionKey` was granted whose turn has not started, with
 * no notice to it, and serve the queue behind it. A halt does this once the
 * sessions it stops have left their queues (`agents/session-halt-locks.ts`):
 * kept, the claim would go back to the queue after its time, and its next
 * grant would start the halted session. One that went back to the queue
 * meanwhile is left too. Returns the resources it gave up.
 */
export async function giveUpUnstartedLocks(sessionKey: string): Promise<string[]> {
  return await endSessionClaims(sessionKey, (row) => row.state === "waiting" || row.startBy !== undefined);
}

/**
 * Release everything `sessionKey` holds and leave every queue it waits in,
 * as its own releases do: no notice to it, and each queue behind it is
 * served. A chat moved to the Trash does this (`trash/chat-trash-locks.ts`):
 * on roll 55 a trashed harness held its lock until the claim timed out, and
 * the time-out's notice then tried three times to run a turn in the trashed
 * chat. Returns the resources it gave up.
 */
export async function releaseSessionLocks(sessionKey: string): Promise<string[]> {
  return await endSessionClaims(sessionKey, () => true);
}

/**
 * Give up everything the sessions `sessionKeys` name hold or wait for, as
 * their own releases do: every wait is left first, so a release served one at
 * a time never grants a lock to another of them, and wakes it. A lock names
 * its holder by the session's canonical key and a caller names a session as
 * its own index does, so the match ignores case. A chat moved to the Trash
 * (`trash/chat-trash-locks.ts`) and a position's last holder when a
 * replacement takes it over (`agents/team-chat/position-takeover.ts`) give up
 * their locks this way. Returns the resources whose waits were left and those
 * whose claims were released.
 */
export async function releaseLocksOfSessions(
  sessionKeys: readonly string[],
): Promise<{ left: string[]; released: string[] }> {
  const wanted = new Set(sessionKeys.map((key) => key.trim().toLowerCase()).filter(Boolean));
  const holders = new Set(
    listActiveLockRows()
      .map((row) => row.sessionKey)
      .filter((key) => wanted.has(key.toLowerCase())),
  );
  const left: string[] = [];
  const released: string[] = [];
  for (const holder of holders) {
    left.push(...(await leaveLockQueues(holder)));
  }
  for (const holder of holders) {
    released.push(...(await releaseSessionLocks(holder)));
  }
  return { left, released };
}

/** Ends the session's held and waiting claims that `ends` picks, one resource at a time, settling each queue behind them. */
async function endSessionClaims(sessionKey: string, ends: (row: LockRow) => boolean): Promise<string[]> {
  const resources = new Set(
    listActiveLockRows()
      .filter((row) => row.sessionKey === sessionKey && ends(row))
      .map((row) => row.resource),
  );
  if (resources.size === 0) {
    return [];
  }
  const now = state.deps.now();
  const ended: string[] = [];
  const endedHeld: EndedHeldLockClaim[] = [];
  try {
    for (const resource of resources) {
      const { endedIt, endedHeldForResource } = await changeResource<{
        endedIt: boolean;
        endedHeldForResource: EndedHeldLockClaim[];
      }>(resource, (rows) => {
        // Read again under the change: a wait granted since the read is held
        // now, and stays when only waits are being left.
        const resourceCeiling = resolveMachineSeatLimitForResource(resource);
        const own = rows.find((row) => row.sessionKey === sessionKey && ends(row));
        if (!own) {
          const settled = settleResource(rows, now, undefined, resourceCeiling);
          return {
            write: { update: settled },
            result: { endedIt: false, endedHeldForResource: claimsLostIn(settled) },
          };
        }
        const rest = rows.filter((row) => row.id !== own.id);
        const settled = settleResource(rest, now, undefined, resourceCeiling);
        return {
          write: { update: [releaseRow(own, now), ...settled] },
          result: {
            endedIt: true,
            endedHeldForResource: [
              ...(own.state === "held" ? [{ id: own.id, sessionKey: own.sessionKey, passedOver: own.passedOver }] : []),
              ...claimsLostIn(settled),
            ],
          },
        };
      });
      endedHeld.push(...endedHeldForResource);
      if (endedIt) {
        ended.push(resource);
      }
    }
  } finally {
    // A change that failed part way still committed the ones before it, and
    // the grants they owe go now, not at the next lock change or tick.
    await afterLockChange(endedHeld, ended);
  }
  return ended;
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
  const { outcome, endedHeld } = await changeResource<{
    outcome: LockBreakOutcome;
    endedHeld: EndedHeldLockClaim[];
  }>(params.resource, (rows) => {
    const resourceCeiling = resolveMachineSeatLimitForResource(params.resource);
    const targets = rows.filter(
      (row) => row.state === "held" && (params.claimId === undefined || row.id === params.claimId),
    );
    const broken = targets.map((row) => breakRow(row, now, params.reason));
    const rest = rows.filter((row) => !targets.includes(row));
    const settled = settleResource(rest, now, undefined, resourceCeiling);
    return {
      write: { update: [...broken, ...settled] },
      result: {
        outcome: {
          status: broken.length > 0 ? "broken" : "not-held",
          broken: boardOf(targets),
          board: boardOf(mergeLockRows(rest, settled)),
        },
        endedHeld: [
          ...targets.map((row) => ({
            id: row.id,
            sessionKey: row.sessionKey,
            passedOver: row.passedOver,
          })),
          ...claimsLostIn(settled),
        ],
      },
    };
  });
  if (outcome.status === "broken") {
    log.info(`evt=lock-broken resource=${params.resource} count=${outcome.broken.length}`);
  }
  await afterLockChange(endedHeld, [params.resource]);
  return outcome;
}

/** Active lock rows (held and waiting) for one resource, or all resources when omitted. */
export function listActiveLocksForResource(resource?: string): LockRow[] {
  return listActiveLockRows(resource);
}

/**
 * Re-settle one lock resource now (for example after a machine's optional seat
 * ceiling is raised or cleared so queued waiters can be promoted immediately).
 */
export async function settleLockResource(resource: string): Promise<number> {
  const now = state.deps.now();
  const { changed, endedHeld } = await changeResource<{
    changed: number;
    endedHeld: EndedHeldLockClaim[];
  }>(resource, (rows) => {
    const resourceCeiling = resolveMachineSeatLimitForResource(resource);
    const settled = settleResource(rows, now, undefined, resourceCeiling);
    return {
      write: { update: settled },
      result: { changed: settled.length, endedHeld: claimsLostIn(settled) },
    };
  });
  await afterLockChange(endedHeld, [resource]);
  return changed;
}

/**
 * Update the stated `seats` on active shared claims matching `match` on
 * `resource` and re-settle the queue in one transaction, so a raised or
 * cleared seat count promotes waiting claims immediately.
 */
export async function updateSharedLockSeats(params: {
  resource: string;
  seats: number | undefined;
  match: (row: LockRow) => boolean;
}): Promise<number> {
  const now = state.deps.now();
  const { changed, endedHeld } = await changeResource<{
    changed: number;
    endedHeld: EndedHeldLockClaim[];
  }>(params.resource, (rows) => {
    const resourceCeiling = resolveMachineSeatLimitForResource(params.resource);
    const expired = settleResource(rows, now, undefined, resourceCeiling);
    const endedHeld = claimsLostIn(expired);
    const current = mergeLockRows(rows, expired);
    const updatedSeats: LockRow[] = [];
    for (const row of current) {
      if (row.kind !== "shared" || !params.match(row) || row.seats === params.seats) {
        continue;
      }
      updatedSeats.push({
        ...row,
        seats: params.seats,
        updatedAt: now,
      });
    }
    if (updatedSeats.length === 0) {
      return {
        write: { update: expired },
        result: { changed: expired.length, endedHeld },
      };
    }
    const restated = mergeLockRows(current, updatedSeats);
    const served = settleResource(restated, now, undefined, resourceCeiling);
    const updatesById = new Map<string, LockRow>();
    for (const row of expired) {
      updatesById.set(row.id, row);
    }
    for (const row of updatedSeats) {
      updatesById.set(row.id, row);
    }
    for (const row of served) {
      updatesById.set(row.id, row);
    }
    return {
      write: { update: [...updatesById.values()] },
      result: { changed: updatesById.size, endedHeld: [...endedHeld, ...claimsLostIn(served)] },
    };
  });
  if (changed > 0) {
    await afterLockChange(endedHeld, [params.resource]);
  }
  return changed;
}

/** Who holds and who waits, for one resource or the whole pool. Time-outs already due are settled first. */
export async function lockStatus(resource?: string): Promise<LockBoardEntry[]> {
  await sweepDueLocks();
  const rows = listActiveLockRows(resource);
  const byResource = new Map<string, LockRow[]>();
  for (const row of rows) {
    byResource.set(row.resource, [...(byResource.get(row.resource) ?? []), row]);
  }
  return [...byResource.values()].flatMap(boardOf);
}

registerHarnessSeatLockBackend({
  claimLock,
  releaseLock,
  updateSharedLockSeats,
  listActiveLocksForResource,
  sweepDueLocks,
  registerLockNoticeSuppressor,
  subscribeLockResourceChange,
  startSeatedGrants,
});
