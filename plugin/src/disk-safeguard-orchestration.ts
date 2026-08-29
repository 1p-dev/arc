// Plugin-side orchestration stop for the gateway's low-disk safeguard.
//
// The gateway owns run admission and process cancellation. This subscriber
// closes the remaining plugin-owned seam by moving active jobs, runs, tasks,
// and worker-ledger rows through the existing job_cancel service.
//
// It used to build that call with neither `subagentRun` nor `cancellationDeliver`,
// on the reasoning that "non-main turns are already blocked at the gateway".
// The gateway blocks ADMISSION; a coordinator already mid-turn is not admitted
// again, it simply carries on -- and carries on writing to the full disk. So
// the store rows were cancelled, nothing was told to stop, and the safeguard
// logged `cancelled=N` regardless (#472, seen in execution during #461). The
// stop paths are wired in below and the result is read, so the log now says
// what actually happened rather than how many rows changed.

import type { OpenClawPluginApi } from "easy/plugin-sdk";
import type {
  DiskSafeguardChangeEvent,
  DiskSafeguardStatus,
} from "easy/plugin-sdk/resource-monitor";
import { listJobs } from "easy/plugin-sdk/easy-jobs";
import { loadDiskSafeguardSeam } from "./disk-safeguard-seam.js";
import { createJobCancelTool } from "./tools/job-cancel.js";

const CALLER = "system:disk-safeguard";

type StopDependencies = {
  listJobs: typeof listJobs;
  cancelJob: (jobId: string, reason: string) => Promise<JobStopOutcome>;
};

/**
 * What the safeguard learned about one job it tried to stop.
 *
 * `shed` is deliberately not called "confirmed": `TerminationState` reserves
 * that word for an observation the platform never makes. The best it can
 * honestly report is that the stop was DELIVERED (`requested`), or that a job
 * had no live target to signal -- both of which mean the safeguard's work on
 * that job is done. `failed` means the signal reached nothing and the
 * coordinator is still running.
 */
export type JobStopOutcome = {
  jobId: string;
  shed: boolean;
  termination?: string;
  coordinatorsStopped?: number;
  error?: string;
};

export type DiskSafeguardJobStopResult = {
  activeJobIds: string[];
  /** Jobs whose stop was delivered, or which had nothing left to signal. */
  shedJobIds: string[];
  /** Jobs still running: the store row changed and nothing was told. */
  notShed: JobStopOutcome[];
};

