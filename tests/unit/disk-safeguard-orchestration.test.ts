import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listJobs: vi.fn(),
  cancelExecute: vi.fn(),
  loadSeam: vi.fn(),
}));

vi.mock("../../plugin/src/registry.js", () => ({
  listJobs: mocks.listJobs,
}));

vi.mock("../../plugin/src/tools/job-cancel.js", () => ({
  createJobCancelTool: () => ({ execute: mocks.cancelExecute }),
}));

vi.mock("../../plugin/src/disk-safeguard-seam.js", () => ({
  loadDiskSafeguardSeam: mocks.loadSeam,
}));

import {
  startDiskSafeguardOrchestrationHandler,
  stopActiveJobsForDiskSafeguard,
} from "../../plugin/src/disk-safeguard-orchestration.js";

const logger = { warn: vi.fn() };
const api = { logger } as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listJobs.mockResolvedValue([]);
  mocks.cancelExecute.mockResolvedValue({
    content: [{ type: "text", text: JSON.stringify({ status: "ok" }) }],
  });
  mocks.loadSeam.mockResolvedValue(null);
});

afterEach(() => {
  const globals = globalThis as Record<string, unknown>;
  delete globals.__g1_diskSafeguardOrchestrationStarted;
  delete globals.__g1_diskSafeguardStoppedEpisode;
});

describe("disk safeguard orchestration stop", () => {
  it("cancels active jobs only and isolates failures", async () => {
    const cancelJob = vi
      .fn()
      .mockResolvedValueOnce(undefined)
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
    expect(result.cancelledJobIds).toEqual(["active-a"]);
    expect(result.failures).toEqual([{ jobId: "active-b", error: "database full" }]);
  });

  it("registers the feature-detected entry handler", async () => {
    let subscriber: ((event: Record<string, unknown>) => void) | undefined;
    mocks.listJobs.mockResolvedValue([{ id: "job-1", status: "active" }]);
    mocks.loadSeam.mockResolvedValue({
      getDiskSafeguardStatus: () => ({ active: false, episodeId: null }),
      onDiskSafeguardChange: (callback: (event: Record<string, unknown>) => void) => {
        subscriber = callback;
        return () => undefined;
      },
    });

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

  it("handles a safeguard that was already active when the plugin subscribed", async () => {
    mocks.listJobs.mockResolvedValue([{ id: "job-1", status: "active" }]);
    mocks.loadSeam.mockResolvedValue({
      getDiskSafeguardStatus: () => ({ active: true, episodeId: "disk-boot" }),
      onDiskSafeguardChange: () => () => undefined,
    });

    startDiskSafeguardOrchestrationHandler(api);

    await vi.waitFor(() => expect(mocks.cancelExecute).toHaveBeenCalledTimes(1));
  });
});
