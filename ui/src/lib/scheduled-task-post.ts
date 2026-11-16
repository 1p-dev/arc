// An agent message a scheduled task posted into the chat that created it
// (delivery "chat"): the runtime writes it as an ordinary agent row and marks
// it with the task (runtime/src/sessions/scheduled-task-post.ts and
// runtime/src/cron/chat-delivery.ts), so the chat draws the task's name beside
// the agent's and links to the task. The row answers nobody; it is never
// folded into the reply before it.
//
// The task's name is the operator's or the agent's text: it is read as a short
// plain string and drawn as text, never as markup.

/** The field the runtime stores the mark under. */
export const SCHEDULED_TASK_POST_FIELD = "playerOneScheduledTask";

const NAME_MAX_CHARS = 120;

export type UiScheduledTaskPost = {
  jobId: string;
  jobName: string;
  /** "error" when the run failed and the row is its one-line failure. */
  status: "ok" | "error";
};

export function readScheduledTaskPost(value: unknown): UiScheduledTaskPost | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const jobId = typeof record.jobId === "string" ? record.jobId.trim() : "";
  if (!jobId) return undefined;
  const jobName =
    typeof record.jobName === "string" && record.jobName.trim()
      ? record.jobName.trim().slice(0, NAME_MAX_CHARS)
      : "Scheduled task";
  return { jobId, jobName, status: record.status === "error" ? "error" : "ok" };
}