function parseToolResult(result: unknown): Record<string, unknown> | null {
  try {
    const content = (result as { content?: Array<{ type?: string; text?: string }> })?.content;
    const text = content?.find((entry) => entry.type === "text")?.text;
    return text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The real dependencies, including the two stop paths that make a cancellation
 * reach a coordinator at all. They are the same pair the agent tool surface
 * passes (`register-agent-tools.ts`), taken from the plugin runtime this
 * handler already holds.
 */
export function createStopDependencies(api: OpenClawPluginApi): StopDependencies {
  return {
    listJobs,
    cancelJob: async (jobId, reason) => {
      const tool = createJobCancelTool(
        CALLER,
        (params) => api.runtime.subagent.run(params),
        (params) => api.runtime.sessionInput.deliver(params),
      );
      const result = await tool.execute(`disk-safeguard:${jobId}`, { jobId, reason });
      const payload = parseToolResult(result);
      if (payload?.status !== "ok") {
        return {
          jobId,
          shed: false,
          error:
            typeof payload?.message === "string" ? payload.message : "job_cancel did not succeed",
        };
      }
      const termination = typeof payload.termination === "string" ? payload.termination : undefined;
      const coordinatorsStopped =
        typeof payload.coordinatorsStopped === "number" ? payload.coordinatorsStopped : undefined;
      return {
        jobId,
        // "failed" is the one state that means the signal reached nothing.
        // "requested" covers both a delivered stop and a job with no live
        // target, which are the two ways the safeguard's work can be done.
        shed: termination !== "failed",
        termination,
        coordinatorsStopped,
      };
    },
  };
}

/**
 * Stop every currently active orchestration job through the canonical API.
 *
 * `dependencies` is required rather than defaulted: the real ones need the
 * plugin runtime (see createStopDependencies), and a default that silently
 * omitted the stop paths is exactly how this went unnoticed (#472).
 */
export async function stopActiveJobsForDiskSafeguard(
  episodeId: string,
  dependencies: StopDependencies,
): Promise<DiskSafeguardJobStopResult> {
  const jobs = await dependencies.listJobs();
  const activeJobIds = jobs.filter((job) => job.status === "active").map((job) => job.id);
  const shedJobIds: string[] = [];
  const notShed: JobStopOutcome[] = [];
  const reason = `Low-disk safeguard entered (episode ${episodeId}).`;

  // Keep mutations sequential. The cancellation service updates several
  // related job tables and the worker ledger for each job.
  for (const jobId of activeJobIds) {
    let outcome: JobStopOutcome;
    try {
      outcome = await dependencies.cancelJob(jobId, reason);
    } catch (err) {
      outcome = {
        jobId,
        shed: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (outcome.shed) {
      shedJobIds.push(outcome.jobId);
    } else {
      notShed.push(outcome);
    }
  }

  return { activeJobIds, shedJobIds, notShed };
}

type HandlerGlobals = Record<string, unknown> & {
  __g1_diskSafeguardOrchestrationStarted?: boolean;
  /** Set ONLY once every active job was shed. See stopEpisode. */
  __g1_diskSafeguardStoppedEpisode?: string;
  /** Consecutive evaluations of one episode that could not shed everything. */
  __g1_diskSafeguardUnshedAttempts?: { episodeId: string; attempts: number };
  /** One in-flight stop at a time, so overlapping evaluations do not stack. */
  __g1_diskSafeguardStopInFlight?: boolean;
};

/** Evaluations of the same episode before the operator is told it is stuck. */
const UNSHED_ESCALATION_AFTER = 3;

function currentEpisode(status: DiskSafeguardStatus): string | null {
  return status.active && status.episodeId ? status.episodeId : null;
}

/**
 * Register the feature-detected safeguard entry subscriber. Also checks the
 * current cached state after subscribing so a plugin that starts mid-episode
 * still stops its persisted orchestration jobs.
 */
export function startDiskSafeguardOrchestrationHandler(api: OpenClawPluginApi): void {
  const globals = globalThis as HandlerGlobals;
  if (globals.__g1_diskSafeguardOrchestrationStarted) {
    return;
  }
  globals.__g1_diskSafeguardOrchestrationStarted = true;

  const dependencies = createStopDependencies(api);

  const stopEpisode = (episodeId: string): void => {
    // The latch is only taken once the work is DONE. It used to be set before
    // the call, so a total failure marked the episode handled and nothing ever
    // retried it -- the safeguard recorded its own success in advance (#472).
    if (globals.__g1_diskSafeguardStoppedEpisode === episodeId) {
      return;
    }
    if (globals.__g1_diskSafeguardStopInFlight) {
      return;
    }
    globals.__g1_diskSafeguardStopInFlight = true;
    void stopActiveJobsForDiskSafeguard(episodeId, dependencies)
      .then((result) => {
        api.logger.warn(
          `disk safeguard stop: episode=${episodeId} active=${result.activeJobIds.length} ` +
            `shed=${result.shedJobIds.length} still-running=${result.notShed.length}`,
        );
        for (const outcome of result.notShed) {
          api.logger.warn(
            `disk safeguard could not stop job ${outcome.jobId}: ` +
              `termination=${outcome.termination ?? "unknown"} ` +
              `coordinatorsStopped=${outcome.coordinatorsStopped ?? 0}` +
              (outcome.error ? ` error=${outcome.error}` : ""),
          );
        }

        if (result.notShed.length === 0) {
          globals.__g1_diskSafeguardStoppedEpisode = episodeId;
          delete globals.__g1_diskSafeguardUnshedAttempts;
          return;
        }

        // Not latched: the safeguard's own cadence will evaluate again and try
        // these jobs once more. Quiet by default -- a disk-full incident is
        // noisy enough -- but a safeguard that cannot do its job is something
        // the operator has to be told, so say it ONCE per episode.
        const tracker =
          globals.__g1_diskSafeguardUnshedAttempts?.episodeId === episodeId
            ? globals.__g1_diskSafeguardUnshedAttempts
            : { episodeId, attempts: 0 };
        tracker.attempts += 1;
        globals.__g1_diskSafeguardUnshedAttempts = tracker;
        if (tracker.attempts === UNSHED_ESCALATION_AFTER) {
          // TODO(#472): this is the diagnostic half. The operator-visible half
          // -- one typed `system-notice` entry per episode, delivered through
          // api.runtime.sessionInput.deliver with an inputSystemEntry -- needs
          // the main session key resolved plugin-side, and on a profile that
          // has never chatted it would be dropped outright (#469). Left as one
          // line here rather than grown into this change; raise with the
          // coordinator before building it.
          api.logger.warn(
            `disk safeguard STUCK: episode=${episodeId} could not stop ` +
              `${result.notShed.length} job(s) after ${tracker.attempts} attempts: ` +
              result.notShed.map((outcome) => outcome.jobId).join(", "),
          );
        }
      })
      .catch((err: unknown) => {
        api.logger.warn(`disk safeguard orchestration stop failed: ${String(err)}`);
      })
      .finally(() => {
        globals.__g1_diskSafeguardStopInFlight = false;
      });
  };

  void loadDiskSafeguardSeam()
    .then((seam) => {
      if (!seam) {
        return;
      }
      seam.onDiskSafeguardChange?.((event: DiskSafeguardChangeEvent) => {
        if (event.transition === "entered") {
          stopEpisode(event.episodeId);
        }
      });

      // Subscribe first, then inspect the cached state so an entry transition
      // cannot fall into the gap between those operations.
      const episodeId = currentEpisode(seam.getDiskSafeguardStatus());
      if (episodeId) {
        stopEpisode(episodeId);
      }
    })
    .catch((err: unknown) => {
      globals.__g1_diskSafeguardOrchestrationStarted = false;
      api.logger.warn(`disk safeguard subscription failed: ${String(err)}`);
    });
}
