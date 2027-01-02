import type { QueuedRunState } from "../agents/pi-embedded-runner/queued-runs.js";
import type { SubagentWaitResult } from "../plugins/runtime/types.js";

function readQueued(value: unknown): QueuedRunState | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const queued = value as Record<string, unknown>;
  return typeof queued.lane === "string" &&
    typeof queued.queuedAhead === "number" &&
    typeof queued.activeCount === "number" &&
    typeof queued.queuedAt === "number"
    ? { lane: queued.lane, queuedAhead: queued.queuedAhead, activeCount: queued.activeCount, queuedAt: queued.queuedAt }
    : undefined;
}

/**
 * An `agent.wait` answer as the plugin runtime's wait gives it, for the
 * in-process seam (server-plugins.ts) and the loopback backend alike: the
 * status, its error, whether the wait slice expired, and, for a run still
 * waiting in a lane to start, where it waits (`queued`).
 */
export function toSubagentWaitResult(payload: unknown): SubagentWaitResult {
  const answer = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const status = answer.status;
  if (status !== "ok" && status !== "error" && status !== "timeout") {
    throw new Error(`Gateway agent.wait returned unexpected status: ${String(status)}`);
  }
  const queued = readQueued(answer.queued);
  return {
    status,
    ...(typeof answer.error === "string" && answer.error ? { error: answer.error } : {}),
    ...(typeof answer.waitExpired === "boolean" ? { waitExpired: answer.waitExpired } : {}),
    ...(status === "error" && typeof answer.failoverReason === "string" && answer.failoverReason
      ? { failoverReason: answer.failoverReason }
      : {}),
    ...(status === "error" &&
    typeof answer.cooldownResetAt === "number" &&
    Number.isFinite(answer.cooldownResetAt) &&
    answer.cooldownResetAt > 0
      ? { cooldownResetAt: answer.cooldownResetAt }
      : {}),
    ...(status === "error" && typeof answer.errorCode === "string" && answer.errorCode
      ? { errorCode: answer.errorCode }
      : {}),
    ...(status === "timeout" && typeof answer.abortReason === "string" && answer.abortReason
      ? { abortReason: answer.abortReason }
      : {}),
    ...(queued ? { queued } : {}),
  };
}
