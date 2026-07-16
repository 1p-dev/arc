// Plugin-side orchestration stop for the gateway's low-disk safeguard.
//
// The gateway owns run admission and process cancellation. This subscriber
// closes the remaining plugin-owned seam by moving active jobs, runs, tasks,
// and worker-ledger rows through the existing job_cancel service. No worker
// message is sent because non-main turns are already blocked at the gateway.

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type {
  DiskSafeguardChangeEvent,
  DiskSafeguardStatus,
} from "openclaw/plugin-sdk/resource-monitor";
import { listJobs } from "./registry.js";
import { loadDiskSafeguardSeam } from "./disk-safeguard-seam.js";
import { createJobCancelTool } from "./tools/job-cancel.js";

const CALLER = "system:disk-safeguard";

type StopDependencies = {
  listJobs: typeof listJobs;
  cancelJob: (jobId: string, reason: string) => Promise<void>;
};

export type DiskSafeguardJobStopResult = {
  activeJobIds: string[];
  cancelledJobIds: string[];
  failures: Array<{ jobId: string; error: string }>;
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

const defaultDependencies: StopDependencies = {
  listJobs,
  cancelJob: async (jobId, reason) => {
    const tool = createJobCancelTool(CALLER);
    const result = await tool.execute(`disk-safeguard:${jobId}`, { jobId, reason });
    const payload = parseToolResult(result);
    if (payload?.status !== "ok") {
      throw new Error(
        typeof payload?.message === "string" ? payload.message : "job_cancel did not succeed",
      );
    }
  },
};

/** Stop every currently active orchestration job through the canonical API. */
export async function stopActiveJobsForDiskSafeguard(
  episodeId: string,
  dependencies: StopDependencies = defaultDependencies,
): Promise<DiskSafeguardJobStopResult> {
  const jobs = await dependencies.listJobs();
  const activeJobIds = jobs.filter((job) => job.status === "active").map((job) => job.id);
  const cancelledJobIds: string[] = [];
  const failures: Array<{ jobId: string; error: string }> = [];
  const reason = `Low-disk safeguard entered (episode ${episodeId}).`;

  // Keep mutations sequential. The cancellation service updates several
  // related job tables and the worker ledger for each job.
  for (const jobId of activeJobIds) {
    try {
      await dependencies.cancelJob(jobId, reason);
      cancelledJobIds.push(jobId);
    } catch (err) {
      failures.push({ jobId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return { activeJobIds, cancelledJobIds, failures };
}

type HandlerGlobals = Record<string, unknown> & {
  __g1_diskSafeguardOrchestrationStarted?: boolean;
  __g1_diskSafeguardStoppedEpisode?: string;
};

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

  const stopEpisode = (episodeId: string): void => {
    if (globals.__g1_diskSafeguardStoppedEpisode === episodeId) {
      return;
    }
    globals.__g1_diskSafeguardStoppedEpisode = episodeId;
    void stopActiveJobsForDiskSafeguard(episodeId)
      .then((result) => {
        api.logger.warn(
          `disk safeguard stopped orchestration jobs: episode=${episodeId} ` +
            `active=${result.activeJobIds.length} cancelled=${result.cancelledJobIds.length} ` +
            `failed=${result.failures.length}`,
        );
        for (const failure of result.failures) {
          api.logger.warn(
            `disk safeguard could not cancel job ${failure.jobId}: ${failure.error}`,
          );
        }
      })
      .catch((err: unknown) => {
        api.logger.warn(`disk safeguard orchestration stop failed: ${String(err)}`);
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
