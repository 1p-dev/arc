// A job's "needs you" alert as an inbox entry.
//
// The job mailbox (`messages`, toAgentId "operator") keeps its copy; this adds
// the same alert to the operator inbox, from source `job`, with buttons only:
// a job has no chat to talk to, so there is no reply target, only "Open job".
//
// One entry per job or task, not per retry. The key is the job id, or the job
// and task id for a failed task. While the entry for a key is still open (a
// waiting ask, or an information entry not yet read) a later alert updates it
// in place. Once it is settled or read, the next alert is a new entry, so a
// flapping job adds at most one entry per read.
//
// An ask is never downgraded: an open ask that gets a later information alert
// is updated and stays an ask. An open information entry that gets an ask
// (the job now waits on the operator) is marked read, so it leaves Waiting,
// and the ask is written as a new waiting entry.

import {
  askOperator,
  cancelOperatorRequestByDedupeKey,
  findOpenOperatorEntryByDedupeKey,
  markOperatorNoticesRead,
  notifyOperator,
  updateOperatorQuestionText,
} from "../../channels/operator/registry.js";
import { getTaggedLogger } from "../../logging/tagged-log.js";

const log = getTaggedLogger("job-inbox-entry");

/** Never urgent: job alerts are normal at most. */
export type JobInboxUrgency = "low" | "normal";

export type JobInboxEntryParams = {
  jobId: string;
  /** Set for a task's own alert: the entry is then one per task. */
  taskId?: string;
  runId?: string;
  title: string;
  context?: string;
  /** `inform` tells; `ask` waits on the operator until he acts on the job. */
  kind: "inform" | "ask";
  urgency?: JobInboxUrgency;
};

export type JobInboxEntryResult = {
  requestId: string;
  outcome: "created" | "updated";
};

export function jobInboxDedupeKey(jobId: string, taskId?: string): string {
  return taskId ? `job-alert:${jobId}:task:${taskId}` : `job-alert:${jobId}`;
}

export function jobInboxPath(jobId: string): string {
  return `/jobs/${encodeURIComponent(jobId)}`;
}

// Alerts for one key are written one after another, so two at once cannot
// both find no open entry and both add one.
const inFlight = new Map<string, Promise<unknown>>();

export async function postJobInboxEntry(params: JobInboxEntryParams): Promise<JobInboxEntryResult> {
  const key = jobInboxDedupeKey(params.jobId, params.taskId);
  const previous = inFlight.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => writeJobInboxEntry(key, params));
  inFlight.set(key, next);
  try {
    return await next;
  } finally {
    if (inFlight.get(key) === next) {
      inFlight.delete(key);
    }
  }
}

/**
 * The same, for callers whose own write must never fail because of the inbox:
 * any error is logged and swallowed.
 */
export async function postJobInboxEntrySafely(params: JobInboxEntryParams): Promise<JobInboxEntryResult | undefined> {
  try {
    return await postJobInboxEntry(params);
  } catch (err) {
    log.warn(
      { evt: "job-inbox-entry-failed", job: params.jobId, task: params.taskId },
      err instanceof Error ? err.message : String(err),
    );
    return undefined;
  }
}

/**
 * Withdraw any open Inbox ask for `jobId` (for example when the job is resumed
 * or closed from chat). Serialized on the job's dedupe key and best-effort so
 * the caller's own state transition never fails because of the inbox.
 */
export async function withdrawJobInboxEntrySafely(jobId: string, reason: string): Promise<void> {
  const key = jobInboxDedupeKey(jobId);
  const previous = inFlight.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      try {
        await cancelOperatorRequestByDedupeKey({ dedupeKey: key, reason, notifyReplyTarget: false });
      } catch (err) {
        log.warn(
          { evt: "job-inbox-entry-withdraw-failed", job: jobId, reason },
          err instanceof Error ? err.message : String(err),
        );
      }
    });
  inFlight.set(key, next);
  try {
    await next;
  } finally {
    if (inFlight.get(key) === next) {
      inFlight.delete(key);
    }
  }
}

async function writeJobInboxEntry(key: string, params: JobInboxEntryParams): Promise<JobInboxEntryResult> {
  const urgency: JobInboxUrgency = params.urgency === "normal" ? "normal" : params.kind === "ask" ? "normal" : "low";
  const source = { kind: "job" as const, jobId: params.jobId, ...(params.runId ? { runId: params.runId } : {}) };
  const open = findOpenOperatorEntryByDedupeKey(key);

  if (open && (open.kind === "waiting" || params.kind === "inform")) {
    const updated = updateOperatorQuestionText({
      requestId: open.id,
      question: params.title,
      context: params.context ?? null,
      // Only raised, never lowered: a low alert does not quieten a normal entry.
      ...(urgency === "normal" ? { urgency } : {}),
      allowUnreadInfo: open.kind === "unread_info",
    });
    if (updated.ok) {
      return { requestId: open.id, outcome: "updated" };
    }
    // Settled or read between the lookup and the update: write a new entry.
  } else if (open) {
    // An ask over an unread information entry: the information leaves Waiting.
    markOperatorNoticesRead([open.id]);
  }

  if (params.kind === "inform") {
    const sent = await notifyOperator({
      message: params.title,
      ...(params.context ? { context: params.context } : {}),
      source,
      urgency,
      kind: "info",
      cancelReason: "info_only",
      dedupeKey: key,
    });
    return { requestId: sent.requestId, outcome: "created" };
  }

  const asked = await askOperator({
    question: params.title,
    ...(params.context ? { context: params.context } : {}),
    source,
    urgency,
    expectReply: false,
    action: { kind: "open_path", path: jobInboxPath(params.jobId), label: "Open job" },
    dedupeKey: key,
  });
  if (!asked.deduplicated) {
    // A new entry starts unread, as every entry for the operator does.
    markOperatorNoticesRead([asked.requestId], { unread: true });
  }
  return { requestId: asked.requestId, outcome: asked.deduplicated ? "updated" : "created" };
}
