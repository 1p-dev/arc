import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { runCliAgent } from "../agents/cli-runner.js";
import {
  arcRefusalOf,
  assertAgentMayRunOnArc,
  readOnlyCronJobCheck,
  readOnlyHarnessArcCheck,
  readOnlyHarnessArcCheckAsync,
} from "../agents/harness-permissions/index.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded-runner/run.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveCronOwnerNoticeCandidates } from "../gateway/server-cron.js";
import { cronHandlers } from "../gateway/server-methods/cron.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { refusedByArcCheck } from "./arc-refusal.js";
import { runCronIsolatedAgentTurn } from "./isolated-agent/run.js";
import { type CronOwnerNotice, formatCronOwnerNoticeText } from "./owner-notice.js";
import { CronService } from "./service.js";
import { cancelledRunMessage } from "./service/active-runs.js";
import { createCronServiceState } from "./service/state.js";
import { executeJobCore } from "./service/timer.js";
import type { CronJob } from "./types.js";

const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_HOME"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

let scratch = "";
let cfg: PlayerOneConfig = {};

const noopLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

function makeCronJob(overrides: Partial<CronJob> = {}): CronJob {
  const now = Date.now();
  return {
    id: "job-ro-1",
    agentId: "ro-coder",
    name: "Daily review",
    enabled: true,
    createdAtMs: now,
    updatedAtMs: now,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Check status" },
    state: {},
    ...overrides,
  };
}

