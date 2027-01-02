import { onAgentEvent } from "../../infra/agent-events.js";
import { isMarkedOwnerFailureAgentErrorPayload, isMarkedOwnerFailureRunId } from "../owner-failure-visibility.js";

const AGENT_RUN_CACHE_TTL_MS = 10 * 60_000;
/**
 * Embedded runs can emit transient lifecycle `error` events while auth/model
 * failover is still in progress. Give errors a short grace window so a
 * subsequent `start` event can cancel premature terminal snapshots.
 */
const AGENT_RUN_ERROR_RETRY_GRACE_MS = 15_000;

const agentRunCache = new Map<string, AgentRunSnapshot>();
const agentRunStarts = new Map<string, number>();
const pendingAgentRunErrors = new Map<string, PendingAgentRunError>();
let agentRunListenerStarted = false;

export type AgentRunSnapshot = {
  runId: string;
  status: "ok" | "error" | "timeout";
  startedAt?: number;
  endedAt?: number;
  error?: string;
  /**
   * Why every model failed, when that is how the run ended: the terminal failure's reason code
   * (`modelFailure.reason` on the lifecycle event, `model-fallback.ts`). A waiter that retries the turn reads it to
   * tell an outage that passes from a fault that does not (`session-input/service.ts`, T-1206).
   */
  failoverReason?: string;
  /** Epoch ms when the first cooling account resets, when cooldown-only exhaustion put the session in `waiting`. */
  cooldownResetAt?: number;
  /** The code of the error that ended the run, when a waiter acts on it (`infra/run-error-code.ts`). */
  errorCode?: string;
  /** Structured abort reason when an aborted lifecycle end ended the run (`agents/abort-reason.ts`). */
  abortReason?: string;
  /** True when the terminal lifecycle event carried structured owner-only `modelFailure` detail. */
  ownerFailure?: boolean;
  ts: number;
};

type PendingAgentRunError = {
  snapshot: AgentRunSnapshot;
  dueAt: number;
  timer: NodeJS.Timeout;
};

function pruneAgentRunCache(now = Date.now()) {
  for (const [runId, entry] of agentRunCache) {
    if (now - entry.ts > AGENT_RUN_CACHE_TTL_MS) {
      agentRunCache.delete(runId);
    }
  }
}

function recordAgentRunSnapshot(entry: AgentRunSnapshot) {
  pruneAgentRunCache(entry.ts);
  agentRunCache.set(entry.runId, entry);
}

function clearPendingAgentRunError(runId: string) {
  const pending = pendingAgentRunErrors.get(runId);
  if (!pending) {
    return;
  }
  clearTimeout(pending.timer);
  pendingAgentRunErrors.delete(runId);
}

function schedulePendingAgentRunError(snapshot: AgentRunSnapshot) {
  clearPendingAgentRunError(snapshot.runId);
  const dueAt = Date.now() + AGENT_RUN_ERROR_RETRY_GRACE_MS;
  const timer = setTimeout(() => {
    const pending = pendingAgentRunErrors.get(snapshot.runId);
    if (!pending) {
      return;
    }
    pendingAgentRunErrors.delete(snapshot.runId);
    recordAgentRunSnapshot(pending.snapshot);
  }, AGENT_RUN_ERROR_RETRY_GRACE_MS);
  timer.unref?.();
  pendingAgentRunErrors.set(snapshot.runId, { snapshot, dueAt, timer });
}

function getPendingAgentRunError(runId: string) {
  const pending = pendingAgentRunErrors.get(runId);
  if (!pending) {
    return undefined;
  }
  return {
    snapshot: pending.snapshot,
    dueAt: pending.dueAt,
  };
}

