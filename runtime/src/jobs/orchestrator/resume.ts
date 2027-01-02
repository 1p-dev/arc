// Server-side coordinator resume.
//
// Split out of `orchestrator.ts` unchanged. The multi-stage guard chain --
// load governor, instance-wide capacity, the chain the turn would actually
// walk, and the per-job resume budget -- is one decision and stays one
// function, because each rung's fall-through is what the next one assumes.

import { randomUUID } from "crypto";
import { reportOriginFor } from "../../agents/turn-origin.js";
import type { TaggedLogger } from "../../logging/tagged-log.js";
import type { Job } from "../../orchestration/types.js";
import { runtimeNoticeInputProvenance } from "../../sessions/input-provenance.js";
import { ensureJobWorkspace, makeCoordinationSessionKey } from "../model/coordination-context.js";
import { fileCoordinatorSessionInJobProject } from "../model/coordinator-project.js";
import { buildJobResumePrompt } from "../model/prompt.js";
import { resolveMaxResumeAttempts, resumeBudgetExhausted } from "../model/safety.js";
import { getJob, saveJob } from "../store/jobs.js";
import { listRuns } from "../store/runs.js";
import { listTasks } from "../store/tasks.js";
import { alertOperator, bubbleAttentionToCaller, clearCompletedResumeAttention, syncJobSnapshot } from "./attention.js";
import { withJobLock } from "./job-mutex.js";
import { detectLiveWork } from "./live-work.js";
import { chainCapacityHold, providerCapacityHold } from "./provider-capacity.js";
import { governorCheck } from "./resource-governor.js";
import { parkResumeWithNoRunnableRun } from "./task-recovery.js";
import { MAX_RESUME_ATTEMPTS } from "./timings.js";
import type { SubagentRun } from "./timings.js";

