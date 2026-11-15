/**
 * The transcript mark on an agent row that a scheduled task posted into the
 * chat that created it (`delivery.mode: "chat"`, `cron/chat-delivery.ts`):
 * `{ jobId, jobName, runAtMs, status }`. The chat draws the task's name from
 * it.
 *
 * Such a row answers nobody. No run took input for it, so a reader that asks
 * "did the last person's message get a reply?" walks past it, the way it walks
 * past a forwarded system entry: the interrupted-turn closer
 * (`agents/pi-embedded-runner/run/interrupted-turn.ts`) otherwise read a post
 * landing after a restart as the reply to the message the restart cut off.
 *
 * The `playerOne` prefix is the on-disk transcript-metadata vocabulary
 * (`playerOneSystem`, `playerOneAppendedWithoutRun`).
 */
export const SCHEDULED_TASK_POST_FIELD = "playerOneScheduledTask";

/** True when `message` is a row a scheduled task posted into its chat. */
export function isScheduledTaskPost(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return false;
  }
  const mark = (message as Record<string, unknown>)[SCHEDULED_TASK_POST_FIELD];
  return Boolean(mark) && typeof mark === "object" && !Array.isArray(mark);
}
