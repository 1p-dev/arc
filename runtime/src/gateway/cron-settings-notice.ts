// The owner's notice of a scheduled job refused because its agent's settings could not be read, written into their
// chat as an entry with no turn: an agent's turn is refused for the same reason, and the owner sees the card without
// one.
//
// What it says of another try is read as it is written, not as it is queued. The write waits in the chat's lane for a
// turn that may run for a long time, and by then the job may have run, been switched off or been removed.

import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { type CronOwnerNotice, formatCronOwnerNoticeText, type SettingsRefusalRetry } from "../cron/owner-notice.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import { appendSystemEntryWarm } from "./system-entry.js";

/** `written`, `not-due` (nothing to say any more, in any chat), or `failed` (this chat could not take it). */
type WriteOutcome = "written" | "not-due" | "failed";

/**
 * Write the notice into the first of these chats that takes it. `readRetry` says what the job's next try is now, or
 * null when this refusal is no longer the job's last word. Later tries of one stretch may queue the notice again while
 * a chat is busy: its key is the stretch's, so the chat keeps one.
 */
export async function writeSettingsNotice(params: {
  sessionKeys: string[];
  notice: CronOwnerNotice;
  readRetry: () => Promise<SettingsRefusalRetry | null>;
}): Promise<"accepted" | "dropped"> {
  for (const sessionKey of params.sessionKeys) {
    const outcome = await enqueueCommandInLane(resolveSessionLane(sessionKey), async (): Promise<WriteOutcome> => {
      const retry = await params.readRetry();
      if (retry === null) {
        return "not-due";
      }
      const notice: CronOwnerNotice = { ...params.notice, settingsRetry: retry };
      const written = await appendSystemEntryWarm({
        sessionKey,
        type: "scheduled-task-alert",
        text: formatCronOwnerNoticeText(notice),
        severity: "warn",
        idempotencyKey: `cron:${notice.jobId}:owner-notice:${notice.runAtMs}`,
        data: {
          source: "cron-owner-notice",
          jobId: notice.jobId,
          jobName: notice.jobName,
          outcome: notice.outcome,
          runAtMs: notice.runAtMs,
          failureCount: notice.failureCount,
          settingsUnreadable: true,
          settingsRetry: retry,
        },
      });
      return written.ok ? "written" : "failed";
    });
    if (outcome === "written") {
      return "accepted";
    }
    if (outcome === "not-due") {
      // Not told, so not counted as told.
      return "dropped";
    }
  }
  return "dropped";
}
