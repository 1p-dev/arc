import { randomUUID } from "crypto";
import type { PluginLogger } from "openclaw/plugin-sdk";
import {
  appendActivity,
  buildActivity,
  clearSessionNudges,
  getJob,
  getSessionNudgeState,
  listActivities,
  listJobs,
  listMessages,
  listRuns,
  listTasks,
  recordSessionNudge,
  saveJob,
  saveMessages,
  updateTaskFields,
  updateRun,
} from "./registry.js";
import { withJobLock } from "./job-mutex.js";
import { ensureJobWorkspace, makeCoordinationSessionKey, transcriptAgeMs } from "./coordination-context.js";
import { buildJobResumePrompt } from "./job-prompt.js";
import { pollRunningSyncOperations } from "./tools/workspace-sync.js";
import { createTaggedLogger, type TaggedLogger } from "./log.js";
import { resolveMaxResumeAttempts, resumeBudgetExhausted, classifyTerminal, clearOperatorAttention } from "./job-safety.js";
import { governorCheck, governorHoldsRecovery } from "./resource-governor.js";
import {
  ENGAGEMENT_WINDOW_MS,
  isOperatorEngaged,
  lastOperatorMessageMs,
  wasSessionInterruptedByOperator,
} from "./operator-engagement.js";
import { runDbMaintenance } from "./events/store.js";
import type { CompletionDelivery, Job, Task, TaskResumeNudge } from "./types.js";
import {
  hasProgressAfter,
  hasSupersedingWork,
  resumeTriggerStillApplies,
  type OrchestratorResumeTrigger,
} from "./orchestrator-reconciliation.js";

const POLL_INTERVAL_MS = 30_000;
// 15 min was the operator-confirmed planner ceiling after job df80a3df:
// the coordinator gave up at 3m 53s but the planner session was still
// streaming three minutes later. The server-side detectors are the
// outer safety net and should never fire before the coordinator's own
// patience window expires.
const CLAIMED_TIMEOUT_MS = 15 * 60 * 1000;
const PLANNING_TIMEOUT_MS = 15 * 60 * 1000;
const RECENT_ACTIVITY_MS = 5 * 60 * 1000;
// A worker whose transcript was written within this window is alive --
// don't reap it as "likely died" even if it hasn't emitted a task_log
// activity entry. Compile workers run long single turns (artifact
// generation, builds) without task-board activity but DO keep writing to
// the transcript via tool calls. Sized to cover the gap between tool
// calls in a long operation; the proof-of-life task_log prompt narrows
// real gaps further. Job cfc7d92a (2026-05-24): a live compile worker
// was reaped at exactly 15m and a duplicate spawned -- this gate stops
// that.
const WORKER_LIVENESS_MS = 5 * 60 * 1000;
const IDLE_THRESHOLD_MS = 2 * 60 * 1000;
const RESUME_COOLDOWN_MS = 90_000;
const MAX_RESUME_ATTEMPTS = 3;
const AGENT = "orchestrator";

/** Heuristic busy window: transcript modified within this many ms => session is mid-turn. */
const SESSION_BUSY_WINDOW_MS = 5_000;
/**
 * Grace period before declaring a run "stale active" (all tasks terminal,
 * run still active). The coordinator legitimately needs time to react to
 * the latest task completion -- read the result, plan next batch, call
 * task_add. Firing a resume into that thinking window disrupts the
 * coordinator and was observed causing wrong-agent assignments (job
 * 2bcf587a). Wait at least this long after the latest task completion
 * before flagging the run as stuck.
 */
const STALE_RUN_GRACE_MS = 90_000;
/** Stop retrying a queued completion delivery after this many failed busy-checks. */
const MAX_COMPLETION_DELIVERY_ATTEMPTS = 60; // 60 * 30s ≈ 30 minutes of "still busy"
/** Hard cap on nudges per webchat session before user input resets it. */
const MAX_NUDGES_PER_SESSION_QUIET = 3;
/** Prefix on every server-side nudge -- used to skip our own messages when scanning the transcript for "did the user actually speak?". */
const NUDGE_PREFIX = "[Job complete]";

/**
 * Server-side agent dispatcher injected at service construction. Mirrors
 * `api.runtime.subagent.run` so the orchestrator can wake a coordinator
 * without depending on a browser tab polling `job.healthCheck`.
 */
export type SubagentRun = (params: {
  sessionKey: string;
  message: string;
  agentId?: string;
  idempotencyKey?: string;
  deliver?: boolean;
}) => Promise<{ runId: string }>;

function canSetNeedsResume(job: Job): boolean {
  // Per-job cap (#29): a job may set team.config.maxResumeAttempts, including
  // 0 to forbid auto-resume entirely. resumeBudgetExhausted honours it.
  if (resumeBudgetExhausted(job, MAX_RESUME_ATTEMPTS)) return false;
  if (!job.orchestrator?.lastResumedAt) return true;
  return Date.now() - new Date(job.orchestrator.lastResumedAt).getTime() > RESUME_COOLDOWN_MS;
}

function setNeedsResume(job: Job, reason: string): void {
  job.orchestrator = {
    ...job.orchestrator,
    needsResume: true,
    needsResumeReason: reason,
    needsResumeSince: job.orchestrator?.needsResumeSince ?? new Date().toISOString(),
  };
}

function syncJobSnapshot(target: Job, source: Job): void {
  Object.assign(target, source);
}

function resumeLimitAttentionAt(job: Job): string | undefined {
  if (job.orchestrator?.bailedOutAt) return job.orchestrator.bailedOutAt;
  if (
    job.orchestrator?.needsOperatorAt &&
    job.orchestrator.needsOperatorReason?.startsWith("Resume blocked by maxResumeAttempts=")
  ) {
    return job.orchestrator.needsOperatorAt;
  }
  return undefined;
}

async function reconcileResumeAttention(job: Job, log: TaggedLogger): Promise<boolean> {
  const resumeAttentionAt = resumeLimitAttentionAt(job);
  if (!resumeAttentionAt) return true;

  return withJobLock(job.id, async () => {
    const currentJob = await getJob(job.id);
    if (!currentJob || currentJob.status !== "active") return false;

    const currentAttentionAt = resumeLimitAttentionAt(currentJob);
    if (!currentAttentionAt) {
      syncJobSnapshot(job, currentJob);
      return true;
    }
    if (currentJob.orchestrator?.pendingReview) return false;

    const [tasks, activities] = await Promise.all([
      listTasks(job.id),
      listActivities(job.id),
    ]);
    if (!hasSupersedingWork(currentAttentionAt, tasks, activities)) return false;

    currentJob.orchestrator = clearOperatorAttention(currentJob.orchestrator);
    currentJob.updatedAt = new Date().toISOString();
    await saveJob(currentJob);
    syncJobSnapshot(job, currentJob);
    log.info(
      { evt: "resume-attention-superseded", job: job.id },
      "live work superseded the resume attention alert",
    );
    return true;
  });
}

