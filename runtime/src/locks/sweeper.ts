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
import { settleResource } from "./decide.js";
import { lockNoticeDelivery } from "./notice.js";
import { lockServiceState as state } from "./service-state.js";
import {
  changeResource,
  clearLockNotice,
  listDueLockResources,
  listOwedLockNotices,
  nextLockDeadline,
  pruneEndedLockRows,
} from "./store.js";

const log = createSubsystemLogger("locks");

/** The longest one timer sleeps before it looks again; setTimeout cannot hold more than ~24.8 days. */
const MAX_ARM_MS = 60 * 60 * 1000;
/** After a delivery the queue did not accept, look again this soon. */
const RETRY_MS = 30_000;

/** Settle every resource with a time-out due now. */
export async function sweepDueLocks(): Promise<number> {
  const now = state.deps.now();
  let changed = 0;
  for (const resource of listDueLockResources(now)) {
    changed += await changeResource(resource, (rows) => {
      const settled = settleResource(rows, now);
      return { write: { update: settled }, result: settled.length };
    });
  }
  if (changed > 0) {
    await deliverOwed();
  }
  return changed;
}

/** Deliver every owed notice, one pass at a time; one the queue did not accept is tried again soon. */
function deliverOwed(): Promise<void> {
  state.delivering = state.delivering.then(async () => {
    let retry = false;
    for (const row of listOwedLockNotices()) {
      const notice = row.notice;
      if (!notice) {
        continue;
      }
      try {
        await state.deps.deliver(lockNoticeDelivery(row, notice));
        log.info(`evt=lock-notice event=${notice} resource=${row.resource} claim=${row.id}`);
        await clearLockNotice(row.id, notice);
      } catch (error) {
        if (error instanceof SessionInputTargetNotFoundError) {
          // The session is gone: nobody is left to tell.
          await clearLockNotice(row.id, notice);
          continue;
        }
        retry = true;
        log.warn(
          `evt=lock-notice-failed event=${notice} resource=${row.resource} claim=${row.id} error=${String(error)}`,
        );
      }
    }
    if (retry) {
      arm(state.deps.now() + RETRY_MS);
    }
  });
  return state.delivering;
}

export async function afterLockChange(): Promise<void> {
  await deliverOwed();
  arm();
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

/** Arm the timer for the nearest deadline, or for `at` when that is sooner. */
function arm(at?: number): void {
  if (!state.started) {
    return;
  }
  const deadline = nextLockDeadline();
  const target = [deadline, at].filter((value): value is number => value !== undefined).toSorted((a, b) => a - b)[0];
  if (target === undefined) {
    clearTimer();
    return;
  }
  if (state.timer && state.armedFor !== undefined && state.armedFor <= target) {
    return;
  }
  clearTimer();
  const delay = Math.min(Math.max(0, target - state.deps.now()), MAX_ARM_MS);
  state.armedFor = target;
  state.timer = setTimeout(() => {
    state.timer = undefined;
    state.armedFor = undefined;
    void tick();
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
export async function runLockTick(): Promise<void> {
  try {
    await pruneIfDue();
    await sweepDueLocks();
    await deliverOwed();
  } catch (error) {
    log.warn(`evt=lock-tick-failed error=${String(error)}`);
  }
  arm();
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
  await runLockTick();
}

export function stopLockService(): void {
  state.started = false;
  clearTimer();
}
