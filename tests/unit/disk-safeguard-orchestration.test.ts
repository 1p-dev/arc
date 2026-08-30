import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listJobs: vi.fn(),
  cancelExecute: vi.fn(),
  getDiskSafeguardStatus: vi.fn(),
  onDiskSafeguardChange: vi.fn(),
}));

// The handler is gateway code now and binds these from the modules directly,
// so doubles aimed at the seams are inert against it.
vi.mock("../../easyclaw/src/jobs/store/jobs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/jobs/store/jobs.js")>()),
  listJobs: mocks.listJobs,
}));

vi.mock("../../easyclaw/src/agents/tools/jobs/job-cancel.js", () => ({
  createJobCancelTool: () => ({ execute: mocks.cancelExecute }),
}));

// The handler subscribes to the monitor directly now: the feature-detected
// dynamic import it used to go through only existed for a plugin running
// against an older gateway, and both halves ship from one commit.
vi.mock("../../easyclaw/src/infra/resource-monitor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/infra/resource-monitor.js")>()),
  getDiskSafeguardStatus: mocks.getDiskSafeguardStatus,
  onDiskSafeguardChange: mocks.onDiskSafeguardChange,
}));

import {
  startDiskSafeguardOrchestrationHandler,
  stopActiveJobsForDiskSafeguard,
} from "../../easyclaw/src/jobs/resource/disk-safeguard-orchestration.js";

const logger = { warn: vi.fn() };
const api = { logger } as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listJobs.mockResolvedValue([]);
  mocks.cancelExecute.mockResolvedValue({
    content: [{ type: "text", text: JSON.stringify({ status: "ok" }) }],
  });
  mocks.getDiskSafeguardStatus.mockReturnValue({ active: false, episodeId: null });
  mocks.onDiskSafeguardChange.mockReturnValue(() => {});
});

afterEach(() => {
  const globals = globalThis as Record<string, unknown>;
  delete globals.__g1_diskSafeguardOrchestrationStarted;
  delete globals.__g1_diskSafeguardStoppedEpisode;
  delete globals.__g1_diskSafeguardUnshedAttempts;
  delete globals.__g1_diskSafeguardStopInFlight;
});

describe("disk safeguard orchestration stop", () => {
  it("sheds active jobs only, and isolates a thrown failure", async () => {
    const cancelJob = vi
      .fn()
      .mockResolvedValueOnce({ jobId: "active-a", shed: true, termination: "requested" })
      .mockRejectedValueOnce(new Error("database full"));

    const result = await stopActiveJobsForDiskSafeguard("disk-1", {
      listJobs: async () => [
        { id: "active-a", status: "active" },
        { id: "completed", status: "completed" },
        { id: "active-b", status: "active" },
      ] as never,
      cancelJob,
    });

    expect(cancelJob).toHaveBeenNthCalledWith(
      1,
      "active-a",
      "Low-disk safeguard entered (episode disk-1).",
    );
    expect(cancelJob).toHaveBeenNthCalledWith(
      2,
      "active-b",
      "Low-disk safeguard entered (episode disk-1).",
    );
    expect(result.shedJobIds).toEqual(["active-a"]);
    expect(result.notShed).toEqual([
      { jobId: "active-b", shed: false, error: "database full" },
    ]);
  });

  it("does NOT count a job as shed when the stop reached nothing", async () => {
    // The whole of #472: job_cancel answered status ok -- the store rows were
    // cancelled -- while `termination: "failed"` says the signal reached no
    // coordinator, so the work is still running and still writing to the disk
    // the safeguard is trying to protect.
    const result = await stopActiveJobsForDiskSafeguard("disk-1", {
      listJobs: async () => [{ id: "job-1", status: "active" }] as never,
      cancelJob: async (jobId) => ({
        jobId,
        shed: false,
        termination: "failed",
        coordinatorsStopped: 0,
      }),
    });

    expect(result.shedJobIds).toEqual([]);
    expect(result.notShed).toEqual([
      { jobId: "job-1", shed: false, termination: "failed", coordinatorsStopped: 0 },
    ]);
  });

  it("counts a delivered stop, and a job with nothing left to stop, as shed", async () => {
    // "requested" is the best the platform honestly reports -- `confirmed` is
    // reserved for an observation it never makes -- and an empty stop list also
    // reports "requested", meaning there was no live target. Both are done.
    const result = await stopActiveJobsForDiskSafeguard("disk-1", {
      listJobs: async () => [
        { id: "delivered", status: "active" },
        { id: "nothing-to-stop", status: "active" },
      ] as never,
      cancelJob: async (jobId) => ({
        jobId,
        shed: true,
        termination: "requested",
        coordinatorsStopped: jobId === "delivered" ? 1 : 0,
      }),
    });

    expect(result.shedJobIds).toEqual(["delivered", "nothing-to-stop"]);
    expect(result.notShed).toEqual([]);
  });

  it("registers the entry handler", async () => {
    let subscriber: ((event: Record<string, unknown>) => void) | undefined;
    mocks.listJobs.mockResolvedValue([{ id: "job-1", status: "active" }]);
    mocks.getDiskSafeguardStatus.mockReturnValue({ active: false, episodeId: null });
    mocks.onDiskSafeguardChange.mockImplementation(
      (callback: (event: Record<string, unknown>) => void) => {
        subscriber = callback;
        return () => undefined;
      },
    );

    startDiskSafeguardOrchestrationHandler(api);
    await vi.waitFor(() => expect(subscriber).toBeTypeOf("function"));
    subscriber?.({ transition: "entered", episodeId: "disk-2" });

    await vi.waitFor(() => expect(mocks.cancelExecute).toHaveBeenCalledTimes(1));
    expect(mocks.cancelExecute).toHaveBeenCalledWith(
      "disk-safeguard:job-1",
      {
        jobId: "job-1",
        reason: "Low-disk safeguard entered (episode disk-2).",
      },
    );
  });

  it("subscribes ONCE however many register passes the plugin gets", async () => {
    // The plugin's register() runs several times per process, and this
    // handler subscribes synchronously now. Two subscriptions would stop two
    // jobs twice for one episode; a throw on the second pass would take the
    // boot down (deploy 63). Neither: the latch is taken before subscribing,
    // so a repeat is a no-op.
    let subscribers = 0;
    mocks.onDiskSafeguardChange.mockImplementation(
      (callback: (event: Record<string, unknown>) => void) => {
        subscribers += 1;
        subscriber = callback;
        return () => undefined;
      },
    );
    let subscriber: ((event: Record<string, unknown>) => void) | undefined;
    mocks.listJobs.mockResolvedValue([{ id: "job-1", status: "active" }]);

    startDiskSafeguardOrchestrationHandler(api);
    expect(() => startDiskSafeguardOrchestrationHandler(api)).not.toThrow();
    startDiskSafeguardOrchestrationHandler(api);
    startDiskSafeguardOrchestrationHandler(api);

    expect(subscribers).toBe(1);

    // The control: the one subscription still works, so the guard did not
    // simply drop the handler on the floor.
    subscriber?.({ transition: "entered", episodeId: "disk-passes" });
    await vi.waitFor(() => expect(mocks.cancelExecute).toHaveBeenCalledTimes(1));
  });

  it("handles a safeguard that was already active when the handler subscribed", async () => {
    mocks.listJobs.mockResolvedValue([{ id: "job-1", status: "active" }]);
    mocks.getDiskSafeguardStatus.mockReturnValue({ active: true, episodeId: "disk-boot" });
    mocks.onDiskSafeguardChange.mockReturnValue(() => undefined);

    startDiskSafeguardOrchestrationHandler(api);

    await vi.waitFor(() => expect(mocks.cancelExecute).toHaveBeenCalledTimes(1));
  });
});

