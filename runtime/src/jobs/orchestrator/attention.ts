// Operator attention: raising it, clearing it, and passing it upward.
//
// Split out of `orchestrator.ts` unchanged. Everything here decides whether a
// human needs to know, and every function mutates the job's `orchestrator`
// block, so they belong together: the invariant is that exactly one of them
// writes an attention field on a given tick.

import { randomUUID } from "crypto";
import { jobNoticeProvenance } from "../../agents/turn-origin.js";
import type { TaggedLogger } from "../../logging/tagged-log.js";
import type { Job } from "../../orchestration/types.js";
import { resolveJobOperatorSession } from "../model/operator-address.js";
import { classifyTerminal, clearOperatorAttention, resumeBudgetExhausted } from "../model/safety.js";
import { listActivities } from "../store/activities.js";
import { getJob, jobExists, saveJob } from "../store/jobs.js";
import { listMessages, saveMessages } from "../store/mailbox.js";
import { listRuns } from "../store/runs.js";
import { listTasks } from "../store/tasks.js";
import { postJobInboxEntrySafely } from "./job-inbox-entry.js";
import { withJobLock } from "./job-mutex.js";
import { hasProgressAfter, hasSupersedingWork } from "./reconciliation.js";
import { AGENT, MAX_RESUME_ATTEMPTS, RESUME_COOLDOWN_MS } from "./timings.js";
import type { SubagentRun } from "./timings.js";

export function canSetNeedsResume(job: Job): boolean {
  // Per-job cap (#29): a job may set team.config.maxResumeAttempts, including
  // 0 to forbid auto-resume entirely. resumeBudgetExhausted honours it.
  if (resumeBudgetExhausted(job, MAX_RESUME_ATTEMPTS)) {
    return false;
  }
  if (!job.orchestrator?.lastResumedAt) {
    return true;
  }
  return Date.now() - new Date(job.orchestrator.lastResumedAt).getTime() > RESUME_COOLDOWN_MS;
}

export function setNeedsResume(job: Job, reason: string): void {
  job.orchestrator = {
    ...job.orchestrator,
    needsResume: true,
    needsResumeReason: reason,
    needsResumeSince: job.orchestrator?.needsResumeSince ?? new Date().toISOString(),
  };
}

export function syncJobSnapshot(target: Job, source: Job): void {
  Object.assign(target, source);
}

function resumeLimitAttentionAt(job: Job): string | undefined {
  if (job.orchestrator?.bailedOutAt) {
    return job.orchestrator.bailedOutAt;
  }
  if (
    job.orchestrator?.needsOperatorAt &&
    job.orchestrator.needsOperatorReason?.startsWith("Resume blocked by maxResumeAttempts=")
  ) {
    return job.orchestrator.needsOperatorAt;
  }
  return undefined;
}

export async function reconcileResumeAttention(job: Job, log: TaggedLogger): Promise<boolean> {
  const resumeAttentionAt = resumeLimitAttentionAt(job);
  if (!resumeAttentionAt) {
    return true;
  }

  return withJobLock(job.id, async () => {
    const currentJob = await getJob(job.id);
    if (!currentJob || currentJob.status !== "active") {
      return false;
    }

    const currentAttentionAt = resumeLimitAttentionAt(currentJob);
    if (!currentAttentionAt) {
      syncJobSnapshot(job, currentJob);
      return true;
    }
    if (currentJob.orchestrator?.pendingReview) {
      return false;
    }

    const [tasks, activities] = await Promise.all([listTasks(job.id), listActivities(job.id)]);
    if (!hasSupersedingWork(currentAttentionAt, tasks, activities)) {
      return false;
    }

    currentJob.orchestrator = clearOperatorAttention(currentJob.orchestrator);
    currentJob.updatedAt = new Date().toISOString();
    if ((await saveJob(currentJob)) === false) {
      return false;
    }
    syncJobSnapshot(job, currentJob);
    log.info({ evt: "resume-attention-superseded", job: job.id }, "live work superseded the resume attention alert");
    return true;
  });
}

