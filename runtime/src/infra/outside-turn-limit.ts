import { resolveGlobalMap } from "../shared/global-singleton.js";

/** Maximum agent turns an outside software caller may start within one window. */
export const OUTSIDE_AGENT_TURN_MAX = 10;

/** Sliding window length for outside software caller agent turn rate limiting (60 seconds). */
export const OUTSIDE_AGENT_TURN_WINDOW_MS = 60_000;

const MAX_TRACKED_CALLERS = 1_000;
const OUTSIDE_AGENT_TURN_LIMIT_KEY = Symbol.for("player-one.outsideAgentTurn.timestampsByCaller");
const turnTimestampsByCaller = resolveGlobalMap<string, number[]>(OUTSIDE_AGENT_TURN_LIMIT_KEY);

export type OutsideAgentTurnBudgetResult =
  | {
      allowed: true;
      remaining: number;
      limit: number;
      windowMs: number;
    }
  | {
      allowed: false;
      retryAfterMs: number;
      retryAfterSeconds: number;
      limit: number;
      windowMs: number;
    };

function pruneTimestamps(timestamps: readonly number[], nowMs: number, windowMs: number): number[] {
  const cutoff = nowMs - windowMs;
  let firstValid = 0;
  while (firstValid < timestamps.length && timestamps[firstValid] <= cutoff) {
    firstValid += 1;
  }
  return firstValid === 0 ? [...timestamps] : timestamps.slice(firstValid);
}

function evictExcessCallers(nowMs: number, windowMs: number): void {
  if (turnTimestampsByCaller.size <= MAX_TRACKED_CALLERS) {
    return;
  }
  const cutoff = nowMs - windowMs;
  for (const [trackedKey, timestamps] of turnTimestampsByCaller) {
    const newest = timestamps[timestamps.length - 1];
    if (newest === undefined || newest <= cutoff) {
      turnTimestampsByCaller.delete(trackedKey);
    }
    if (turnTimestampsByCaller.size <= MAX_TRACKED_CALLERS) {
      return;
    }
  }
  while (turnTimestampsByCaller.size > MAX_TRACKED_CALLERS) {
    const oldest = turnTimestampsByCaller.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    turnTimestampsByCaller.delete(oldest);
  }
}

/**
 * Consume one agent-turn slot from the caller's sliding-window budget.
 *
 * Defaults to 10 turns per 60 seconds per caller key (matching `CONTROL_PLANE_WRITE_RATE_LIMIT`
 * cadence while capping runaway software loops and model spend). Blank caller keys fail closed.
 */
export function consumeOutsideAgentTurnBudget(params: {
  callerKey: string;
  nowMs?: number;
  maxTurns?: number;
  windowMs?: number;
}): OutsideAgentTurnBudgetResult {
  const nowMs = params.nowMs ?? Date.now();
  const limit =
    typeof params.maxTurns === "number" && Number.isFinite(params.maxTurns) && params.maxTurns > 0
      ? Math.floor(params.maxTurns)
      : OUTSIDE_AGENT_TURN_MAX;
  const windowMs =
    typeof params.windowMs === "number" && Number.isFinite(params.windowMs) && params.windowMs > 0
      ? Math.floor(params.windowMs)
      : OUTSIDE_AGENT_TURN_WINDOW_MS;
  const key = params.callerKey.trim();
  if (!key) {
    return {
      allowed: false,
      retryAfterMs: windowMs,
      retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)),
      limit,
      windowMs,
    };
  }

  const existing = turnTimestampsByCaller.get(key);
  const recent = existing ? pruneTimestamps(existing, nowMs, windowMs) : [];
  if (recent.length >= limit) {
    // Keep pruned entry fresh in LRU order so active callers are not evicted while capped.
    turnTimestampsByCaller.delete(key);
    turnTimestampsByCaller.set(key, recent);
    const oldestInWindow = recent[0] ?? nowMs;
    const retryAfterMs = Math.max(1_000, oldestInWindow + windowMs - nowMs);
    return {
      allowed: false,
      retryAfterMs,
      retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      limit,
      windowMs,
    };
  }

  recent.push(nowMs);
  turnTimestampsByCaller.delete(key);
  turnTimestampsByCaller.set(key, recent);
  evictExcessCallers(nowMs, windowMs);
  return {
    allowed: true,
    remaining: Math.max(0, limit - recent.length),
    limit,
    windowMs,
  };
}

/**
 * Read-only check of whether the caller currently has turn budget remaining, without consuming a slot.
 * Used ahead of costly pre-turn work (such as audio transcription) so over-limit callers fail fast
 * without burning a turn slot on non-turn paths like `/stop`.
 */
export function peekOutsideAgentTurnBudget(params: {
  callerKey: string;
  nowMs?: number;
  maxTurns?: number;
  windowMs?: number;
}): OutsideAgentTurnBudgetResult {
  const nowMs = params.nowMs ?? Date.now();
  const limit =
    typeof params.maxTurns === "number" && Number.isFinite(params.maxTurns) && params.maxTurns > 0
      ? Math.floor(params.maxTurns)
      : OUTSIDE_AGENT_TURN_MAX;
  const windowMs =
    typeof params.windowMs === "number" && Number.isFinite(params.windowMs) && params.windowMs > 0
      ? Math.floor(params.windowMs)
      : OUTSIDE_AGENT_TURN_WINDOW_MS;
  const key = params.callerKey.trim();
  if (!key) {
    return {
      allowed: false,
      retryAfterMs: windowMs,
      retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)),
      limit,
      windowMs,
    };
  }
  const existing = turnTimestampsByCaller.get(key);
  const recent = existing ? pruneTimestamps(existing, nowMs, windowMs) : [];
  if (recent.length >= limit) {
    const oldestInWindow = recent[0] ?? nowMs;
    const retryAfterMs = Math.max(1_000, oldestInWindow + windowMs - nowMs);
    return {
      allowed: false,
      retryAfterMs,
      retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      limit,
      windowMs,
    };
  }
  return {
    allowed: true,
    remaining: Math.max(0, limit - recent.length),
    limit,
    windowMs,
  };
}

export function resetOutsideAgentTurnLimitForTests(): void {
  turnTimestampsByCaller.clear();
}
