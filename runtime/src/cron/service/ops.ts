import { enqueueCommandInLane } from "../../process/command-queue.js";
import { CommandLane } from "../../process/lanes.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { resolveCronTimezone } from "../schedule.js";
import type { CronJob, CronJobCreate, CronJobPatch } from "../types.js";
import { cancelActiveRun, interruptAllActiveRuns } from "./active-runs.js";
import { normalizeCronCreateDeliveryInput } from "./initial-delivery.js";
import {
  applyJobPatch,
  assertCronScheduleCanFire,
  clearOwnerIncident,
  computeJobNextRunAtMs,
  createJob,
  findJob,
  findJobOrThrow,
  isJobDue,
  nextWakeAtMs,
  recomputeJobNextRunAtMs,
  recomputeNextRunsForMaintenance,
} from "./jobs.js";
import { locked } from "./locked.js";
import { unlinkScheduledTaskFromProjects } from "./project-membership.js";
import { hasLiveRunForJob, type CronServiceState } from "./state.js";
import { ensureLoaded, persist, warnIfDisabled } from "./store.js";
import {
  applyJobResult,
  armTimer,
  emit,
  executeJobCoreWithTimeout,
  runMissedJobs,
  startSessionReaper,
  stopSessionReaper,
  stopTimer,
  wake,
} from "./timer.js";

type CronJobsEnabledFilter = "all" | "enabled" | "disabled";
type CronJobsSortBy = "nextRunAtMs" | "updatedAtMs" | "name";
type CronSortDir = "asc" | "desc";

export type CronListPageOptions = {
  includeDisabled?: boolean;
  limit?: number;
  offset?: number;
  query?: string;
  enabled?: CronJobsEnabledFilter;
  sortBy?: CronJobsSortBy;
  sortDir?: CronSortDir;
  ids?: ReadonlySet<string>;
};

export type CronListPageResult = {
  jobs: ReturnType<typeof sortJobs>;
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  nextOffset: number | null;
  summary: {
    total: number;
    enabledCount: number;
    runningCount: number;
    nextRunAtMs: number | null;
  };
};
function mergeManualRunSnapshotAfterReload(params: {
  state: CronServiceState;
  jobId: string;
  snapshot: {
    enabled: boolean;
    updatedAtMs: number;
    state: CronJob["state"];
  } | null;
  removed: boolean;
}) {
  if (!params.state.store) {
    return;
  }
  if (params.removed) {
    params.state.store.jobs = params.state.store.jobs.filter((job) => job.id !== params.jobId);
    return;
  }
  if (!params.snapshot) {
    return;
  }
  const reloaded = params.state.store.jobs.find((job) => job.id === params.jobId);
  if (!reloaded) {
    return;
  }
  reloaded.enabled = params.snapshot.enabled;
  reloaded.updatedAtMs = params.snapshot.updatedAtMs;
  reloaded.state = params.snapshot.state;
}

async function ensureLoadedForRead(state: CronServiceState) {
  await ensureLoaded(state, { skipRecompute: true });
  if (!state.store) {
    return;
  }
  // Use the maintenance-only version so that read-only operations never
  // advance a past-due nextRunAtMs without executing the job (#16156).
  const changed = recomputeNextRunsForMaintenance(state);
  if (changed) {
    await persist(state);
  }
}

export type CronStartOptions = {
  /** Recurring jobs whose cut-off turn was already resumed in their chat at boot. */
  resumedJobIds?: ReadonlySet<string>;
};

