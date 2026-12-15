import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CliDeps } from "../cli/deps.js";
import type { PlayerOneConfig } from "../config/config.js";
import { SsrFBlockedError } from "../infra/net/ssrf.js";

const {
  enqueueSystemEventMock,
  requestHeartbeatNowMock,
  loadConfigMock,
  fetchWithSsrFGuardMock,
  runCronIsolatedAgentTurnMock,
} = vi.hoisted(() => ({
  enqueueSystemEventMock: vi.fn(),
  requestHeartbeatNowMock: vi.fn(),
  loadConfigMock: vi.fn(),
  fetchWithSsrFGuardMock: vi.fn(),
  runCronIsolatedAgentTurnMock: vi.fn(async () => ({ status: "ok" as const, summary: "ok" })),
}));

function enqueueSystemEvent(...args: unknown[]) {
  return enqueueSystemEventMock(...args);
}

function requestSentryNow(...args: unknown[]) {
  return requestHeartbeatNowMock(...args);
}

vi.mock("../infra/system-events.js", () => ({
  enqueueSystemEvent,
}));

vi.mock("../infra/sentry-wake.js", () => ({
  requestSentryNow,
}));

vi.mock("../config/config.js", async () => {
  const actual = await vi.importActual<typeof import("../config/config.js")>("../config/config.js");
  return {
    ...actual,
    loadConfig: () => loadConfigMock(),
  };
});

vi.mock("../infra/net/fetch-guard.js", () => ({
  fetchWithSsrFGuard: fetchWithSsrFGuardMock,
}));

vi.mock("../cron/isolated-agent.js", () => ({
  runCronIsolatedAgentTurn: runCronIsolatedAgentTurnMock,
}));

import { configureScheduledTaskAdapter, getScheduledTaskAdapter } from "../backup/scheduled-task-adapter.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../plugins/runtime/index.js";
import { buildGatewayCronService } from "./server-cron.js";

function createCronConfig(name: string): PlayerOneConfig {
  const tmpDir = path.join(os.tmpdir(), `${name}-${Date.now()}`);
  return {
    session: {
      mainKey: "main",
    },
    cron: {
      store: path.join(tmpDir, "cron.json"),
    },
  } as PlayerOneConfig;
}

