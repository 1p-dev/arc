import { resolveGlobalMap } from "../shared/global-singleton.js";

/** One immediate ("now") outside-triggered sentry run per caller per 5 minutes. */
export const OUTSIDE_WAKE_NOW_WINDOW_MS = 5 * 60_000;

const MAX_TRACKED_CALLERS = 1_000;
const OUTSIDE_WAKE_LIMIT_KEY = Symbol.for("player-one.outsideWakeNow.lastByCaller");
const lastWakeNowByCaller = resolveGlobalMap<string, number>(OUTSIDE_WAKE_LIMIT_KEY);

/**
 * Resolve the effective wake mode for an outside caller requesting `"now"` or `"next-sentry"`.
 * Allows at most one `"now"` run per caller key per `windowMs` (default 5 min); over the limit,
 * downgrades `"now"` to `"next-sentry"` so the event still queues without firing an immediate run.
 */
export function resolveOutsideWakeMode(params: {
  callerKey: string;
  requestedMode: "now" | "next-sentry";
  nowMs?: number;
  windowMs?: number;
}): "now" | "next-sentry" {
  if (params.requestedMode !== "now") {
    return params.requestedMode;
  }
  const key = params.callerKey.trim();
  if (!key) {
    return "next-sentry";
  }
  const nowMs = params.nowMs ?? Date.now();
  const windowMs = params.windowMs ?? OUTSIDE_WAKE_NOW_WINDOW_MS;
  const lastAt = lastWakeNowByCaller.get(key);
  if (lastAt !== undefined && nowMs - lastAt < windowMs) {
    return "next-sentry";
  }
  lastWakeNowByCaller.delete(key);
  lastWakeNowByCaller.set(key, nowMs);
  if (lastWakeNowByCaller.size > MAX_TRACKED_CALLERS) {
    for (const [trackedKey, ts] of lastWakeNowByCaller) {
      if (nowMs - ts >= windowMs) {
        lastWakeNowByCaller.delete(trackedKey);
      }
      if (lastWakeNowByCaller.size <= MAX_TRACKED_CALLERS) {
        break;
      }
    }
    while (lastWakeNowByCaller.size > MAX_TRACKED_CALLERS) {
      const oldest = lastWakeNowByCaller.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      lastWakeNowByCaller.delete(oldest);
    }
  }
  return "now";
}

export function resetOutsideWakeLimitForTests(): void {
  lastWakeNowByCaller.clear();
}