export async function start(state: CronServiceState, opts?: CronStartOptions) {
  if (!state.deps.cronEnabled) {
    state.deps.log.info({ enabled: false }, "cron: disabled");
    return;
  }
  if (state.stopped) {
    return;
  }

  // Before the catch-up, not after: the reaper's cadence must not wait on a
  // startup replay of missed jobs, and its first pass is a minute out anyway.
  startSessionReaper(state);

  let skipCatchup = false;
  try {
    skipCatchup = state.deps.skipStartupCatchup?.() === true;
  } catch {
    /* fail open: run the catch-up */
  }

  const startupInterruptedJobIds = new Set<string>();
  let droppedOnStart: string[] = [];
  await locked(state, async () => {
    if (state.stopped) {
      return;
    }
    await ensureLoaded(state, { skipRecompute: true });
    if (state.stopped) {
      return;
    }
    droppedOnStart = dropJobsOnStart(state);
    let storeDirty = false;
    const now = state.deps.nowMs();
    const jobs = state.store?.jobs ?? [];
    for (const job of jobs) {
      // A one-time job that may already have done part of its work before Arc stopped, by a crash or an orderly stop:
      // settled as failed, not started again, and its owner is told (`applyJobResult`). A settled run never keeps the
      // mark, so the mark alone says the run was cut short; switched off or not, as a "Run now" of a stopped job is.
      if (job.schedule.kind === "at" && typeof job.state.actedAtMs === "number") {
        applyJobResult(state, job, {
          status: "error",
          error: "Arc restarted while this task was running.",
          deliveryOutcome: "not-requested",
          startedAt: job.state.runningAtMs ?? job.state.actedAtMs,
          endedAt: now,
        });
        startupInterruptedJobIds.add(job.id);
        storeDirty = true;
        continue;
      }
      if (typeof job.state.actedAtMs === "number") {
        // A recurring job's run cut short: the mark decides nothing for it, and must not outlive the run, or the job
        // would be settled above once it is changed into a one-time one.
        job.state.actedAtMs = undefined;
        storeDirty = true;
      }
      const hadStaleRunning = typeof job.state.runningAtMs === "number";
      const resumedInChat = job.schedule.kind !== "at" && opts?.resumedJobIds?.has(job.id) === true;
      if (hadStaleRunning) {
        const runningAtMs = job.state.runningAtMs;
        state.deps.log.warn({ jobId: job.id, runningAtMs }, "cron: clearing stale running marker on startup");
        job.state.runningAtMs = undefined;
        startupInterruptedJobIds.add(job.id);
        storeDirty = true;
      }
      if (resumedInChat) {
        state.deps.log.info({ jobId: job.id }, "cron: skipping startup catch-up for recurring job resumed in chat");
        job.state.resumedAtMs = now;
        startupInterruptedJobIds.add(job.id);
        storeDirty = true;
      }
      const alreadySucceededAt =
        job.schedule.kind === "at" && job.state.lastStatus === "ok" && typeof job.state.lastRunAtMs === "number";
      const shouldRecomputeStartSlot =
        alreadySucceededAt || ((resumedInChat || (hadStaleRunning && !skipCatchup)) && job.schedule.kind !== "at");
      if (shouldRecomputeStartSlot && job.enabled) {
        const nextRun = job.state.nextRunAtMs;
        if (
          (typeof nextRun !== "number" || !Number.isFinite(nextRun) || now >= nextRun) &&
          recomputeJobNextRunAtMs({ state, job, nowMs: now })
        ) {
          storeDirty = true;
        }
      }
    }
    if (storeDirty || droppedOnStart.length > 0) {
      await persist(state);
    }
  });
  if (state.stopped) {
    return;
  }
  for (const jobId of droppedOnStart) {
    unlinkScheduledTaskFromProjects(state, jobId);
    emit(state, { jobId, action: "removed" });
  }

  // Load-governor safe mode (#138 Phase 4): after a probable-OOM boot the
  // missed-jobs replay is exactly the workload rebuild we must not do. Skip
  // it entirely — past-due jobs re-evaluate on the regular timer ticks, where
  // planGovernorDeferral staggers them out as the hold releases.
  if (skipCatchup) {
    state.deps.log.warn({}, "cron: startup missed-job catch-up skipped (safe mode); jobs re-evaluate on regular ticks");
  } else {
    await runMissedJobs(state, { skipJobIds: startupInterruptedJobIds });
  }
  if (state.stopped) {
    return;
  }

  await locked(state, async () => {
    if (state.stopped) {
      return;
    }
    // Startup catch-up already persisted the latest in-memory store state, and
    // this path runs before the scheduler begins servicing regular timer ticks.
    // Avoid an extra reload/write cycle on startup.
    await ensureLoaded(state, { skipRecompute: true });
    if (state.stopped) {
      return;
    }
    // Interrupted jobs already advanced in the first locked block. Maintenance-
    // only recompute preserves safe-mode missed slots and jobs that became due
    // while runMissedJobs ran.
    const changed = recomputeNextRunsForMaintenance(state, { recomputeExpired: true });
    if (changed) {
      await persist(state);
    }
    if (state.stopped) {
      return;
    }
    armTimer(state);
    state.deps.log.info(
      {
        enabled: true,
        jobs: state.store?.jobs.length ?? 0,
        nextWakeAtMs: nextWakeAtMs(state) ?? null,
      },
      "cron: started",
    );
  });
}

