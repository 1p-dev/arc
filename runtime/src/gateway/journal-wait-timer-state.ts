import type { DurableWakeInput } from "../agents/durable-wake-ledger.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * Shared in-process registry of armed `journal-wait` (`time`) timers.
 *
 * Kept as a dependency-free leaf so `gateway/wait-wakes.ts` can check whether
 * a task has an armed `time` wait in O(1) without statically importing
 * `gateway/journal-wait-wake.ts` (or `durable-wake-ledger.ts`).
 */

export type ActiveTimeWaitTimer = {
  idempotencyKey: string;
  entryId: number;
  taskKey: string;
  timer: ReturnType<typeof setTimeout>;
  /** Set only for reload-rearmed waits so early cancellation resolves cleanly. */
  resolveReload?: (wake: DurableWakeInput | undefined) => void;
};

export type JournalWaitTimerState = {
  byKey: Map<string, ActiveTimeWaitTimer>;
  byTask: Map<string, Set<string>>;
};

export function journalWaitTaskKey(taskId: string, project: string | null): string {
  return JSON.stringify([taskId, project]);
}

export function journalWaitTimerState(): JournalWaitTimerState {
  return resolveGlobalSingleton(
    Symbol.for("player-one.journal-wait-timers.v1"),
    (): JournalWaitTimerState => ({
      byKey: new Map(),
      byTask: new Map(),
    }),
  );
}

/** O(1) check used before dynamically importing `journal-wait-wake.ts` to cancel superseded timers. */
export function hasActiveJournalTimeWait(taskId: string, project: string | null): boolean {
  const keys = journalWaitTimerState().byTask.get(journalWaitTaskKey(taskId, project));
  return Boolean(keys && keys.size > 0);
}