async function clearSupersededResumeRequest(job: Job, log: TaggedLogger): Promise<void> {
  const since = job.orchestrator?.needsResumeSince;
  if (!job.orchestrator?.needsResume || !since) return;

  await withJobLock(job.id, async () => {
    const currentJob = await getJob(job.id);
    if (!currentJob?.orchestrator?.needsResume || currentJob.status !== "active") return;
    const currentSince = currentJob.orchestrator.needsResumeSince;
    const [tasks, activities] = await Promise.all([
      listTasks(job.id),
      listActivities(job.id),
    ]);
    if (!hasProgressAfter(currentSince, tasks, activities)) return;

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

async function alertOperator(job: Job, message: string): Promise<void> {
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
}

/**
 * Bubble a "Needs attention" notification into the job's originating
 * chat session (`job.createdBySession`). Mirrors the `job_request_input`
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
async function bubbleAttentionToCaller(
  job: Job,
  subagentRun: SubagentRun | undefined,
  opts: { headline: string; reason: string; recommendedActions: string[] },
  log: TaggedLogger,
): Promise<boolean> {
  const callingSession = job.createdBySession;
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
    `\n\nExplain the situation to the operator in chat and ask them which option to take. ` +
    `Call \`job_status({jobId: "${job.id}"})\` first if you need the full attention payload. ` +
    `Once they decide:\n` +
    `- "retry" -> call \`job_resume({jobId: "${job.id}", reason: "<what was fixed>"})\` to clear the flags and arm a fresh coordinator run.\n` +
    `- "close" -> call \`job_close({jobId: "${job.id}", summary: "..."})\` to mark it done and clear the badge.\n` +
    `- "cancel" -> call \`job_cancel({jobId: "${job.id}", reason: "..."})\` if they want to abandon the work entirely.`;
  // Mirror the completion-nudge call pattern in drainCompletionDeliveries:
  // pass neither `deliver` nor `channel`. The runtime default fires a turn
  // without requiring a channel hint (which is mandatory only when
  // deliver:true is explicit and the install has more than one channel
  // configured -- the first cut of this code tripped on that and lost the
  // bubble entirely with "Channel is required when multiple channels are
  // configured: telegram, email"). See engram/events/2026/05/15.md for
  // the decision tree on deliver/channel pairings.
  try {
    await subagentRun({
      sessionKey: callingSession,
      message: body,
      idempotencyKey: `job-attention:${job.id}:${randomUUID()}`,
    });
    log.info(
      { evt: "attention-bubbled", job: job.id, session: callingSession },
      opts.headline,
    );
    return true;
  } catch (err: any) {
    log.warn(
      { evt: "attention-bubble-failed", job: job.id, session: callingSession },
      err?.message ?? String(err),
    );
    return false;
  }
}

async function pauseForOperatorSteering(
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

async function resetTask(job: Job, task: Task, _tasks: Task[], reason: string, log: TaggedLogger): Promise<void> {
  const hadApprovedPlan = task.plan && task.planApprovedBy;
  const wasPlanning = task.status === "planning";

  task.status = hadApprovedPlan && !wasPlanning ? "approved" : "pending";
  task.assignedTo = undefined;
  task.claimedAt = undefined;
  task.completedAt = undefined;
  task.sessionKey = undefined;
  task.result = undefined;
  if (wasPlanning) {
    task.plan = undefined;
    task.planApprovedBy = undefined;
  }
  task.recoveryAttempts = (task.recoveryAttempts ?? 0) + 1;

  // Atomic single-row reset. The old `saveTasks(job.id, tasks)` rewrote the whole
  // array; an orchestrator reset racing a worker's concurrent task_complete could
  // reinsert a stale snapshot and clobber the completion (job 005b8509 class).
  await updateTaskFields(job.id, task.id, {
    status: task.status,
    assignedTo: undefined,
    claimedAt: undefined,
    completedAt: undefined,
    sessionKey: undefined,
    result: undefined,
    ...(wasPlanning ? { plan: undefined, planApprovedBy: undefined } : {}),
    recoveryAttempts: task.recoveryAttempts,
  });
  await appendActivity(job.id, buildActivity(job.id, task.id, "escalated", AGENT, reason));

  // The coordinator reacts to attempt count per the recovery ladder:
  // 1 = retry as-is, 2 = force decomposition, 3+ = escalate to operator.
  const attempt = task.recoveryAttempts;
  const ladder =
    attempt === 1
      ? "1st recovery: retry as-is (likely infrastructure)."
      : attempt === 2
        ? "2nd recovery: FORCE DECOMPOSITION. Do not retry the same-shape task -- split it along natural seams and dispatch smaller sub-tasks, closing this task as superseded."
        : "3rd+ recovery: escalate to operator. Do not spawn another attempt silently.";

  const msgs = await listMessages(job.id);
  msgs.push({
    id: randomUUID(),
    jobId: job.id,
    fromAgentId: AGENT,
    toAgentId: job.team.coordinator.agentId,
    subject: `Auto-recovered: ${task.title} (attempt ${attempt})`,
    body: `${reason}\n\nThe task is now "${task.status}" and ready for re-assignment.\n\nRecovery attempt: ${attempt}. ${ladder}`,
    sentAt: new Date().toISOString(),
    readBy: [],
  });
  await saveMessages(job.id, msgs);

  log.info(
    { evt: "task-reset", job: job.id, task: task.id, attempt: String(attempt), status: task.status },
    reason,
  );
}

/**
 * Did the user post anything to this session after `since`? Used to decide
 * whether to reset the per-session nudge counter -- if the user re-engaged,
 * the quiet window is over and we can nudge again on fresh completions.
 *
 * Scans the transcript tail and counts only USER-role messages that aren't
 * one of our own server-side nudges (those carry the `[Job complete]`
 * prefix). We stop scanning as soon as we hit a message older than `since`
 * because transcripts are append-only chronological -- nothing earlier
 * than that timestamp is relevant.
 */
function userSpokeAfter(sessionKey: string, since: string): boolean {
  const latest = lastOperatorMessageMs(sessionKey);
  if (latest === null) return false;
  const sinceMs = new Date(since).getTime();
  if (Number.isNaN(sinceMs)) return false;
  return latest > sinceMs;
}

/**
 * Heuristic "is this session mid-turn?" check.
 *
 * Server-side we can't reliably reach the gateway's in-memory
 * `chatAbortControllers` (the authoritative source for activeRunId), so we
 * fall back to the transcript file's mtime: if it was written within the
 * busy window, the LLM is almost certainly mid-stream. False-negatives
 * (says idle when busy) drop us back to the existing race we already have
 * for coordinator resume; false-positives (says busy when idle) just delay
 * delivery by one orchestrator tick. Either is acceptable for completion
 * nudges, which aren't time-critical.
 */
function isSessionBusy(sessionKey: string): boolean {
  const age = transcriptAgeMs(sessionKey);
  if (age === null) return false; // unknown -> don't gate
  return age < SESSION_BUSY_WINDOW_MS;
}

/**
 * Build the directive-shaped completion nudge. Phrased as an instruction to
 * the LLM (not an auto-notification) so `nano-silent-reply` does not
 * suppress -- that skill is for "nothing to add" cases, this message has
 * explicit work to do. The "recap if already announced" line keeps the
 * response short when the LLM already surfaced the result via the natural
 * sessions_spawn return.
 */
function buildCompletionNudge(delivery: CompletionDelivery): string {
  return (
    `[Job complete] The job "${delivery.jobTitle}" you delegated has finished.\n\n` +
    `Summary: ${delivery.summary}\n\n` +
    `Brief the operator on the result. If you already announced this completion ` +
    `earlier in the conversation, just give a one-line recap rather than repeating ` +
    `yourself. If there was unfinished work you paused to delegate this job, pick ` +
    `it back up now.`
  );
}

/**
 * Drain queued completion deliveries for a job. Each tick:
 *   - skip entries whose target session is busy (retry next tick)
 *   - skip + drop entries past MAX_COMPLETION_DELIVERY_ATTEMPTS (give up)
 *   - dispatch the rest via subagentRun + remove from queue
 *
 * Returns true if the job row was mutated (caller saves).
 */
async function drainCompletionDeliveries(
  job: Job,
  subagentRun: SubagentRun,
  log: TaggedLogger,
): Promise<boolean> {
  const queue = job.orchestrator?.pendingCompletionDeliveries ?? [];
  if (queue.length === 0) return false;

  const kept: CompletionDelivery[] = [];
  let mutated = false;

  for (const delivery of queue) {
    if ((delivery.attempts ?? 0) >= MAX_COMPLETION_DELIVERY_ATTEMPTS) {
      log.warn(
        { evt: "completion-delivery-abandoned", job: job.id, session: delivery.sessionKey, attempts: String(delivery.attempts ?? 0) },
        "target session busy too long; dropping queued delivery",
      );
      mutated = true;
      continue;
    }
    if (isSessionBusy(delivery.sessionKey)) {
      kept.push({ ...delivery, attempts: (delivery.attempts ?? 0) + 1 });
      mutated = true;
      continue;
    }

    // Per-session cap with user-activity reset. If we've already nudged
    // this session N times since the user last spoke, hold this delivery
    // back. The next genuine user message will clear the counter and let
    // queued deliveries flow again. Without this, a chatty job stream
    // could machine-gun nudges into an unattended session.
    const nudgeState = getSessionNudgeState(delivery.sessionKey);
    if (nudgeState) {
      if (userSpokeAfter(delivery.sessionKey, nudgeState.lastNudgeAt)) {
        clearSessionNudges(delivery.sessionKey);
        log.info(
          { evt: "nudge-counter-reset", session: delivery.sessionKey },
          "user re-engaged",
        );
      } else if (nudgeState.count >= MAX_NUDGES_PER_SESSION_QUIET) {
        log.infoDedup(
          { evt: "nudge-cap-reached", job: job.id, session: delivery.sessionKey, count: String(nudgeState.count), sig: delivery.sessionKey },
          "holding completion nudge until user re-engages",
        );
        kept.push({ ...delivery, attempts: (delivery.attempts ?? 0) + 1 });
        mutated = true;
        continue;
      }
    }

    try {
      await subagentRun({
        sessionKey: delivery.sessionKey,
        message: buildCompletionNudge(delivery),
        idempotencyKey: delivery.idempotencyKey,
      });
      recordSessionNudge(delivery.sessionKey);
      log.info(
        { evt: "completion-nudge-dispatched", job: job.id, session: delivery.sessionKey, attempts: String(delivery.attempts ?? 0) },
        delivery.jobTitle,
      );
      mutated = true;
    } catch (err: any) {
      log.error(
        { evt: "completion-nudge-failed", job: job.id, session: delivery.sessionKey, error: err?.message ?? String(err) },
        delivery.jobTitle,
      );
      kept.push({ ...delivery, attempts: (delivery.attempts ?? 0) + 1 });
      mutated = true;
    }
  }

  if (mutated) {
    job.orchestrator = {
      ...job.orchestrator,
      pendingCompletionDeliveries: kept,
    };
  }
  return mutated;
}

/**
 * Enqueue a completion delivery for a job if one isn't already queued.
 * Called from the gateway's `job.healthCheck` RPC at the same point we
 * push the chat.inject card. The card is purely visual (assistant-role
 * inject; doesn't fire a turn); this entry is what wakes the LLM once the
 * target session is idle.
 */
export function enqueueCompletionDelivery(job: Job, payload: { jobTitle: string; summary: string; sessionKey: string }): void {
  const existing = job.orchestrator?.pendingCompletionDeliveries ?? [];
  // Dedupe: one outstanding delivery per (sessionKey) per job.
  if (existing.some((d) => d.sessionKey === payload.sessionKey)) return;
  const entry: CompletionDelivery = {
    sessionKey: payload.sessionKey,
    jobTitle: payload.jobTitle,
    summary: payload.summary,
    queuedAt: new Date().toISOString(),
    idempotencyKey: randomUUID(),
  };
  job.orchestrator = {
    ...job.orchestrator,
    pendingCompletionDeliveries: [...existing, entry],
  };
}

/**
 * Wake the coordinator for a job that has `needsResume=true`. Builds the
 * standard resume prompt and dispatches it through the in-process subagent
 * runtime. Returns true if the dispatch attempt completed (regardless of
 * whether the coordinator did anything useful with it); false if dispatch
 * threw -- the caller should keep `needsResume` set so we retry next tick.
 *
 * Sets `lastResumedAt`, bumps `resumeAttempts`, clears `needsResume` and
 * `needsResumeSince` (fix for the bookkeeping bug where `needsResumeSince`
 * stayed pinned to the very first detection forever).
 */
export async function resumeJob(job: Job, subagentRun: SubagentRun, log: TaggedLogger): Promise<boolean> {
  // Load governor (#138 Phase 3): at shed/halt (enforce mode) hold resumes.
  // Checked here rather than in the tick because job.healthCheck (the UI's
  // 15s poll) calls resumeJob independently. Returning false BEFORE any flag
  // mutation leaves needsResume/needsResumeSince armed and consumes no
  // resume budget -- the next tick after pressure clears retries naturally.
  const governor = await governorCheck("job-resume");
  if (governor && !governor.allow) {
    log.info(
      { evt: "resume-held-by-governor", job: job.id },
      "memory pressure: resume deferred by the load governor",
    );
    return false;
  }

  // Authoritative per-job resume cap (#29). Every resume path funnels through
  // here -- the orchestrator timer, the job.healthCheck RPC, and startup
  // recovery -- so enforcing the budget at this chokepoint guarantees a job
  // that set maxResumeAttempts (e.g. 0) is never auto-resumed past its limit,
  // regardless of which caller fired. On refusal: clear needsResume, alert the
  // operator once, and park the job (needsOperatorAt) instead of resuming.
  if (resumeBudgetExhausted(job, MAX_RESUME_ATTEMPTS)) {
    const cap = resolveMaxResumeAttempts(job, MAX_RESUME_ATTEMPTS);
    const trayMsg =
      cap === 0
        ? `Job "${job.title}" needs to resume but its safety config disables automatic resume (maxResumeAttempts=0). Paused for your action.`
        : `Job "${job.title}" hit its resume limit (${cap}). Paused for your action.`;
    if (!job.orchestrator?.needsOperatorAt && !job.orchestrator?.operatorAlertedAt) {
      await alertOperator(job, trayMsg);
    }
    let bubbled = false;
    if (!job.orchestrator?.operatorBubbleAt) {
      bubbled = await bubbleAttentionToCaller(
        job,
        subagentRun,
        {
          headline: trayMsg,
          reason: job.orchestrator?.needsResumeReason || "Coordinator could not resume.",
          recommendedActions: [
            "Retry: I'll call job_resume once you tell me what was fixed.",
            "Close: I'll call job_close to mark it done and clear the badge.",
            "Cancel: I'll call job_cancel to abandon the work.",
          ],
        },
        log,
      );
    }
    const nowIso = new Date().toISOString();
    job.orchestrator = {
      ...job.orchestrator,
      needsResume: false,
      needsResumeReason: undefined,
      needsResumeSince: undefined,
      needsOperatorAt: job.orchestrator?.needsOperatorAt ?? nowIso,
      needsOperatorReason:
        job.orchestrator?.needsOperatorReason ?? `Resume blocked by maxResumeAttempts=${cap}.`,
      operatorAlertedAt: job.orchestrator?.operatorAlertedAt ?? nowIso,
      operatorBubbleAt: job.orchestrator?.operatorBubbleAt ?? (bubbled ? nowIso : undefined),
    };
    job.updatedAt = nowIso;
    await saveJob(job);
    log.warn({ evt: "resume-blocked-by-cap", job: job.id, cap: String(cap) }, "per-job resume cap reached");
    return false;
  }

  await ensureJobWorkspace(job);

  const reason = job.orchestrator?.needsResumeReason ?? "Unknown";
  const tasks = await listTasks(job.id);
  const pendingTasks = tasks.filter((task) => ["pending", "approved"].includes(task.status));

  // Prefer injecting into the existing coordinator session if there is an
  // active run with a live coordinatorSessionKey. Spawning a new session
  // mid-run loses context and is what the old "label collision" workarounds
  // were patching around.
  const activeRuns = (await listRuns(job.id)).filter((r) => r.status === "active" && r.coordinatorSessionKey);
  const existingSessionKey = activeRuns[0]?.coordinatorSessionKey ?? undefined;

  const resumePrompt = await buildJobResumePrompt(job, pendingTasks, existingSessionKey, reason);

  let targetSessionKey: string;
  let agentId: string | undefined;
  if (existingSessionKey) {
    targetSessionKey = existingSessionKey;
  } else {
    const runIdForResume = pendingTasks[0]?.runId ?? `resume-${randomUUID()}`;
    targetSessionKey = makeCoordinationSessionKey(job.team.coordinator.agentId, job.id, runIdForResume);
    agentId = job.team.coordinator.agentId;
  }

  try {
    await subagentRun({
      sessionKey: targetSessionKey,
      message: resumePrompt,
      ...(agentId ? { agentId } : {}),
      idempotencyKey: randomUUID(),
    });
  } catch (err: any) {
    log.error(
      { evt: "resume-dispatch-failed", job: job.id, session: targetSessionKey, error: err?.message ?? String(err) },
      reason,
    );
    return false;
  }

  job.orchestrator = {
    ...job.orchestrator,
    needsResume: false,
    needsResumeReason: undefined,
    needsResumeSince: undefined,
    lastResumedAt: new Date().toISOString(),
    resumeAttempts: (job.orchestrator?.resumeAttempts ?? 0) + 1,
  };
  job.updatedAt = new Date().toISOString();
  await saveJob(job);

  log.info(
    {
      evt: "resume-dispatched",
      job: job.id,
      session: targetSessionKey,
      attempt: String(job.orchestrator.resumeAttempts),
      mode: existingSessionKey ? "inject" : "spawn",
    },
    reason,
  );
  return true;
}

/**
 * Detect runs that went zombie because the coordinator spawn never landed:
 * `run.status === "active"` + a `coordinatorSessionKey` was written + age >
 * grace period + zero tasks ever attached + no session file on disk for the
 * recorded key. That combination is the issue-#69 invariant violation -- the
 * orchestrator pre-allocated the session key, the spawn call silently failed
 * (or no browser tab was open to drive it), and the run has been parked
 * "active with nothing in it" forever.
 *
 * On detection: fail the run with a clear summary, then bubble a
 * `[[e:job-needs-input]]` message back to the job's creating session via
 * subagentRun. That makes the failure visible in the SAME chat the operator
 * is sitting in (not just the job's in-app message tray) and reuses main's
 * existing prompt-skill handling for that marker -- the operator can choose
 * to close or recreate, same affordance as any other coordinator escalation.
 * The existing auto-complete branch closes the job naturally on the next
 * tick because the only run is now terminal.
 *
 * Returns true if a zombie run was reaped (caller should skip the rest of
 * the checks for this tick -- the state has changed and we want a fresh
 * read on the next pass).
 */
async function reapZombieRuns(
  job: Job,
  runs: import("./types.js").Run[],
  tasks: Task[],
  subagentRun: SubagentRun | undefined,
  log: TaggedLogger,
): Promise<boolean> {
  const now = Date.now();
  for (const run of runs) {
    if (run.status !== "active") continue;
    if (!run.coordinatorSessionKey) continue;
    const ageMs = now - new Date(run.createdAt).getTime();
    if (ageMs < STALE_RUN_GRACE_MS) continue;
    if (tasks.some((t) => t.runId === run.id)) continue;
    // Final gate: a real (even if briefly idle) coordinator would have a
    // session entry. transcriptAgeMs returns null when the session store
    // has no entry for the key -- i.e. the spawn never produced a session.
    if (transcriptAgeMs(run.coordinatorSessionKey) !== null) continue;

    const ageMin = Math.round(ageMs / 60_000);
    const reason =
      `Coordinator spawn never started (run ${run.id}, age ${ageMin}m, no session, no tasks).`;
    log.warn(
      { evt: "zombie-active-run", job: job.id, run: run.id, ageMin: String(ageMin) },
      reason,
    );
    await updateRun(run.id, {
      status: "failed",
      summary: "Coordinator spawn never started -- run produced no work.",
    });

    // Bubble to the calling session using the same marker + shape
    // job_request_input uses. Main's prompt-skill already knows how to
    // surface that marker as an actionable card to the operator; reusing
    // it means zero new UI work and identical UX to a healthy coordinator
    // escalation. We do NOT set pendingReview here because pendingReview
    // is for "coordinator alive, waiting on a decision" -- a dead coord
    // can't be resumed, so the next tick's auto-complete is what closes
    // the job; the operator's choice is to either let it close or
    // recreate from chat.
    const callingSession = job.createdBySession;
    if (subagentRun && callingSession) {
      const body =
        `[[e:job-needs-input]] {"jobId":"${job.id}"}\n\n` +
        `**Job "${job.title}" could not start.**\n\n` +
        `${reason}\n\n` +
        `The run has been marked failed and the job will close. Tell the operator and ask:\n` +
        `1. Recreate the job with the same instruction? (call job_create again)\n` +
        `2. Or drop it?\n\n` +
        `Do NOT call job_provide_input for this -- there is no live coordinator to resume.`;
      void subagentRun({
        sessionKey: callingSession,
        message: body,
        deliver: false,
        idempotencyKey: `zombie-run:${run.id}:${randomUUID()}`,
      }).catch((err: any) => {
        log.warn(
          { evt: "zombie-run-bubble-failed", job: job.id, run: run.id, calling: callingSession },
          err?.message ?? String(err),
        );
      });
    } else if (!callingSession) {
      // No calling session recorded -- fall back to the in-job operator
      // alert tray so the failure isn't silent.
      await alertOperator(
        job,
        `Job "${job.title}" could not start: ${reason}. No calling session was recorded, so this notice goes only to the job's message tray.`,
      );
    }
    return true;
  }
  return false;
}

export async function checkJob(
  job: Job,
  log: TaggedLogger,
  subagentRun?: SubagentRun,
): Promise<void> {
  // Hard stop: the orchestrator already gave up on this job. Do not poll,
  // do not spawn, do not log "idle coordinator" once per tick (that line
  // alone burned through one instance's quota overnight). Sticky across restarts;
  // an operator must clear `bailedOutAt` to re-arm the loop.
  if (job.orchestrator?.bailedOutAt) {
    if (!(await reconcileResumeAttention(job, log))) return;
  }

  // Same hard stop for a job that closed dirty (terminal with failed work) and
  // is awaiting operator attention (#29). Don't auto-complete, resume, or spawn.
  if (job.orchestrator?.needsOperatorAt) {
    if (!(await reconcileResumeAttention(job, log))) return;
  }

  // Pending operator input: the coordinator hit a decision only the operator
  // can make and bubbled it to the calling thread via job_request_input. The
  // job is parked AWAITING the operator -- by design. Do nothing: no
  // auto-complete (it is NOT done), no reap, no stale-active resume (that
  // would just re-block on the same unmet dependency). job_provide_input
  // clears pendingReview and arms needsResume when the operator answers.
  if (job.orchestrator?.pendingReview) {
    log.infoDedup(
      { evt: "job-pending-review", job: job.id, sig: job.id },
      "awaiting operator input; orchestrator standing by",
    );
    return;
  }

  const tasks = await listTasks(job.id);
  const runs = await listRuns(job.id);
  const activities = await listActivities(job.id);
  const now = Date.now();

  // Auto-complete only when terminal AND clean (#29). A job whose runs ended
  // with failures must NOT silently flip to `completed` -- that is the "appeared
  // completed while internal state was dirty" symptom. Park it for the operator.
  {
    const term = classifyTerminal(runs, tasks);
    if (term.allClean) {
      job.status = "completed";
      // Clean completion clears any stale operator-attention flag so the
      // finished job does not keep showing "Needs attention" (dd90e750).
      job.orchestrator = clearOperatorAttention(job.orchestrator);
      job.updatedAt = new Date().toISOString();
      await saveJob(job);
      log.info({ evt: "job-auto-completed", job: job.id }, "all runs done");
      return;
    }
    if (term.allTerminal && term.hasFailures) {
      const nowIso = new Date().toISOString();
      const reason = "Job finished with failed runs; not marking complete.";
      const trayMsg = `Job "${job.title}" finished but some runs failed. It needs your review before it can be considered done.`;
      // alertOperator currently re-spams the in-job tray on every tick
      // (no idempotency check at this site). Gate at least the chat
      // bubble so main isn't re-prodded every 30s; tray-level dedup is
      // a separate ticket.
      if (!job.orchestrator?.needsOperatorAt) {
        await alertOperator(job, trayMsg);
      }
      let bubbled = false;
      if (!job.orchestrator?.operatorBubbleAt) {
        bubbled = await bubbleAttentionToCaller(
          job,
          subagentRun,
          {
            headline: trayMsg,
            reason,
            recommendedActions: [
              "Retry: I'll call job_resume so the coordinator picks the failed runs back up.",
              "Close: I'll call job_close to accept the partial result and clear the badge.",
              "Cancel: I'll call job_cancel to abandon what's left.",
            ],
          },
          log,
        );
      }
      job.orchestrator = {
        ...job.orchestrator,
        needsOperatorAt: nowIso,
        needsOperatorReason: reason,
        operatorBubbleAt: job.orchestrator?.operatorBubbleAt ?? (bubbled ? nowIso : undefined),
      };
      job.updatedAt = nowIso;
      await saveJob(job);
      log.warn({ evt: "job-dirty-terminal", job: job.id }, reason);
      return;
    }
  }

  // Zombie-run watchdog (issue #69). If a run has been parked active with
  // a coordinator session key but no on-disk session and no tasks past the
  // grace period, fail it and bubble the failure to the creating chat.
  // Returning here lets the next tick see the updated state cleanly.
  if (await reapZombieRuns(job, runs, tasks, subagentRun, log)) return;

  let needsResume = false;
  let resumeReason = "";
  let resumeTrigger: OrchestratorResumeTrigger | null = null;

  for (const task of tasks) {
    if (task.status !== "claimed" || !task.claimedAt) continue;
    const age = now - new Date(task.claimedAt).getTime();
    if (age < CLAIMED_TIMEOUT_MS) continue;

    const taskActivities = activities.filter((activity) => activity.taskId === task.id);
    const latest = taskActivities[taskActivities.length - 1];
    if (latest && now - new Date(latest.timestamp).getTime() < RECENT_ACTIVITY_MS) continue;

    // Worker-liveness gate: a compile/build worker runs long single
    // turns that produce no task-board activity but DO keep writing to
    // the session transcript (every tool call appends). If the
    // transcript was touched within the liveness window, the worker is
    // alive -- skip the reap. This is the deterministic fix for the
    // false "agent likely died" respawn (job cfc7d92a); the proof-of-
    // life task_log prompt in the worker skill narrows the gaps further
    // but the transcript mtime is what actually prevents the duplicate.
    if (task.sessionKey) {
      const tAge = transcriptAgeMs(task.sessionKey);
      if (tAge !== null && tAge < WORKER_LIVENESS_MS) {
        log.infoDedup(
          { evt: "task-worker-alive", job: job.id, task: task.id, sig: task.id, transcriptAgeSec: String(Math.round(tAge / 1000)) },
          "worker transcript fresh; deferring stuck-claimed recovery",
        );
        continue;
      }
    }

    // Operator-engaged gate: if a real user message is fresh in the
    // worker's transcript, the operator is driving this task directly.
    // Skip the auto-recovery -- the operator owns the conversation
    // until they pause for the full engagement window. The orchestrator's
    // max-attempt + operator-alert safety net still triggers if this
    // engagement gate keeps the task pinned past reasonable limits.
    if (task.sessionKey && isOperatorEngaged(task.sessionKey)) {
      await pauseForOperatorSteering(
        job,
        task.sessionKey,
        `Operator is steering task "${task.title}" directly; auto-recovery paused.`,
        log,
      );
      return;
    }

    if (task.sessionKey && wasSessionInterruptedByOperator(task.sessionKey)) {
      await pauseForOperatorSteering(
        job,
        task.sessionKey,
        `Operator interrupted task "${task.title}"; awaiting further instruction before auto-resume.`,
        log,
      );
      return;
    }

    const mins = Math.round(age / 60_000);
    const reason = `Task stuck in claimed for ${mins}m (agent likely died)`;
    log.info(
      { evt: "task-stuck-claimed", job: job.id, task: task.id, ageMin: String(mins) },
      reason,
    );
    await resetTask(job, task, tasks, reason, log);
    needsResume = true;
    resumeReason = reason;
    resumeTrigger = { kind: "task-reset", taskId: task.id };
  }

  for (const task of tasks) {
    if (task.status !== "planning") continue;
    const taskActivities = activities.filter((activity) => activity.taskId === task.id);
    const latest = taskActivities[taskActivities.length - 1];
    const lastTime = latest ? new Date(latest.timestamp).getTime() : new Date(task.createdAt).getTime();
    if (now - lastTime < PLANNING_TIMEOUT_MS) continue;

    // Worker-liveness gate (same rationale as the claimed loop): a plan
    // agent doing deep discovery writes to its transcript continuously
    // even without task-board activity. Fresh transcript = alive.
    if (task.sessionKey) {
      const tAge = transcriptAgeMs(task.sessionKey);
      if (tAge !== null && tAge < WORKER_LIVENESS_MS) {
        log.infoDedup(
          { evt: "task-worker-alive", job: job.id, task: task.id, sig: task.id, transcriptAgeSec: String(Math.round(tAge / 1000)) },
          "worker transcript fresh; deferring stuck-planning recovery",
        );
        continue;
      }
    }

    // Same engagement gate as for claimed tasks -- a planner the
    // operator is talking to should not be reset under them.
    if (task.sessionKey && isOperatorEngaged(task.sessionKey)) {
      await pauseForOperatorSteering(
        job,
        task.sessionKey,
        `Operator is steering planning task "${task.title}" directly; auto-recovery paused.`,
        log,
      );
      return;
    }

    if (task.sessionKey && wasSessionInterruptedByOperator(task.sessionKey)) {
      await pauseForOperatorSteering(
        job,
        task.sessionKey,
        `Operator interrupted planning task "${task.title}"; awaiting further instruction before auto-resume.`,
        log,
      );
      return;
    }

    const reason = "Task stuck in planning (no activity for 10m)";
    log.info({ evt: "task-stuck-planning", job: job.id, task: task.id }, reason);
    await resetTask(job, task, tasks, reason, log);
    needsResume = true;
    resumeReason = reason;
    resumeTrigger = { kind: "task-reset", taskId: task.id };
  }

  for (const task of tasks) {
    if (task.status !== "failed") continue;
    const taskActivities = activities.filter((activity) => activity.taskId === task.id);
    const hasEscalation = taskActivities.some(
      (activity) => (activity.kind === "escalated" || activity.kind === "retried") && activity.agent !== task.assignedTo,
    );
    if (hasEscalation) continue;

    log.info({ evt: "task-unhandled-failure", job: job.id, task: task.id });
    await appendActivity(job.id, buildActivity(job.id, task.id, "escalated", AGENT, "Unhandled failure detected by orchestrator"));

    const msgs = await listMessages(job.id);
    msgs.push({
      id: randomUUID(),
      jobId: job.id,
      fromAgentId: AGENT,
      toAgentId: job.team.coordinator.agentId,
      subject: `Unhandled failure: ${task.title}`,
      body: `Task "${task.title}" (${task.id}) failed but was never escalated.\n\nResult: ${task.result ?? "(none)"}`,
      sentAt: new Date().toISOString(),
      readBy: [],
    });
    await saveMessages(job.id, msgs);
    await alertOperator(job, `Task "${task.title}" in job "${job.title}" failed with no escalation. Result: ${task.result?.slice(0, 200) ?? "(none)"}`);
    needsResume = true;
    resumeReason = `Unhandled failure: "${task.title}"`;
    resumeTrigger = { kind: "unhandled-failure", taskId: task.id };
  }

  if (!needsResume) {
    const pendingCount = tasks.filter((task) => ["pending", "approved"].includes(task.status)).length;
    const claimedCount = tasks.filter((task) => task.status === "claimed").length;
    if (pendingCount > 0 && claimedCount === 0) {
      const allRecent = activities.filter((activity) => now - new Date(activity.timestamp).getTime() < IDLE_THRESHOLD_MS);
      if (allRecent.length === 0) {
        needsResume = true;
        resumeReason = `${pendingCount} pending task(s) with no active work`;
        resumeTrigger = { kind: "idle-tasks" };
        // Dedup so a multi-minute idle window doesn't dump one line every 30s.
        // `sig` includes the pending count so a transition (4 -> 3) re-emits.
        log.infoDedup(
          { evt: "idle-coordinator", job: job.id, pending: String(pendingCount), sig: String(pendingCount) },
          resumeReason,
        );
      }
    }
  }

  if (!needsResume) {
    const pendingRuns = runs.filter((run) => run.status === "pending").length;
    const activeRuns = runs.filter((run) => run.status === "active").length;
    if (pendingRuns > 0 && activeRuns === 0) {
      needsResume = true;
      resumeReason = `${pendingRuns} pending run(s) awaiting coordinator start`;
      resumeTrigger = { kind: "pending-runs" };
      log.infoDedup(
        { evt: "pending-run", job: job.id, pendingRuns: String(pendingRuns), sig: String(pendingRuns) },
        resumeReason,
      );
    }
  }

  // Detect runs that should have been completed: status=active with no
  // in-flight tasks. The coordinator finished the work but never called
  // run_complete (e.g. ended its turn after operator_notify and never
  // returned). Without this, the job stays stuck active forever and the
  // completion-notification path never fires.
  //
  // Grace period: skip when the latest task completion is recent, because
  // the coordinator is almost certainly mid-turn planning the next batch
  // -- firing a "call run_complete" message at this point overrides what
  // the coordinator was about to do and causes wrong-agent assignments.
  if (!needsResume) {
    for (const run of runs) {
      if (run.status !== "active") continue;
      const runTasks = tasks.filter((task) => task.runId === run.id);
      if (runTasks.length === 0) continue;
      const inFlight = runTasks.filter((task) =>
        ["pending", "approved", "claimed", "planning"].includes(task.status),
      );
      if (inFlight.length > 0) continue;
      // Find the most recent terminal-task timestamp -- either completedAt
      // on a done/failed task, or claimedAt as a fallback. If nothing is
      // recent enough, skip; the coordinator gets its thinking room.
      let latestActivityMs = 0;
      for (const t of runTasks) {
        const ts = t.completedAt ?? t.claimedAt ?? t.createdAt;
        if (!ts) continue;
        const tsMs = new Date(ts).getTime();
        if (tsMs > latestActivityMs) latestActivityMs = tsMs;
      }
      if (latestActivityMs > 0 && now - latestActivityMs < STALE_RUN_GRACE_MS) continue;
      // The run is finalising: all its tasks are terminal, it is just waiting for
      // the coordinator to call run_complete. If the operator is engaged with /
      // interrupting the coordinator, back off (don't reap or nudge under them) --
      // but do NOT raise a needs-operator attention flag. There is no operator
      // ACTION pending here, and a flag set in this window sticks on the job after
      // it completes, leaving a finished job showing "Needs attention" (job
      // dd90e750). Attention is owned by the orchestrator + operator close/resume;
      // the cleanest fix is to never set the spurious flag. (The in-progress-task
      // steering pauses above still flag, because there the work is NOT done.)
      if (
        run.coordinatorSessionKey &&
        (wasSessionInterruptedByOperator(run.coordinatorSessionKey) ||
          isOperatorEngaged(run.coordinatorSessionKey))
      ) {
        log.infoDedup(
          { evt: "stale-active-operator-engaged", job: job.id, run: run.id, sig: `${job.id}:${run.id}` },
          `Operator engaged with finalising run ${run.id}; deferring auto-resume without flagging.`,
        );
        return;
      }
      needsResume = true;
      resumeReason =
        `Run ${run.id} has all tasks terminal but is still active. ` +
        `Call run_complete(jobId, runId="${run.id}", summary=...) to finalise it, then job_close if appropriate.`;
      resumeTrigger = { kind: "stale-active-run", runId: run.id };
      log.infoDedup(
        { evt: "stale-active-run", job: job.id, run: run.id, sig: run.id },
        "all tasks terminal; coordinator must call run_complete",
      );
      break;
    }
  }

  if (!needsResume) {
    await clearSupersededResumeRequest(job, log);
    return;
  }

  if (!resumeTrigger) return;

  await withJobLock(job.id, async () => {
    const currentJob = await getJob(job.id);
    if (!currentJob || currentJob.status !== "active") return;
    const [latestTasks, latestRuns, latestActivities] = await Promise.all([
      listTasks(job.id),
      listRuns(job.id),
      listActivities(job.id),
    ]);
    if (
      !resumeTriggerStillApplies({
        trigger: resumeTrigger,
        tasks: latestTasks,
        runs: latestRuns,
        activities: latestActivities,
        now: Date.now(),
        idleThresholdMs: IDLE_THRESHOLD_MS,
      })
    ) {
      if (
        currentJob.orchestrator?.needsResume &&
        hasProgressAfter(
          currentJob.orchestrator.needsResumeSince,
          latestTasks,
          latestActivities,
        )
      ) {
        currentJob.orchestrator = {
          ...currentJob.orchestrator,
          needsResume: false,
          needsResumeReason: undefined,
          needsResumeSince: undefined,
        };
        currentJob.updatedAt = new Date().toISOString();
        await saveJob(currentJob);
      }
      syncJobSnapshot(job, currentJob);
      log.info(
        { evt: "resume-trigger-superseded", job: job.id, trigger: resumeTrigger.kind },
        "latest job state no longer requires coordinator recovery",
      );
      return;
    }

    if (canSetNeedsResume(currentJob)) {
      setNeedsResume(currentJob, resumeReason);
      await saveJob(currentJob);
      syncJobSnapshot(job, currentJob);
      return;
    }

    if (
      !resumeBudgetExhausted(currentJob, MAX_RESUME_ATTEMPTS) ||
      currentJob.orchestrator?.needsResume ||
      currentJob.orchestrator?.operatorAlertedAt
    ) {
      syncJobSnapshot(job, currentJob);
      return;
    }

    const cap = resolveMaxResumeAttempts(currentJob, MAX_RESUME_ATTEMPTS);
    // cap === 0 means the job forbade auto-resume entirely; phrase the alert
    // for that case rather than "failed after 0 attempts".
    const trayMsg =
      cap === 0
        ? `Job "${currentJob.title}" needs to resume coordinator work, but its safety config disables automatic resume (maxResumeAttempts=0). Paused for operator action: ${resumeReason}`
        : `Coordinator for job "${currentJob.title}" has failed to resume after ${cap} attempts. Manual intervention required.`;
    await alertOperator(currentJob, trayMsg);
    const bubbled = await bubbleAttentionToCaller(
      currentJob,
      subagentRun,
      {
        headline: trayMsg,
        reason: resumeReason,
        recommendedActions: [
          "Retry: I'll call job_resume once you tell me what was fixed.",
          "Close: I'll call job_close to mark it done and clear the badge.",
          "Cancel: I'll call job_cancel to abandon the work.",
        ],
      },
      log,
    );
    const nowIso = new Date().toISOString();
    currentJob.orchestrator = {
      ...currentJob.orchestrator,
      needsOperatorAt: nowIso,
      needsOperatorReason: `Resume blocked by maxResumeAttempts=${cap}.`,
      operatorAlertedAt: nowIso,
      operatorBubbleAt: bubbled ? nowIso : undefined,
      // Bail out for good. Without this gate, the orchestrator keeps
      // logging "idle coordinator" every 30s and any reset of
      // resumeAttempts (e.g. a partially successful coordinator run that
      // immediately rate-limits again) would let the alert spam back to
      // life. Bailing here puts the burden on the operator: clear
      // bailedOutAt manually before the loop runs again.
      bailedOutAt: nowIso,
    };
    currentJob.updatedAt = nowIso;
    await saveJob(currentJob);
    syncJobSnapshot(job, currentJob);
    log.warn(
      { evt: "bailed-out", job: currentJob.id, cap: String(cap) },
      "awaiting operator action",
    );
  });
}

async function startupRecovery(log: TaggedLogger): Promise<void> {
  log.info({ evt: "startup-recovery-scan" });
  const jobs = await listJobs();
  const nowIso = new Date().toISOString();

  for (const job of jobs) {
    const tasks = await listTasks(job.id);
    const inFlight = tasks.filter((task) => ["claimed", "planning"].includes(task.status));
    if (inFlight.length === 0) continue;

    log.info(
      { evt: "startup-inflight-detected", job: job.id, count: String(inFlight.length) },
      "in-flight tasks after restart",
    );

    // Split: tasks with a worker sessionKey get an in-session resume nudge
    // (preserve context, just tell the existing worker to continue).
    // Everything else falls back to the reset+coordinator-resume path.
    const inSession: Task[] = [];
    const toReset: Task[] = [];
    for (const task of inFlight) {
      if (task.status === "claimed" && task.sessionKey) {
        inSession.push(task);
      } else {
        toReset.push(task);
      }
    }

    for (const task of toReset) {
      await resetTask(job, task, tasks, `Recovered after gateway restart (was ${task.status})`, log);
    }

    const nudges: TaskResumeNudge[] = inSession.map((task) => ({
      taskId: task.id,
      taskTitle: task.title,
      sessionKey: task.sessionKey!,
      reason: "Gateway restart -- worker session still has context",
      queuedAt: nowIso,
    }));

    // Only re-arm coordinator resume if there's work the coordinator must
    // re-pick up (planning tasks, or claimed tasks we couldn't nudge in
    // place). When every in-flight task has its own session resume,
    // coordinator does not need to wake up -- the workers will report
    // back as they finish.
    const needsCoordinatorResume = toReset.length > 0;

    job.orchestrator = {
      ...job.orchestrator,
      ...(needsCoordinatorResume
        ? {
            needsResume: true,
            needsResumeReason: `Gateway restart: ${toReset.length} task(s) need coordinator recovery`,
            needsResumeSince: nowIso,
            resumeAttempts: 0,
            operatorAlertedAt: undefined,
          }
        : {}),
      taskResumeNudges: [
        ...(job.orchestrator?.taskResumeNudges ?? []),
        ...nudges,
      ],
    };
    await saveJob(job);
  }
}

export interface OrchestrationServiceDeps {
  /** Server-side agent dispatcher; required for autonomous resume. */
  subagentRun?: SubagentRun;
}

export function createOrchestrationService(deps: OrchestrationServiceDeps = {}) {
  let timer: ReturnType<typeof setInterval> | null = null;

  return {
    id: "team-orchestration",

    async start(ctx: { logger: PluginLogger }) {
      const log = createTaggedLogger(ctx.logger, "orch");
      await startupRecovery(log);

      timer = setInterval(async () => {
        try {
          // Throttled (self-limiting to hourly) DB maintenance: prune the
          // domain_events outbox and truncate the WAL. Best-effort, never throws.
          await runDbMaintenance(log);
          await pollRunningSyncOperations(ctx.logger);
          // Resource controls: the memory governor at shed/halt, or the hard
          // low-disk safeguard, hold auto-recovery for the whole tick. A worker
          // stopped by either control looks dead to checkJob's reapers, and
          // resetting it turns a safety pause into claim/rollback churn.
          // Completion deliveries still drain; resumeJob has its own gate.
          const recoveryHeld = await governorHoldsRecovery();
          if (recoveryHeld) {
            log.info(
              { evt: "recovery-held-by-governor" },
              "resource safeguard: skipping job recovery this tick",
            );
          }
          const jobs = await listJobs();
          for (const job of jobs) {
            // Drain queued completion deliveries regardless of job.status --
            // a completion is by definition for a job that's no longer
            // active, and the queue can outlive job.status transitions.
            if (deps.subagentRun && (job.orchestrator?.pendingCompletionDeliveries?.length ?? 0) > 0) {
              const mutated = await drainCompletionDeliveries(job, deps.subagentRun, log);
              if (mutated) {
                job.updatedAt = new Date().toISOString();
                await saveJob(job);
              }
            }

            if (job.status !== "active") continue;
            if (recoveryHeld) continue;
            await checkJob(job, log, deps.subagentRun);

            // Server-side resume: as soon as a check flagged needsResume
            // and the cooldown allows, dispatch the resume in-process.
            // Without this the coordinator sits idle until a browser tab
            // opens and polls job.healthCheck -- which is exactly what
            // wedged job 474d0ec4 for ~25 minutes.
            // Route to resumeJob when the cooldown allows OR the budget is
            // exhausted -- in the latter case resumeJob's guard parks the job
            // (alert + needsOperatorAt) instead of resuming, so a cap-hit job
            // doesn't sit in limbo with needsResume stuck on (#29).
            if (
              deps.subagentRun &&
              job.orchestrator?.needsResume &&
              (resumeBudgetExhausted(job, MAX_RESUME_ATTEMPTS) || canSetNeedsResume(job))
            ) {
              await resumeJob(job, deps.subagentRun, log);
            }
          }
        } catch (err) {
          log.error({ evt: "poll-error", error: String(err) });
        }
      }, POLL_INTERVAL_MS);
    },

    async stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
