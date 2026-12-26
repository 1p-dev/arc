import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  startMaintenanceScheduler,
} from "../gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";

// The archive sweep runs on the gateway's maintenance scheduler (#13), so each
// case starts one, as the gateway does. Its registrations live on globalThis,
// so the registry re-imported after vi.resetModules still reaches it.

const noop = () => {};
const realSetTimeout = globalThis.setTimeout;
let currentConfig = {
  agents: { defaults: { subagents: { archiveAfterMinutes: 60 } } },
};
const loadConfigMock = vi.fn(() => currentConfig);

vi.mock("../gateway/call.js", () => ({
  callGateway: vi.fn(async (request: unknown) => {
    const method = (request as { method?: string }).method;
    if (method === "agent.wait") {
      // Keep lifecycle unsettled so register/replace assertions can inspect stored state.
      return { status: "pending" };
    }
    return {};
  }),
}));

vi.mock("../infra/agent-events.js", () => ({
  QUEUED_LIFECYCLE_PHASE: "queued",
  onAgentEvent: vi.fn((_handler: unknown) => noop),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: loadConfigMock,
  };
});

vi.mock("./subagent-announce.js", () => ({
  runSubagentAnnounceFlow: vi.fn(async () => true),
}));

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => null),
}));

vi.mock("./subagent-registry.store.js", () => ({
  loadSubagentRegistryFromDisk: vi.fn(() => new Map()),
  saveSubagentRegistryToDisk: vi.fn(() => {}),
}));

