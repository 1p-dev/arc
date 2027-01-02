/**
 * The lock pool's time-outs and wakes. One in-process timer is armed for the
 * nearest deadline in the table; when it fires, what fell due is settled
 * (`decide.ts`) and every owed notice is delivered through the session-input
 * queue the timer's callbacks use (`notice.ts`). A notice is cleared only once
 * the queue accepts it, so one a restart cut off is sent by the next boot, and
 * its idempotency key lands it once. The table is the durable record: a boot
 * re-arms from it (`startLockService`) and settles whatever fell due while the
 * gateway was down, as cron's catch-up does for a timer that fell due.
 */

import { SessionInputTargetNotFoundError } from "../agents/session-input/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveMachineSeatLimitForResource } from "../machines/seat-limit.js";
import { claimsLostIn, settleResource } from "./decide.js";
import { sessionIsInTurn, startGrantedClaim, watchGrantStarts } from "./grant-start.js";
import { lockNoticeDelivery, lockNoticeIdempotencyKey } from "./notice.js";
import { isLockNoticeSuppressed, lockServiceState as state, notifyLockResourceChanged } from "./service-state.js";
import {
  changeResource,
  clearLockNotice,
  isLockClaimHeld,
  listDueLockResources,
  listOwedLockNotices,
  nextLockDeadline,
  pruneEndedLockRows,
  readLockRow,
} from "./store.js";
import type { LockNotice, LockRow } from "./types.js";

const log = createSubsystemLogger("locks");

/** The longest one timer sleeps before it looks again; setTimeout cannot hold more than ~24.8 days. */
const MAX_ARM_MS = 60 * 60 * 1000;
/** After a delivery the queue did not accept, look again this soon. */
const RETRY_MS = 30_000;

export type EndedHeldLockClaim = Pick<LockRow, "id" | "sessionKey" | "passedOver">;

/** Best-effort cancel of any still-queued or armed grant wake for claims that just ended. */
async function cancelEndedGrantNotices(endedHeld: readonly EndedHeldLockClaim[]): Promise<void> {
  const cancel = state.deps.cancel;
  if (!cancel || endedHeld.length === 0) {
    return;
  }
  for (const claim of endedHeld) {
    try {
      await cancel({
        sessionKey: claim.sessionKey,
        idempotencyKey: lockNoticeIdempotencyKey(claim.id, "granted", claim.passedOver),
      });
    } catch (error) {
      log.warn(`evt=lock-grant-cancel-failed claim=${claim.id} error=${String(error)}`);
    }
  }
}

/** Settle every resource with a time-out due now. */
export async function sweepDueLocks(): Promise<number> {
  const now = state.deps.now();
  let changed = 0;
  const endedHeld: EndedHeldLockClaim[] = [];
  const changedResources: string[] = [];
  for (const resource of listDueLockResources(now)) {
    const resourceChanged = await changeResource(resource, (rows) => {
      const settled = settleResource(rows, now, undefined, resolveMachineSeatLimitForResource(resource));
      endedHeld.push(...claimsLostIn(settled));
      return { write: { update: settled }, result: settled.length };
    });
    if (resourceChanged > 0) {
      changed += resourceChanged;
      changedResources.push(resource);
    }
  }
  notifyLockResourceChanged(changedResources);
  await cancelEndedGrantNotices(endedHeld);
  if (changed > 0) {
    await deliverOwed();
  }
  return changed;
}

/** A wake no queue would take for this long is dropped: its session is not coming back for it. */
const OWED_NOTICE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Deliver one owed notice. True when it must be tried again. */
async function deliverOne(row: LockRow, notice: LockNotice): Promise<boolean> {
  if (notice === "granted" && !isLockClaimHeld(row.id, state.deps.now())) {
    log.info(`evt=lock-notice-dropped event=${notice} resource=${row.resource} claim=${row.id} reason=not-current`);
    await clearLockNotice(row.id, notice);
    return false;
  }
  if (isLockNoticeSuppressed(row, notice)) {
    log.info(`evt=lock-notice-suppressed event=${notice} resource=${row.resource} claim=${row.id} reason=managed`);
    // Its manager has it from here, and no turn is opened that would start its time.
    if (notice === "granted") {
      await startGrantedClaim(row.id);
    }
    await clearLockNotice(row.id, notice);
    return false;
  }
  // In a turn already: its time runs from here, and the notice names its end.
  if (notice === "granted" && row.startBy !== undefined && sessionIsInTurn(row.sessionKey)) {
    await startGrantedClaim(row.id);
    row = readLockRow(row.id) ?? row;
  }
  try {
    await state.deps.deliver(lockNoticeDelivery(row, notice));
    log.info(`evt=lock-notice event=${notice} resource=${row.resource} claim=${row.id}`);
  } catch (error) {
    const gone = error instanceof SessionInputTargetNotFoundError && error.reason === "session_missing";
    const stale = state.deps.now() - row.updatedAt > OWED_NOTICE_MAX_AGE_MS;
    if (!gone && !stale) {
      log.warn(
        `evt=lock-notice-failed event=${notice} resource=${row.resource} claim=${row.id} error=${String(error)}`,
      );
      return true;
    }
    // The chat is gone, or nothing has taken this wake for a day: nobody is left to tell.
    log.info(`evt=lock-notice-dropped event=${notice} resource=${row.resource} claim=${row.id}`);
  }
  await clearLockNotice(row.id, notice);
  return false;
}

