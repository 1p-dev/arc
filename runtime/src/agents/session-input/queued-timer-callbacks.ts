import type { DatabaseSync } from "node:sqlite";

/**
 * A timer's callback that has fired and waits in its chat's session-input
 * queue for a turn to take it.
 *
 * A one-shot timer's cron job is deleted the moment its callback is queued
 * (`cron/service/timer.ts`, `applyJobResult`): the queue has accepted it, so
 * the scheduler's work is done. When the chat is in a long turn the callback
 * then waits there, and until this read the timer was in neither list: on
 * 20 Nov 2026 one due at 11:18 was missing from `timer list` at 11:30 and
 * arrived at 11:36 (T-aadc9215833d). The timer tool lists these beside the
 * chat's pending cron jobs.
 */
export type QueuedTimerCallback = {
  timerId: string;
  /** Which callback of the timer this is, from 1. */
  occurrence?: number;
  repeatCount?: number;
  uiMessage?: string;
  /** When the scheduler was due to fire it. */
  scheduledAtMs?: number;
  /** When the scheduler fired it into the queue. */
  firedAtMs?: number;
  /** When the queue accepted it. */
  queuedAtMs: number;
  /** A drainer holds it: it is being handed to a turn now. */
  taken: boolean;
};

type Row = {
  created_at: number;
  lease_expires_at: number | null;
  timer_id: unknown;
  occurrence: unknown;
  repeat_count: unknown;
  ui_message: unknown;
  scheduled_at_ms: unknown;
  fired_at_ms: unknown;
};

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * The timer callbacks queued for any of `sessionKeys` (a chat's canonical and
 * legacy keys), oldest first. The table holds only valid JSON (its CHECK).
 */
export function listQueuedTimerCallbacks(
  db: DatabaseSync,
  sessionKeys: readonly string[],
  options: { now?: number } = {},
): QueuedTimerCallback[] {
  const keys = [...new Set(sessionKeys.filter((key) => key.trim()))];
  if (keys.length === 0) {
    return [];
  }
  const now = options.now ?? Date.now();
  const rows = db
    .prepare(
      `SELECT created_at, lease_expires_at,
              json_extract(payload_json, '$.input.data.timerId') AS timer_id,
              json_extract(payload_json, '$.input.data.occurrence') AS occurrence,
              json_extract(payload_json, '$.input.data.repeatCount') AS repeat_count,
              json_extract(payload_json, '$.input.data.uiMessage') AS ui_message,
              json_extract(payload_json, '$.input.data.scheduledAtMs') AS scheduled_at_ms,
              json_extract(payload_json, '$.input.data.firedAtMs') AS fired_at_ms
         FROM session_input_queue
        WHERE session_key IN (${keys.map(() => "?").join(", ")})
          AND input_kind = 'system'
          AND json_extract(payload_json, '$.input.type') = 'timer-callback'
        ORDER BY created_at, rowid`,
    )
    .all(...keys) as Row[];
  const callbacks: QueuedTimerCallback[] = [];
  for (const row of rows) {
    if (typeof row.timer_id !== "string" || !row.timer_id) {
      continue;
    }
    const occurrence = finiteNumber(row.occurrence);
    const repeatCount = finiteNumber(row.repeat_count);
    const scheduledAtMs = finiteNumber(row.scheduled_at_ms);
    const firedAtMs = finiteNumber(row.fired_at_ms);
    callbacks.push({
      timerId: row.timer_id,
      ...(occurrence !== undefined ? { occurrence } : {}),
      ...(repeatCount !== undefined ? { repeatCount } : {}),
      ...(typeof row.ui_message === "string" ? { uiMessage: row.ui_message } : {}),
      ...(scheduledAtMs !== undefined ? { scheduledAtMs } : {}),
      ...(firedAtMs !== undefined ? { firedAtMs } : {}),
      queuedAtMs: row.created_at,
      taken: typeof row.lease_expires_at === "number" && row.lease_expires_at > now,
    });
  }
  return callbacks;
}
