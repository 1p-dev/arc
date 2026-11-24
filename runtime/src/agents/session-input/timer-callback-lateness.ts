import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { SessionInput } from "./types.js";

/**
 * How late a timer's callback is when it reaches its chat, said to the chat
 * and logged.
 *
 * A callback is due at `data.scheduledAtMs`, fired by the scheduler at
 * `data.firedAtMs` (`cron/service/timer.ts`) and queued for its chat, which
 * takes it when its current turn ends. On 20 Nov 2026 one due at 11:18
 * reached its chat at 11:36 and nothing said so (T-aadc9215833d). From a
 * minute late, its text opens with when it was due and where the time went,
 * and the gateway log gets one `evt=timer_callback_late` line.
 */

export const TIMER_CALLBACK_LATE_AFTER_MS = 60_000;

const log = createSubsystemLogger("session-input/timer-callback");

export type TimerCallbackLateness = {
  timerId?: string;
  lateMs: number;
  /** The scheduler's part: from due to fired. */
  firedLateMs?: number;
  /** The chat's part: from fired to now. */
  waitedForChatMs?: number;
};

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function minutes(ms: number): number {
  return Math.round(ms / 60_000);
}

/**
 * The input as its chat should receive it at `nowMs`: a late timer callback
 * with a first line saying how late, any other input unchanged.
 */
export function applyTimerCallbackLateness<T extends SessionInput>(
  input: T,
  nowMs: number,
): { input: T; late?: TimerCallbackLateness } {
  if (input.kind !== "system" || input.type !== "timer-callback") {
    return { input };
  }
  const dueAtMs = finite(input.data?.scheduledAtMs);
  if (dueAtMs === undefined || nowMs - dueAtMs < TIMER_CALLBACK_LATE_AFTER_MS) {
    return { input };
  }
  const firedAtMs = finite(input.data?.firedAtMs);
  const late: TimerCallbackLateness = {
    ...(typeof input.data?.timerId === "string" ? { timerId: input.data.timerId } : {}),
    lateMs: nowMs - dueAtMs,
    ...(firedAtMs !== undefined
      ? { firedLateMs: Math.max(0, firedAtMs - dueAtMs), waitedForChatMs: Math.max(0, nowMs - firedAtMs) }
      : {}),
  };
  const where =
    firedAtMs === undefined
      ? ""
      : (late.firedLateMs ?? 0) >= TIMER_CALLBACK_LATE_AFTER_MS
        ? ` The scheduler fired it ${minutes(late.firedLateMs ?? 0)} min late, at ${new Date(firedAtMs).toISOString()}, and it then waited ${minutes(late.waitedForChatMs ?? 0)} min for this chat.`
        : ` It fired on time and waited ${minutes(late.waitedForChatMs ?? 0)} min for this chat's turn to end.`;
  const deferred =
    typeof input.data?.deferredByLoadGovernor === "string" ? input.data.deferredByLoadGovernor : undefined;
  const governor = deferred ? ` The load governor had deferred it (${deferred}).` : "";
  const note = `[Late timer callback: due at ${new Date(dueAtMs).toISOString()}, delivered ${minutes(late.lateMs)} min late.${where}${governor}]`;
  return {
    input: { ...input, text: `${note}\n\n${input.text}`, data: { ...input.data, lateMs: late.lateMs } },
    late,
  };
}

/** One line per late callback handed to its chat. Ids and durations only, never the message. */
export function logTimerCallbackLate(sessionKey: string, late: TimerCallbackLateness): void {
  log.info(
    `evt=timer_callback_late timerId=${late.timerId ?? "unknown"} sessionKey=${sessionKey} lateMs=${late.lateMs}` +
      (late.firedLateMs !== undefined ? ` firedLateMs=${late.firedLateMs}` : "") +
      (late.waitedForChatMs !== undefined ? ` waitedForChatMs=${late.waitedForChatMs}` : ""),
  );
}
