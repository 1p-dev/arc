import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActiveEmbeddedRunInfo } from "../agents/pi-embedded-runner/runs.js";
import {
  resetResourceMonitorForTests,
  setDiskSafeguardStatusForTests,
} from "../infra/resource-monitor.js";
import type { DiskSafeguardChangeEvent } from "../infra/resource-monitor.js";
import type { ActiveSessionRun } from "./active-session-runs.js";
import {
  DISK_SAFEGUARD_MAIN_INSTRUCTION,
  buildDiskSafeguardMainInstruction,
  createDiskSafeguardCoordinator,
  type DiskSafeguardCoordinator,
} from "./disk-safeguard.js";
import type { AppendSystemEntryParams } from "./system-entry.js";

function trackedRun(params: {
  runId: string;
  sessionKey: string;
  sessionId: string;
  agentId: string;
  origin?: "chat" | "agent";
}): ActiveSessionRun {
  return {
    ...params,
    projectId: "default",
    startedAt: 1,
    origin: params.origin ?? "chat",
  };
}

function enteredEvent(episodeId: string): DiskSafeguardChangeEvent {
  const previous = {
    active: false,
    episodeId: null,
    enteredAtMs: null,
    updatedAtMs: null,
    recoverySamples: 0,
    triggerMounts: [],
  };
  return {
    transition: "entered",
    episodeId,
    previous,
    status: {
      ...previous,
      active: true,
      episodeId,
      enteredAtMs: 10,
      updatedAtMs: 10,
      triggerMounts: [
        {
          path: "/state",
          label: "state",
          totalBytes: 100,
          freeBytes: 1,
          fraction: 0.99,
        },
      ],
    },
  };
}