/**
 * Remove the jobs `deps.dropOnStart` names, under the start's lock and before
 * the catch-up, so none of them runs once more on the way out. Returns their
 * ids. Logs ids and the reason, never a payload.
 */
function dropJobsOnStart(state: CronServiceState): string[] {
  const decide = state.deps.dropOnStart;
  if (!decide || !state.store) {
    return [];
  }
  const dropped: string[] = [];
  state.store.jobs = state.store.jobs.filter((job) => {
    let reason: string | undefined;
    try {
      reason = decide(job);
    } catch (err) {
      state.deps.log.warn(
        { jobId: job.id, error: String(err) },
        "cron: could not decide whether to drop a job on start; kept",
      );
      return true;
    }
    if (!reason) {
      return true;
    }
    state.deps.log.info({ jobId: job.id, agentId: job.agentId, reason }, "cron: removed a job on start");
    dropped.push(job.id);
    return false;
  });
  return dropped;
}

export function stop(state: CronServiceState) {
  state.stopped = true;
  stopTimer(state);
  stopSessionReaper(state);
  interruptAllActiveRuns(state, "scheduler stopped");
}

export async function status(state: CronServiceState) {
  return await locked(state, async () => {
    await ensureLoadedForRead(state);
    return {
      enabled: state.deps.cronEnabled,
      storePath: state.deps.storePath,
      jobs: state.store?.jobs.length ?? 0,
      nextWakeAtMs: state.deps.cronEnabled ? (nextWakeAtMs(state) ?? null) : null,
      /** Where a cron job with no `tz` of its own runs. */
      timezone: resolveCronTimezone(),
    };
  });
}

export async function list(state: CronServiceState, opts?: { includeDisabled?: boolean }) {
  return await locked(state, async () => {
    await ensureLoadedForRead(state);
    const includeDisabled = opts?.includeDisabled === true;
    const jobs = (state.store?.jobs ?? []).filter((j) => includeDisabled || j.enabled);
    return jobs.toSorted((a, b) => (a.state.nextRunAtMs ?? 0) - (b.state.nextRunAtMs ?? 0));
  });
}

function resolveEnabledFilter(opts?: CronListPageOptions): CronJobsEnabledFilter {
  if (opts?.enabled === "all" || opts?.enabled === "enabled" || opts?.enabled === "disabled") {
    return opts.enabled;
  }
  return opts?.includeDisabled ? "all" : "enabled";
}

function sortJobs(jobs: CronJob[], sortBy: CronJobsSortBy, sortDir: CronSortDir) {
  const dir = sortDir === "desc" ? -1 : 1;
  return jobs.toSorted((a, b) => {
    let cmp = 0;
    if (sortBy === "name") {
      const aName = typeof a.name === "string" ? a.name : "";
      const bName = typeof b.name === "string" ? b.name : "";
      cmp = aName.localeCompare(bName, undefined, { sensitivity: "base" });
    } else if (sortBy === "updatedAtMs") {
      cmp = a.updatedAtMs - b.updatedAtMs;
    } else {
      const aNext = a.state.nextRunAtMs;
      const bNext = b.state.nextRunAtMs;
      if (typeof aNext === "number" && typeof bNext === "number") {
        cmp = aNext - bNext;
      } else if (typeof aNext === "number") {
        cmp = -1;
      } else if (typeof bNext === "number") {
        cmp = 1;
      } else {
        cmp = 0;
      }
    }
    if (cmp !== 0) {
      return cmp * dir;
    }
    const aId = typeof a.id === "string" ? a.id : "";
    const bId = typeof b.id === "string" ? b.id : "";
    return aId.localeCompare(bId);
  });
}