function createSnapshotFromLifecycleEvent(params: {
  runId: string;
  phase: "end" | "error";
  data?: Record<string, unknown>;
}): AgentRunSnapshot {
  const { runId, phase, data } = params;
  const startedAt = typeof data?.startedAt === "number" ? data.startedAt : agentRunStarts.get(runId);
  const endedAt = typeof data?.endedAt === "number" ? data.endedAt : undefined;
  const error = typeof data?.error === "string" ? data.error : undefined;
  const modelFailure = data?.modelFailure as { reason?: unknown } | undefined;
  const ownerFailure =
    phase === "error" &&
    (Boolean(modelFailure && typeof modelFailure === "object" && !Array.isArray(modelFailure)) ||
      isMarkedOwnerFailureAgentErrorPayload(data) ||
      isMarkedOwnerFailureRunId(runId));
  const failoverReason =
    phase === "error"
      ? typeof modelFailure?.reason === "string"
        ? modelFailure.reason
        : typeof data?.failoverReason === "string"
          ? data.failoverReason
          : undefined
      : undefined;
  const cooldownResetAt =
    phase === "error" &&
    typeof data?.cooldownResetAt === "number" &&
    Number.isFinite(data.cooldownResetAt) &&
    data.cooldownResetAt > 0
      ? data.cooldownResetAt
      : undefined;
  const errorCode = phase === "error" && typeof data?.errorCode === "string" ? data.errorCode : undefined;
  const abortReason =
    phase === "end" && data?.aborted && typeof data?.abortReason === "string" && data.abortReason
      ? data.abortReason
      : undefined;
  return {
    runId,
    status: phase === "error" ? "error" : data?.aborted ? "timeout" : "ok",
    startedAt,
    endedAt,
    error,
    ...(failoverReason ? { failoverReason } : {}),
    ...(cooldownResetAt !== undefined ? { cooldownResetAt } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(abortReason ? { abortReason } : {}),
    ...(ownerFailure ? { ownerFailure: true } : {}),
    ts: Date.now(),
  };
}

function ensureAgentRunListener() {
  if (agentRunListenerStarted) {
    return;
  }
  agentRunListenerStarted = true;
  onAgentEvent((evt) => {
    if (!evt) {
      return;
    }
    if (evt.stream !== "lifecycle") {
      return;
    }
    const phase = evt.data?.phase;
    if (phase === "start") {
      const startedAt = typeof evt.data?.startedAt === "number" ? evt.data.startedAt : undefined;
      agentRunStarts.set(evt.runId, startedAt ?? Date.now());
      clearPendingAgentRunError(evt.runId);
      // A new start means this run is active again (or retried). Drop stale
      // terminal snapshots so waiters don't resolve from old state.
      agentRunCache.delete(evt.runId);
      return;
    }
    if (phase !== "end" && phase !== "error") {
      return;
    }
    const snapshot = createSnapshotFromLifecycleEvent({
      runId: evt.runId,
      phase,
      data: evt.data,
    });
    agentRunStarts.delete(evt.runId);
    if (phase === "error") {
      schedulePendingAgentRunError(snapshot);
      return;
    }
    clearPendingAgentRunError(evt.runId);
    recordAgentRunSnapshot(snapshot);
  });
}

function getCachedAgentRun(runId: string) {
  pruneAgentRunCache();
  return agentRunCache.get(runId);
}

/**
 * Drop any cached failed/timed-out terminal snapshot or pending grace-window
 * error for `runId` before a durable `session-input` retry dispatches the same
 * run id again. Succeeded (`status: "ok"`) snapshots are left intact.
 */
export function clearAgentRunTerminalCache(runId: string): void {
  clearPendingAgentRunError(runId);
  const existing = agentRunCache.get(runId);
  if (existing && existing.status !== "ok") {
    agentRunCache.delete(runId);
  }
  agentRunStarts.delete(runId);
}

/**
 * Start recording terminal lifecycle outcomes now.
 *
 * The listener is process-wide and idempotent, and `waitForAgentJob` installs
 * it too -- but it installs it when somebody WAITS, which for a chat run is
 * after the run has already begun and can be after it has already failed. A
 * caller that will read the outcome later says so before the run starts.
 */
export function ensureAgentRunTracking() {
  ensureAgentRunListener();
}

/**
 * This run's observed terminal outcome, or undefined if none was observed.
 *
 * A terminal `error` is normally parked for `AGENT_RUN_ERROR_RETRY_GRACE_MS` so
 * that a following `start` can cancel a premature one, which is why the cache
 * alone is not the whole answer. A caller reading this at the point the run's
 * own dispatch has finished is past that question -- no further `start` is
 * coming for this run -- so the parked snapshot counts, and the recorded one
 * wins over it because it is the later observation.
 */
export function readAgentRunTerminalOutcome(runId: string): AgentRunSnapshot | undefined {
  ensureAgentRunListener();
  return getCachedAgentRun(runId) ?? getPendingAgentRunError(runId)?.snapshot;
}

export async function waitForAgentJob(params: {
  runId: string;
  timeoutMs: number;
  signal?: AbortSignal;
  ignoreCachedSnapshot?: boolean;
}): Promise<AgentRunSnapshot | null> {
  const { runId, timeoutMs, signal, ignoreCachedSnapshot = false } = params;
  ensureAgentRunListener();
  const cached = ignoreCachedSnapshot ? undefined : getCachedAgentRun(runId);
  if (cached) {
    return cached;
  }
  if (timeoutMs <= 0 || signal?.aborted) {
    return null;
  }

  return await new Promise((resolve) => {
    let settled = false;
    let pendingErrorTimer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;

    const clearPendingErrorTimer = () => {
      if (!pendingErrorTimer) {
        return;
      }
      clearTimeout(pendingErrorTimer);
      pendingErrorTimer = undefined;
    };

    const finish = (entry: AgentRunSnapshot | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearPendingErrorTimer();
      unsubscribe();
      if (onAbort) {
        signal?.removeEventListener("abort", onAbort);
      }
      resolve(entry);
    };

    const scheduleErrorFinish = (snapshot: AgentRunSnapshot, delayMs = AGENT_RUN_ERROR_RETRY_GRACE_MS) => {
      clearPendingErrorTimer();
      const effectiveDelay = Math.max(1, Math.min(Math.floor(delayMs), 2_147_483_647));
      pendingErrorTimer = setTimeout(() => {
        const latest = ignoreCachedSnapshot ? undefined : getCachedAgentRun(runId);
        if (latest) {
          finish(latest);
          return;
        }
        recordAgentRunSnapshot(snapshot);
        finish(snapshot);
      }, effectiveDelay);
      pendingErrorTimer.unref?.();
    };

    if (!ignoreCachedSnapshot) {
      const pending = getPendingAgentRunError(runId);
      if (pending) {
        scheduleErrorFinish(pending.snapshot, pending.dueAt - Date.now());
      }
    }

    const unsubscribe = onAgentEvent((evt) => {
      if (!evt || evt.stream !== "lifecycle") {
        return;
      }
      if (evt.runId !== runId) {
        return;
      }
      const phase = evt.data?.phase;
      if (phase === "start") {
        clearPendingErrorTimer();
        return;
      }
      if (phase !== "end" && phase !== "error") {
        return;
      }
      const latest = ignoreCachedSnapshot ? undefined : getCachedAgentRun(runId);
      if (latest) {
        finish(latest);
        return;
      }
      const snapshot = createSnapshotFromLifecycleEvent({
        runId: evt.runId,
        phase,
        data: evt.data,
      });
      if (phase === "error") {
        scheduleErrorFinish(snapshot);
        return;
      }
      recordAgentRunSnapshot(snapshot);
      finish(snapshot);
    });

    const timerDelayMs = Math.max(1, Math.min(Math.floor(timeoutMs), 2_147_483_647));
    const timer = setTimeout(() => finish(null), timerDelayMs);
    onAbort = () => finish(null);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

ensureAgentRunListener();