export async function clearCompletedResumeAttention(job: Job, log: TaggedLogger): Promise<boolean> {
  if (job.status !== "completed" || !resumeLimitAttentionAt(job)) {
    return false;
  }

  return withJobLock(job.id, async () => {
    const currentJob = await getJob(job.id);
    if (!currentJob || currentJob.status !== "completed" || !resumeLimitAttentionAt(currentJob)) {
      if (currentJob) {
        syncJobSnapshot(job, currentJob);
      }
      return false;
    }

    const [runs, tasks] = await Promise.all([listRuns(job.id), listTasks(job.id)]);
    if (!classifyTerminal(runs, tasks).allClean) {
      return false;
    }

    currentJob.orchestrator = clearOperatorAttention(currentJob.orchestrator);
    currentJob.updatedAt = new Date().toISOString();
    await saveJob(currentJob);
    syncJobSnapshot(job, currentJob);
    log.info(
      { evt: "completed-resume-attention-cleared", job: job.id },
      "cleared stale resume-limit attention from a clean completed job",
    );
    return true;
  });
}

export async function clearSupersededResumeRequest(job: Job, log: TaggedLogger): Promise<void> {
  const since = job.orchestrator?.needsResumeSince;
  if (!job.orchestrator?.needsResume || !since) {
    return;
  }

  await withJobLock(job.id, async () => {
    const currentJob = await getJob(job.id);
    if (!currentJob?.orchestrator?.needsResume || currentJob.status !== "active") {
      return;
    }
    const currentSince = currentJob.orchestrator.needsResumeSince;
    const [tasks, runs, activities] = await Promise.all([listTasks(job.id), listRuns(job.id), listActivities(job.id)]);
    if (!hasProgressAfter(currentSince, tasks, activities, runs)) {
      return;
    }

    currentJob.orchestrator = {
      ...currentJob.orchestrator,
      needsResume: false,
      needsResumeReason: undefined,
      needsResumeSince: undefined,
    };
    currentJob.updatedAt = new Date().toISOString();
    await saveJob(currentJob);
    syncJobSnapshot(job, currentJob);
    log.info(
      { evt: "resume-request-superseded", job: job.id },
      "new coordinator progress cleared a stale resume request",
    );
  });
}

export type AlertOperatorOptions = {
  /** The job is parked until the operator acts: the inbox entry is an ask, not information. */
  waitsOnOperator?: boolean;
  /** The alert is about one task: its inbox entry is that task's, not the job's. */
  taskId?: string;
};

/**
 * Post an orchestrator alert to the job's mailbox, and the same alert to the
 * operator inbox as one entry per job (or per task), from the job, at normal
 * urgency. The mailbox copy is written first and never depends on the inbox.
 */
export async function alertOperator(job: Job, message: string, opts: AlertOperatorOptions = {}): Promise<void> {
  const msgs = await listMessages(job.id);
  msgs.push({
    id: randomUUID(),
    jobId: job.id,
    fromAgentId: AGENT,
    toAgentId: "operator",
    inputNeeded: true,
    subject: `Orchestrator alert: ${job.title}`,
    body: message,
    sentAt: new Date().toISOString(),
    readBy: [],
  });
  await saveMessages(job.id, msgs);
  await postJobInboxEntrySafely({
    jobId: job.id,
    ...(opts.taskId ? { taskId: opts.taskId } : {}),
    title: `Orchestrator alert: ${job.title}`,
    context: message,
    kind: opts.waitsOnOperator ? "ask" : "inform",
    urgency: "normal",
  });
}

/**
 * Bubble a "Needs attention" notification into the chat the job is currently
 * talking to (`resolveJobOperatorSession`: whoever last resumed or answered it,
 * else the chat it was created in). Mirrors the `job_request_input`
 * pattern: same `[[e:job-needs-input]]` marker (so the UI's existing
 * JobNeedsInputCard renders it, `SYNTHETIC_USER_MESSAGE_PREFIXES`
 * already includes it, and main's prompt-skill already knows it). Uses
 * `deliver: true` because the attention state is *not* a question the
 * operator is actively waiting for -- main needs to wake up and surface
 * the situation in chat, otherwise the operator only sees the badge by
 * chance.
 *
 * Idempotency: caller is expected to gate on `operatorBubbleAt`.
 * Returns true if the dispatch succeeded; false if it threw or no
 * calling session was recorded (the in-tray alert via `alertOperator`
 * is the fallback for the no-calling-session case).
 */