describe("disk safeguard latch and escalation", () => {
  function seamEnteringEpisode(episodeId: string) {
    let subscriber: ((event: Record<string, unknown>) => void) | undefined;
    mocks.getDiskSafeguardStatus.mockReturnValue({ active: false, episodeId: null });
    mocks.onDiskSafeguardChange.mockImplementation(
      (callback: (event: Record<string, unknown>) => void) => {
        subscriber = callback;
        return () => undefined;
      },
    );
    return {
      enter: async () => {
        await vi.waitFor(() => expect(subscriber).toBeTypeOf("function"));
        // One stop runs at a time. Waiting for the previous one to release the
        // in-flight flag is what makes a second evaluation a real retry rather
        // than a call the guard silently drops.
        await vi.waitFor(() =>
          expect(
            (globalThis as Record<string, unknown>).__g1_diskSafeguardStopInFlight ?? false,
          ).toBe(false),
        );
        subscriber?.({ transition: "entered", episodeId });
      },
    };
  }

  const cancelFailed = () => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({ status: "ok", termination: "failed", coordinatorsStopped: 0 }),
      },
    ],
  });

  it("leaves the episode UNHANDLED when nothing was shed, so it is tried again", async () => {
    // The latch used to be taken before the work: a total failure recorded the
    // episode as handled and no evaluation ever retried it (#472).
    mocks.listJobs.mockResolvedValue([{ id: "job-1", status: "active" }]);
    mocks.cancelExecute.mockImplementation(async () => cancelFailed());
    const seam = seamEnteringEpisode("disk-stuck");

    startDiskSafeguardOrchestrationHandler(api);
    await seam.enter();
    await vi.waitFor(() => expect(mocks.cancelExecute).toHaveBeenCalledTimes(1));

    const globals = globalThis as Record<string, unknown>;
    expect(globals.__g1_diskSafeguardStoppedEpisode).toBeUndefined();

    // A second evaluation of the same episode must try again.
    await seam.enter();
    await vi.waitFor(() => expect(mocks.cancelExecute).toHaveBeenCalledTimes(2));
  });

  it("latches only once every job was shed, and then stops retrying", async () => {
    mocks.listJobs.mockResolvedValue([{ id: "job-1", status: "active" }]);
    const seam = seamEnteringEpisode("disk-ok");

    startDiskSafeguardOrchestrationHandler(api);
    await seam.enter();
    await vi.waitFor(() => expect(mocks.cancelExecute).toHaveBeenCalledTimes(1));

    const globals = globalThis as Record<string, unknown>;
    await vi.waitFor(() => expect(globals.__g1_diskSafeguardStoppedEpisode).toBe("disk-ok"));

    await seam.enter();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.cancelExecute).toHaveBeenCalledTimes(1);
  });

  it("says the safeguard is stuck ONCE, after three failed evaluations", async () => {
    mocks.listJobs.mockResolvedValue([{ id: "job-1", status: "active" }]);
    mocks.cancelExecute.mockImplementation(async () => cancelFailed());
    const seam = seamEnteringEpisode("disk-stuck");

    startDiskSafeguardOrchestrationHandler(api);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await seam.enter();
      await vi.waitFor(() => expect(mocks.cancelExecute).toHaveBeenCalledTimes(attempt));
    }

    const stuck = logger.warn.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes("disk safeguard STUCK"));
    // Once, not once per evaluation: a disk-full incident is noisy enough.
    expect(stuck).toHaveLength(1);
    expect(stuck[0]).toContain("job-1");
  });
});