export async function listPage(state: CronServiceState, opts?: CronListPageOptions) {
  return await locked(state, async () => {
    await ensureLoadedForRead(state);
    const query = opts?.query?.trim().toLowerCase() ?? "";
    const enabledFilter = resolveEnabledFilter(opts);
    const sortBy = opts?.sortBy ?? "nextRunAtMs";
    const sortDir = opts?.sortDir ?? "asc";
    const source = state.store?.jobs ?? [];
    const scoped = opts?.ids ? source.filter((job) => opts.ids?.has(job.id)) : source;
    const enabledJobs = scoped.filter((job) => job.enabled);
    const summary = {
      total: scoped.length,
      enabledCount: enabledJobs.length,
      runningCount: scoped.filter((job) => typeof job.state.runningAtMs === "number").length,
      nextRunAtMs: enabledJobs.reduce<number | null>((next, job) => {
        const candidate = job.state.nextRunAtMs;
        if (typeof candidate !== "number") {
          return next;
        }
        return next === null || candidate < next ? candidate : next;
      }, null),
    };
    const filtered = scoped.filter((job) => {
      if (enabledFilter === "enabled" && !job.enabled) {
        return false;
      }
      if (enabledFilter === "disabled" && job.enabled) {
        return false;
      }
      if (!query) {
        return true;
      }
      const haystack = [job.name, job.description ?? "", job.agentId ?? ""].join(" ").toLowerCase();
      return haystack.includes(query);
    });
    const sorted = sortJobs(filtered, sortBy, sortDir);
    const total = sorted.length;
    const offset = Math.max(0, Math.min(total, Math.floor(opts?.offset ?? 0)));
    const defaultLimit = total === 0 ? 50 : total;
    const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? defaultLimit)));
    const jobs = sorted.slice(offset, offset + limit);
    const nextOffset = offset + jobs.length;
    return {
      jobs,
      total,
      offset,
      limit,
      hasMore: nextOffset < total,
      nextOffset: nextOffset < total ? nextOffset : null,
      summary,
    } satisfies CronListPageResult;
  });
}

export async function add(state: CronServiceState, input: CronJobCreate) {
  return await locked(state, async () => {
    warnIfDisabled(state, "add");
    await ensureLoaded(state, { skipRecompute: true });
    const normalizedInput = normalizeCronCreateDeliveryInput(input);
    const job = createJob(state, normalizedInput);
    state.store?.jobs.push(job);

    // Maintenance-only recompute fills missing nextRunAtMs and clears stuck
    // markers without advancing another job's past-due slot before it runs.
    recomputeNextRunsForMaintenance(state);

    await persist(state);
    armTimer(state);

    state.deps.log.info(
      {
        jobId: job.id,
        jobName: job.name,
        nextRunAtMs: job.state.nextRunAtMs,
        schedulerNextWakeAtMs: nextWakeAtMs(state) ?? null,
        timerArmed: state.timer !== null,
        cronEnabled: state.deps.cronEnabled,
      },
      "cron: job added",
    );

    emit(state, {
      jobId: job.id,
      action: "added",
      nextRunAtMs: job.state.nextRunAtMs,
    });
    return job;
  });
}

/** Trusted backup restore seam. It validates the portable definition through
 * the same create path, preserves the requested stable id, discards ephemeral
 * run state, persists atomically, and rearms the live scheduler. */
export async function restorePortable(state: CronServiceState, input: CronJob, opts: { overwrite: boolean }) {
  return await locked(state, async () => {
    warnIfDisabled(state, "restore");
    await ensureLoaded(state, { skipRecompute: true });
    const id = typeof input.id === "string" ? input.id.trim() : "";
    if (!id) {
      throw new Error("cron restore requires a stable id");
    }
    const existingIndex = state.store?.jobs.findIndex((job) => job.id === id) ?? -1;
    if (existingIndex >= 0 && !opts.overwrite) {
      throw new Error("cron job already exists");
    }

    const { id: _id, createdAtMs, updatedAtMs, state: portableState, ...createFields } = structuredClone(input);
    // Who wrote its words is the gateway's to say from a live caller, never an archive's (`cron/written-by.ts`),
    // and so is the session that made it (`agents/harness-permissions/job-maker.ts`): a restored job has none.
    delete createFields.writtenBy;
    delete createFields.makerSessionKey;
    delete createFields.parentJobs;
    delete createFields.parentJobMakers;
    const normalizedInput = normalizeCronCreateDeliveryInput(createFields as CronJobCreate);
    const job = createJob(state, normalizedInput);
    job.id = id;
    if (Number.isFinite(createdAtMs)) {
      job.createdAtMs = createdAtMs;
    }
    if (Number.isFinite(updatedAtMs)) {
      job.updatedAtMs = updatedAtMs;
    }
    if (typeof portableState?.attemptCount === "number") {
      job.state.attemptCount = portableState.attemptCount;
    }
    if (!state.store) {
      throw new Error("cron store unavailable");
    }
    if (existingIndex >= 0) {
      state.store.jobs[existingIndex] = job;
    } else {
      state.store.jobs.push(job);
    }
    recomputeNextRunsForMaintenance(state);
    await persist(state);
    armTimer(state);
    emit(state, {
      jobId: job.id,
      action: existingIndex >= 0 ? "updated" : "added",
      nextRunAtMs: job.state.nextRunAtMs,
    });
    return job;
  });
}

