import { resolveGlobalMap } from "../shared/global-singleton.js";

/** One immediate ("now") outside-triggered sentry run per caller per 5 minutes. */
export const OUTSIDE_WAKE_NOW_WINDOW_MS = 5 * 60_000;

const MAX_TRACKED_CALLERS = 1_000;
const OUTSIDE_WAKE_LIMIT_KEY = Symbol.for("player-one.outsideWakeNow.lastByCaller");
const OUTSIDE_FOLLOWUP_LIMIT_KEY = Symbol.for("player-one.outsideWakeFollowup.lastBySession");
const lastWakeNowByCaller = resolveGlobalMap<string, number>(OUTSIDE_WAKE_LIMIT_KEY);
const lastOutsideFollowupBySession = resolveGlobalMap<string, number>(OUTSIDE_FOLLOWUP_LIMIT_KEY);

function recordBoundedTimestamp(map: Map<string, number>, key: string, nowMs: number, windowMs: number): void {
  map.delete(key);
  map.set(key, nowMs);
  if (map.size > MAX_TRACKED_CALLERS) {
    for (const [trackedKey, ts] of map) {
      if (nowMs - ts >= windowMs) {
        map.delete(trackedKey);
      }
      if (map.size <= MAX_TRACKED_CALLERS) {
        break;
      }
    }
    while (map.size > MAX_TRACKED_CALLERS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      map.delete(oldest);
    }
  }
}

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
  recordBoundedTimestamp(lastWakeNowByCaller, key, nowMs, windowMs);
  return "now";
}

/** Record that `sessionKey` ran an outside-events sentry turn at `nowMs`. */
export function recordOutsideEventsFollowupRun(sessionKey: string, nowMs = Date.now()): void {
  const key = sessionKey.trim();
  if (!key) {
    return;
  }
  recordBoundedTimestamp(lastOutsideFollowupBySession, key, nowMs, OUTSIDE_WAKE_NOW_WINDOW_MS);
}

/**
 * Whether `sentry-runner` may immediately re-request another `"outside-events"` run for
 * `sessionKey`. Bounded by the same 5-minute window as `resolveOutsideWakeMode` so `next-sentry`
 * wakes arriving mid-run cannot chain back-to-back outside LLM turns; queued events wait for the
 * next heartbeat instead.
 */
export function canRequestOutsideEventsFollowup(
  sessionKey: string,
  nowMs = Date.now(),
  windowMs = OUTSIDE_WAKE_NOW_WINDOW_MS,
): boolean {
  const key = sessionKey.trim();
  if (!key) {
    return false;
  }
  const lastAt = lastOutsideFollowupBySession.get(key);
  return lastAt === undefined || nowMs - lastAt >= windowMs;
}

export function resetOutsideWakeLimitForTests(): void {
  lastWakeNowByCaller.clear();
  lastOutsideFollowupBySession.clear();
}
