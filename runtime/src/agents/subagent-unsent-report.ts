import { ANNOUNCE_SKIP_TOKEN, isSilentReplyText, SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { isWakeContinuationRun } from "./announce-idempotency.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

/**
 * A helper's finished report can wait: a helper below it still works, or a send failed. A new turn of the helper then
 * replaces the run that holds the report. When that turn ends with `NO_REPLY`, the report is still owed, so the new run
 * carries it as its fallback.
 */

type ReportFacts = Pick<
  SubagentRunRecord,
  | "cleanupHandled"
  | "cleanupCompletedAt"
  | "outcome"
  | "frozenResultText"
  | "frozenResultCapturedAt"
  | "fallbackFrozenResultText"
  | "fallbackFrozenResultCapturedAt"
>;

/** Neither sent, given up nor being sent. A send lasts as long as the requester's whole turn. */
function isReportWaiting(run: ReportFacts): boolean {
  return run.cleanupHandled !== true && typeof run.cleanupCompletedAt !== "number";
}

/**
 * Whether the run that replaces an ended one takes over its report. While a report is being sent it does not, or a
 * message the requester sends in that same turn would bring the report a second time. The wake after the helpers below
 * have settled is the exception: it starts from inside the announce, which then sends their results without the report.
 */
export function shouldCarryReport(run: ReportFacts, nextRunId: string): boolean {
  return isReportWaiting(run) || (typeof run.cleanupCompletedAt !== "number" && isWakeContinuationRun(nextRunId));
}

/**
 * The words a run finished with. One that failed, was cut or waits for an account may hold an earlier turn's: only a
 * run that ended well is checked for having said nothing itself.
 */
function ownWordsOf(run: ReportFacts): string | undefined {
  const text = run.outcome?.status === "ok" ? run.frozenResultText?.trim() : undefined;
  return text && text !== ANNOUNCE_SKIP_TOKEN && !isSilentReplyText(text, SILENT_REPLY_TOKEN) ? text : undefined;
}

/** The words a replaced run still owes: its own when they are carried, else the ones it had taken over itself. */
export function unsentReportOf(
  run: ReportFacts,
  carryOwnWords: boolean,
): Pick<SubagentRunRecord, "fallbackFrozenResultText" | "fallbackFrozenResultCapturedAt"> {
  const own = carryOwnWords ? ownWordsOf(run) : undefined;
  if (own) {
    return { fallbackFrozenResultText: own, fallbackFrozenResultCapturedAt: run.frozenResultCapturedAt };
  }
  if (carryOwnWords || isReportWaiting(run)) {
    return {
      fallbackFrozenResultText: run.fallbackFrozenResultText,
      fallbackFrozenResultCapturedAt: run.fallbackFrozenResultCapturedAt,
    };
  }
  return { fallbackFrozenResultText: undefined, fallbackFrozenResultCapturedAt: undefined };
}
