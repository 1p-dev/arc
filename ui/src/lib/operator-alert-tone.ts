import type { MailboxAlert } from "@/gateway/jobsApi";

const POSITIVE_JOB_SUBJECT_RE = /^job\s*(?:complete|completed|closed)\b/i;
const NEGATIVE_SUBJECT_RE =
  /^(task\s*failed|orchestrator\s*alert|job\s*failed|run\s*failed|unhandled\s*failure|plan\s*rejected|escalated|plan\s*ready\s*for\s*review|needs?\s*(operator|review|approval)|error)/i;

export function isNegativeMailboxAlert(msg: MailboxAlert): boolean {
  if (msg.alertKind === "task_failure") return true;
  // Older clean-completion alerts incorrectly carried inputNeeded=true. The
  // explicit successful subject is authoritative so those alerts also render
  // with the positive bell treatment after a UI update.
  if (POSITIVE_JOB_SUBJECT_RE.test(msg.subject ?? "")) return false;
  if (msg.inputNeeded) return true;
  return NEGATIVE_SUBJECT_RE.test(msg.subject ?? "");
}