export async function resumeJob(job: Job, subagentRun: SubagentRun, log: TaggedLogger): Promise<boolean> {
  const currentJob = await getJob(job.id);
  if (!currentJob) {
    return false;
  }
  syncJobSnapshot(job, currentJob);
  if (job.status !== "active") {
    await clearCompletedResumeAttention(job, log);
    log.info(
      { evt: "resume-skipped-terminal-job", job: job.id, status: job.status },
      "resume request ignored because the job is no longer active",
    );
    return false;
  }

  // Load governor (#138 Phase 3): at shed/halt (enforce mode) hold resumes.
  // Checked here rather than in the tick because job.healthCheck (the UI's
  // 15s poll) calls resumeJob independently. Returning false BEFORE any flag
  // mutation leaves needsResume/needsResumeSince armed and consumes no
  // resume budget -- the next tick after pressure clears retries naturally.
  const governor = await governorCheck("job-resume");
  if (governor && !governor.allow) {
    log.info({ evt: "resume-held-by-governor", job: job.id }, "memory pressure: resume deferred by the load governor");
    return false;
  }

  // Provider capacity: same contract as the governor above. Resuming into a
  // fully rate-limited instance dispatches a coordinator turn that dies on its
  // first model call, and three of those exhaust the budget and bail the job
  // out over a condition that clears by itself. Returning false here leaves
  // needsResume armed and spends no budget, so the tick after the cooldown
  // expires resumes normally.
  //
  // A hold with no retryAt is NOT a wait: every account is unusable for a
  // reason waiting will not fix (disabled, billing, revoked auth). Fall through
  // and let the existing budget-and-escalate path put it in front of the
  // operator, which is the correct outcome for a condition with no clock on it.
  const capacityHold = await providerCapacityHold();
  if (capacityHold && capacityHold.retryAt !== null) {
    const retryAtIso = new Date(capacityHold.retryAt).toISOString();
    log.info(
      {
        evt: "resume-held-by-provider-capacity",
        job: job.id,
        retryAt: retryAtIso,
        waitMin: String(Math.max(1, Math.round((capacityHold.retryAt - Date.now()) / 60_000))),
      },
      "every provider is rate-limited: resume deferred until capacity returns",
    );
    // Surface the wait on the job so job_status reads "waiting until HH:MM"
    // rather than looking idle. Written only on change: the tick revisits every
    // active job every 30 seconds, and an unconditional write would rewrite
    // every held job's record for the length of the outage.
    if (job.orchestrator?.waitingOnProviderUntil !== retryAtIso) {
      await withJobLock(job.id, async () => {
        const latest = await getJob(job.id);
        if (!latest || latest.status !== "active") {
          return;
        }
        latest.orchestrator = { ...latest.orchestrator, waitingOnProviderUntil: retryAtIso };
        latest.updatedAt = new Date().toISOString();
        await saveJob(latest);
        syncJobSnapshot(job, latest);
      });
    }
    return false;
  }

  // Chain-scoped capacity, asked after the cheap question said yes (#505), on
  // EVERY resume including the first. Gating it on a resume having
  // already been spent would leave the first dispatch of a recovery cycle --
  // the one a task reset fires, carrying the whole coordinator context -- never
  // asked. What the instance-wide check above cannot see: every model in the coordinator's chain cooled
  // down, one free account on an unrelated provider, so it reports available
  // and the next attempt dies on its first model call. This resolves the chain
  // the turn would actually walk and asks canon about each account on it.
  //
  // Two outcomes, both written to the trail so forensics can find them:
  //  - a bounded hold (retryAt set): wait exactly as the instance-wide hold
  //    does, with the same waitingOnProviderUntil so job_status reads the wait;
  //  - no window at all (retryAt null): every account in the chain is unusable
  //    for a reason waiting will not fix. Do NOT wait. Fall through to the
  //    budget-and-escalate path below; "held for ever" must never be the
  //    reading of this event.
  const chainHold = await chainCapacityHold({
    agentId: job.team.coordinator.agentId,
    sessionKey: job.team.coordinator.sessionKey ?? null,
  });
  if (chainHold) {
    const retryAtIso = chainHold.retryAt === null ? null : new Date(chainHold.retryAt).toISOString();
    log.info(
      {
        evt: "resume-held-by-chain-capacity",
        scope: "chain",
        job: job.id,
        chain: chainHold.chain.join(","),
        retryAt: retryAtIso ?? "none",
        ...(retryAtIso
          ? { waitMin: String(Math.max(1, Math.round((chainHold.retryAt! - Date.now()) / 60_000))) }
          : { next: "budget-and-escalate" }),
      },
      retryAtIso
        ? "every account on this job's model chain is unusable: resume deferred until the chain's soonest cooldown expires"
        : "every account on this job's model chain is unusable and none carries a window: not waiting, escalating through the resume budget",
    );
    if (retryAtIso) {
      // Give back the attempt that bought nothing. Reaching here
      // means a dispatch has already gone out and the chain is exhausted again,
      // so that attempt was spent discovering a throttle rather than doing the
      // work. Keyed on `lastResumedAt`, so a long outage refunds it once rather
      // than once per thirty-second tick, and floored at zero. A run that died
      // on the WORK leaves the chain healthy, takes no hold, never reaches this
      // line, and stays charged.
      const spentAt = job.orchestrator?.lastResumedAt;
      const refundDue = !!spentAt && job.orchestrator?.refundedResumeAt !== spentAt;
      if (refundDue || job.orchestrator?.waitingOnProviderUntil !== retryAtIso) {
        await withJobLock(job.id, async () => {
          const latest = await getJob(job.id);
          if (!latest || latest.status !== "active") {
            return;
          }
          const refundHere =
            !!spentAt &&
            latest.orchestrator?.refundedResumeAt !== spentAt &&
            latest.orchestrator?.lastResumedAt === spentAt;
          const attempts = latest.orchestrator?.resumeAttempts ?? 0;
          const refunded = Math.max(0, attempts - 1);
          latest.orchestrator = {
            ...latest.orchestrator,
            waitingOnProviderUntil: retryAtIso,
            ...(refundHere ? { resumeAttempts: refunded, refundedResumeAt: spentAt } : {}),
          };
          latest.updatedAt = new Date().toISOString();
          await saveJob(latest);
          syncJobSnapshot(job, latest);
          if (refundHere) {
            log.info(
              { evt: "resume-attempt-refunded", job: job.id, attempts: String(refunded), scope: "chain" },
              "the last resume died on provider capacity, not on the work: attempt returned to the budget",
            );
          }
        });
      }
      return false;
    }
  }

  // Authoritative per-job resume cap (#29). Every resume path funnels through
  // here -- the orchestrator timer, the job.healthCheck RPC, and startup
  // recovery -- so enforcing the budget at this chokepoint guarantees a job
  // that set maxResumeAttempts (e.g. 0) is never auto-resumed past its limit,
  // regardless of which caller fired. On refusal: clear needsResume, alert the
  // operator once, and park the job (needsOperatorAt) instead of resuming.
  if (resumeBudgetExhausted(job, MAX_RESUME_ATTEMPTS)) {
    const cap = resolveMaxResumeAttempts(job, MAX_RESUME_ATTEMPTS);
    // Before the operator hears anything, ask whether they should (#722).
    // A pending review means the coordinator is alive and has already put a
    // question in front of them; a second, differently-worded prompt for the
    // same job is the "competing prompts" report. Live work -- a claimed
    // task, a worker session still in its turn, a coordinator transcript
    // written moments ago -- means the resume request was premature, not
    // that the coordinator cannot resume: the alerts of 2026-08-02, 08-17 and
    // 09-10 all fired over a job that was visibly progressing. Either way
    // the request is stood down rather than escalated; the next tick
    // re-detects whatever is genuinely outstanding once the work stops.
    const [capTasks, capRuns] = await Promise.all([listTasks(job.id), listRuns(job.id)]);
    const liveWork = detectLiveWork({ jobId: job.id, tasks: capTasks, runs: capRuns });
    const stoodDown = await withJobLock(job.id, async () => {
      const latest = await getJob(job.id);
      if (!latest || latest.status !== "active") {
        return null;
      }
      const why = latest.orchestrator?.pendingReview ? "pending-review" : liveWork.live ? "live-work" : null;
      if (!why) {
        return null;
      }
      if (latest.orchestrator?.needsResume) {
        latest.orchestrator = {
          ...latest.orchestrator,
          needsResume: false,
          needsResumeReason: undefined,
          needsResumeSince: undefined,
        };
        latest.updatedAt = new Date().toISOString();
        await saveJob(latest);
      }
      syncJobSnapshot(job, latest);
      return why;
    });
    if (stoodDown === "pending-review") {
      log.info(
        { evt: "resume-cap-deferred-pending-review", job: job.id, cap: String(cap) },
        "resume cap reached but the job is awaiting operator input; not raising a second prompt",
      );
      return false;
    }
    if (stoodDown === "live-work") {
      log.info(
        { evt: "resume-cap-deferred-live-work", job: job.id, cap: String(cap) },
        `resume cap reached but ${liveWork.live ? liveWork.reason : "work is live"}; resume request stood down instead of flagging operator action`,
      );
      return false;
    }
    const trayMsg =
      cap === 0
        ? `Job "${job.title}" needs to resume but its safety config disables automatic resume (maxResumeAttempts=0). Paused for your action.`
        : `Job "${job.title}" hit its resume limit (${cap}). Paused for your action.`;
    const nowIso = new Date().toISOString();
    // The alert and the bubble are each sent at most once per parking, and the
    // decision is taken under the job lock against the stored row, not against
    // this caller's in-memory snapshot. Two callers reach here together (the
    // orchestrator tick and the UI's job.healthCheck poll); each used to read
    // its own stale snapshot, see no stamp, and send, while the idempotent
    // write below converged to one stamp and the tray kept two entries and the
    // caller's chat two prompts (#722). The stamp is claimed first, so only the
    // claimant sends; a bubble that could not be delivered gives its claim back
    // so a later pass can try again.
    const claimed = await withJobLock(job.id, async () => {
      const latest = await getJob(job.id);
      if (!latest || latest.status !== "active") {
        if (latest) {
          syncJobSnapshot(job, latest);
        }
        return { alert: false, bubble: false };
      }
      const alert = !latest.orchestrator?.needsOperatorAt && !latest.orchestrator?.operatorAlertedAt;
      const bubble = !latest.orchestrator?.operatorBubbleAt;
      if (alert || bubble) {
        latest.orchestrator = {
          ...latest.orchestrator,
          ...(alert ? { operatorAlertedAt: nowIso } : {}),
          ...(bubble ? { operatorBubbleAt: nowIso } : {}),
        };
        latest.updatedAt = nowIso;
        if ((await saveJob(latest)) === false) {
          return { alert: false, bubble: false };
        }
      }
      syncJobSnapshot(job, latest);
      return { alert, bubble };
    });
    if (claimed.alert) {
      await alertOperator(job, trayMsg, { waitsOnOperator: true });
    }
    let bubbled = false;
    if (claimed.bubble) {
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
      if (!bubbled) {
        await withJobLock(job.id, async () => {
          const latest = await getJob(job.id);
          if (!latest || latest.orchestrator?.operatorBubbleAt !== nowIso) {
            return;
          }
          latest.orchestrator = { ...latest.orchestrator, operatorBubbleAt: undefined };
          await saveJob(latest);
          syncJobSnapshot(job, latest);
        });
      }
    }
    const parked = await withJobLock(job.id, async () => {
      const latest = await getJob(job.id);
      if (!latest || latest.status !== "active") {
        if (latest) {
          syncJobSnapshot(job, latest);
        }
        return false;
      }
      latest.orchestrator = {
        ...latest.orchestrator,
        needsResume: false,
        needsResumeReason: undefined,
        needsResumeSince: undefined,
        needsOperatorAt: latest.orchestrator?.needsOperatorAt ?? nowIso,
        needsOperatorReason: latest.orchestrator?.needsOperatorReason ?? `Resume blocked by maxResumeAttempts=${cap}.`,
        operatorAlertedAt: latest.orchestrator?.operatorAlertedAt ?? nowIso,
        operatorBubbleAt: latest.orchestrator?.operatorBubbleAt ?? (bubbled ? nowIso : undefined),
      };
      latest.updatedAt = nowIso;
      await saveJob(latest);
      syncJobSnapshot(job, latest);
      return true;
    });
    if (!parked) {
      log.info(
        { evt: "resume-cap-attention-skipped-terminal-job", job: job.id, status: job.status },
        "resume-limit attention was not stored because the job completed",
      );
      return false;
    }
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
  const allRuns = await listRuns(job.id);
  const activeRuns = allRuns.filter((r) => r.status === "active" && r.coordinatorSessionKey);
  // Prefer the active run. Failing that, take the newest run that has a
  // coordinator session at all, so the coordinator resumes WITH its context
  // rather than in a fresh session.
  //
  // "No active run and no pending task" is not the same as "nothing to resume
  // into", which is what an earlier version of this guard assumed and what
  // broke #150: an approved plan whose planning run has already finished has
  // neither, and resuming is exactly what has to happen next so the build can
  // start. A terminal run is still a real run with real history.
  const newestRunWithCoordinator = [...allRuns]
    .filter((r) => r.coordinatorSessionKey)
    .toSorted((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
  const existingSessionKey = activeRuns[0]?.coordinatorSessionKey ?? newestRunWithCoordinator?.coordinatorSessionKey;

  // A resume has to land in a run that EXISTS. This used to fall back to
  // `resume-${randomUUID()}` when there was no active run and no pending task
  // to read a run id from, which spawned a coordinator bound to a run that was
  // never created: nothing to claim, no run to complete, no worker. The job
  // then sat dead forever while resume reported success -- found by the
  // shakedown suite on mai, 2026-08-16, on a job whose run and tasks were
  // cancelled underneath an active job.
  //
  // There is no honest synthetic answer here. Having nothing runnable to resume
  // into is a condition to put in front of the operator, not to paper over.
  // No coordinator session exists yet, so one has to be spawned. The run it is
  // keyed to must be a REAL run: the old `resume-${randomUUID()}` fallback
  // invented one, which produced a coordinator with no run to work in and no
  // task to claim (#386). A pending task names the run it belongs to; failing
  // that the newest run is the honest answer, and #150 depends on it -- an
  // approved plan whose planning run is `done` and carries no coordinator
  // session still has to start its build somewhere real.
  const knownRunIds = new Set(allRuns.map((run) => run.id));
  const resumeRunId = existingSessionKey
    ? undefined
    : (pendingTasks.find((task) => task.runId && knownRunIds.has(task.runId))?.runId ??
      [...allRuns].toSorted((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0]?.id);
  // Only a job with no runs at all has nowhere to go.
  if (!existingSessionKey && !resumeRunId) {
    return await parkResumeWithNoRunnableRun(job, subagentRun, log, allRuns.length);
  }

  const resumePrompt = await buildJobResumePrompt(job, pendingTasks, existingSessionKey, reason);

  let targetSessionKey: string;
  let agentId: string | undefined;
  if (existingSessionKey) {
    targetSessionKey = existingSessionKey;
  } else {
    targetSessionKey = makeCoordinationSessionKey(job.team.coordinator.agentId, job.id, resumeRunId as string);
    agentId = job.team.coordinator.agentId;
    // A new coordinator chat is filed under the job's project before its first turn, so the turn pays from that
    // project's pool. A project that cannot be read holds the resume (nothing claimed, nothing sent): the next tick
    // asks again, and the coordinator never starts on another pool's accounts.
    try {
      fileCoordinatorSessionInJobProject(job.id, targetSessionKey);
    } catch (err: unknown) {
      log.warn(
        {
          evt: "resume-project-unavailable",
          job: job.id,
          session: targetSessionKey,
          error: err instanceof Error ? err.message : String(err),
        },
        "the job's project could not be read; resume held rather than started on another pool",
      );
      return false;
    }
  }

  // Claim the attempt BEFORE dispatching. The budget check at
  // the top of this function reads the job handed in, outside any lock, so two
  // health-check passes on the same tick can both see attempts=2 against a cap of
  // 3, both pass, and both inject. Counting
  // after the dispatch cannot prevent that; the second injection has already
  // gone out. So the counter is the reservation: re-read under the lock, refuse
  // if the budget went while we were deciding, and only then dispatch.
  const attemptClaimed = await withJobLock(job.id, async () => {
    const latest = await getJob(job.id);
    if (!latest || latest.status !== "active") {
      if (latest) {
        syncJobSnapshot(job, latest);
      }
      return false;
    }
    if (resumeBudgetExhausted(latest, MAX_RESUME_ATTEMPTS)) {
      return false;
    }
    latest.orchestrator = {
      ...latest.orchestrator,
      resumeAttempts: (latest.orchestrator?.resumeAttempts ?? 0) + 1,
    };
    latest.updatedAt = new Date().toISOString();
    if ((await saveJob(latest)) === false) {
      return false;
    }
    syncJobSnapshot(job, latest);
    return true;
  });
  if (!attemptClaimed) {
    log.info(
      { evt: "resume-attempt-not-claimed", job: job.id, session: targetSessionKey },
      "another pass claimed the resume budget first, or the job left active; not dispatching",
    );
    return false;
  }

  try {
    await subagentRun({
      sessionKey: targetSessionKey,
      message: resumePrompt,
      ...(agentId ? { agentId } : {}),
      idempotencyKey: randomUUID(),
      inputProvenance: runtimeNoticeInputProvenance(
        "job_resume",
        undefined,
        reportOriginFor({ sessionKey: targetSessionKey }),
      ),
    });
  } catch (err: any) {
    // Give the attempt back: before the reservation a dispatch that threw cost
    // nothing, and that stays true.
    await withJobLock(job.id, async () => {
      const latest = await getJob(job.id);
      if (!latest) {
        return;
      }
      latest.orchestrator = {
        ...latest.orchestrator,
        resumeAttempts: Math.max(0, (latest.orchestrator?.resumeAttempts ?? 1) - 1),
      };
      latest.updatedAt = new Date().toISOString();
      await saveJob(latest);
      syncJobSnapshot(job, latest);
    });
    log.error(
      { evt: "resume-dispatch-failed", job: job.id, session: targetSessionKey, error: err?.message ?? String(err) },
      reason,
    );
    return false;
  }

  const recorded = await withJobLock(job.id, async () => {
    const latest = await getJob(job.id);
    if (!latest || latest.status !== "active") {
      if (latest) {
        syncJobSnapshot(job, latest);
      }
      return false;
    }
    const resumedAt = new Date().toISOString();
    latest.orchestrator = {
      ...latest.orchestrator,
      lastResumedAt: resumedAt,
      // The attempt was already counted by the reservation above.
      // The chain gate said the recorded cooldowns have expired and the
      // dispatch went out on that answer; it is not a report that the
      // provider was probed.
      waitingOnProviderUntil: undefined,
    };
    latest.updatedAt = resumedAt;
    await saveJob(latest);
    syncJobSnapshot(job, latest);
    return true;
  });
  if (!recorded) {
    log.info(
      { evt: "resume-result-discarded-terminal-job", job: job.id, status: job.status },
      "coordinator resume returned after the job completed; terminal state preserved",
    );
    return false;
  }

  log.info(
    {
      evt: "resume-dispatched",
      job: job.id,
      session: targetSessionKey,
      attempt: String(job.orchestrator?.resumeAttempts ?? 0),
      mode: existingSessionKey ? "inject" : "spawn",
    },
    reason,
  );
  return true;
}
