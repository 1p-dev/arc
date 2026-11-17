// The timers a chat has set that are still to call it back, as the
// unattended-promise guard reads them.
//
// A timer is a callback into the chat that set it, the only chat the tool can
// target, kept by the scheduler across a restart. While one has a callback to
// come, the chat will be brought back, so a promise to look again or carry on
// is not one the turn leaves unkept. On the dev host (2026-11-17) a main chat
// set a three-minute timer, said it would look again, and had that sentence
// replaced with "I have not started a background task or worker"; the timer
// then woke it and it delivered the report.
//
// The record follows the timer, not the turn: a set adds it, a cancel removes
// it, and each callback the chat receives uses one of its callbacks up, so a
// callback turn that sets no new timer has nothing left to back a promise
// with. A timer whose last callback never arrives (a halt removed it, say) is
// forgotten six hours after it was due. The record is process-local: after a
// restart the guard knows of no timer until the next one is set. A promise is
// not measured against its timer: a three-minute timer backs "I'll keep at it
// overnight" too, since a missed correction costs less than a false one.

import { normalizeSystemEntryMeta } from "../../sessions/system-entry.js";

// The timer tool's name, typed here as the guard types the journal's: importing
// it from `agents/tools/timer-tool.ts` would bring the config loader and the
// gateway client into the guard's import graph.
const TIMER_TOOL_NAME = "timer";
const TIMERS_KEY = "__playerOneUnattendedPendingTimers";
const FORGET_AFTER_DUE_MS = 6 * 60 * 60_000;

type PendingTimer = { callbacksLeft: number; forgetAt: number };

function pendingTimers(): Map<string, Map<string, PendingTimer>> {
  const globals = globalThis as Record<string, unknown>;
  const existing = globals[TIMERS_KEY];
  if (existing instanceof Map) {
    return existing as Map<string, Map<string, PendingTimer>>;
  }
  const created = new Map<string, Map<string, PendingTimer>>();
  globals[TIMERS_KEY] = created;
  return created;
}

/**
 * The record a tool's result reports its status in: the result itself, its
 * `details`, or the JSON in one of its text parts. Undefined when none says.
 */
export function toolResultRecord(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 4 || !value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.status === "string") {
    return record;
  }
  const fromDetails = toolResultRecord(record.details, depth + 1);
  if (fromDetails) {
    return fromDetails;
  }
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      const text = part && typeof part === "object" ? (part as Record<string, unknown>).text : undefined;
      if (typeof text !== "string") {
        continue;
      }
      try {
        const parsed = toolResultRecord(JSON.parse(text), depth + 1);
        if (parsed) {
          return parsed;
        }
      } catch {
        // Non-JSON tool output reports no status.
      }
    }
  }
  return undefined;
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * Records what a `timer` call did to the chat's timers: a set that was
 * scheduled adds one, a cancel that went through removes it. A list, a refusal
 * and any other tool change nothing. True when the call was a `timer` call.
 */
export function noteTimerCall(sessionKey: string, event: Record<string, unknown>, nowMs = Date.now()): boolean {
  if (event.toolName !== TIMER_TOOL_NAME) {
    return false;
  }
  const result = typeof event.error === "string" ? undefined : toolResultRecord(event.result);
  const timerId = typeof result?.timerId === "string" && result.timerId ? result.timerId : undefined;
  if (result?.status === "canceled" && timerId) {
    pendingTimers().get(sessionKey)?.delete(timerId);
    return true;
  }
  if (result?.status !== "scheduled") {
    return true;
  }
  const callbacks = positiveInteger(result.repeatCount, 1);
  const firstAt = typeof result.firstCallbackAt === "string" ? Date.parse(result.firstCallbackAt) : Number.NaN;
  const intervalMs = positiveInteger(result.intervalSeconds, 0) * 1000;
  const lastDueAt = Number.isFinite(firstAt) ? firstAt + (callbacks - 1) * intervalMs : nowMs;
  const timers = pendingTimers().get(sessionKey) ?? new Map<string, PendingTimer>();
  // A set with no id still counts; it can only be forgotten by its deadline.
  timers.set(timerId ?? `unnamed:${nowMs}:${timers.size}`, {
    callbacksLeft: callbacks,
    forgetAt: Math.max(lastDueAt, nowMs) + FORGET_AFTER_DUE_MS,
  });
  pendingTimers().set(sessionKey, timers);
  return true;
}

/**
 * Uses up one callback of the timer a `timer-callback` system entry came
 * from: the entry's own count when it carries one, else one of those left.
 */
export function noteTimerCallback(sessionKey: string, systemEntry: unknown): void {
  const meta = normalizeSystemEntryMeta(systemEntry);
  const timerId = meta?.type === "timer-callback" ? meta.data?.timerId : undefined;
  if (typeof timerId !== "string") {
    return;
  }
  const timers = pendingTimers().get(sessionKey);
  const timer = timers?.get(timerId);
  if (!timers || !timer) {
    return;
  }
  const { occurrence, repeatCount } = meta?.data ?? {};
  const left =
    typeof occurrence === "number" && typeof repeatCount === "number"
      ? repeatCount - occurrence
      : timer.callbacksLeft - 1;
  if (left > 0) {
    timer.callbacksLeft = left;
  } else {
    timers.delete(timerId);
  }
}

/** Does a timer this chat set still have a callback to come? */
export function hasPendingTimer(sessionKey: string, nowMs = Date.now()): boolean {
  const timers = pendingTimers().get(sessionKey);
  if (!timers) {
    return false;
  }
  for (const [timerId, timer] of timers) {
    if (timer.forgetAt < nowMs) {
      timers.delete(timerId);
    }
  }
  if (timers.size === 0) {
    pendingTimers().delete(sessionKey);
    return false;
  }
  return true;
}

export function resetPendingTimersForTests(): void {
  pendingTimers().clear();
}
