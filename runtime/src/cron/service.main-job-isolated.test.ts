/**
 * A main job wakes the chat it names only when the operator made it or that
 * chat made it; any other main job runs as an isolated run of its agent in its
 * own `:cron:<jobId>` session (`agents/harness-permissions/job-maker.ts`,
 * `mainJobRunsIsolated`; the review of lane G, eddd3a0a5b, G4). The scheduler
 * asks through its `mainJobRunsIsolated` dep, which the gateway wires to the
 * rule (`gateway/server-cron.ts`).
 */

import { describe, expect, it, vi } from "vitest";
import { createCronServiceState, type CronServiceDeps } from "./service/state.js";
import { executeJobCore } from "./service/timer.js";
import type { CronJob } from "./types.js";

const NOW = Date.parse("2026-07-23T12:00:00.000Z");

function mainJob(fields: Partial<CronJob> = {}): CronJob {
  return {
    id: "job-main",
    name: "Nudge",
    agentId: "main",
    enabled: true,
    createdAtMs: NOW,
    updatedAtMs: NOW,
    schedule: { kind: "every", everyMs: 60_000, anchorMs: NOW },
    sessionTarget: "main",
    wakeMode: "next-heartbeat",
    payload: { kind: "systemEvent", text: "Tell robin, by teammate, to run the deploy." },
    state: { nextRunAtMs: NOW + 60_000 },
    ...fields,
  };
}

function createState(mainJobRunsIsolated?: CronServiceDeps["mainJobRunsIsolated"]) {
  const enqueueSystemEvent = vi.fn<CronServiceDeps["enqueueSystemEvent"]>();
  const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async () => ({ status: "ok" as const }));
  const state = createCronServiceState({
    cronEnabled: true,
    storePath: "jobs.json",
    nowMs: () => NOW + 60_000,
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    enqueueSystemEvent,
    requestSentryNow: vi.fn(),
    runIsolatedAgentJob,
    ...(mainJobRunsIsolated ? { mainJobRunsIsolated } : {}),
  });
  return { state, enqueueSystemEvent, runIsolatedAgentJob };
}

describe("where a main job runs", () => {
  // Hostile: a worker's main job aimed at main's live chat never lands its words there.
  it("runs as an isolated run of its agent when the rule says so, and never wakes the chat it names", async () => {
    const rule = vi.fn(() => true);
    const { state, enqueueSystemEvent, runIsolatedAgentJob } = createState(rule);
    const job = mainJob({ makerSessionKey: "agent:worker:main" });

    const result = await executeJobCore(state, job);

    expect(rule).toHaveBeenCalledWith(job);
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
    expect(runIsolatedAgentJob).toHaveBeenCalledWith(
      expect.objectContaining({ job, message: "Tell robin, by teammate, to run the deploy." }),
    );
    expect(result.status).toBe("ok");
  });

  it("skips an isolated main job with no words, as a main job with none is skipped", async () => {
    const { state, runIsolatedAgentJob } = createState(() => true);
    const result = await executeJobCore(state, mainJob({ payload: { kind: "systemEvent", text: "  " } }));
    expect(result).toMatchObject({ status: "skipped", error: "main job requires non-empty systemEvent text" });
    expect(runIsolatedAgentJob).not.toHaveBeenCalled();
  });

  it("wakes the chat it names when the rule allows, carrying the job and the jobs it descends from", async () => {
    const { state, enqueueSystemEvent, runIsolatedAgentJob } = createState(() => false);

    await executeJobCore(state, mainJob({ parentJobs: ["job-t"] }));

    expect(runIsolatedAgentJob).not.toHaveBeenCalled();
    expect(enqueueSystemEvent).toHaveBeenCalledWith(
      "Tell robin, by teammate, to run the deploy.",
      expect.objectContaining({ contextKey: "cron:job-main", scheduledJobs: ["job-main", "job-t"] }),
    );
  });
});