export async function update(state: CronServiceState, id: string, patch: CronJobPatch) {
  return await locked(state, async () => {
    warnIfDisabled(state, "update");
    await ensureLoaded(state, { skipRecompute: true });
    const job = findJobOrThrow(state, id);
    const now = state.deps.nowMs();
    const wasEnabled = job.enabled;
    // Try the patch on a copy first. `applyJobPatch` mutates in place and
    // validates at the end, so every refusal used to leave the stored job
    // carrying the change it was refused: the 0.3.206 integration-4 probe was
    // refused `enabled: true` on an impossible schedule and then read
    // `enabled: true` from `cron.list` while `jobs.json` still said false, for
    // 39 seconds, until a timer tick reloaded the store (abnormality 1). A
    // refusal from here throws before the stored job has been touched at all.
    const draft = structuredClone(job);
    applyJobPatch(draft, patch, {
      defaultAgentId: state.deps.defaultAgentId,
      isAgentIdAllowed: state.deps.isAgentIdAllowed,
    });
    // `applyJobPatch` never touches `state.nextRunAtMs`, so the draft still
    // carries the run the OLD schedule was going to make, and
    // `assertCronScheduleCanFire` takes its "already scheduled, nothing to ask"
    // early return -- the pre-check was a no-op for exactly the patch it was
    // added for. The 0.3.206 integration-5 probe renamed a job and set an
    // impossible expression in one call, was refused by name, and then read the
    // refused name and the refused expression back from `cron.list`; 35 ms
    // later an unrelated `cron.update` persisted the store and wrote them to
    // `jobs.json` for good (FAIL 1). Clearing the marker makes the pre-check ask
    // the question the post-check asks, of the patched schedule.
    draft.state.nextRunAtMs = undefined;
    // Setting a schedule is refused whether or not the task is on, so that
    // `enabled: false` cannot smuggle in an expression nobody can ever turn on;
    // turning a task ON is refused when its schedule can never fire. Turning
    // one OFF is always allowed -- that is the way out of a stored bad job.
    if (patch.schedule !== undefined || (patch.enabled !== undefined && draft.enabled)) {
      assertCronScheduleCanFire(draft, now);
    }
    applyJobPatch(job, patch, {
      defaultAgentId: state.deps.defaultAgentId,
      isAgentIdAllowed: state.deps.isAgentIdAllowed,
    });
    if (job.schedule.kind === "every") {
      const anchor = job.schedule.anchorMs;
      if (typeof anchor !== "number" || !Number.isFinite(anchor)) {
        const patchSchedule = patch.schedule;
        const fallbackAnchorMs =
          patchSchedule?.kind === "every"
            ? now
            : typeof job.createdAtMs === "number" && Number.isFinite(job.createdAtMs)
              ? job.createdAtMs
              : now;
        job.schedule = {
          ...job.schedule,
          anchorMs: Math.max(0, Math.floor(fallbackAnchorMs)),
        };
      }
    }
    const scheduleChanged = patch.schedule !== undefined;
    const enabledChanged = patch.enabled !== undefined;

    job.updatedAtMs = now;
    if (scheduleChanged || enabledChanged) {
      if (job.enabled) {
        job.state.nextRunAtMs = computeJobNextRunAtMs(job, now);
        assertCronScheduleCanFire(job, now);
      } else {
        // Disabling clears the running marker, so it has to actually stop the
        // run as well -- otherwise the store says idle while the execution is
        // still going (#195).
        if (wasEnabled && cancelActiveRun(state, id, "schedule disabled")) {
          state.deps.log.info({ jobId: id }, "cron: aborted in-flight run for disabled schedule");
        }
        job.state.nextRunAtMs = undefined;
        job.state.runningAtMs = undefined;
      }
    } else if (job.enabled) {
      // Non-schedule edits should not mutate other jobs, but still repair a
      // missing/corrupt nextRunAtMs for the updated job.
      const nextRun = job.state.nextRunAtMs;
      if (typeof nextRun !== "number" || !Number.isFinite(nextRun)) {
        job.state.nextRunAtMs = computeJobNextRunAtMs(job, now);
      }
    }

    await persist(state);
    armTimer(state);
    emit(state, {
      jobId: id,
      action: "updated",
      nextRunAtMs: job.state.nextRunAtMs,
    });
    return job;
  });
}