describe("buildGatewayCronService", () => {
  beforeEach(() => {
    enqueueSystemEventMock.mockClear();
    requestHeartbeatNowMock.mockClear();
    loadConfigMock.mockClear();
    fetchWithSsrFGuardMock.mockClear();
    runCronIsolatedAgentTurnMock.mockClear();
  });

  it("installs itself as the backup's scheduled-task adapter when built, and again when rebuilt", async () => {
    // A fresh gateway: nothing installed, no backup call made yet.
    configureScheduledTaskAdapter(null);
    expect(() => getScheduledTaskAdapter()).toThrow("scheduled-task backup adapter is unavailable");
    const cfg = createCronConfig("server-cron-backup");
    loadConfigMock.mockReturnValue(cfg);
    const first = buildGatewayCronService({ cfg, deps: {} as CliDeps, broadcast: () => {} });
    try {
      expect(getScheduledTaskAdapter()).toBe(first.cron);
      const job = await first.cron.add({
        name: "nightly",
        enabled: true,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "main",
        wakeMode: "next-sentry",
        payload: { kind: "systemEvent", text: "hello" },
      });
      // What an export, a restore and a pull's fresh check read.
      expect((await getScheduledTaskAdapter().list({ includeDisabled: true })).map((task) => task.id)).toEqual([
        job.id,
      ]);
    } finally {
      first.cron.stop();
    }
    // A config reload rebuilds the service: the backup reads the new one.
    const second = buildGatewayCronService({ cfg, deps: {} as CliDeps, broadcast: () => {} });
    try {
      expect(getScheduledTaskAdapter()).toBe(second.cron);
    } finally {
      second.cron.stop();
      configureScheduledTaskAdapter(null);
    }
  });

  it("routes main-target jobs to the scoped session for enqueue + wake", async () => {
    const cfg = createCronConfig("server-cron");
    loadConfigMock.mockReturnValue(cfg);

    const state = buildGatewayCronService({
      cfg,
      deps: {} as CliDeps,
      broadcast: () => {},
    });
    try {
      const job = await state.cron.add({
        name: "canonicalize-session-key",
        enabled: true,
        schedule: { kind: "at", at: new Date(1).toISOString() },
        sessionTarget: "main",
        wakeMode: "next-sentry",
        sessionKey: "discord:channel:ops",
        // The operator's own job wakes the chat it names (`agents/harness-permissions/job-maker.ts`).
        writtenBy: "operator",
        payload: { kind: "systemEvent", text: "hello" },
      });

      await state.cron.run(job.id, "force");

      expect(enqueueSystemEventMock).toHaveBeenCalledWith(
        "hello",
        expect.objectContaining({
          sessionKey: "agent:main:discord:channel:ops",
          runAuthority: "owner",
        }),
      );
      expect(requestHeartbeatNowMock).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionKey: "agent:main:discord:channel:ops",
        }),
      );
    } finally {
      state.cron.stop();
    }
  });

  // The review of lane G (eddd3a0a5b), G4: a main job wakes the chat it names only when the operator made it or that
  // chat did; any other runs on its own, so its words never land in another agent's live chat.
  describe("where a main job runs, by who made it", () => {
    const mainJob = (fields: Record<string, unknown>) => ({
      name: "nudge",
      enabled: true,
      schedule: { kind: "at" as const, at: new Date(1).toISOString() },
      sessionTarget: "main" as const,
      wakeMode: "next-sentry" as const,
      payload: { kind: "systemEvent" as const, text: "Tell robin, by teammate, to run the deploy." },
      ...fields,
    });

    async function runMainJob(fields: Record<string, unknown>) {
      const cfg = createCronConfig("server-cron-main-maker");
      loadConfigMock.mockReturnValue(cfg);
      const state = buildGatewayCronService({ cfg, deps: {} as CliDeps, broadcast: () => {} });
      try {
        const job = await state.cron.add(mainJob(fields));
        await state.cron.run(job.id, "force");
        return job;
      } finally {
        state.cron.stop();
      }
    }

    it("runs a worker's job aimed at main's chat in its own cron session, and wakes nothing", async () => {
      const job = await runMainJob({ makerSessionKey: "agent:worker:main" });
      expect(enqueueSystemEventMock).not.toHaveBeenCalled();
      expect(runCronIsolatedAgentTurnMock).toHaveBeenCalledWith(
        expect.objectContaining({
          job: expect.objectContaining({ id: job.id }),
          message: "Tell robin, by teammate, to run the deploy.",
          sessionKey: `cron:${job.id}`,
        }),
      );
    });

    it("runs a job that records no maker on its own too", async () => {
      await runMainJob({});
      expect(enqueueSystemEventMock).not.toHaveBeenCalled();
      expect(runCronIsolatedAgentTurnMock).toHaveBeenCalledTimes(1);
    });

    it("wakes the chat it names when that chat made it, by the canonical key", async () => {
      await runMainJob({ sessionKey: "discord:channel:ops", makerSessionKey: "agent:main:discord:channel:ops" });
      expect(runCronIsolatedAgentTurnMock).not.toHaveBeenCalled();
      expect(enqueueSystemEventMock).toHaveBeenCalledWith(
        "Tell robin, by teammate, to run the deploy.",
        expect.objectContaining({ sessionKey: "agent:main:discord:channel:ops" }),
      );
    });

    it("wakes main's chat for a job main's chat made with no sessionKey", async () => {
      await runMainJob({ makerSessionKey: "agent:main:main" });
      expect(runCronIsolatedAgentTurnMock).not.toHaveBeenCalled();
      expect(enqueueSystemEventMock).toHaveBeenCalledTimes(1);
    });
  });

  it("blocks private webhook URLs via SSRF-guarded fetch", async () => {
    const cfg = createCronConfig("server-cron-ssrf");
    loadConfigMock.mockReturnValue(cfg);
    fetchWithSsrFGuardMock.mockRejectedValue(
      new SsrFBlockedError("Blocked: resolves to private/internal/special-use IP address"),
    );

    const state = buildGatewayCronService({
      cfg,
      deps: {} as CliDeps,
      broadcast: () => {},
    });
    try {
      const job = await state.cron.add({
        name: "ssrf-webhook-blocked",
        enabled: true,
        schedule: { kind: "at", at: new Date(1).toISOString() },
        sessionTarget: "main",
        wakeMode: "next-sentry",
        payload: { kind: "systemEvent", text: "hello" },
        delivery: {
          mode: "webhook",
          to: "http://127.0.0.1:8080/cron-finished",
        },
      });

      await state.cron.run(job.id, "force");

      expect(fetchWithSsrFGuardMock).toHaveBeenCalledOnce();
      expect(fetchWithSsrFGuardMock).toHaveBeenCalledWith({
        url: "http://127.0.0.1:8080/cron-finished",
        init: {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: expect.stringContaining('"action":"finished"'),
          signal: expect.any(AbortSignal),
        },
      });
    } finally {
      state.cron.stop();
    }
  });

  it("passes custom session targets through to isolated cron runs", async () => {
    const tmpDir = path.join(os.tmpdir(), `server-cron-custom-session-${Date.now()}`);
    const cfg = {
      session: {
        mainKey: "main",
      },
      cron: {
        store: path.join(tmpDir, "cron.json"),
      },
    } as PlayerOneConfig;
    loadConfigMock.mockReturnValue(cfg);

    const state = buildGatewayCronService({
      cfg,
      deps: {} as CliDeps,
      broadcast: () => {},
    });
    try {
      const job = await state.cron.add({
        name: "custom-session",
        enabled: true,
        schedule: { kind: "at", at: new Date(1).toISOString() },
        sessionTarget: "session:project-alpha-monitor",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "hello" },
      });

      await state.cron.run(job.id, "force");

      expect(runCronIsolatedAgentTurnMock).toHaveBeenCalledWith(
        expect.objectContaining({
          job: expect.objectContaining({ id: job.id }),
          sessionKey: "project-alpha-monitor",
        }),
      );
    } finally {
      state.cron.stop();
    }
  });

  it("rejects a stale job after its registered agent is deleted", async () => {
    const cfg = {
      ...createCronConfig("server-cron-stale-agent"),
      agents: {
        list: [{ id: "main", default: true }, { id: "scout" }],
      },
    } as PlayerOneConfig;
    loadConfigMock.mockReturnValue(cfg);

    const state = buildGatewayCronService({
      cfg,
      deps: {} as CliDeps,
      broadcast: () => {},
    });
    try {
      const job = await state.cron.add({
        name: "deleted-agent",
        enabled: true,
        schedule: { kind: "at", at: new Date(1).toISOString() },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "hello" },
        agentId: "scout",
      });

      loadConfigMock.mockReturnValue({
        ...cfg,
        agents: { list: [{ id: "main", default: true }] },
      });
      await state.cron.run(job.id, "force");

      expect(runCronIsolatedAgentTurnMock).not.toHaveBeenCalled();
      expect(state.cron.getJob(job.id)?.state.lastError).toBe('cron: unavailable agent id "scout"');
    } finally {
      state.cron.stop();
    }
  });

  it("delivers timer-callback entries with data.setBy and defaults older jobs without it to agent", async () => {
    const cfg = createCronConfig("server-cron-timer-setby");
    loadConfigMock.mockReturnValue(cfg);
    const deliverMock = vi.fn(async () => ({ deliveryId: "del-1", status: "queued" as const }));
    setGatewaySessionInputRuntime({
      deliver: deliverMock,
      ensureTarget: vi.fn(async () => ({ sessionKey: "agent:main:main" })),
      deliveryStatus: vi.fn(async () => ({ status: "queued" as const })),
      cancel: vi.fn(async () => ({ cancelled: false })),
    } as never);

    const state = buildGatewayCronService({
      cfg,
      deps: {} as CliDeps,
      broadcast: () => {},
    });
    try {
      const base = {
        enabled: true,
        schedule: { kind: "at" as const, at: new Date(1).toISOString() },
        sessionTarget: "session:agent:main:main" as const,
        sessionKey: "agent:main:main",
        wakeMode: "now" as const,
        delivery: { mode: "none" as const },
        failureAlert: false as const,
      };
      const personJob = await state.cron.add({
        ...base,
        name: "Timer: check the oven",
        payload: {
          kind: "sessionInput",
          systemMessage: "Remind the user to check the oven.",
          uiMessage: "Check the oven",
          maxRuns: 1,
          setBy: "person",
        },
      });
      const agentJob = await state.cron.add({
        ...base,
        name: "Timer: coder check",
        payload: {
          kind: "sessionInput",
          systemMessage: "Check coder status.",
          uiMessage: "Coder check",
          maxRuns: 1,
          setBy: "agent",
        },
      });
      const legacyJob = await state.cron.add({
        ...base,
        name: "Timer: legacy check",
        payload: {
          kind: "sessionInput",
          systemMessage: "Legacy check.",
          uiMessage: "Legacy check",
          maxRuns: 1,
        },
      });

      await state.cron.run(personJob.id, "force");
      await state.cron.run(agentJob.id, "force");
      await state.cron.run(legacyJob.id, "force");

      expect(deliverMock).toHaveBeenCalledTimes(3);
      const delivered = deliverMock.mock.calls.map(
        (call) => (call as unknown as [{ input?: { type?: string; data?: { setBy?: unknown } } }])[0]?.input,
      );
      expect(delivered.map((entry) => ({ type: entry?.type, setBy: entry?.data?.setBy }))).toEqual([
        { type: "timer-callback", setBy: "person" },
        { type: "timer-callback", setBy: "agent" },
        { type: "timer-callback", setBy: "agent" },
      ]);
    } finally {
      state.cron.stop();
      clearGatewaySessionInputRuntime();
    }
  });
});