/**
 * Deliver every owed notice, one pass at a time. A wake the queue did not
 * accept is tried again after RETRY_MS. A pass that fails is logged and never
 * blocks the next one, so a fault cannot stop every later wake.
 */
function deliverOwed(): Promise<void> {
  state.delivering = state.delivering
    .then(async () => {
      state.retryAt = undefined;
      let retry = false;
      for (const row of listOwedLockNotices()) {
        if (row.notice) {
          retry = (await deliverOne(row, row.notice)) || retry;
        }
      }
      if (retry) {
        state.retryAt = state.deps.now() + RETRY_MS;
      }
    })
    .catch((error: unknown) => {
      state.retryAt = state.deps.now() + RETRY_MS;
      log.warn(`evt=lock-notice-pass-failed error=${String(error)}`);
    });
  return state.delivering;
}

/** After a change is committed: wake in-process listeners, cancel ended grant wakes, send owed notices, and arm. Never throws. */
export async function afterLockChange(
  endedHeld: readonly EndedHeldLockClaim[] = [],
  changedResources: readonly string[] = [],
): Promise<void> {
  notifyLockResourceChanged(changedResources);
  await cancelEndedGrantNotices(endedHeld);
  await deliverOwed();
  try {
    arm();
  } catch (error) {
    log.warn(`evt=lock-arm-failed error=${String(error)}`);
  }
}

/** Forget ended rows past their retention, at most once an hour. */
async function pruneIfDue(): Promise<void> {
  const now = state.deps.now();
  if (state.prunedAt !== undefined && now - state.prunedAt < MAX_ARM_MS) {
    return;
  }
  state.prunedAt = now;
  await pruneEndedLockRows(now);
}

/** Arm the timer for the nearest deadline or retry, and no sooner than a failed tick's backoff. */
function arm(): void {
  if (!state.started) {
    return;
  }
  const soonest = [nextLockDeadline(), state.retryAt]
    .filter((value): value is number => value !== undefined)
    .toSorted((a, b) => a - b)[0];
  if (soonest === undefined) {
    clearTimer();
    return;
  }
  const target = state.backoffUntil === undefined ? soonest : Math.max(soonest, state.backoffUntil);
  if (state.timer && state.armedFor !== undefined && state.armedFor <= target) {
    return;
  }
  clearTimer();
  const delay = Math.min(Math.max(0, target - state.deps.now()), MAX_ARM_MS);
  state.armedFor = target;
  state.timer = setTimeout(() => {
    state.timer = undefined;
    state.armedFor = undefined;
    void tick({ requireStarted: true });
  }, delay);
  state.timer.unref?.();
}

function clearTimer(): void {
  if (state.timer) {
    clearTimeout(state.timer);
  }
  state.timer = undefined;
  state.armedFor = undefined;
}

/** One timer firing: settle what is due, deliver what is owed, arm for the next. Exported for tests. */
export async function runLockTick(opts?: { requireStarted?: boolean }): Promise<void> {
  const requireStarted = opts?.requireStarted === true;
  // A tick looks at everything, so the timer it may have been armed by is spent.
  clearTimer();
  if (requireStarted && !state.started) {
    return;
  }
  try {
    await pruneIfDue();
    if (requireStarted && !state.started) {
      return;
    }
    await sweepDueLocks();
    if (requireStarted && !state.started) {
      return;
    }
    await deliverOwed();
    state.backoffUntil = undefined;
  } catch (error) {
    // Waits RETRY_MS before the next try, so a lasting fault is not a tight loop.
    state.backoffUntil = state.deps.now() + RETRY_MS;
    log.warn(`evt=lock-tick-failed error=${String(error)}`);
  }
  if (requireStarted && !state.started) {
    return;
  }
  try {
    arm();
  } catch (error) {
    log.warn(`evt=lock-arm-failed error=${String(error)}`);
  }
}

/** When the timer is armed for, or undefined when it is not. For tests. */
export function lockTimerArmedFor(): number | undefined {
  return state.armedFor;
}

const tick = runLockTick;

/**
 * Boot: forget the old ended rows, settle what fell due while the gateway
 * was down, send what a restart cut off, and arm for the next deadline.
 * Called once the session-input queue is bound.
 */
export async function startLockService(): Promise<void> {
  state.started = true;
  state.prunedAt = undefined;
  state.retryAt = undefined;
  state.backoffUntil = undefined;
  state.stopWatching?.();
  state.stopWatching = watchGrantStarts(async () => await afterLockChange());
  await runLockTick({ requireStarted: true });
}

export function stopLockService(): void {
  state.started = false;
  state.stopWatching?.();
  state.stopWatching = undefined;
  clearTimer();
}