export async function remove(state: CronServiceState, id: string) {
  return await locked(state, async () => {
    warnIfDisabled(state, "remove");
    await ensureLoaded(state, { skipRecompute: true });
    const before = state.store?.jobs.length ?? 0;
    if (!state.store) {
      return { ok: false, removed: false } as const;
    }
    state.store.jobs = state.store.jobs.filter((j) => j.id !== id);
    const removed = (state.store.jobs.length ?? 0) !== before;
    if (removed) {
      // Removing a schedule stops the run it is in the middle of, not just the
      // next one (#195). Aborted before the persist so the cancellation lands
      // as early as possible; the run's own state write is discarded anyway
      // once it finds the job gone from the store.
      if (cancelActiveRun(state, id, "schedule removed")) {
        state.deps.log.info({ jobId: id }, "cron: aborted in-flight run for removed schedule");
      }
    }
    await persist(state);
    armTimer(state);
    if (removed) {
      unlinkScheduledTaskFromProjects(state, id);
      emit(state, { jobId: id, action: "removed" });
    }
    return { ok: true, removed } as const;
  });
}

/**
 * Atomically increment a job's durable attempt counter (CronJobState.attemptCount)
 * and return the new value. Used by the `oc_cron` `attempt` self-action so a
 * recurring job can bound its own retries without LLM-counting from a transcript.
 * Runs under the same per-store-path lock as the runner's own state writes, so a
 * concurrent fire cannot clobber the increment. No timer re-arm -- the counter is
 * not schedule-relevant.
 */
export async function attempt(state: CronServiceState, id: string, opts?: { max?: number }) {
  return await locked(state, async () => {
    warnIfDisabled(state, "attempt");
    await ensureLoaded(state, { skipRecompute: true });
    const job = findJobOrThrow(state, id);
    const next = (job.state.attemptCount ?? 0) + 1;
    job.state.attemptCount = next;
    job.updatedAtMs = state.deps.nowMs();
    await persist(state);
    emit(state, { jobId: id, action: "updated", nextRunAtMs: job.state.nextRunAtMs });
    const max = opts?.max;
    const exhausted = typeof max === "number" && Number.isFinite(max) ? next >= max : undefined;
    return {
      id,
      attemptCount: next,
      ...(exhausted !== undefined ? { exhausted } : {}),
    };
  });
}

/** Reset a job's durable attempt counter to zero (e.g. to start a fresh retry budget). */
export async function resetAttempts(state: CronServiceState, id: string) {
  return await locked(state, async () => {
    warnIfDisabled(state, "reset-attempts");
    await ensureLoaded(state, { skipRecompute: true });
    const job = findJobOrThrow(state, id);
    job.state.attemptCount = 0;
    // A reset attempt budget is the same "start afresh" that re-enabling is, so
    // the next failure is reported at once rather than under an old threshold.
    clearOwnerIncident(job);
    job.updatedAtMs = state.deps.nowMs();
    await persist(state);
    emit(state, { jobId: id, action: "updated", nextRunAtMs: job.state.nextRunAtMs });
    return { id, attemptCount: 0 };
  });
}

type PreparedManualRun =
  | {
      ok: true;
      ran: false;
      reason: "already-running" | "not-due";
    }
  | {
      ok: true;
      ran: true;
      jobId: string;
      startedAt: number;
      executionJob: CronJob;
    }
  | { ok: false };

type ManualRunDisposition = Extract<PreparedManualRun, { ran: false }> | { ok: true; runnable: true };

type ManualRunPreflightResult =
  | { ok: false }
  | Extract<PreparedManualRun, { ran: false }>
  | {
      ok: true;
      runnable: true;
      job: CronJob;
      now: number;
    };

let nextManualRunId = 1;