beforeEach(async () => {
  closePlayerOneDb();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "arc-ro-run-gate-"));
  const stateDir = path.join(scratch, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  cfg = {
    acp: { enabled: true },
    agents: { list: [{ id: "main" }, { id: "ro-coder" }, { id: "rw-coder" }] },
  };
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(cfg));
  await setAgentHarness({ ...defaultAgentHarnessRow("ro-coder", "claude"), readOnly: true });
  await setAgentHarness(defaultAgentHarnessRow("rw-coder", "claude"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("shared native-Arc gate for read-only harness agents", () => {
  it("allows ordinary and folder-reach harness agents, refuses read-only harness agents with coding app and setting, and fails closed when settings are unreadable", async () => {
    expect(readOnlyHarnessArcCheck("main")).toEqual({ allowed: true });
    expect(readOnlyHarnessArcCheck("rw-coder")).toEqual({ allowed: true });
    const refused = readOnlyHarnessArcCheck("ro-coder");
    expect(refused).toMatchObject({
      allowed: false,
      code: "harness_read_only_unsupported",
      agentId: "ro-coder",
      harness: "claude",
      codingApp: "Claude Code",
    });
    if (!refused.allowed) {
      expect(refused.error).toContain("change nothing");
      expect(refused.error).toContain("Claude Code");
      expect(refused.error).toContain("What it may change");
      expect(refused.error).toContain("Its folder");
    }
    await expect(assertAgentMayRunOnArc({ sessionKey: "agent:ro-coder:main" })).rejects.toThrow(/change nothing/);
    await expect(assertAgentMayRunOnArc({ agentId: "rw-coder" })).resolves.toBeUndefined();

    getPlayerOneDb().exec("DROP TABLE agent_harness");
    expect(readOnlyHarnessArcCheck("ro-coder")).toMatchObject({
      allowed: false,
      code: "harness_settings_unreadable",
    });
    const refusal = await assertAgentMayRunOnArc({ agentId: "ro-coder" }).catch((error: unknown) => error);
    expect(String(refusal)).toContain("Could not read");
    expect(arcRefusalOf(refusal)).toMatchObject({ code: "harness_settings_unreadable", readFailed: true });
  });

  it("retries briefly on transient SQLITE_BUSY and fails closed if busy persists or on non-busy errors", async () => {
    const db = getPlayerOneDb();
    const realPrepare = db.prepare.bind(db);
    const busyError = Object.assign(new Error("database is locked"), { errcode: 5 });
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };

    // Passing SQLITE_BUSY that clears on attempt 3 reads live DB state (ordinary allowed, read-only still refused).
    let remainingBusy = 2;
    const transientSpy = vi.spyOn(db, "prepare").mockImplementation((...args) => {
      if (remainingBusy > 0) {
        remainingBusy -= 1;
        throw busyError;
      }
      return realPrepare(...args);
    });
    try {
      expect(await readOnlyHarnessArcCheckAsync("main", { sleep })).toEqual({ allowed: true });
      expect(sleeps).toEqual([25, 75]);

      sleeps.length = 0;
      remainingBusy = 2;
      expect(await readOnlyHarnessArcCheckAsync("ro-coder", { sleep })).toMatchObject({
        allowed: false,
        code: "harness_read_only_unsupported",
      });
      expect(sleeps).toEqual([25, 75]);
    } finally {
      transientSpy.mockRestore();
    }

    // Persistent SQLITE_BUSY past the bounded retries fails closed for every agent (no stale cache).
    sleeps.length = 0;
    const persistentSpy = vi.spyOn(db, "prepare").mockImplementation(() => {
      throw busyError;
    });
    try {
      expect(await readOnlyHarnessArcCheckAsync("main", { sleep })).toEqual({
        allowed: false,
        code: "harness_settings_unreadable",
        agentId: "main",
        error: "Arc's database was busy, so main's settings could not be read.",
        readFailed: true,
        busy: true,
      });
      expect(sleeps).toEqual([25, 75, 150]);
    } finally {
      persistentSpy.mockRestore();
    }

    // Non-busy DB failure fails closed immediately without retrying.
    sleeps.length = 0;
    getPlayerOneDb().exec("DROP TABLE agent_harness");
    expect(await readOnlyHarnessArcCheckAsync("main", { sleep })).toMatchObject({
      allowed: false,
      code: "harness_settings_unreadable",
    });
    expect(sleeps).toEqual([]);
  });

  it("fails closed for unavailable legacy harness rows and resolves non-main default agents from config", async () => {
    const now = new Date().toISOString();
    getPlayerOneDb()
      .prepare(
        `INSERT INTO agent_harness (agent_id, harness, machine, account, reach, read_only, model, models_json, mcp_servers_json, created_at, updated_at)
         VALUES (?, ?, NULL, 'arc', 'folder', 0, NULL, '[]', '[]', ?, ?)`,
      )
      .run("legacy-pi", "pi", now, now);
    expect(readOnlyHarnessArcCheck("legacy-pi")).toMatchObject({
      allowed: false,
      code: "harness_settings_unreadable",
    });

    const nonMainDefaultCfg: PlayerOneConfig = {
      acp: { enabled: true },
      agents: { list: [{ id: "ro-coder", default: true }, { id: "main" }] },
    };
    await expect(
      assertAgentMayRunOnArc({
        sessionKey: "voice:+15551234567",
        config: nonMainDefaultCfg,
      }),
    ).rejects.toThrow(/change nothing.*Claude Code.*Its folder/);
    await expect(
      assertAgentMayRunOnArc({
        config: nonMainDefaultCfg,
      }),
    ).rejects.toThrow(/change nothing.*Claude Code.*Its folder/);
  });

  it("refuses read-only harness agents at the top of both runEmbeddedPiAgent and runCliAgent, including non-main defaults", async () => {
    const nonMainDefaultCfg: PlayerOneConfig = {
      acp: { enabled: true },
      agents: { list: [{ id: "ro-coder", default: true }, { id: "main" }] },
    };
    await expect(
      runEmbeddedPiAgent({
        sessionId: "sid-voice",
        sessionKey: "voice:+15551234567",
        sessionFile: path.join(scratch, "sv.jsonl"),
        workspaceDir: scratch,
        config: nonMainDefaultCfg,
        prompt: "hi",
        timeoutMs: 1_000,
        runId: "run-voice",
      }),
    ).rejects.toThrow(/change nothing.*Claude Code.*Its folder/);

    await expect(
      runEmbeddedPiAgent({
        sessionId: "sid-1",
        sessionKey: "agent:ro-coder:cron:job-ro-1",
        agentId: "ro-coder",
        sessionFile: path.join(scratch, "s.jsonl"),
        workspaceDir: scratch,
        config: cfg,
        prompt: "hi",
        timeoutMs: 1_000,
        runId: "run-1",
      }),
    ).rejects.toThrow(/change nothing.*Claude Code.*Its folder/);

    await expect(
      runCliAgent({
        turn: { origin: { origin: "operator", passedOn: false } },
        sessionId: "sid-2",
        sessionKey: "agent:ro-coder:main",
        agentId: "ro-coder",
        sessionFile: path.join(scratch, "s2.jsonl"),
        workspaceDir: scratch,
        config: cfg,
        prompt: "hi",
        provider: "anthropic",
        timeoutMs: 1_000,
        runId: "run-2",
      }),
    ).rejects.toThrow(/change nothing.*Claude Code.*Its folder/);
  });

  it("says a run stopped on a busy database, and that nothing started only for a new message", async () => {
    const db = getPlayerOneDb();
    const realPrepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation((...args) => {
      if (String(args[0]).includes("agent_harness")) {
        throw Object.assign(new Error("database is locked"), { errcode: 5 });
      }
      return realPrepare(...args);
    });
    const run = (extra: Partial<Parameters<typeof runEmbeddedPiAgent>[0]>) =>
      runEmbeddedPiAgent({
        sessionId: "sid-busy",
        sessionKey: "agent:main:main",
        agentId: "main",
        sessionFile: path.join(scratch, "busy.jsonl"),
        workspaceDir: scratch,
        config: cfg,
        prompt: "hi",
        timeoutMs: 1_000,
        runId: "run-busy",
        trigger: "user",
        ...extra,
      }).then(
        () => "ran",
        (error: { code?: string; message: string }) => {
          // The scheduler reads the check's verdict from the same error, to try a refused job again.
          expect(arcRefusalOf(error)).toMatchObject({ readFailed: true, busy: true });
          return `${error.code}: ${error.message}`;
        },
      );
    const why = "Arc's database was busy, so this agent's settings could not be read.";
    try {
      expect(await run({})).toBe(`agent_settings_busy_before_start: ${why}`);
      expect(await run({ resumeFailedTurn: true })).toBe(`agent_settings_busy: ${why}`);
      expect(await run({ trigger: "cron" })).toBe(`agent_settings_busy: ${why}`);
      expect(await run({ inputSystemEntry: { type: "gateway-restart", text: "Restarted." } as never })).toBe(
        `agent_settings_busy: ${why}`,
      );
      // The words are read for a failure's reason, so an agent's name must not reach them.
      expect(await run({ agentId: "billing", sessionKey: "agent:billing:main" })).toBe(
        `agent_settings_busy_before_start: ${why}`,
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("has a job refused on a busy database tried again, also when a walk over models wraps the refusal", async () => {
    const db = getPlayerOneDb();
    const spy = vi.spyOn(db, "prepare").mockImplementation(() => {
      throw Object.assign(new Error("database is locked"), { errcode: 5 });
    });
    const refused = await assertAgentMayRunOnArc({ agentId: "billing" }).catch((error: unknown) => error);
    spy.mockRestore();
    const verdict = arcRefusalOf(new Error("All models failed (2)", { cause: refused }));
    expect(verdict && refusedByArcCheck(verdict)).toEqual({
      status: "error",
      error: "Arc's database was busy, so billing's settings could not be read.",
      errorKind: "agent-settings-unreadable",
    });
  });

  it("keeps two messages of a chat in order when the settings are busy for the first, and still refuses both", async () => {
    const db = getPlayerOneDb();
    const realPrepare = db.prepare.bind(db);
    let remainingBusy = 1;
    const spy = vi.spyOn(db, "prepare").mockImplementation((...args) => {
      if (remainingBusy > 0 && String(args[0]).includes("agent_harness")) {
        remainingBusy -= 1;
        throw Object.assign(new Error("database is locked"), { errcode: 5 });
      }
      return realPrepare(...args);
    });
    const ended: string[] = [];
    const secondQueued = vi.fn();
    const send = (name: string, onQueued?: () => void) =>
      runEmbeddedPiAgent({
        sessionId: "sid-order",
        sessionKey: "agent:ro-coder:main",
        agentId: "ro-coder",
        sessionFile: path.join(scratch, "order.jsonl"),
        workspaceDir: scratch,
        config: cfg,
        prompt: name,
        timeoutMs: 1_000,
        runId: `run-${name}`,
        ...(onQueued ? { onQueued } : {}),
      }).catch((error: unknown) => {
        ended.push(`${name}: ${String(error)}`);
      });
    try {
      await Promise.all([send("first"), send("second", secondQueued)]);
    } finally {
      spy.mockRestore();
    }
    expect(remainingBusy).toBe(0);
    expect(ended).toEqual([
      expect.stringMatching(/^first: .*change nothing/),
      expect.stringMatching(/^second: .*change nothing/),
    ]);
    expect(secondQueued).toHaveBeenCalledTimes(1);
  });
});

describe("scheduled runs for read-only harness agents", () => {
  it("refuses isolated cron and hook runs with errorKind read-only-agent and structured agent details", async () => {
    const result = await runCronIsolatedAgentTurn({
      cfg,
      deps: {} as never,
      job: makeCronJob(),
      message: "Check status",
      sessionKey: "cron:job-ro-1",
    });
    expect(result).toMatchObject({
      status: "error",
      errorKind: "read-only-agent",
      readOnlyAgent: { agentId: "ro-coder", codingApp: "Claude Code" },
    });
    expect(result.error).toContain("change nothing");
    expect(result.error).toContain("Claude Code");
    expect(result.error).toContain("Its folder");
  });

  it("notifies the owner on the first refused scheduled run with why and what to choose instead, while still allowing ACP sessionInput timers", async () => {
    const notices: CronOwnerNotice[] = [];
    const isolatedCalls: string[] = [];
    const deliveredTimers: string[] = [];
    const cron = new CronService({
      storePath: path.join(scratch, "cron", "jobs.json"),
      cronEnabled: true,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: async ({ job }) => {
        isolatedCalls.push(job.id);
        return { status: "ok", summary: "ok" };
      },
      deliverSessionInput: async ({ sessionKey }) => {
        deliveredTimers.push(sessionKey);
        return "accepted";
      },
      notifyCronJobOwner: async ({ notice }) => {
        notices.push(notice);
        return "accepted";
      },
    });
    await cron.start();
    try {
      const isolatedJob = await cron.add({
        name: "Read-only nightly check",
        agentId: "ro-coder",
        enabled: true,
        schedule: { kind: "every", everyMs: 24 * 60 * 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "Run check" },
      });
      await cron.run(isolatedJob.id, "force");

      expect(isolatedCalls).toEqual([]);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        jobId: isolatedJob.id,
        outcome: "failed",
        failureCount: 1,
        readOnlyAgent: { agentId: "ro-coder", codingApp: "Claude Code" },
      });
      const text = formatCronOwnerNoticeText(notices[0]);
      expect(text).toContain("Read-only nightly check");
      expect(text).toContain("change nothing (read-only)");
      expect(text).toContain("Claude Code");
      expect(text).toContain("What it may change");
      expect(text).toContain("Its folder");

      // Even a job with failureAlert: false still alerts the owner so a refused job is never silent.
      const quietJob = await cron.add({
        name: "Quiet read-only check",
        agentId: "ro-coder",
        enabled: true,
        failureAlert: false,
        schedule: { kind: "every", everyMs: 24 * 60 * 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "Run quiet check" },
      });
      await cron.run(quietJob.id, "force");
      expect(notices).toHaveLength(2);
      expect(notices[1]).toMatchObject({
        jobId: quietJob.id,
        outcome: "failed",
        readOnlyAgent: { agentId: "ro-coder", codingApp: "Claude Code" },
      });

      // A non-ACP sessionInput timer aimed at a read-only harness agent is refused with an owner notice.
      const nativeTimer = await cron.add({
        name: "Native timer",
        agentId: "main",
        sessionKey: "agent:ro-coder:main",
        enabled: true,
        schedule: { kind: "at", at: new Date(Date.now() + 60_000).toISOString() },
        sessionTarget: "session:agent:ro-coder:main",
        wakeMode: "now",
        payload: {
          kind: "sessionInput",
          systemMessage: "ping",
          uiMessage: "ping",
          maxRuns: 1,
        },
      });
      await cron.run(nativeTimer.id, "force");
      expect(deliveredTimers).toEqual([]);
      expect(notices).toHaveLength(3);
      expect(notices[2]).toMatchObject({
        jobId: nativeTimer.id,
        outcome: "failed",
        readOnlyAgent: { agentId: "ro-coder", codingApp: "Claude Code" },
      });

      // A timer aimed at a read-only harness agent's own ACP chat, or at an ordinary agent's chat, is still delivered.
      const acpKey = "agent:ro-coder:acp:11111111-1111-4111-8111-111111111111";
      const acpTimer = await cron.add({
        name: "ACP timer",
        agentId: "ro-coder",
        sessionKey: acpKey,
        enabled: true,
        schedule: { kind: "at", at: new Date(Date.now() + 60_000).toISOString() },
        sessionTarget: `session:${acpKey}`,
        wakeMode: "now",
        payload: {
          kind: "sessionInput",
          systemMessage: "ping",
          uiMessage: "ping",
          maxRuns: 1,
        },
      });
      await cron.run(acpTimer.id, "force");
      const mainTimer = await cron.add({
        name: "Main timer",
        agentId: "ro-coder",
        sessionKey: "agent:main:main",
        enabled: true,
        schedule: { kind: "at", at: new Date(Date.now() + 60_000).toISOString() },
        sessionTarget: "session:agent:main:main",
        wakeMode: "now",
        payload: {
          kind: "sessionInput",
          systemMessage: "ping",
          uiMessage: "ping",
          maxRuns: 1,
        },
      });
      await cron.run(mainTimer.id, "force");
      expect(deliveredTimers).toEqual([acpKey, "agent:main:main"]);

      // An isolated agentTurn for an ordinary agent created from a read-only harness ACP chat still runs.
      const ordinaryFromAcp = await cron.add({
        name: "Ordinary isolated from ACP",
        agentId: "main",
        sessionKey: acpKey,
        enabled: true,
        schedule: { kind: "every", everyMs: 24 * 60 * 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "Run ordinary check" },
      });
      await cron.run(ordinaryFromAcp.id, "force");
      expect(isolatedCalls).toEqual([ordinaryFromAcp.id]);
    } finally {
      cron.stop();
    }
  });

  it("skips read-only non-ACP chats in owner notice candidate fallback while keeping ACP and ordinary chats", () => {
    expect(
      resolveCronOwnerNoticeCandidates({
        primarySessionKey: "agent:ro-coder:main",
        makerSessionKey: "agent:main:webchat:1",
        defaultMainSessionKey: "agent:main:main",
      }),
    ).toEqual(["agent:main:webchat:1", "agent:main:main"]);

    const acpKey = "agent:ro-coder:acp:11111111-1111-4111-8111-111111111111";
    expect(
      resolveCronOwnerNoticeCandidates({
        primarySessionKey: acpKey,
        defaultMainSessionKey: "agent:main:main",
      }),
    ).toEqual([acpKey, "agent:main:main"]);
  });

  it("keeps the owner's chats for a notice that starts no turn while no agent's settings can be read", () => {
    getPlayerOneDb().exec("DROP TABLE agent_harness");
    expect(readOnlyHarnessArcCheck("main").allowed).toBe(false);
    const chats = { primarySessionKey: "agent:main:webchat:1", defaultMainSessionKey: "agent:main:main" };
    expect(resolveCronOwnerNoticeCandidates({ ...chats, startsNoTurn: true })).toEqual([
      "agent:main:webchat:1",
      "agent:main:main",
    ]);
    expect(resolveCronOwnerNoticeCandidates(chats)).toEqual([]);
  });

  it("allows reassigning an isolated task to an ordinary agent even when its sessionKey belongs to a read-only harness agent", async () => {
    const acpKey = "agent:ro-coder:acp:11111111-1111-4111-8111-111111111111";
    expect(
      readOnlyCronJobCheck({
        primaryAgentId: "main",
        sessionTarget: "isolated",
        sessionKey: acpKey,
        payloadKind: "agentTurn",
      }),
    ).toEqual({ allowed: true });

    let addAnswer: { ok: boolean; error?: { message?: string } } | undefined;
    await cronHandlers["cron.add"]({
      params: {
        name: "Ordinary from ACP",
        agentId: "main",
        sessionKey: acpKey,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "Run check" },
      },
      respond: ((ok: boolean, _payload?: unknown, error?: { message?: string }) => {
        addAnswer = { ok, error };
      }) as never,
      req: { type: "req", id: "add-from-acp", method: "cron.add" },
      client: { connect: { role: "operator", scopes: ["operator.admin"] } } as never,
      isWebchatConnect: () => false,
      context: {
        cron: {
          add: vi.fn(async (job) => ({ id: "added-acp", ...job })),
          list: vi.fn(async () => []),
        },
        logGateway: noopLogger,
      } as never,
    });
    expect(addAnswer?.ok).toBe(true);

    let reassignAnswer: { ok: boolean; error?: { message?: string } } | undefined;
    const existingReadOnlyJob = makeCronJob({
      id: "job-ro-reassign",
      agentId: "ro-coder",
      sessionTarget: "isolated",
      sessionKey: "agent:ro-coder:main",
    });
    await cronHandlers["cron.update"]({
      params: { id: existingReadOnlyJob.id, patch: { agentId: "main" } },
      respond: ((ok: boolean, _payload?: unknown, error?: { message?: string }) => {
        reassignAnswer = { ok, error };
      }) as never,
      req: { type: "req", id: "reassign-1", method: "cron.update" },
      client: { connect: { role: "operator", scopes: ["operator.admin"] } } as never,
      isWebchatConnect: () => false,
      context: {
        cron: {
          list: vi.fn(async () => [existingReadOnlyJob]),
          update: vi.fn(async () => ({ ...existingReadOnlyJob, agentId: "main" })),
        },
        logGateway: noopLogger,
      } as never,
    });
    expect(reassignAnswer?.ok).toBe(true);
  });

  it("refuses cron.add and cron.update for a read-only harness agent on Arc while accepting folder-reach harness agents", async () => {
    const callAdd = async (agentId: string) => {
      let answer: { ok: boolean; error?: { message?: string } } | undefined;
      await cronHandlers["cron.add"]({
        params: {
          name: "Scheduled check",
          agentId,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: { kind: "agentTurn", message: "Run check" },
        },
        respond: ((ok: boolean, _payload?: unknown, error?: { message?: string }) => {
          answer = { ok, error };
        }) as never,
        req: { type: "req", id: "1", method: "cron.add" },
        client: { connect: { role: "operator", scopes: ["operator.admin"] } } as never,
        isWebchatConnect: () => false,
        context: {
          cron: {
            add: vi.fn(async (job) => ({ id: "added-1", ...job })),
            list: vi.fn(async () => []),
          },
          logGateway: noopLogger,
        } as never,
      });
      return answer;
    };

    const refused = await callAdd("ro-coder");
    expect(refused?.ok).toBe(false);
    expect(refused?.error?.message).toContain("change nothing");
    expect(refused?.error?.message).toContain("Claude Code");
    expect(refused?.error?.message).toContain("Its folder");

    const allowed = await callAdd("rw-coder");
    expect(allowed?.ok).toBe(true);

    let updateAnswer: { ok: boolean; error?: { message?: string } } | undefined;
    const existingJob = makeCronJob({ id: "job-main-1", agentId: "main" });
    await cronHandlers["cron.update"]({
      params: { id: existingJob.id, patch: { agentId: "ro-coder" } },
      respond: ((ok: boolean, _payload?: unknown, error?: { message?: string }) => {
        updateAnswer = { ok, error };
      }) as never,
      req: { type: "req", id: "2", method: "cron.update" },
      client: { connect: { role: "operator", scopes: ["operator.admin"] } } as never,
      isWebchatConnect: () => false,
      context: {
        cron: {
          list: vi.fn(async () => [existingJob]),
          update: vi.fn(async () => existingJob),
        },
        logGateway: noopLogger,
      } as never,
    });
    expect(updateAnswer?.ok).toBe(false);
    expect(updateAnswer?.error?.message).toContain("change nothing");
    expect(updateAnswer?.error?.message).toContain("Claude Code");
  });

  it("aborts cleanly during a busy retry without delivering sessionInput, enqueuing main systemEvent, or recording a failed check as an error", async () => {
    const db = getPlayerOneDb();
    const realPrepare = db.prepare.bind(db);
    const busyError = Object.assign(new Error("database is locked"), { errcode: 5 });

    const runAbortedCase = async (params: { job: CronJob; stayBusy?: boolean }) => {
      const deliverSessionInput = vi.fn(async () => "accepted" as const);
      const enqueueSystemEvent = vi.fn();
      const state = createCronServiceState({
        storePath: path.join(scratch, "cron", "abort-jobs.json"),
        cronEnabled: true,
        log: noopLogger,
        enqueueSystemEvent,
        requestSentryNow: vi.fn(),
        runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const, summary: "ok" })),
        deliverSessionInput,
      });
      const controller = new AbortController();
      let calls = 0;
      const spy = vi.spyOn(db, "prepare").mockImplementation((...args) => {
        calls += 1;
        if (calls === 1 || params.stayBusy) {
          if (calls === 1) {
            queueMicrotask(() => controller.abort(cancelledRunMessage("schedule disabled")));
          }
          throw busyError;
        }
        return realPrepare(...args);
      });
      try {
        const result = await executeJobCore(state, params.job, controller.signal);
        return { result, calls, deliverSessionInput, enqueueSystemEvent };
      } finally {
        spy.mockRestore();
      }
    };

    // 1. sessionInput timer cancelled during busy retry -> nothing delivered, no extra retry read after abort.
    const timerCase = await runAbortedCase({
      job: makeCronJob({
        id: "abort-timer-1",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionTarget: "session:agent:main:main",
        payload: { kind: "sessionInput", systemMessage: "ping", uiMessage: "ping", maxRuns: 1 },
      }),
    });
    expect(timerCase.result.status).toBe("skipped");
    expect(timerCase.deliverSessionInput).not.toHaveBeenCalled();
    expect(timerCase.calls).toBe(1);

    // 2. main-chat systemEvent job cancelled during busy retry -> nothing enqueued.
    const mainCase = await runAbortedCase({
      job: makeCronJob({
        id: "abort-main-1",
        agentId: "main",
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "wake main" },
      }),
    });
    expect(mainCase.result.status).toBe("skipped");
    expect(mainCase.enqueueSystemEvent).not.toHaveBeenCalled();
    expect(mainCase.calls).toBe(1);

    // 3. cancelled run whose check fails (db stays busy / !allowed) -> recorded as skipped (cancelled), not error.
    const failedCheckCase = await runAbortedCase({
      job: makeCronJob({
        id: "abort-failed-check-1",
        agentId: "ro-coder",
        sessionTarget: "isolated",
        payload: { kind: "agentTurn", message: "Check" },
      }),
      stayBusy: true,
    });
    expect(failedCheckCase.result.status).toBe("skipped");
    expect(failedCheckCase.result.errorKind).toBeUndefined();
    expect(failedCheckCase.calls).toBe(1);
  });
});