describe("disk safeguard coordinator", () => {
  let coordinator: DiskSafeguardCoordinator | null = null;

  afterEach(() => {
    coordinator?.stop();
    coordinator = null;
    resetResourceMonitorForTests();
  });

  it("catches a run whose live handle appears after the entry transition", async () => {
    const subscription: { current?: (info: ActiveEmbeddedRunInfo) => void } = {};
    const abortEmbeddedRun = vi.fn();
    const steerMainRun = vi.fn();
    const appendEntry = vi.fn(async (_entry: AppendSystemEntryParams) => ({ ok: true }));
    setDiskSafeguardStatusForTests(enteredEvent("episode-race").status);

    coordinator = createDiskSafeguardCoordinator({
      getConfig: () => ({}) as never,
      getDefaultAgentId: () => "owner",
      listTrackedRuns: () => [
        trackedRun({
          runId: "owner-live-run",
          sessionKey: "agent:owner:webchat:late",
          sessionId: "owner-live",
          agentId: "owner",
        }),
      ],
      abortTrackedRun: vi.fn(),
      appendEntry: appendEntry as never,
      listEmbeddedRuns: () => [],
      abortEmbeddedRunsExceptAgent: vi.fn(),
      cancelAcpNonMainTurns: vi.fn(),
      cancelManagedProcesses: vi.fn(),
      steerMainRun,
      abortEmbeddedRun,
      subscribeEmbeddedRunStarts: (cb) => {
        subscription.current = cb;
        return () => {
          subscription.current = undefined;
        };
      },
    });

    const onStarted = subscription.current;
    expect(onStarted).toBeTypeOf("function");
    if (!onStarted) {
      throw new Error("embedded-run subscriber was not installed");
    }
    onStarted({
      sessionId: "worker-live",
      sessionKey: "agent:worker:subagent:late",
      agentId: "worker",
    });
    onStarted({
      sessionId: "owner-live",
      sessionKey: "agent:owner:webchat:late",
      agentId: "owner",
    });

    expect(abortEmbeddedRun).toHaveBeenCalledWith("worker-live");
    expect(steerMainRun).toHaveBeenCalledWith("owner-live", expect.stringContaining("1.00% free"));
    await vi.waitFor(() => expect(appendEntry).toHaveBeenCalledTimes(2));
  });

  it("steers interactive main turns, stops background work, and writes one card per session", async () => {
    const abortTrackedRun = vi.fn();
    const steerMainRun = vi.fn();
    const abortEmbeddedRunsExceptAgent = vi.fn();
    const cancelAcpNonMainTurns = vi.fn();
    const cancelManagedProcesses = vi.fn();
    const abortEmbeddedRun = vi.fn();
    const appendEntry = vi.fn(async (_entry: AppendSystemEntryParams) => ({ ok: true }));
    const runs = [
      trackedRun({
        runId: "run-main",
        sessionKey: "agent:recovery:main",
        sessionId: "session-main",
        agentId: "recovery",
      }),
      trackedRun({
        runId: "run-worker",
        sessionKey: "agent:worker:main",
        sessionId: "session-worker",
        agentId: "worker",
      }),
      trackedRun({
        runId: "run-main-two",
        sessionKey: "agent:recovery:second",
        sessionId: "session-main-two",
        agentId: "recovery",
      }),
      trackedRun({
        runId: "run-main-background",
        sessionKey: "agent:recovery:cron:job-1:run:run-1",
        sessionId: "session-main-background",
        agentId: "recovery",
        origin: "agent",
      }),
    ];

    coordinator = createDiskSafeguardCoordinator({
      getConfig: () => ({}) as never,
      getDefaultAgentId: () => "recovery",
      listTrackedRuns: () => runs,
      abortTrackedRun,
      appendEntry: appendEntry as never,
      listEmbeddedRuns: () => [
        {
          sessionId: "session-main",
          sessionKey: "agent:recovery:main",
          agentId: "recovery",
        },
        {
          sessionId: "session-main-two",
          sessionKey: "agent:recovery:second",
          agentId: "recovery",
        },
        {
          sessionId: "session-worker-two",
          sessionKey: "agent:worker:second",
          agentId: "worker",
        },
        {
          sessionId: "session-main-background",
          sessionKey: "agent:recovery:cron:job-1:run:run-1",
          agentId: "recovery",
        },
      ],
      steerMainRun,
      abortEmbeddedRun,
      abortEmbeddedRunsExceptAgent,
      cancelAcpNonMainTurns,
      cancelManagedProcesses,
    });

    coordinator.handleChange(enteredEvent("episode-coordinator-test"));

    expect(steerMainRun).toHaveBeenCalledTimes(2);
    expect(steerMainRun).toHaveBeenCalledWith(
      "session-main",
      expect.stringContaining(DISK_SAFEGUARD_MAIN_INSTRUCTION),
    );
    expect(steerMainRun).toHaveBeenCalledWith(
      "session-main-two",
      expect.stringContaining("state (/state): 1.00% free"),
    );
    expect(abortTrackedRun).toHaveBeenCalledTimes(2);
    expect(abortTrackedRun).toHaveBeenCalledWith("run-worker", "agent:worker:main");
    expect(abortTrackedRun).toHaveBeenCalledWith(
      "run-main-background",
      "agent:recovery:cron:job-1:run:run-1",
    );
    expect(abortEmbeddedRun).toHaveBeenCalledWith("session-main-background");
    expect(abortEmbeddedRunsExceptAgent).toHaveBeenCalledWith("recovery");
    expect(cancelAcpNonMainTurns).toHaveBeenCalledWith({
      cfg: {},
      defaultAgentId: "recovery",
    });
    expect(cancelManagedProcesses).toHaveBeenCalledOnce();

    await vi.waitFor(() => expect(appendEntry).toHaveBeenCalledTimes(5));
    const entries = appendEntry.mock.calls.map(([entry]) => entry);
    expect(entries.map((entry) => entry.sessionKey).sort()).toEqual(
      [
        "agent:recovery:main",
        "agent:recovery:second",
        "agent:recovery:cron:job-1:run:run-1",
        "agent:worker:main",
        "agent:worker:second",
      ].sort(),
    );
    expect(entries.every((entry) => entry.type === "disk-safeguard")).toBe(true);
    expect(entries.every((entry) => entry.modelContextLimit === 1)).toBe(true);
    expect(buildDiskSafeguardMainInstruction(enteredEvent("facts"))).toContain(
      "state (/state): 1.00% free",
    );
  });
});