async function inspectManualRunPreflight(
  state: CronServiceState,
  id: string,
  mode?: "due" | "force",
): Promise<ManualRunPreflightResult> {
  return await locked(state, async () => {
    warnIfDisabled(state, "run");
    await ensureLoaded(state, { skipRecompute: true });
    // Normalize job tick state (clears stale runningAtMs markers) before
    // checking if already running, so a stale marker from a crashed Phase-1
    // persist does not block manual triggers for up to STUCK_RUN_MS (#17554).
    recomputeNextRunsForMaintenance(state);
    const job = findJobOrThrow(state, id);
    if (typeof job.state.runningAtMs === "number" || hasLiveRunForJob(state, job.id)) {
      return { ok: true, ran: false, reason: "already-running" as const };
    }
    const now = state.deps.nowMs();
    const due = isJobDue(job, now, { forced: mode === "force" });
    if (!due) {
      return { ok: true, ran: false, reason: "not-due" as const };
    }
    return { ok: true, runnable: true, job, now } as const;
  });
}

async function inspectManualRunDisposition(
  state: CronServiceState,
  id: string,
  mode?: "due" | "force",
): Promise<ManualRunDisposition | { ok: false }> {
  const result = await inspectManualRunPreflight(state, id, mode);
  if (!result.ok) {
    return result;
  }
  if ("reason" in result) {
    return result;
  }
  return { ok: true, runnable: true } as const;
}

async function prepareManualRun(
  state: CronServiceState,
  id: string,
  mode?: "due" | "force",
): Promise<PreparedManualRun> {
  const preflight = await inspectManualRunPreflight(state, id, mode);
  if (!preflight.ok) {
    return preflight;
  }
  if ("reason" in preflight) {
    return {
      ok: true,
      ran: false,
      reason: preflight.reason,
    } as const;
  }
  return await locked(state, async () => {
    // Reserve this run under lock, then execute outside lock so read ops
    // (`list`, `status`) stay responsive while the run is in progress.
    const job = findJobOrThrow(state, id);
    if (typeof job.state.runningAtMs === "number" || hasLiveRunForJob(state, job.id)) {
      return { ok: true, ran: false, reason: "already-running" as const };
    }
    job.state.runningAtMs = preflight.now;
    job.state.lastError = undefined;
    // Persist the running marker before releasing lock so timer ticks that
    // force-reload from disk cannot start the same job concurrently.
    await persist(state);
    emit(state, { jobId: job.id, action: "started", runAtMs: preflight.now });
    const executionJob = JSON.parse(JSON.stringify(job)) as CronJob;
    return {
      ok: true,
      ran: true,
      jobId: job.id,
      startedAt: preflight.now,
      executionJob,
    } as const;
  });
}