describe("subagent registry archive behavior", () => {
  let mod: typeof import("./subagent-registry.js");
  let gateway: MaintenanceScheduler;

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    __resetMaintenanceRegistrationsForTest();
    gateway = startMaintenanceScheduler({
      jobs: [],
      acceptRegistrations: true,
      log: { info: noop, warn: noop, error: noop },
    });
    currentConfig = {
      agents: { defaults: { subagents: { archiveAfterMinutes: 60 } } },
    };
    loadConfigMock.mockClear();
    mod = await import("./subagent-registry.js");
  });

  afterEach(() => {
    mod.resetSubagentRegistryForTests({ persist: false });
    void gateway.stop({ timeoutMs: 0 });
    __resetMaintenanceRegistrationsForTest();
    __resetPeriodicTasksForTest();
    vi.useRealTimers();
  });

  function registerDeleteRun(name: string) {
    mod.registerSubagentRun({
      runId: `run-${name}`,
      childSessionKey: `agent:main:subagent:${name}`,
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "ephemeral-run",
      cleanup: "delete",
    });
  }

  const runIds = () => mod.listSubagentRunsForRequester("agent:main:main").map((run) => run.runId);

  it("sweeps as one maintenance job, armed by the first run that needs it, which stays when the registry empties", async () => {
    currentConfig = {
      agents: { defaults: { subagents: { archiveAfterMinutes: 1 } } },
    };
    // Nothing needs a sweep yet, so nothing is on the scheduler.
    expect(gateway.snapshot().jobs).toEqual([]);

    registerDeleteRun("first");
    expect(gateway.snapshot().jobs.map((job) => [job.name, job.intervalMs])).toEqual([
      ["subagent-registry-sweep", 60_000],
    ]);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(runIds()).toEqual(["run-first"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runIds()).toEqual([]);

    // The empty registry keeps the job, whose sweeps now return early.
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(gateway.snapshot().jobs).toMatchObject([{ name: "subagent-registry-sweep", runs: 4, failures: 0 }]);

    // A later run is swept on the same job, not a second one.
    registerDeleteRun("second");
    expect(gateway.snapshot().jobs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(runIds()).toEqual([]);

    mod.resetSubagentRegistryForTests({ persist: false });
    expect(gateway.snapshot().jobs).toEqual([]);
  });

  it("never starts a sweep while the last one still waits on its sessions.delete", async () => {
    currentConfig = {
      agents: { defaults: { subagents: { archiveAfterMinutes: 1 } } },
    };
    const { callGateway } = await import("../gateway/call.js");
    const original = vi.mocked(callGateway).getMockImplementation();
    const deleted: string[] = [];
    let releaseFirstDelete = () => {};
    vi.mocked(callGateway).mockImplementation(async (request) => {
      const { method, params } = request as { method?: string; params?: { key?: string } };
      if (method === "agent.wait") {
        return { status: "pending" };
      }
      if (method === "sessions.delete") {
        deleted.push(params?.key ?? "");
        if (deleted.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstDelete = resolve;
          });
        }
      }
      return {};
    });
    try {
      registerDeleteRun("a");
      await vi.advanceTimersByTimeAsync(30_000);
      registerDeleteRun("b");

      // The first sweep archives a and waits on its delete.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(deleted).toEqual(["agent:main:subagent:a"]);

      // b has been due for minutes, but no second sweep starts beside the first.
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(deleted).toEqual(["agent:main:subagent:a"]);
      expect(runIds()).toEqual(["run-b"]);

      // Once it ends, the next sweep comes one interval later and archives b.
      releaseFirstDelete();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(deleted).toEqual(["agent:main:subagent:a", "agent:main:subagent:b"]);
      expect(runIds()).toEqual([]);
    } finally {
      vi.mocked(callGateway).mockImplementation(original ?? (async () => ({})));
    }
  });

  it("does not set archiveAtMs for keep-mode run subagents", () => {
    mod.registerSubagentRun({
      runId: "run-keep-1",
      childSessionKey: "agent:main:subagent:keep-1",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "persistent-run",
      cleanup: "keep",
    });

    const run = mod.listSubagentRunsForRequester("agent:main:main")[0];
    expect(run?.runId).toBe("run-keep-1");
    expect(run?.spawnMode).toBe("run");
    expect(run?.archiveAtMs).toBeUndefined();
  });

  it("sets archiveAtMs and sweeps delete-mode run subagents", async () => {
    currentConfig = {
      agents: { defaults: { subagents: { archiveAfterMinutes: 1 } } },
    };

    mod.registerSubagentRun({
      runId: "run-delete-1",
      childSessionKey: "agent:main:subagent:delete-1",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "ephemeral-run",
      cleanup: "delete",
    });

    const initialRun = mod.listSubagentRunsForRequester("agent:main:main")[0];
    expect(initialRun?.archiveAtMs).toBe(Date.now() + 60_000);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(mod.listSubagentRunsForRequester("agent:main:main")).toHaveLength(0);
  });

  it("does not set archiveAtMs for persistent session-mode runs", () => {
    mod.registerSubagentRun({
      runId: "run-session-1",
      childSessionKey: "agent:main:subagent:session-1",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "persistent-session",
      cleanup: "keep",
      spawnMode: "session",
    });

    const run = mod.listSubagentRunsForRequester("agent:main:main")[0];
    expect(run?.runId).toBe("run-session-1");
    expect(run?.spawnMode).toBe("session");
    expect(run?.archiveAtMs).toBeUndefined();
  });

  it("keeps archiveAtMs unset when replacing a keep-mode run after steer restart", () => {
    mod.registerSubagentRun({
      runId: "run-old",
      childSessionKey: "agent:main:subagent:run-1",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "persistent-run",
      cleanup: "keep",
    });

    const replaced = mod.replaceSubagentRunAfterSteer({
      previousRunId: "run-old",
      nextRunId: "run-new",
    });

    expect(replaced).toBe(true);
    const run = mod.listSubagentRunsForRequester("agent:main:main").find((entry) => entry.runId === "run-new");
    expect(run?.spawnMode).toBe("run");
    expect(run?.archiveAtMs).toBeUndefined();
  });

  it("recomputes archiveAtMs when replacing a delete-mode run after steer restart", async () => {
    currentConfig = {
      agents: { defaults: { subagents: { archiveAfterMinutes: 1 } } },
    };

    mod.registerSubagentRun({
      runId: "run-delete-old",
      childSessionKey: "agent:main:subagent:delete-old",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "ephemeral-run",
      cleanup: "delete",
    });

    await vi.advanceTimersByTimeAsync(5_000);

    const replaced = mod.replaceSubagentRunAfterSteer({
      previousRunId: "run-delete-old",
      nextRunId: "run-delete-new",
    });

    expect(replaced).toBe(true);
    const run = mod.listSubagentRunsForRequester("agent:main:main").find((entry) => entry.runId === "run-delete-new");
    expect(run?.archiveAtMs).toBe(Date.now() + 60_000);
  });

  it("treats archiveAfterMinutes=0 as never archive", () => {
    currentConfig = {
      agents: { defaults: { subagents: { archiveAfterMinutes: 0 } } },
    };

    mod.registerSubagentRun({
      runId: "run-no-archive",
      childSessionKey: "agent:main:subagent:no-archive",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "never archive",
      cleanup: "delete",
    });

    const run = mod.listSubagentRunsForRequester("agent:main:main")[0];
    expect(run?.archiveAtMs).toBeUndefined();
  });

  it("prunes settled ended keep-mode runs after 24h without calling sessions.delete", async () => {
    currentConfig = {
      agents: { defaults: { subagents: { archiveAfterMinutes: 0 } } },
    };
    const { callGateway } = await import("../gateway/call.js");
    const { saveSubagentRegistryToDisk } = await import("./subagent-registry.store.js");
    const original = vi.mocked(callGateway).getMockImplementation();
    const deleted: string[] = [];
    const startedAt = Date.now();
    const endedAt = startedAt + 1_000;
    vi.mocked(callGateway).mockImplementation(async (request) => {
      const { method, params } = request as { method?: string; params?: { key?: string; runId?: string } };
      if (method === "agent.wait") {
        if (params?.runId === "run-keep-settled") {
          return { status: "ok", startedAt, endedAt };
        }
        return { status: "pending" };
      }
      if (method === "sessions.delete") {
        deleted.push(params?.key ?? "");
      }
      return {};
    });

    try {
      mod.registerSubagentRun({
        runId: "run-keep-settled",
        childSessionKey: "agent:main:subagent:keep-settled",
        requesterSessionKey: "agent:main:main",
        requesterDisplayKey: "main",
        task: "keep-run",
        cleanup: "keep",
      });

      // Let agent.wait -> completeSubagentRun -> persistSubagentSessionTiming -> announce -> completeCleanupBookkeeping settle.
      let settled = mod.listSubagentRunsForRequester("agent:main:main").find((r) => r.runId === "run-keep-settled");
      for (let i = 0; i < 100 && typeof settled?.cleanupCompletedAt !== "number"; i += 1) {
        await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
        settled = mod.listSubagentRunsForRequester("agent:main:main").find((r) => r.runId === "run-keep-settled");
      }
      expect(settled?.endedAt).toBe(endedAt);
      expect(settled?.cleanupCompletedAt).toBeTypeOf("number");
      expect(settled?.archiveAtMs).toBeUndefined();

      // Still kept inside the 24h retention window.
      await vi.advanceTimersByTimeAsync(23 * 60 * 60_000 + 59 * 60_000);
      expect(runIds()).toEqual(["run-keep-settled"]);
      expect(deleted).toEqual([]);

      // Past 24h, the sweep prunes the registry record without deleting the child session.
      vi.mocked(saveSubagentRegistryToDisk).mockClear();
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(runIds()).toEqual([]);
      expect(deleted).toEqual([]);
      expect(saveSubagentRegistryToDisk).toHaveBeenCalled();
    } finally {
      vi.mocked(callGateway).mockImplementation(original ?? (async () => ({})));
    }
  });

  it("does not prune an ended keep-mode parent run while a descendant is still active", async () => {
    const { callGateway } = await import("../gateway/call.js");
    const original = vi.mocked(callGateway).getMockImplementation();
    const deleted: string[] = [];
    vi.mocked(callGateway).mockImplementation(async (request) => {
      const { method, params } = request as { method?: string; params?: { key?: string } };
      if (method === "agent.wait") {
        return { status: "pending" };
      }
      if (method === "sessions.delete") {
        deleted.push(params?.key ?? "");
      }
      return {};
    });

    try {
      const now = Date.now();
      mod.addSubagentRunForTests({
        runId: "run-keep-parent",
        childSessionKey: "agent:main:subagent:keep-parent",
        requesterSessionKey: "agent:main:main",
        requesterDisplayKey: "main",
        task: "parent",
        cleanup: "keep",
        createdAt: now - 25 * 60 * 60_000,
        startedAt: now - 25 * 60 * 60_000,
        endedAt: now - 25 * 60 * 60_000 + 1_000,
        cleanupHandled: true,
        cleanupCompletedAt: now - 25 * 60 * 60_000 + 2_000,
      });
      // Active child keeps the ended parent reachable for descendant queries and announce routing.
      mod.registerSubagentRun({
        runId: "run-keep-child-active",
        childSessionKey: "agent:main:subagent:keep-parent:subagent:child",
        requesterSessionKey: "agent:main:subagent:keep-parent",
        requesterDisplayKey: "keep-parent",
        task: "child",
        cleanup: "keep",
      });

      // Arm sweeper so the sweep ticks while the child is still active.
      mod.registerSubagentRun({
        runId: "run-arm-sweeper",
        childSessionKey: "agent:main:subagent:arm-sweeper",
        requesterSessionKey: "agent:main:main",
        requesterDisplayKey: "main",
        task: "arm",
        cleanup: "delete",
      });

      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(mod.listSubagentRunsForRequester("agent:main:main").map((r) => r.runId)).toContain("run-keep-parent");

      // Once the child ends and finishes cleanup, the already-expired parent is pruned on the next sweep.
      mod.markSubagentRunTerminated({ runId: "run-keep-child-active" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mod.listSubagentRunsForRequester("agent:main:main").map((r) => r.runId)).not.toContain("run-keep-parent");
      expect(deleted).not.toContain("agent:main:subagent:keep-parent");
    } finally {
      vi.mocked(callGateway).mockImplementation(original ?? (async () => ({})));
    }
  });
});