export async function bubbleAttentionToCaller(
  job: Job,
  subagentRun: SubagentRun | undefined,
  opts: { headline: string; reason: string; recommendedActions: string[] },
  log: TaggedLogger,
): Promise<boolean> {
  const callingSession = resolveJobOperatorSession(job);
  // The tick holds this job from a snapshot taken up to a whole sweep ago. A
  // bubble is a prompt offering job_resume / job_close / job_cancel, so sending
  // one for a job that has since been deleted hands the operator a card whose
  // every option fails (private-repo/1p/plans/job-stale-events/PLAN.md, the 0.3.212 abnormality).
  // This dispatch has no durable queue behind it -- once accepted the run waits
  // as an opaque task in the target chat's lane, and `deleteJob` cannot reach
  // it -- so not sending it is the only point at which it can be stopped.
  if (!jobExists(job.id)) {
    log.info({ evt: "attention-bubble-skipped-deleted", job: job.id }, "job no longer exists; not bubbling");
    return false;
  }
  if (!subagentRun) {
    log.warn({ evt: "attention-bubble-no-subagent-run", job: job.id }, "subagent runtime not wired");
    return false;
  }
  if (!callingSession) {
    log.warn({ evt: "attention-bubble-no-calling-session", job: job.id }, "no createdBySession recorded");
    return false;
  }
  const body =
    `[[e:job-needs-input]] {"jobId":"${job.id}"}\n\n` +
    `**Job "${job.title}" needs your attention.**\n\n` +
    `${opts.headline}\n\n` +
    `Reason: ${opts.reason}\n\n` +
    opts.recommendedActions.map((a, i) => `${i + 1}. ${a}`).join("\n") +
    `\n\nDo not say you are standing by: explain the situation to the operator in chat and ask them which option to take. ` +
    `Call \`job_status({jobId: "${job.id}"})\` first if you need the full attention payload. ` +
    `Once they decide:\n` +
    `- "retry" -> call \`job_resume({jobId: "${job.id}", reason: "<what was fixed>"})\` to clear the flags and arm a fresh coordinator run.\n` +
    `- "close" -> call \`job_close({jobId: "${job.id}", summary: "..."})\` to mark it done and clear the badge.\n` +
    `- "cancel" -> call \`job_cancel({jobId: "${job.id}", reason: "..."})\` if they want to abandon the work entirely.`;
  // Pass neither `deliver` nor `channel`. The runtime default fires a turn
  // without requiring a channel hint (which is mandatory only when
  // deliver:true is explicit and the install has more than one channel
  // configured -- the first cut of this code tripped on that and lost the
  // bubble entirely with "Channel is required when multiple channels are
  // configured: telegram, email"). Leaving both unset lets the runtime route
  // to the calling session without requiring an explicit delivery channel.
  try {
    await subagentRun({
      sessionKey: callingSession,
      message: body,
      idempotencyKey: `job-attention:${job.id}:${randomUUID()}`,
      // The job's notice, never the chat's door: a job an outside turn created starts no inside turn here.
      inputProvenance: jobNoticeProvenance(job.id, callingSession),
    });
    log.info({ evt: "attention-bubbled", job: job.id, session: callingSession }, opts.headline);
    return true;
  } catch (err: any) {
    log.warn({ evt: "attention-bubble-failed", job: job.id, session: callingSession }, err?.message ?? String(err));
    return false;
  }
}

export async function pauseForOperatorSteering(
  job: Job,
  sessionKey: string,
  reason: string,
  log: TaggedLogger,
): Promise<void> {
  const nowIso = new Date().toISOString();
  job.orchestrator = {
    ...job.orchestrator,
    needsResume: false,
    needsResumeReason: undefined,
    needsResumeSince: undefined,
    needsOperatorAt: job.orchestrator?.needsOperatorAt ?? nowIso,
    needsOperatorReason: job.orchestrator?.needsOperatorReason ?? reason,
  };
  job.updatedAt = nowIso;
  await saveJob(job);
  log.infoDedup(
    { evt: "operator-steering-pause", job: job.id, session: sessionKey, sig: `${job.id}:${sessionKey}` },
    reason,
  );
}