async function finishPreparedManualRun(
  state: CronServiceState,
  prepared: Extract<PreparedManualRun, { ran: true }>,
  mode?: "due" | "force",
): Promise<void> {
  const executionJob = prepared.executionJob;
  const startedAt = prepared.startedAt;
  const jobId = prepared.jobId;

  let coreResult: Awaited<ReturnType<typeof executeJobCoreWithTimeout>>;
  try {
    coreResult = await executeJobCoreWithTimeout(state, executionJob);
  } catch (err) {
    coreResult = { status: "error", error: String(err) };
  }
  if (coreResult.interrupted) {
    await locked(state, async () => {
      await ensureLoaded(state, { forceReload: true, skipRecompute: true });
      const job = state.store?.jobs.find((entry) => entry.id === jobId);
      if (job) {
        job.state.runningAtMs = undefined;
      }
      recomputeNextRunsForMaintenance(state);
      await persist(state);
    });
    return;
  }
  const endedAt = state.deps.nowMs();

  await locked(state, async () => {
    await ensureLoaded(state, { skipRecompute: true });
    const job = state.store?.jobs.find((entry) => entry.id === jobId);
    if (!job) {
      return;
    }

    const shouldDelete = applyJobResult(
      state,
      job,
      {
        status: coreResult.status,
        error: coreResult.error,
        errorKind: coreResult.errorKind,
        timeoutMs: coreResult.timeoutMs,
        delivered: coreResult.delivered,
        deliveryAttempted: coreResult.deliveryAttempted,
        deliveryOutcome: coreResult.deliveryOutcome ?? "not-requested",
        deliveryError: coreResult.deliveryError,
        missingDeliveryChannel: coreResult.missingDeliveryChannel,
        readOnlyAgent: coreResult.readOnlyAgent,
        startedAt,
        endedAt,
      },
      { preserveSchedule: mode === "force" },
    );

    emit(state, {
      jobId: job.id,
      action: "finished",
      status: coreResult.status,
      error: coreResult.error,
      summary: coreResult.summary,
      delivered: coreResult.delivered,
      deliveryStatus: job.state.lastDeliveryStatus,
      deliveryError: job.state.lastDeliveryError,
      sessionId: coreResult.sessionId,
      sessionKey: coreResult.sessionKey,
      runAtMs: startedAt,
      durationMs: job.state.lastDurationMs,
      nextRunAtMs: job.state.nextRunAtMs,
      model: coreResult.model,
      provider: coreResult.provider,
      usage: coreResult.usage,
      modelNotice: coreResult.modelNotice,
    });

    if (shouldDelete && state.store) {
      state.store.jobs = state.store.jobs.filter((entry) => entry.id !== job.id);
      emit(state, { jobId: job.id, action: "removed" });
    }

    // Manual runs should not advance other due jobs without executing them.
    // Use maintenance-only recompute to repair missing values while
    // preserving existing past-due nextRunAtMs entries for future timer ticks.
    const postRunSnapshot = shouldDelete
      ? null
      : {
          enabled: job.enabled,
          updatedAtMs: job.updatedAtMs,
          state: structuredClone(job.state),
        };
    const postRunRemoved = shouldDelete;
    // Isolated Telegram send can persist target writeback directly to disk.
    // Reload before final persist so manual `cron run` keeps those changes.
    await ensureLoaded(state, { forceReload: true, skipRecompute: true });
    mergeManualRunSnapshotAfterReload({
      state,
      jobId,
      snapshot: postRunSnapshot,
      removed: postRunRemoved,
    });
    recomputeNextRunsForMaintenance(state, { recomputeExpired: true });
    await persist(state);
    armTimer(state);
  });
}

export async function run(state: CronServiceState, id: string, mode?: "due" | "force") {
  const prepared = await prepareManualRun(state, id, mode);
  if (!prepared.ok || !prepared.ran) {
    return prepared;
  }
  await finishPreparedManualRun(state, prepared, mode);
  return { ok: true, ran: true } as const;
}

export async function enqueueRun(state: CronServiceState, id: string, mode?: "due" | "force") {
  const disposition = await inspectManualRunDisposition(state, id, mode);
  if (!disposition.ok || !("runnable" in disposition && disposition.runnable)) {
    return disposition;
  }

  const runId = `manual:${id}:${state.deps.nowMs()}:${nextManualRunId++}`;
  void enqueueCommandInLane(
    CommandLane.Cron,
    async () => {
      if (state.stopped) {
        return { ok: true, ran: false, reason: "stopped" } as const;
      }
      // The schedule can be removed while this run waits for a slot. Nothing
      // queued before a cancellation may start after it (#195), and the
      // enabled/due check inside run() covers the disable case for free
      // (a disabled job is never due unless the run was explicitly forced).
      const stillScheduled = await locked(state, async () => {
        await ensureLoaded(state, { skipRecompute: true });
        return findJob(state, id) !== undefined;
      });
      if (!stillScheduled) {
        state.deps.log.info({ jobId: id, runId }, "cron: queued manual run dropped; schedule no longer exists");
        return { ok: true, ran: false, reason: "removed" } as const;
      }
      const result = await run(state, id, mode);
      if (result.ok && "ran" in result && !result.ran) {
        state.deps.log.info(
          { jobId: id, runId, reason: result.reason },
          "cron: queued manual run skipped before execution",
        );
      }
      return result;
    },
    {
      warnAfterMs: 5_000,
      onWait: (waitMs, queuedAhead) => {
        state.deps.log.warn(
          { jobId: id, runId, waitMs, queuedAhead },
          "cron: queued manual run waiting for an execution slot",
        );
      },
    },
  ).catch((err) => {
    state.deps.log.error({ jobId: id, runId, err: String(err) }, "cron: queued manual run background execution failed");
  });
  return { ok: true, enqueued: true, runId } as const;
}

export function wakeNow(
  state: CronServiceState,
  opts: { mode: "now" | "next-sentry"; text: string; origin?: MessageOrigin },
) {
  return wake(state, opts);
}
