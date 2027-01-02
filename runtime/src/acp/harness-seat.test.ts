import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHarnessBlock } from "../agents/agent-harness/creation.js";
import { openHarnessAgentChat } from "../agents/agent-harness/open-chat.js";
import { defaultAgentHarnessRow, getAgentHarness, setAgentHarness } from "../agents/agent-harness/store.js";
import { planHarnessUpdate } from "../agents/agent-harness/update.js";
import { ANTIGRAVITY_HARNESS, CODEX_HARNESS, type HarnessDefinition } from "../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { harnessComputerDeps } from "../gateway/harness-computer-deps.js";
import { maybeMarkHarnessDoneAtRunEnd } from "../gateway/harness-done-reap.js";
import {
  nodeProcessStreamCountForNode,
  nodeProcessStreamQueueLength,
  notifyNodeProcessStreamNodeDisconnected,
  notifyNodeProcessStreamSlotFreed,
  notifyNodeProcessStreamSlotIdle,
  previewNodeProcessStreamWait,
  recordNodeProcessStreamObservedLimit,
  registerNodeProcessStream,
  resetNodeProcessStreamsForTests,
} from "../infra/node-process-streams.js";
import { setLockServiceDepsForTests } from "../locks/service-state.js";
import { claimLock, listActiveLocksForResource, lockStatus, releaseLock } from "../locks/service.js";
import { readLockRow } from "../locks/store.js";
import { readLockClaim } from "../locks/validate.js";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
} from "../mcp-server/harness-session/credential.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { isGatewayDrainingError, markGatewayDraining, resetAllLanes } from "../process/command-queue.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../seat-keys/harness-session-registry.js";
import { AcpSessionManager } from "./control-plane/manager.core.js";
import { DEFAULT_DEPS } from "./control-plane/manager.types.js";
import { resolveDoneProcessIdleMs } from "./control-plane/manager.utils.js";
import { ArcHarnessRuntime } from "./harness-client/runtime.js";
import { LocalProcessTransport } from "./harness-client/transport-local.js";
import type { AcpChannel, AcpLaunch, AcpTransport } from "./harness-client/transport.js";
import {
  acquireHarnessSeatForProcess,
  claimHarnessSeatForStart,
  currentHarnessSeatGeneration,
  HARNESS_SEAT_RENEW_INTERVAL_MS,
  reconcileStaleHarnessSeatsOnBoot,
  releaseHarnessSeat,
  resetHarnessSeatRegistryForTests,
  resolveAgentHarnessSeat,
  setHarnessSessionStreamWaiting,
  sweepTrackedHarnessSeats,
} from "./harness-seat.js";
import { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } from "./runtime/registry.js";
import { resolveSessionStorePathForAcp } from "./runtime/session-meta.js";
import type { AcpRuntimeEvent, AcpRuntimeHandle } from "./runtime/types.js";

vi.mock("../agents/harnesses/sign-in.js", () => ({
  harnessSignIn: () => undefined,
}));

const FAKE_AGENT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "harness-client",
  "test-fixtures",
  "fake-acp-agent.mjs",
);
const ENDPOINT_KEY = "seat_test_endpoint_key"; // secret-scan-ok: test fixture
const AGENT_ID = "agy-seat-test";
const RESOURCE = "machine:pc-agy-test";
const SESSION_1 = `agent:${AGENT_ID}:acp:11111111-1111-4111-8111-111111111111`;
const SESSION_2 = `agent:${AGENT_ID}:acp:22222222-2222-4222-8222-222222222222`;

let dir: string;
let prevStateDir: string | undefined;
let runtime: ArcHarnessRuntime | undefined;
let deliveredNotices: unknown[] = [];

function fakeCodexDefinition(logPath: string): HarnessDefinition {
  return {
    ...CODEX_HARNESS,
    acp: {
      ...CODEX_HARNESS.acp,
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_AGENT)} --log ${JSON.stringify(logPath)}`,
    },
    mcp: { ...CODEX_HARNESS.mcp, arcMcp: "over-acp" },
  };
}

function fakeAntigravityDefinition(logPath: string, modelsQueuePath: string): HarnessDefinition {
  return {
    ...ANTIGRAVITY_HARNESS,
    install: { binary: "", binaryPaths: [] },
    acp: {
      ...ANTIGRAVITY_HARNESS.acp,
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_AGENT)} --log ${JSON.stringify(logPath)} --models-queue ${JSON.stringify(modelsQueuePath)}`,
    },
    mcp: { ...ANTIGRAVITY_HARNESS.mcp, arcMcp: "over-acp" },
  };
}

function seedEndpoint(sessionKey: string): void {
  holdHarnessSessionKey({
    keyId: `k-${sessionKey}`,
    sessionKey,
    harness: "codex",
    access: {
      token: ENDPOINT_KEY, // secret-scan-ok: test fixture
      endpoints: { anthropic: "http://127.0.0.1:9/proxy/anthropic", openai: "http://127.0.0.1:9/proxy/openai/v1" },
    },
  });
  ensureHarnessSessionCredential({ sessionKey, agent: "codex" });
}

async function runTurn(rt: ArcHarnessRuntime, handle: AcpRuntimeHandle, text = "hello"): Promise<AcpRuntimeEvent[]> {
  const events: AcpRuntimeEvent[] = [];
  for await (const event of rt.runTurn({ handle, text, mode: "prompt", requestId: `req-${text}` })) {
    events.push(event);
  }
  return events;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-harness-seat-"));
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = dir;
  closePlayerOneDb();
  resetHarnessSeatRegistryForTests();
  resetHarnessSessionKeysForTests();
  resetNodeProcessStreamsForTests();
  deliveredNotices = [];
  setLockServiceDepsForTests({
    deliver: async (params) => {
      deliveredNotices.push(params);
      return { deliveryId: `d-${deliveredNotices.length}`, status: "queued" };
    },
  });
});

afterEach(async () => {
  unregisterAcpRuntimeBackend("arc");
  await runtime?.stop();
  runtime = undefined;
  resetHarnessSessionCredentialsForTests();
  resetHarnessSessionKeysForTests();
  resetHarnessSeatRegistryForTests();
  setLockServiceDepsForTests(null);
  closePlayerOneDb();
  if (prevStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("harness machine seat config and validation (T-1213)", () => {
  it("persists seat config on agent_harness and defaults to null", async () => {
    await setAgentHarness(defaultAgentHarnessRow(AGENT_ID, "codex"));
    expect(getAgentHarness(AGENT_ID)?.seat).toBeNull();

    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 8, onFull: "queue", waitMinutes: 45 },
    });
    expect(getAgentHarness(AGENT_ID)?.seat).toEqual({
      resource: RESOURCE,
      seats: 8,
      onFull: "queue",
      waitMinutes: 45,
    });
  });

  it("validates harness.seat in creation and update, defaulting onFull to queue", () => {
    const created = parseHarnessBlock(
      { name: "codex", seat: { resource: "  Machine:PC-AGY-Test  ", seats: 2 } },
      { creator: { kind: "operator" }, mcpServers: {} },
    );
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.row.seat).toEqual({ resource: RESOURCE, seats: 2, onFull: "queue" });
    }

    const base = { ...defaultAgentHarnessRow(AGENT_ID, "codex"), seat: null };
    const updated = planHarnessUpdate(
      base,
      { seat: { resource: RESOURCE, seats: 1, onFull: "refuse" } },
      { editor: { kind: "operator" }, mcpServers: {} },
    );
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.row.seat).toEqual({ resource: RESOURCE, seats: 1, onFull: "refuse" });
      expect(updated.changed).toContain("seat");
    }

    const badSeats = planHarnessUpdate(
      base,
      { seat: { resource: RESOURCE, seats: 0 } },
      { editor: { kind: "operator" }, mcpServers: {} },
    );
    expect(badSeats.ok).toBe(false);

    const cleared = planHarnessUpdate(
      { ...base, seat: { resource: RESOURCE, seats: 4, onFull: "queue" } },
      { seat: null },
      { editor: { kind: "operator" }, mcpServers: {} },
    );
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.row.seat).toBeNull();
    }
  });

  it("resolves doneProcessIdleSeconds with default 30 s and 0 disabling", () => {
    expect(resolveDoneProcessIdleMs({})).toBe(30_000);
    expect(resolveDoneProcessIdleMs({ acp: { runtime: {} } })).toBe(30_000);
    expect(resolveDoneProcessIdleMs({ acp: { runtime: { doneProcessIdleSeconds: 45 } } })).toBe(45_000);
    expect(resolveDoneProcessIdleMs({ acp: { runtime: { doneProcessIdleSeconds: 0 } } })).toBe(0);
  });
});

describe("harness machine seat claiming, queueing, refusing, death, and boot reconcile", () => {
  it("refuses a second start with a clear full error when onFull is refuse", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 1, onFull: "refuse" },
    });

    const first = await claimHarnessSeatForStart({ sessionKey: SESSION_1 });
    expect(first).toMatchObject({ status: "held", resource: RESOURCE, seats: 1 });
    if (first.status === "held") {
      expect(first.generation).toBeGreaterThan(0);
    }

    const board = await lockStatus(RESOURCE);
    expect(board).toHaveLength(1);
    expect(board[0]).toMatchObject({
      resource: RESOURCE,
      kind: "shared",
      seats: 1,
      state: "held",
      sessionKey: SESSION_1,
      agentId: AGENT_ID,
    });

    const second = await claimHarnessSeatForStart({ sessionKey: SESSION_2 });
    expect(second.status).toBe("busy");
    if (second.status === "busy") {
      expect(second.error).toContain("Machine seat full");
      expect(second.error).toContain(RESOURCE);
      expect(second.error).toContain("1/1");
      expect(second.error).toContain(SESSION_1);
    }

    await releaseHarnessSeat({ sessionKey: SESSION_1, why: "test" });
    const afterRelease = await claimHarnessSeatForStart({ sessionKey: SESSION_2 });
    expect(afterRelease).toMatchObject({ status: "held", resource: RESOURCE, seats: 1 });
  });

  it("queues a second session by default, suppresses lock prose, and grants as soon as the first ends", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });

    const first = await claimHarnessSeatForStart({ sessionKey: SESSION_1 });
    expect(first.status).toBe("held");

    const queuedStart = await claimHarnessSeatForStart({ sessionKey: SESSION_2 });
    expect(queuedStart.status).toBe("queued");
    if (queuedStart.status === "queued") {
      expect(queuedStart.wait.message).toBe(`waiting for a seat on ${RESOURCE}; 0 ahead`);
      expect(queuedStart.wait.position).toBe(1);
      expect(queuedStart.wait.ahead).toBe(0);
    }

    const waitingMessages: string[] = [];
    let granted = false;
    const waiter = acquireHarnessSeatForProcess({
      sessionKey: SESSION_2,
      onWaiting: (wait) => {
        waitingMessages.push(wait.message);
      },
      onGranted: () => {
        granted = true;
      },
    });

    await vi.waitFor(() => {
      expect(waitingMessages).toEqual([`waiting for a seat on ${RESOURCE}; 0 ahead`]);
    });
    expect(granted).toBe(false);

    // Releasing the first seat immediately promotes the second session in FIFO order without delivering lock prose.
    await releaseHarnessSeat({ sessionKey: SESSION_1, why: "done" });
    await expect(waiter).resolves.toMatchObject({ acquired: true, resource: RESOURCE });
    expect(granted).toBe(true);
    expect(deliveredNotices).toEqual([]);

    const board = await lockStatus(RESOURCE);
    expect(board).toHaveLength(1);
    expect(board[0]).toMatchObject({ sessionKey: SESSION_2, state: "held" });
  });

  it("aborts a queued wait and leaves the lock queue cleanly when cancelled", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });
    await claimHarnessSeatForStart({ sessionKey: SESSION_1 });

    const ac = new AbortController();
    const waiter = acquireHarnessSeatForProcess({
      sessionKey: SESSION_2,
      signal: ac.signal,
    });
    await vi.waitFor(async () => {
      const board = await lockStatus(RESOURCE);
      expect(board.some((row) => row.sessionKey === SESSION_2 && row.state === "waiting")).toBe(true);
    });
    ac.abort();
    await expect(waiter).rejects.toThrow("ACP operation aborted.");
    const board = await lockStatus(RESOURCE);
    expect(board.some((row) => row.sessionKey === SESSION_2)).toBe(false);
  });

  it("releases the seat immediately when the underlying adapter process dies unexpectedly", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });
    const logPath = path.join(dir, "acp-death.jsonl");
    const workdir = path.join(dir, "work");
    fs.mkdirSync(workdir, { recursive: true });
    seedEndpoint(SESSION_1);
    seedEndpoint(SESSION_2);

    const local = new LocalProcessTransport();
    const channels: AcpChannel[] = [];
    const spyTransport: AcpTransport = {
      async open(launch: AcpLaunch) {
        const ch = await local.open(launch);
        channels.push(ch);
        return ch;
      },
    };
    const releaseReasons: string[] = [];
    runtime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      transport: spyTransport,
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 0,
      doneProcessIdleMs: 0,
      // Keep periodic sweep disabled during this test so only `lost` can release the seat.
      ownProcessIdleSweepMs: 60 * 60_000,
      seat: {
        release: async (sessionKey, why, expectedGeneration) => {
          releaseReasons.push(why);
          await releaseHarnessSeat({ sessionKey, why, expectedGeneration });
        },
      },
    });

    const h1 = await runtime.ensureSession({ sessionKey: SESSION_1, agent: "codex", mode: "persistent", cwd: workdir });
    await runTurn(runtime, h1, "first");
    expect((await lockStatus(RESOURCE)).map((r) => [r.sessionKey, r.state])).toEqual([[SESSION_1, "held"]]);

    // Queue a second session waiting on the 1-seat resource, then kill the first session's process directly.
    const waiter = acquireHarnessSeatForProcess({ sessionKey: SESSION_2 });
    await vi.waitFor(async () => {
      const board = await lockStatus(RESOURCE);
      expect(board.some((r) => r.sessionKey === SESSION_2 && r.state === "waiting")).toBe(true);
    });

    await channels[0]?.stop();
    await expect(
      Promise.race([
        waiter,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("timed out waiting for process-lost release")), 2_000),
        ),
      ]),
    ).resolves.toMatchObject({ acquired: true, resource: RESOURCE });
    expect(releaseReasons).toContain("process-lost");
    expect((await lockStatus(RESOURCE)).map((r) => [r.sessionKey, r.state])).toEqual([[SESSION_2, "held"]]);
  });

  it("reconciles stale harness seat claims on boot without touching unrelated locks", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 2, onFull: "queue" },
    });
    await claimHarnessSeatForStart({ sessionKey: SESSION_1 });
    await claimLock(
      { sessionKey: SESSION_1, agentId: AGENT_ID },
      {
        resource: "test-runner",
        kind: "exclusive",
        reason: "running targeted tests",
        ttlMs: 60 * 60_000,
        waitMs: 60 * 60_000,
        wakeMode: "wake",
      },
      { queue: false },
    );

    resetHarnessSeatRegistryForTests();
    const released = await reconcileStaleHarnessSeatsOnBoot();
    expect(released).toBe(1);
    expect(await lockStatus(RESOURCE)).toEqual([]);
    expect((await lockStatus("test-runner")).map((r) => r.sessionKey)).toEqual([SESSION_1]);
    await releaseLock(SESSION_1, "test-runner");
  });

  it("surfaces seatWait in AcpSessionManager.initializeSession when full and onFull is queue", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });
    const logPath = path.join(dir, "acp-mgr.jsonl");
    const workdir = path.join(dir, "work-mgr");
    fs.mkdirSync(workdir, { recursive: true });

    runtime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 0,
      doneProcessIdleMs: 0,
    });
    registerAcpRuntimeBackend({ id: "arc", runtime });
    const cfg: PlayerOneConfig = {
      acp: { enabled: true, backend: "arc", dispatch: { enabled: true } },
    };

    const persisted = new Map<string, Record<string, unknown>>();
    const manager = new AcpSessionManager({
      ...DEFAULT_DEPS,
      readSessionEntry: ({ cfg: readCfg, sessionKey }) => {
        const entry = persisted.get(sessionKey);
        return entry
          ? ({ cfg: readCfg, storePath: "", sessionKey, storeSessionKey: sessionKey, entry, acp: entry.acp } as never)
          : null;
      },
      upsertSessionMeta: async ({ sessionKey, mutate, sessionTarget }) => {
        const current = persisted.get(sessionKey) as { acp?: unknown; sessionTarget?: unknown } | undefined;
        const nextAcp = mutate(current?.acp as never, current as never);
        if (nextAcp === undefined) {
          return current as never;
        }
        const preservedTarget = sessionTarget ?? current?.sessionTarget;
        const row = {
          sessionId: `sid-${sessionKey}`,
          updatedAt: Date.now(),
          acp: nextAcp,
          ...(preservedTarget ? { sessionTarget: preservedTarget } : {}),
        };
        persisted.set(sessionKey, row);
        return row as never;
      },
      listAcpSessions: async () => [],
      requireRuntimeBackend: () => ({ id: "arc", runtime: runtime! }),
      harnessEndpoint: {
        routingAccount: async () => "routes",
        wasRouted: async () => true,
        servedModels: async () => ({ main: "gpt-5.4", served: [] }),
        stopOf: async () => undefined,
        ensureKey: async () => true,
        endKey: async () => {},
      },
      harnessSessionStart: async ({ cwd }) => ({
        cwd: cwd ?? workdir,
        additionalDirectories: [],
        readOnly: false,
      }),
    });

    const first = await manager.initializeSession({
      cfg,
      sessionKey: SESSION_1,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
    });
    expect(first.seatWait).toBeUndefined();

    const second = await manager.initializeSession({
      cfg,
      sessionKey: SESSION_2,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
    });
    expect(second.seatWait).toMatchObject({
      resource: RESOURCE,
      seats: 1,
      held: 1,
      position: 1,
      ahead: 0,
      message: `waiting for a seat on ${RESOURCE}; 0 ahead`,
    });

    await manager.closeSession({ cfg, sessionKey: SESSION_1, reason: "done" });
    await manager.closeSession({ cfg, sessionKey: SESSION_2, reason: "done" });
    expect(await lockStatus(RESOURCE)).toEqual([]);
  });
});

describe("done-session fast own-process reaper (T-1213 Part 2)", () => {
  it("marks a harness session done-idle only when no open wait, run_notice, or pending work exists", async () => {
    const marked: string[] = [];
    const baseDeps = {
      now: () => 1_700_000_000_000,
      hasSeat: () => true,
      readOpenWaits: () => [],
      liveness: () => ({ alive: true as const }),
      activeRunNotices: () => 0,
      pendingWork: async () => [] as const,
      markDoneIdle: (key: string) => {
        marked.push(key);
        return true;
      },
    };

    const withoutSeat = await maybeMarkHarnessDoneAtRunEnd(
      { sessionKey: SESSION_1, row: { sessionId: "s1" } },
      { ...baseDeps, hasSeat: () => false },
    );
    expect(withoutSeat).toEqual({ marked: false, keptReason: "no-seat" });
    expect(marked).toEqual([]);

    const doneRes = await maybeMarkHarnessDoneAtRunEnd({ sessionKey: SESSION_1, row: { sessionId: "s1" } }, baseDeps);
    expect(doneRes).toEqual({ marked: true });
    expect(marked).toEqual([SESSION_1]);

    const withJournalWait = await maybeMarkHarnessDoneAtRunEnd(
      { sessionKey: SESSION_1, row: { sessionId: "s1" } },
      {
        ...baseDeps,
        readOpenWaits: () => [
          {
            entryId: 1,
            at: 1_700_000_000_000 - 10_000,
            taskId: "T-1213",
            project: null,
            status: "waiting",
            note: "waiting on runner",
            headline: null,
            waitsOn: { kind: "time", ref: new Date(1_700_000_600_000).toISOString() },
          },
        ],
      },
    );
    expect(withJournalWait).toEqual({ marked: false, keptReason: "journal-wait:time" });

    const withRunNotice = await maybeMarkHarnessDoneAtRunEnd(
      { sessionKey: SESSION_1, row: { sessionId: "s1" } },
      { ...baseDeps, activeRunNotices: () => 1 },
    );
    expect(withRunNotice).toEqual({ marked: false, keptReason: "run-notice" });

    const withQueuedInput = await maybeMarkHarnessDoneAtRunEnd(
      { sessionKey: SESSION_1, row: { sessionId: "s1" } },
      { ...baseDeps, pendingWork: async () => ["queued input"] },
    );
    expect(withQueuedInput).toEqual({ marked: false, keptReason: "pending:queued input" });
  });

  it("reaps a done own-process harness after doneProcessIdleMs, frees its seat, and keeps it resumable", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });
    const logPath = path.join(dir, "acp-done.jsonl");
    const workdir = path.join(dir, "work-done");
    fs.mkdirSync(workdir, { recursive: true });
    seedEndpoint(SESSION_1);

    let nowMs = 1_700_000_000_000;
    runtime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 20 * 60_000,
      doneProcessIdleMs: 30_000,
      ownProcessIdleSweepMs: 60_000,
      now: () => nowMs,
    });

    const handle = await runtime.ensureSession({
      sessionKey: SESSION_1,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
    });
    await runTurn(runtime, handle, "finish task");
    expect((await runtime.getStatus({ handle })).details?.status).toBe("alive");
    expect((await lockStatus(RESOURCE)).map((r) => r.sessionKey)).toEqual([SESSION_1]);

    // Mark done-idle; before 30 s, process stays alive.
    expect(runtime.markSessionDoneIdle({ handle })).toBe(true);
    nowMs += 20_000;
    expect(await runtime.sweepIdleOwnProcesses()).toBe(0);
    expect((await runtime.getStatus({ handle })).details?.status).toBe("alive");

    // Past 30 s, process ends and machine seat is freed.
    nowMs += 15_000;
    expect(await runtime.sweepIdleOwnProcesses()).toBe(1);
    expect((await runtime.getStatus({ handle })).details?.status).toBe("idle");
    expect(await lockStatus(RESOURCE)).toEqual([]);

    // Follow-up turn resumes cleanly and re-claims the machine seat.
    const second = await runTurn(runtime, handle, "follow up");
    expect(second.some((event) => event.type === "done")).toBe(true);
    expect((await runtime.getStatus({ handle })).details?.status).toBe("alive");
    expect((await lockStatus(RESOURCE)).map((r) => r.sessionKey)).toEqual([SESSION_1]);
  });

  it("leaves an own-process harness without a configured seat on the regular idle reaper (no fast done-end)", async () => {
    await setAgentHarness(defaultAgentHarnessRow(AGENT_ID, "codex"));
    const logPath = path.join(dir, "acp-done-no-seat.jsonl");
    const workdir = path.join(dir, "work-done-no-seat");
    fs.mkdirSync(workdir, { recursive: true });
    seedEndpoint(SESSION_1);

    let nowMs = 1_700_000_000_000;
    const activeRuntime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 20 * 60_000,
      doneProcessIdleMs: 30_000,
      ownProcessIdleSweepMs: 60 * 60_000,
      now: () => nowMs,
    });
    runtime = activeRuntime;
    const handle = await activeRuntime.ensureSession({
      sessionKey: SESSION_1,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
    });
    await runTurn(activeRuntime, handle, "background work");

    const reapCheck = await maybeMarkHarnessDoneAtRunEnd(
      { sessionKey: SESSION_1, row: { sessionId: "s1" } },
      {
        now: () => nowMs,
        hasSeat: (sk) => resolveAgentHarnessSeat(sk) !== null,
        readOpenWaits: () => [],
        liveness: () => ({ alive: true as const }),
        activeRunNotices: () => 0,
        pendingWork: async () => [],
        markDoneIdle: () => activeRuntime.markSessionDoneIdle({ handle }),
      },
    );
    expect(reapCheck).toEqual({ marked: false, keptReason: "no-seat" });
    expect(activeRuntime.markSessionDoneIdle({ handle })).toBe(false);

    // Past 30 s (60 s), the unseated process stays alive until regular processIdleMinutes (20 min).
    nowMs += 60_000;
    expect(await activeRuntime.sweepIdleOwnProcesses()).toBe(0);
    expect((await activeRuntime.getStatus({ handle })).details?.status).toBe("alive");
  });

  it("disables done-session fast reaping when doneProcessIdleMs is 0", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });
    const logPath = path.join(dir, "acp-done-disabled.jsonl");
    const workdir = path.join(dir, "work-done-disabled");
    fs.mkdirSync(workdir, { recursive: true });
    seedEndpoint(SESSION_1);

    let nowMs = 1_700_000_000_000;
    runtime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 20 * 60_000,
      doneProcessIdleMs: 0,
      ownProcessIdleSweepMs: 60_000,
      now: () => nowMs,
    });
    const handle = await runtime.ensureSession({
      sessionKey: SESSION_1,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
    });
    await runTurn(runtime, handle, "done");
    expect(runtime.markSessionDoneIdle({ handle })).toBe(false);
    nowMs += 60_000;
    expect(await runtime.sweepIdleOwnProcesses()).toBe(0);
    expect((await runtime.getStatus({ handle })).details?.status).toBe("alive");
  });

  it("keeps a seat acquired for a resuming (in-use) session during periodic sweeps (F1)", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });
    const logPath = path.join(dir, "acp-f1-sweep.jsonl");
    const workdir = path.join(dir, "work-f1-sweep");
    fs.mkdirSync(workdir, { recursive: true });
    seedEndpoint(SESSION_1);

    let nowMs = 1_700_000_000_000;
    runtime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 20 * 60_000,
      doneProcessIdleMs: 30_000,
      ownProcessIdleSweepMs: 60_000,
      now: () => nowMs,
    });
    const handle = await runtime.ensureSession({
      sessionKey: SESSION_1,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
    });
    await runTurn(runtime, handle, "one");
    expect(runtime.markSessionDoneIdle({ handle })).toBe(true);
    nowMs += 31_000;
    expect(await runtime.sweepIdleOwnProcesses()).toBe(1);
    expect(await lockStatus(RESOURCE)).toEqual([]);

    // Next turn acquires seat and marks session in use before reopening its adapter process.
    await acquireHarnessSeatForProcess({ sessionKey: SESSION_1, now: () => nowMs });
    const releaseHold = runtime.holdForTurn({ handle });
    const waiterAc = new AbortController();
    const waiter = acquireHarnessSeatForProcess({ sessionKey: SESSION_2, signal: waiterAc.signal, now: () => nowMs });
    await vi.waitFor(async () => {
      const board = await lockStatus(RESOURCE);
      expect(board.some((row) => row.sessionKey === SESSION_2 && row.state === "waiting")).toBe(true);
    });

    await runtime.sweepIdleOwnProcesses();
    const board = (await lockStatus(RESOURCE)).map((r) => [r.sessionKey, r.state]);
    releaseHold();
    waiterAc.abort();
    await expect(waiter).rejects.toThrow(/aborted/i);

    expect(board).toEqual([
      [SESSION_1, "held"],
      [SESSION_2, "waiting"],
    ]);
  });

  it("aborts a queued seat re-acquire inside runtime.runTurn when the turn signal aborts (F1)", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });
    const logPath = path.join(dir, "acp-f1-abort.jsonl");
    const workdir = path.join(dir, "work-f1-abort");
    fs.mkdirSync(workdir, { recursive: true });
    seedEndpoint(SESSION_2);

    // Hold the only seat with SESSION_1 so SESSION_2's open queues in acquireSeat.
    await claimHarnessSeatForStart({ sessionKey: SESSION_1 });

    const activeRuntime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 0,
      doneProcessIdleMs: 0,
    });
    runtime = activeRuntime;
    const handle = await activeRuntime.ensureSession({
      sessionKey: SESSION_2,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
    });
    const ac = new AbortController();
    const turnPromise = (async () => {
      for await (const _ev of activeRuntime.runTurn({
        handle,
        text: "blocked on seat",
        mode: "prompt",
        requestId: "req-abort-seat",
        signal: ac.signal,
      })) {
        // consume
      }
    })();
    await vi.waitFor(async () => {
      const board = await lockStatus(RESOURCE);
      expect(board.some((row) => row.sessionKey === SESSION_2 && row.state === "waiting")).toBe(true);
    });
    ac.abort();
    await expect(turnPromise).rejects.toThrow(/aborted/i);
    await vi.waitFor(async () => {
      expect((await lockStatus(RESOURCE)).map((r) => [r.sessionKey, r.state])).toEqual([[SESSION_1, "held"]]);
    });
  });

  it("fences late releases from a slow process stop so a newer turn keeps its seat (F2)", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });
    const logPath = path.join(dir, "acp-f2-fence.jsonl");
    const workdir = path.join(dir, "work-f2-fence");
    fs.mkdirSync(workdir, { recursive: true });
    seedEndpoint(SESSION_1);

    const local = new LocalProcessTransport();
    let openGate: (() => void) | undefined;
    const gated = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let first = true;
    const transport: AcpTransport = {
      async open(launch: AcpLaunch) {
        const ch = await local.open(launch);
        if (!first) {
          return ch;
        }
        first = false;
        const stop = ch.stop.bind(ch);
        return Object.assign(Object.create(Object.getPrototypeOf(ch)), ch, {
          stop: async () => {
            await gated;
            await stop();
          },
        }) as AcpChannel;
      },
    };
    runtime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      transport,
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 0,
      doneProcessIdleMs: 0,
      ownProcessIdleSweepMs: 60 * 60_000,
    });
    const handle = await runtime.ensureSession({
      sessionKey: SESSION_1,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
    });
    await runTurn(runtime, handle, "one");
    const ending = runtime.endProcesses({ handle, reason: "stopped" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    // A second turn reopens while the first connection's stop() is still awaiting the gate.
    const second = await runTurn(runtime, handle, "two");
    expect(second.some((event) => event.type === "done")).toBe(true);

    // Let the first stop finish; its stale generation must not drop turn 2's held seat.
    openGate?.();
    await ending;
    expect((await runtime.getStatus({ handle })).details?.status).toBe("alive");
    expect((await lockStatus(RESOURCE)).map((r) => [r.sessionKey, r.state])).toEqual([[SESSION_1, "held"]]);

    // And a subsequent endProcesses of the new live connection DOES release the seat cleanly.
    expect(await runtime.endProcesses({ handle, reason: "stopped" })).toBe(true);
    expect(await lockStatus(RESOURCE)).toEqual([]);
  });

  it("releases an own-process seat immediately on runtime.close()", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });
    const logPath = path.join(dir, "acp-close.jsonl");
    const workdir = path.join(dir, "work-close");
    fs.mkdirSync(workdir, { recursive: true });
    seedEndpoint(SESSION_1);

    runtime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 0,
      doneProcessIdleMs: 0,
      ownProcessIdleSweepMs: 60 * 60_000,
    });
    const handle = await runtime.ensureSession({
      sessionKey: SESSION_1,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
    });
    await runTurn(runtime, handle, "work");
    expect((await lockStatus(RESOURCE)).map((r) => r.sessionKey)).toEqual([SESSION_1]);

    await runtime.close({ handle, reason: "closed" });
    expect(await lockStatus(RESOURCE)).toEqual([]);
  });

  it("sweeps dead started seats, expired unstarted seats, and renews long-running live seats", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 2, onFull: "queue" },
    });
    let nowMs = 1_700_000_000_000;
    await claimHarnessSeatForStart({ sessionKey: SESSION_1, now: () => nowMs });
    await claimHarnessSeatForStart({ sessionKey: SESSION_2, now: () => nowMs });

    // Before unstarted grace (10 s): unstarted session stays held, and in-use dead/unstarted stays held.
    nowMs += 10_000;
    expect(
      await sweepTrackedHarnessSeats({
        sessionState: (sk) =>
          sk === SESSION_1
            ? { alive: true, started: true, inUse: false }
            : { alive: false, started: false, inUse: false },
        now: () => nowMs,
      }),
    ).toEqual({ renewed: 0, released: 0 });
    expect(await lockStatus(RESOURCE)).toHaveLength(2);

    // Past unstarted grace (61 s): unstarted session that is not in use is released; live session stays.
    nowMs += 55_000;
    expect(
      await sweepTrackedHarnessSeats({
        sessionState: (sk) =>
          sk === SESSION_1
            ? { alive: true, started: true, inUse: false }
            : { alive: false, started: false, inUse: false },
        now: () => nowMs,
      }),
    ).toEqual({ renewed: 0, released: 1 });
    expect((await lockStatus(RESOURCE)).map((r) => r.sessionKey)).toEqual([SESSION_1]);

    // Past renewal interval: live session is renewed and its lock TTL advances.
    const beforeRenew = (await lockStatus(RESOURCE))[0]?.expiresAt ?? 0;
    nowMs += HARNESS_SEAT_RENEW_INTERVAL_MS + 1_000;
    expect(
      await sweepTrackedHarnessSeats({
        sessionState: () => ({ alive: true, started: true, inUse: false }),
        now: () => nowMs,
      }),
    ).toEqual({ renewed: 1, released: 0 });
    const afterRenew = (await lockStatus(RESOURCE))[0]?.expiresAt ?? 0;
    expect(afterRenew).toBeGreaterThanOrEqual(beforeRenew);

    // Dead started session (not in use) is released immediately by the sweep.
    expect(
      await sweepTrackedHarnessSeats({
        sessionState: () => ({ alive: false, started: true, inUse: false }),
        now: () => nowMs,
      }),
    ).toEqual({ renewed: 0, released: 1 });
    expect(await lockStatus(RESOURCE)).toEqual([]);
  });

  it("refuses markDoneIdle while a session is held in use, mid-turn, or queued, and marks done right after runTurn", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });
    const logPath = path.join(dir, "acp-done-guards.jsonl");
    const workdir = path.join(dir, "work-done-guards");
    fs.mkdirSync(workdir, { recursive: true });
    seedEndpoint(SESSION_1);

    let nowMs = 1_700_000_000_000;
    const activeRuntime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 20 * 60_000,
      doneProcessIdleMs: 30_000,
      ownProcessIdleSweepMs: 60 * 60_000,
      now: () => nowMs,
    });
    runtime = activeRuntime;
    registerAcpRuntimeBackend({ id: "arc", runtime: activeRuntime });
    const cfg: PlayerOneConfig = {
      acp: { enabled: true, backend: "arc", dispatch: { enabled: true } },
    };

    const persisted = new Map<string, Record<string, unknown>>();
    const manager = new AcpSessionManager({
      ...DEFAULT_DEPS,
      readSessionEntry: ({ cfg: readCfg, sessionKey }) => {
        const entry = persisted.get(sessionKey);
        return entry
          ? ({ cfg: readCfg, storePath: "", sessionKey, storeSessionKey: sessionKey, entry, acp: entry.acp } as never)
          : null;
      },
      upsertSessionMeta: async ({ sessionKey, mutate, sessionTarget }) => {
        const current = persisted.get(sessionKey) as { acp?: unknown; sessionTarget?: unknown } | undefined;
        const nextAcp = mutate(current?.acp as never, current as never);
        if (nextAcp === undefined) {
          return current as never;
        }
        const preservedTarget = sessionTarget ?? current?.sessionTarget;
        const row = {
          sessionId: `sid-${sessionKey}`,
          updatedAt: Date.now(),
          acp: nextAcp,
          ...(preservedTarget ? { sessionTarget: preservedTarget } : {}),
        };
        persisted.set(sessionKey, row);
        return row as never;
      },
      listAcpSessions: async () => [],
      requireRuntimeBackend: () => ({ id: "arc", runtime: activeRuntime }),
      harnessEndpoint: {
        routingAccount: async () => "routes",
        wasRouted: async () => true,
        servedModels: async () => ({ main: "gpt-5.4", served: [] }),
        stopOf: async () => undefined,
        ensureKey: async () => true,
        endKey: async () => {},
      },
      harnessSessionStart: async ({ cwd }) => ({
        cwd: cwd ?? workdir,
        additionalDirectories: [],
        readOnly: false,
      }),
    });

    await manager.initializeSession({
      cfg,
      sessionKey: SESSION_1,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
    });

    let markedDuringTurn: boolean | undefined;
    await manager.runTurn({
      cfg,
      sessionKey: SESSION_1,
      text: "hello",
      mode: "prompt",
      requestId: "req-guard-1",
      onEvent: () => {
        if (markedDuringTurn === undefined) {
          markedDuringTurn = manager.markSessionDoneIdle(SESSION_1);
        }
      },
    });
    // Mid-turn mark is refused; immediately after runTurn settles, mark succeeds.
    expect(markedDuringTurn).toBe(false);

    // Live-session in-use guard refuses markDoneIdle while holdForTurn is active.
    const handle = await activeRuntime.ensureSession({
      sessionKey: SESSION_1,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
    });
    const releaseHold = activeRuntime.holdForTurn({ handle });
    expect(activeRuntime.markSessionDoneIdle({ handle })).toBe(false);
    releaseHold();

    // Now that the turn has settled and hold is released (as lifecycle phase="end" observes), mark succeeds.
    expect(manager.markSessionDoneIdle(SESSION_1)).toBe(true);
    nowMs += 31_000;
    expect(await activeRuntime.sweepIdleOwnProcesses()).toBe(1);
    expect(await lockStatus(RESOURCE)).toEqual([]);
  });

  it("releases seats on manager initializeSession rollback, cancelTurnForStop, endSessionWork, and pre-open runTurn failure", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });
    const logPath = path.join(dir, "acp-mgr-releases.jsonl");
    const workdir = path.join(dir, "work-mgr-releases");
    fs.mkdirSync(workdir, { recursive: true });
    seedEndpoint(SESSION_1);

    const activeRuntime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 0,
      doneProcessIdleMs: 0,
      ownProcessIdleSweepMs: 60 * 60_000,
    });
    runtime = activeRuntime;
    registerAcpRuntimeBackend({ id: "arc", runtime: activeRuntime });
    const cfg: PlayerOneConfig = {
      acp: { enabled: true, backend: "arc", dispatch: { enabled: true } },
    };

    const persisted = new Map<string, Record<string, unknown>>();
    let failEnsure = false;
    let failSessionStart = true;
    let sawSeatBeforeInitFailure = false;
    let sawSeatBeforeTurnInitFailure = false;
    const manager = new AcpSessionManager({
      ...DEFAULT_DEPS,
      readSessionEntry: ({ cfg: readCfg, sessionKey }) => {
        const entry = persisted.get(sessionKey);
        return entry
          ? ({ cfg: readCfg, storePath: "", sessionKey, storeSessionKey: sessionKey, entry, acp: entry.acp } as never)
          : null;
      },
      upsertSessionMeta: async ({ sessionKey, mutate, sessionTarget }) => {
        const current = persisted.get(sessionKey) as { acp?: unknown; sessionTarget?: unknown } | undefined;
        const nextAcp = mutate(current?.acp as never, current as never);
        if (nextAcp === undefined) {
          return current as never;
        }
        const preservedTarget = sessionTarget ?? current?.sessionTarget;
        const row = {
          sessionId: `sid-${sessionKey}`,
          updatedAt: Date.now(),
          acp: nextAcp,
          ...(preservedTarget ? { sessionTarget: preservedTarget } : {}),
        };
        persisted.set(sessionKey, row);
        return row as never;
      },
      listAcpSessions: async () => [],
      requireRuntimeBackend: () => {
        if (failEnsure) {
          sawSeatBeforeTurnInitFailure =
            currentHarnessSeatGeneration(SESSION_2) !== undefined &&
            listActiveLocksForResource(RESOURCE).some((row) => row.sessionKey === SESSION_2 && row.state === "held");
          throw new Error("backend down");
        }
        return { id: "arc", runtime: activeRuntime };
      },
      harnessEndpoint: {
        routingAccount: async () => "routes",
        wasRouted: async () => true,
        servedModels: async () => ({ main: "gpt-5.4", served: [] }),
        stopOf: async () => undefined,
        ensureKey: async () => true,
        endKey: async () => {},
      },
      harnessSessionStart: async ({ cwd }) => {
        if (failSessionStart) {
          sawSeatBeforeInitFailure = (await lockStatus(RESOURCE)).some((row) => row.sessionKey === SESSION_1);
          throw new Error("init start failed");
        }
        return {
          cwd: cwd ?? workdir,
          additionalDirectories: [],
          readOnly: false,
        };
      },
    });

    // 1. initializeSession failure AFTER claimHarnessSeatForStart rolls back the seat immediately.
    await expect(
      manager.initializeSession({
        cfg,
        sessionKey: SESSION_1,
        agent: "codex",
        mode: "persistent",
        cwd: workdir,
      }),
    ).rejects.toThrow(/init start failed/i);
    expect(sawSeatBeforeInitFailure).toBe(true);
    expect(await lockStatus(RESOURCE)).toEqual([]);

    // 2. Successful init + turn, then cancelTurnForStop between turns releases seat.
    failSessionStart = false;
    await manager.initializeSession({
      cfg,
      sessionKey: SESSION_1,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
    });
    await manager.runTurn({
      cfg,
      sessionKey: SESSION_1,
      text: "turn 1",
      mode: "prompt",
      requestId: "req-stop-1",
    });
    expect((await lockStatus(RESOURCE)).map((r) => r.sessionKey)).toEqual([SESSION_1]);
    expect(manager.cancelTurnForStop(SESSION_1)).toBe(false);
    await vi.waitFor(async () => {
      expect(await lockStatus(RESOURCE)).toEqual([]);
    });

    // 3. Turn 2 reopens, then endSessionWork releases seat.
    await manager.runTurn({
      cfg,
      sessionKey: SESSION_1,
      text: "turn 2",
      mode: "prompt",
      requestId: "req-end-work",
    });
    expect((await lockStatus(RESOURCE)).map((r) => r.sessionKey)).toEqual([SESSION_1]);
    manager.endSessionWork(SESSION_1, "trashed");
    await vi.waitFor(async () => {
      expect(await lockStatus(RESOURCE)).toEqual([]);
    });

    // 4. Pre-open runTurn failure (ensureRuntimeHandle fails after seat acquired) releases seat immediately.
    persisted.set(SESSION_2, {
      sessionId: `sid-${SESSION_2}`,
      updatedAt: Date.now(),
      acp: {
        backend: "arc",
        agent: "codex",
        runtimeSessionName: SESSION_2,
        mode: "persistent",
        state: "idle",
        lastActivityAt: Date.now(),
        cwd: workdir,
      },
    });
    failEnsure = true;
    await expect(
      manager.runTurn({
        cfg,
        sessionKey: SESSION_2,
        text: "will fail pre-open",
        mode: "prompt",
        requestId: "req-preopen-fail",
      }),
    ).rejects.toThrow(/backend down/i);
    expect(sawSeatBeforeTurnInitFailure).toBe(true);
    expect(await lockStatus(RESOURCE)).toEqual([]);
  });

  it("gives back only a seat taken for a lock grant that went stale in the wait, and starts the time of one that holds", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 2, onFull: "queue" },
    });
    const workdir = path.join(dir, "work-stale-grant");
    fs.mkdirSync(workdir, { recursive: true });
    seedEndpoint(SESSION_1);
    const activeRuntime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(path.join(dir, "acp-stale.jsonl")) : undefined),
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 0,
      doneProcessIdleMs: 0,
      ownProcessIdleSweepMs: 60 * 60_000,
    });
    runtime = activeRuntime;
    registerAcpRuntimeBackend({ id: "arc", runtime: activeRuntime });
    const cfg: PlayerOneConfig = { acp: { enabled: true, backend: "arc", dispatch: { enabled: true } } };
    const persisted = new Map<string, Record<string, unknown>>();
    let failBackend = false;
    let backendFailures = 0;
    const manager = new AcpSessionManager({
      ...DEFAULT_DEPS,
      readSessionEntry: ({ cfg: readCfg, sessionKey }) => {
        const entry = persisted.get(sessionKey);
        return entry
          ? ({ cfg: readCfg, storePath: "", sessionKey, storeSessionKey: sessionKey, entry, acp: entry.acp } as never)
          : null;
      },
      upsertSessionMeta: async ({ sessionKey, mutate }) => {
        const current = persisted.get(sessionKey) as { acp?: unknown } | undefined;
        const acp = mutate(current?.acp as never, current as never);
        const row = { sessionId: `sid-${sessionKey}`, updatedAt: Date.now(), acp };
        persisted.set(sessionKey, row);
        return row as never;
      },
      listAcpSessions: async () => [],
      requireRuntimeBackend: () => {
        if (failBackend) {
          backendFailures += 1;
          throw new Error("backend down");
        }
        return { id: "arc", runtime: activeRuntime };
      },
      harnessEndpoint: {
        routingAccount: async () => "routes",
        wasRouted: async () => true,
        servedModels: async () => ({ main: "gpt-5.4", served: [] }),
        stopOf: async () => undefined,
        ensureKey: async () => true,
        endKey: async () => {},
      },
      harnessSessionStart: async ({ cwd }) => ({ cwd: cwd ?? workdir, additionalDirectories: [], readOnly: false }),
    });
    const holders = async () => (await lockStatus(RESOURCE)).map((row) => row.sessionKey);
    const stale = () => {
      let asked = 0;
      return () => ++asked > 1;
    };

    // A program still runs from an earlier turn: its seat was its own before this turn, so a stale grant keeps it.
    await manager.initializeSession({ cfg, sessionKey: SESSION_1, agent: "codex", mode: "persistent", cwd: workdir });
    await manager.runTurn({ cfg, sessionKey: SESSION_1, text: "turn 1", mode: "prompt", requestId: "req-1" });
    expect(await holders()).toEqual([SESSION_1]);
    await manager.runTurn({
      cfg,
      sessionKey: SESSION_1,
      text: "the grant, alone",
      mode: "steer",
      requestId: "req-alive",
      skipTurn: stale(),
    });
    expect(await holders()).toEqual([SESSION_1]);

    // No program of the session runs: a seat this turn took goes back, and nothing is run.
    persisted.set(SESSION_2, {
      sessionId: `sid-${SESSION_2}`,
      updatedAt: Date.now(),
      acp: {
        backend: "arc",
        agent: "codex",
        runtimeSessionName: SESSION_2,
        mode: "persistent",
        state: "idle",
        lastActivityAt: Date.now(),
        cwd: workdir,
      },
    });
    failBackend = true;
    await manager.runTurn({
      cfg,
      sessionKey: SESSION_2,
      text: "the grant, alone",
      mode: "steer",
      requestId: "req-stale",
      skipTurn: stale(),
    });
    expect(backendFailures).toBe(0);
    expect(await holders()).toEqual([SESSION_1]);

    // Still held after the waits: its time starts, and the turn goes on to open the harness.
    const claimInput = readLockClaim({ resource: "test-runner", reason: "a check", ttl_minutes: 10 });
    if ("error" in claimInput) {
      throw new Error(claimInput.error);
    }
    await claimLock({ sessionKey: SESSION_1, agentId: AGENT_ID }, claimInput, { queue: false });
    await claimLock({ sessionKey: SESSION_2, agentId: AGENT_ID }, claimInput, { queue: true });
    await releaseLock(SESSION_1, "test-runner");
    const grant = listActiveLocksForResource("test-runner").find((row) => row.sessionKey === SESSION_2);
    expect(grant).toMatchObject({ state: "held" });
    expect(readLockRow(grant?.id ?? "")?.startBy).toBeDefined();
    await expect(
      manager.runTurn({
        cfg,
        sessionKey: SESSION_2,
        text: "the grant",
        mode: "steer",
        requestId: "req-held",
        skipTurn: () => false,
      }),
    ).rejects.toThrow(/backend down/i);
    expect(backendFailures).toBeGreaterThan(0);
    expect(readLockRow(grant?.id ?? "")?.startBy).toBeUndefined();
  });

  it("closes the opened handle and frees the seat when a queued own-sign-in start fails first-turn pinned model verification", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "antigravity"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });
    const logPath = path.join(dir, "acp-queued-pin-refused.jsonl");
    const modelsQueuePath = path.join(dir, "acp-queued-pin-models.jsonl");
    // Offer only gemini-4-hydrogen on both the initial read and the partial-list refresh so the neon pin is refused.
    const offered = JSON.stringify([{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }]);
    fs.writeFileSync(modelsQueuePath, `${offered}\n${offered}\n`, "utf8");
    const workdir = path.join(dir, "work-queued-pin-refused");
    fs.mkdirSync(workdir, { recursive: true });

    const computer = { name: "pc", nodeId: "node-pc", reach: "computer" as const };
    const localTransport = new LocalProcessTransport();
    const activeRuntime = new ArcHarnessRuntime({
      definitionOf: (agent) =>
        agent === "antigravity" ? fakeAntigravityDefinition(logPath, modelsQueuePath) : undefined,
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 0,
      doneProcessIdleMs: 0,
      ownProcessIdleSweepMs: 60 * 60_000,
      computer: {
        transport: () => localTransport,
        facts: () => ({ connected: true, platform: "linux", displayName: computer.name, relay: true }),
        publicEndpoints: () => undefined,
        ensureHome: async () => workdir,
        writeFolder: async () => workdir,
      },
    });
    runtime = activeRuntime;
    registerAcpRuntimeBackend({ id: "arc", runtime: activeRuntime });
    const cfg: PlayerOneConfig = {
      acp: { enabled: true, backend: "arc", dispatch: { enabled: true } },
    };

    const persisted = new Map<string, Record<string, unknown>>();
    const manager = new AcpSessionManager({
      ...DEFAULT_DEPS,
      readSessionEntry: ({ cfg: readCfg, sessionKey }) => {
        const entry = persisted.get(sessionKey);
        return entry
          ? ({ cfg: readCfg, storePath: "", sessionKey, storeSessionKey: sessionKey, entry, acp: entry.acp } as never)
          : null;
      },
      upsertSessionMeta: async ({ sessionKey, mutate, sessionTarget }) => {
        const current = persisted.get(sessionKey) as { acp?: unknown; sessionTarget?: unknown } | undefined;
        const nextAcp = mutate(current?.acp as never, current as never);
        if (nextAcp === undefined) {
          return current as never;
        }
        const preservedTarget = sessionTarget ?? current?.sessionTarget;
        const row = {
          sessionId: `sid-${sessionKey}`,
          updatedAt: Date.now(),
          acp: nextAcp,
          ...(preservedTarget ? { sessionTarget: preservedTarget } : {}),
        };
        persisted.set(sessionKey, row);
        return row as never;
      },
      listAcpSessions: async () => [],
      requireRuntimeBackend: () => ({ id: "arc", runtime: activeRuntime }),
      harnessEndpoint: {
        ...DEFAULT_DEPS.harnessEndpoint,
        routingAccount: async () => "routes",
        wasRouted: async () => false,
        servedModels: async () => ({ main: "", served: [] }),
        stopOf: async () => undefined,
        ensureKey: async () => false,
        endKey: async () => {},
        ownSignInAccount: async () => undefined,
      },
      harnessSessionStart: async ({ cwd }) => ({
        cwd: cwd ?? workdir,
        additionalDirectories: [],
        readOnly: false,
        computer,
      }),
      harnessAgentRouting: async () => ({ machine: "pc" }),
    });

    // Session 1 occupies the sole machine seat so session 2 starts queued.
    const firstClaim = await claimHarnessSeatForStart({ sessionKey: SESSION_1 });
    expect(firstClaim.status).toBe("held");

    const init = await manager.initializeSession({
      cfg,
      sessionKey: SESSION_2,
      agent: "antigravity",
      mode: "persistent",
      cwd: workdir,
      model: "antigravity/gemini-4-neon",
      pinModel: true,
      modelInitiatedBy: "agent",
    });
    expect(init.seatWait).toMatchObject({
      resource: RESOURCE,
      seats: 1,
      held: 1,
      position: 1,
      ahead: 0,
    });

    // Start session 2's first turn; it waits in the seat queue until session 1 releases.
    const waitingStatuses: string[] = [];
    const turnPromise = manager.runTurn({
      cfg,
      sessionKey: SESSION_2,
      text: "first turn on unavailable pinned model",
      mode: "prompt",
      requestId: "req-queued-pin-refused",
      onEvent: (event) => {
        if (event.type === "status") {
          waitingStatuses.push(event.text);
        }
      },
    });
    await vi.waitFor(() => {
      expect(waitingStatuses.length).toBeGreaterThan(0);
    });

    // Release session 1: session 2 is promoted, opens its process for live model verification, and is refused.
    await releaseHarnessSeat({ sessionKey: SESSION_1, why: "done" });
    await expect(turnPromise).rejects.toMatchObject({
      code: "ACP_BACKEND_UNSUPPORTED_CONTROL",
      message: expect.stringMatching(/does not offer antigravity\/gemini-4-neon/i),
    });

    // Session is marked errored with the refusal, its opened process is closed, and the machine seat is freed.
    const row = persisted.get(SESSION_2) as { acp?: { state?: string; lastError?: string } } | undefined;
    expect(row?.acp?.state).toBe("error");
    expect(row?.acp?.lastError).toMatch(/does not offer antigravity\/gemini-4-neon/i);
    expect(await activeRuntime.getStatus({ handle: init.handle })).toMatchObject({
      details: { status: "no-session" },
    });
    expect(await lockStatus(RESOURCE)).toEqual([]);

    // Another session can claim the freed seat immediately.
    const nextClaim = await claimHarnessSeatForStart({ sessionKey: SESSION_1 });
    expect(nextClaim.status).toBe("held");
  });

  it("keeps a seated session held past the unstarted-seat grace while it waits in the stream-cap FIFO", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 2, onFull: "queue" },
    });
    let nowMs = 1_700_000_000_000;
    await claimHarnessSeatForStart({ sessionKey: SESSION_1, now: () => nowMs });
    // Overlapping stream-wait markers (gate + turn) ref-count so clearing one keeps the exemption active.
    setHarnessSessionStreamWaiting(SESSION_1, true);
    setHarnessSessionStreamWaiting(SESSION_1, true);
    setHarnessSessionStreamWaiting(SESSION_1, false);

    // Past the 60 s unstarted grace: still held because one stream-wait marker remains active.
    nowMs += 65_000;
    expect(
      await sweepTrackedHarnessSeats({
        sessionState: () => ({ alive: false, started: false, inUse: false }),
        now: () => nowMs,
      }),
    ).toEqual({ renewed: 0, released: 0 });
    expect((await lockStatus(RESOURCE)).map((r) => r.sessionKey)).toEqual([SESSION_1]);

    // Past the renewal interval: seat TTL is renewed while stream-waiting.
    nowMs += HARNESS_SEAT_RENEW_INTERVAL_MS + 1_000;
    expect(
      await sweepTrackedHarnessSeats({
        sessionState: () => ({ alive: false, started: false, inUse: false }),
        now: () => nowMs,
      }),
    ).toEqual({ renewed: 1, released: 0 });

    // Once stream-waiting clears without a process starting, the unstarted grace sweeps it normally.
    setHarnessSessionStreamWaiting(SESSION_1, false);
    expect(
      await sweepTrackedHarnessSeats({
        sessionState: () => ({ alive: false, started: false, inUse: false }),
        now: () => nowMs,
      }),
    ).toEqual({ renewed: 0, released: 1 });
    expect(await lockStatus(RESOURCE)).toEqual([]);
  });

  it("queues starts and resumes in one per-computer FIFO across 1p and Local seat resources, and cleans up on disconnect, abort, and timeout", async () => {
    const AGENT_1P = "agy-1p-seat";
    const AGENT_LOCAL = "agy-local-seat";
    const RES_1P = "machine:pc-1p-seats";
    const RES_LOCAL = "machine:pc-local-seats";
    const NODE_PC = "node-pc-shared";
    const S_LOCAL = `agent:${AGENT_LOCAL}:acp:33333333-3333-4333-8333-333333333333`;
    const S_1P = `agent:${AGENT_1P}:acp:44444444-4444-4444-8444-444444444444`;
    const S_ABORT = `agent:${AGENT_1P}:acp:55555555-5555-4555-8555-555555555555`;
    const S_DC = `agent:${AGENT_1P}:acp:66666666-6666-4666-8666-666666666666`;
    const S_TIMEOUT = `agent:${AGENT_1P}:acp:77777777-7777-4777-8777-777777777777`;

    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_1P, "codex"),
      seat: { resource: RES_1P, seats: 2, onFull: "queue" },
    });
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_LOCAL, "codex"),
      seat: { resource: RES_LOCAL, seats: 2, onFull: "queue" },
    });
    for (const sk of [S_LOCAL, S_1P, S_ABORT, S_DC, S_TIMEOUT]) {
      seedEndpoint(sk);
    }

    const logPath = path.join(dir, "acp-stream-fifo.jsonl");
    const computerHome = path.join(dir, "computer-home");
    const workdir = path.join(computerHome, ".player-one", "agents", "shared-pc");
    fs.mkdirSync(workdir, { recursive: true });

    let connected = true;
    const computer = { name: "PC", nodeId: NODE_PC, reach: "computer" as const };
    const localTransport = new LocalProcessTransport();
    let streamSeq = 0;
    const streamTrackingTransport: AcpTransport = {
      async open(launch: AcpLaunch) {
        streamSeq += 1;
        const streamId = `test-stream-${streamSeq}`;
        const ch = await localTransport.open(launch);
        const release = registerNodeProcessStream(streamId, {
          nodeId: NODE_PC,
          onOutput: () => {},
          onExit: () => {},
          onBroken: () => {},
          ...(launch.holder ? { holder: launch.holder } : {}),
        });
        let released = false;
        const free = () => {
          if (released) {
            return;
          }
          released = true;
          release();
          notifyNodeProcessStreamSlotFreed(NODE_PC);
        };
        void ch.exited.finally(free);
        const origStop = ch.stop.bind(ch);
        return Object.assign(Object.create(Object.getPrototypeOf(ch)), ch, {
          stop: async () => {
            try {
              await origStop();
            } finally {
              free();
            }
          },
        }) as AcpChannel;
      },
    };
    const activeRuntime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 0,
      doneProcessIdleMs: 0,
      ownProcessIdleSweepMs: 60 * 60_000,
      streamLimitCap: 1,
      computer: {
        transport: () => streamTrackingTransport,
        facts: () => ({ connected, platform: "linux", displayName: computer.name, relay: true }),
        publicEndpoints: () => ({
          anthropic: "https://example.test/proxy/anthropic",
          openai: "https://example.test/proxy/openai/v1",
        }),
        ensureHome: async () => workdir,
        writeFolder: async ({ harness, folder, files }) => {
          const target = path.join(computerHome, ".player-one", "harnesses", harness, ...folder.split("/"));
          fs.mkdirSync(target, { recursive: true, mode: 0o700 });
          for (const [name, content] of Object.entries(files)) {
            fs.writeFileSync(path.join(target, name), content, { mode: 0o600 });
          }
          return target;
        },
      },
    });
    runtime = activeRuntime;
    registerAcpRuntimeBackend({ id: "arc", runtime: activeRuntime });
    const cfg: PlayerOneConfig = {
      acp: { enabled: true, backend: "arc", dispatch: { enabled: true } },
    };

    const persisted = new Map<string, Record<string, unknown>>();
    const manager = new AcpSessionManager({
      ...DEFAULT_DEPS,
      streamSlotWaitMs: 5_000,
      streamSlotPollMs: 5_000,
      readSessionEntry: ({ cfg: readCfg, sessionKey }) => {
        const entry = persisted.get(sessionKey);
        return entry
          ? ({ cfg: readCfg, storePath: "", sessionKey, storeSessionKey: sessionKey, entry, acp: entry.acp } as never)
          : null;
      },
      upsertSessionMeta: async ({ sessionKey, mutate, sessionTarget }) => {
        const current = persisted.get(sessionKey) as { acp?: unknown; sessionTarget?: unknown } | undefined;
        const nextAcp = mutate(current?.acp as never, current as never);
        if (nextAcp === undefined) {
          return current as never;
        }
        const preservedTarget = sessionTarget ?? current?.sessionTarget;
        const row = {
          sessionId: `sid-${sessionKey}`,
          updatedAt: Date.now(),
          acp: nextAcp,
          ...(preservedTarget ? { sessionTarget: preservedTarget } : {}),
        };
        persisted.set(sessionKey, row);
        return row as never;
      },
      listAcpSessions: async () => [],
      requireRuntimeBackend: () => ({ id: "arc", runtime: activeRuntime }),
      harnessEndpoint: {
        ...DEFAULT_DEPS.harnessEndpoint,
        routingAccount: async () => "routes",
        wasRouted: async () => true,
        servedModels: async () => ({ main: "gpt-5.4", served: [] }),
        stopOf: async () => undefined,
        ensureKey: async () => true,
        endKey: async () => {},
      },
      harnessSessionStart: async ({ cwd }) => ({
        cwd: cwd ?? workdir,
        additionalDirectories: [],
        readOnly: false,
        computer,
      }),
      harnessAgentRouting: async () => ({ machine: "pc" }),
    });

    // Occupy the computer's sole stream slot with an active (non-reclaimable mid-turn) stream.
    let holderBusy = true;
    let holderReclaimed = false;
    let releaseHolder: (() => void) | undefined;
    releaseHolder = registerNodeProcessStream("stream-busy-holder", {
      nodeId: NODE_PC,
      onOutput: () => {},
      onExit: () => {},
      onBroken: () => {},
      holder: {
        owner: "agent:existing:busy",
        idleSince: () => (holderBusy ? undefined : 1_000),
        reclaim: async () => {
          holderReclaimed = true;
          releaseHolder?.();
          notifyNodeProcessStreamSlotFreed(NODE_PC);
        },
      },
    });

    // 1. Both sides' seats are free, but the computer's stream cap is full: initializeSession reports stream wait.
    const initLocal = await manager.initializeSession({
      cfg,
      sessionKey: S_LOCAL,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
    });
    expect(initLocal.seatWait).toMatchObject({
      resource: `stream:${NODE_PC}`,
      seats: 1,
      held: 1,
      position: 1,
      ahead: 0,
    });
    // Seat is held while waiting for the stream slot.
    expect((await lockStatus(RES_LOCAL)).map((r) => r.sessionKey)).toEqual([S_LOCAL]);

    const init1p = await manager.initializeSession({
      cfg,
      sessionKey: S_1P,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
    });
    expect(init1p.seatWait).toMatchObject({ resource: `stream:${NODE_PC}`, seats: 1, held: 1 });
    expect((await lockStatus(RES_1P)).map((r) => r.sessionKey)).toEqual([S_1P]);

    // 2. Fairness: Local enters the shared per-computer FIFO first, 1p enters second; Local runs first once the holder goes idle.
    const startOrder: string[] = [];
    const localStatuses: string[] = [];
    const onePStatuses: string[] = [];
    const turnLocal = manager.runTurn({
      cfg,
      sessionKey: S_LOCAL,
      text: "local-first",
      mode: "prompt",
      requestId: "req-local",
      onEvent: (event) => {
        if (event.type === "status") {
          localStatuses.push(event.text);
        }
        if (event.type === "done") {
          startOrder.push("local");
        }
      },
    });
    await vi.waitFor(() => expect(nodeProcessStreamQueueLength(NODE_PC)).toBe(1));
    expect(localStatuses.some((line) => /stream/i.test(line))).toBe(true);

    const turn1p = manager.runTurn({
      cfg,
      sessionKey: S_1P,
      text: "1p-second",
      mode: "prompt",
      requestId: "req-1p",
      onEvent: (event) => {
        if (event.type === "status") {
          onePStatuses.push(event.text);
        }
        if (event.type === "done") {
          startOrder.push("1p");
        }
      },
    });
    await vi.waitFor(() => expect(nodeProcessStreamQueueLength(NODE_PC)).toBe(2));

    // Mid-turn holder is never reclaimed while busy.
    notifyNodeProcessStreamSlotIdle(NODE_PC);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(holderReclaimed).toBe(false);

    // Once the holder finishes its turn and goes idle, FIFO head (Local) reclaims it and completes; then 1p runs.
    holderBusy = false;
    notifyNodeProcessStreamSlotIdle(NODE_PC);
    await turnLocal;
    await turn1p;
    expect(holderReclaimed).toBe(true);
    expect(startOrder).toEqual(["local", "1p"]);

    // Close Local and 1p sessions so seats and processes are clean for the refusal tests.
    await manager.closeSession({ cfg, sessionKey: S_LOCAL, reason: "done" });
    await manager.closeSession({ cfg, sessionKey: S_1P, reason: "done" });

    // 3. Re-occupy the sole stream slot and verify pre-claim streamGate detects full cap on resume.
    const releaseBlocker = registerNodeProcessStream("stream-blocker-2", {
      nodeId: NODE_PC,
      onOutput: () => {},
      onExit: () => {},
      onBroken: () => {},
      holder: { owner: "agent:blocker:busy" },
    });
    const streamGate = manager.createSessionInputStreamGate({ getConfig: () => cfg });
    const resumeDecision = streamGate.check(S_1P, () => undefined);
    expect(resumeDecision.kind).toBe("wait");

    // 4. Abort while waiting in stream FIFO releases the held seat and empties the queue.
    await manager.initializeSession({ cfg, sessionKey: S_ABORT, agent: "codex", mode: "persistent", cwd: workdir });
    const abortAc = new AbortController();
    const abortedTurn = manager.runTurn({
      cfg,
      sessionKey: S_ABORT,
      text: "abort while waiting",
      mode: "prompt",
      requestId: "req-abort-stream",
      signal: abortAc.signal,
    });
    await vi.waitFor(() => expect(nodeProcessStreamQueueLength(NODE_PC)).toBe(1));
    abortAc.abort();
    await expect(abortedTurn).rejects.toThrow(/cancelled|aborted/i);
    expect(nodeProcessStreamQueueLength(NODE_PC)).toBe(0);
    expect(await lockStatus(RES_1P)).toEqual([]);

    // 5. Timeout while waiting in stream FIFO names holders, frees seat, and leaves queue empty.
    const shortTimeoutManager = new AcpSessionManager({
      ...DEFAULT_DEPS,
      streamSlotWaitMs: 40,
      streamSlotPollMs: 10,
      readSessionEntry: ({ cfg: readCfg, sessionKey }) => {
        const entry = persisted.get(sessionKey);
        return entry
          ? ({ cfg: readCfg, storePath: "", sessionKey, storeSessionKey: sessionKey, entry, acp: entry.acp } as never)
          : null;
      },
      upsertSessionMeta: async ({ sessionKey, mutate, sessionTarget }) => {
        const current = persisted.get(sessionKey) as { acp?: unknown; sessionTarget?: unknown } | undefined;
        const nextAcp = mutate(current?.acp as never, current as never);
        if (nextAcp === undefined) {
          return current as never;
        }
        const preservedTarget = sessionTarget ?? current?.sessionTarget;
        const row = {
          sessionId: `sid-${sessionKey}`,
          updatedAt: Date.now(),
          acp: nextAcp,
          ...(preservedTarget ? { sessionTarget: preservedTarget } : {}),
        };
        persisted.set(sessionKey, row);
        return row as never;
      },
      listAcpSessions: async () => [],
      requireRuntimeBackend: () => ({ id: "arc", runtime: activeRuntime }),
      harnessEndpoint: {
        ...DEFAULT_DEPS.harnessEndpoint,
        routingAccount: async () => "routes",
        wasRouted: async () => true,
        servedModels: async () => ({ main: "gpt-5.4", served: [] }),
        stopOf: async () => undefined,
        ensureKey: async () => true,
        endKey: async () => {},
      },
      harnessSessionStart: async ({ cwd }) => ({
        cwd: cwd ?? workdir,
        additionalDirectories: [],
        readOnly: false,
        computer,
      }),
      harnessAgentRouting: async () => ({ machine: "pc" }),
    });
    await shortTimeoutManager.initializeSession({
      cfg,
      sessionKey: S_TIMEOUT,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
    });
    await expect(
      shortTimeoutManager.runTurn({
        cfg,
        sessionKey: S_TIMEOUT,
        text: "timeout while waiting",
        mode: "prompt",
        requestId: "req-timeout-stream",
      }),
    ).rejects.toThrow(/agent:blocker:busy/i);
    expect(nodeProcessStreamQueueLength(NODE_PC)).toBe(0);
    expect(await lockStatus(RES_1P)).toEqual([]);

    // 6. Computer disconnect while waiting fails promptly, frees the seat, and empties the queue.
    await manager.initializeSession({ cfg, sessionKey: S_DC, agent: "codex", mode: "persistent", cwd: workdir });
    const dcTurn = manager.runTurn({
      cfg,
      sessionKey: S_DC,
      text: "disconnect while waiting",
      mode: "prompt",
      requestId: "req-dc-stream",
    });
    await vi.waitFor(() => expect(nodeProcessStreamQueueLength(NODE_PC)).toBe(1));
    connected = false;
    notifyNodeProcessStreamNodeDisconnected(NODE_PC);
    await expect(dcTurn).rejects.toThrow(/PC disconnected/i);
    expect(nodeProcessStreamQueueLength(NODE_PC)).toBe(0);
    expect(await lockStatus(RES_1P)).toEqual([]);

    releaseBlocker();
    expect(nodeProcessStreamCountForNode(NODE_PC)).toBe(0);
  });

  it("reads per-node Sidekick stream limits from node caps via harnessComputerDeps and lets refusals override until disconnect", () => {
    const computerDeps = harnessComputerDeps({
      get: (nodeId) =>
        nodeId === "node-48"
          ? ({
              nodeId,
              connId: "conn-48",
              displayName: "PC-48",
              platform: "linux",
              caps: ["sidekick.process:stream", "sidekick.process:stream-limit:48"],
              commands: [
                "process.stream.open",
                "process.stream.write",
                "process.stream.close",
                "process.stream.kill",
                "process.stream.key.put",
                "process.stream.key.remove",
              ],
            } as never)
          : nodeId === "node-legacy"
            ? ({
                nodeId,
                connId: "conn-16",
                displayName: "PC-16",
                platform: "linux",
                caps: ["sidekick.process:stream"],
                commands: ["process.stream.open"],
              } as never)
            : undefined,
      invoke: async () => ({ ok: true }),
    });
    const rt = new ArcHarnessRuntime({
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 0,
      doneProcessIdleMs: 0,
      ownProcessIdleSweepMs: 60 * 60_000,
      computer: computerDeps,
    });
    runtime = rt;

    expect(computerDeps.facts("node-48").streamLimit).toBe(48);
    expect(computerDeps.facts("node-legacy").streamLimit).toBeUndefined();
    expect(rt.streamLimitCap("node-48")).toBe(48);
    expect(rt.streamLimitCap("node-legacy")).toBe(16);

    // Sidekick refusal carrying a lower limit overrides the advertised 48 until disconnect.
    recordNodeProcessStreamObservedLimit("node-48", 16);
    expect(rt.streamLimitCap("node-48")).toBe(16);
    notifyNodeProcessStreamNodeDisconnected("node-48");
    expect(rt.streamLimitCap("node-48")).toBe(48);
  });

  it("queues explicit-resume initializeSession in the per-computer FIFO and cleans up on abort, timeout, disconnect, and real caller open", async () => {
    const RES_AGENT = "agy-resume-fifo";
    const RES_SEAT = "machine:pc-resume-fifo";
    const NODE_RES = "node-pc-resume";
    const S_RESUME = `agent:${RES_AGENT}:acp:88888888-8888-4888-8888-888888888888`;
    const S_ABORT = `agent:${RES_AGENT}:acp:99999999-9999-4999-8999-999999999999`;
    const S_STOP = `agent:${RES_AGENT}:acp:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
    const S_TIMEOUT = `agent:${RES_AGENT}:acp:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`;
    const S_DC = `agent:${RES_AGENT}:acp:cccccccc-cccc-4ccc-8ccc-cccccccccccc`;
    const S_CALLER = `agent:${RES_AGENT}:acp:dddddddd-dddd-4ddd-8ddd-dddddddddddd`;

    await setAgentHarness({
      ...defaultAgentHarnessRow(RES_AGENT, "codex"),
      seat: { resource: RES_SEAT, seats: 4, onFull: "queue" },
    });
    for (const sk of [S_RESUME, S_ABORT, S_STOP, S_TIMEOUT, S_DC, S_CALLER]) {
      seedEndpoint(sk);
    }

    const logPath = path.join(dir, "acp-explicit-resume-fifo.jsonl");
    const computerHome = path.join(dir, "computer-home-resume");
    const workdir = path.join(computerHome, ".player-one", "agents", "resume-pc");
    fs.mkdirSync(workdir, { recursive: true });

    let connected = true;
    const computer = { name: "PC", nodeId: NODE_RES, reach: "computer" as const };
    const localTransport = new LocalProcessTransport();
    let streamSeq = 0;
    const streamTrackingTransport: AcpTransport = {
      async open(launch: AcpLaunch) {
        streamSeq += 1;
        const streamId = `resume-stream-${streamSeq}`;
        const ch = await localTransport.open(launch);
        const release = registerNodeProcessStream(streamId, {
          nodeId: NODE_RES,
          onOutput: () => {},
          onExit: () => {},
          onBroken: () => {},
          ...(launch.holder ? { holder: launch.holder } : {}),
        });
        let released = false;
        const free = () => {
          if (released) {
            return;
          }
          released = true;
          release();
          notifyNodeProcessStreamSlotFreed(NODE_RES);
        };
        void ch.exited.finally(free);
        const origStop = ch.stop.bind(ch);
        return Object.assign(Object.create(Object.getPrototypeOf(ch)), ch, {
          stop: async () => {
            try {
              await origStop();
            } finally {
              free();
            }
          },
        }) as AcpChannel;
      },
    };
    const activeRuntime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 0,
      doneProcessIdleMs: 0,
      ownProcessIdleSweepMs: 60 * 60_000,
      streamLimitCap: 1,
      computer: {
        transport: () => streamTrackingTransport,
        facts: () => ({ connected, platform: "linux", displayName: computer.name, relay: true }),
        publicEndpoints: () => ({
          anthropic: "https://example.test/proxy/anthropic",
          openai: "https://example.test/proxy/openai/v1",
        }),
        ensureHome: async () => workdir,
        writeFolder: async ({ harness, folder, files }) => {
          const target = path.join(computerHome, ".player-one", "harnesses", harness, ...folder.split("/"));
          fs.mkdirSync(target, { recursive: true, mode: 0o700 });
          for (const [name, content] of Object.entries(files)) {
            fs.writeFileSync(path.join(target, name), content, { mode: 0o600 });
          }
          return target;
        },
      },
    });
    runtime = activeRuntime;
    registerAcpRuntimeBackend({ id: "arc", runtime: activeRuntime });
    const cfg: PlayerOneConfig = {
      acp: { enabled: true, backend: "arc", dispatch: { enabled: true } },
    };

    const persisted = new Map<string, Record<string, unknown>>();
    const makeManager = (streamSlotWaitMs = 5_000, streamSlotPollMs = 5_000) =>
      new AcpSessionManager({
        ...DEFAULT_DEPS,
        streamSlotWaitMs,
        streamSlotPollMs,
        readSessionEntry: ({ cfg: readCfg, sessionKey }) => {
          const entry = persisted.get(sessionKey);
          return entry
            ? ({ cfg: readCfg, storePath: "", sessionKey, storeSessionKey: sessionKey, entry, acp: entry.acp } as never)
            : null;
        },
        upsertSessionMeta: async ({ sessionKey, mutate, sessionTarget }) => {
          const current = persisted.get(sessionKey) as { acp?: unknown; sessionTarget?: unknown } | undefined;
          const nextAcp = mutate(current?.acp as never, current as never);
          if (nextAcp === undefined) {
            return current as never;
          }
          const preservedTarget = sessionTarget ?? current?.sessionTarget;
          const row = {
            sessionId: `sid-${sessionKey}`,
            updatedAt: Date.now(),
            acp: nextAcp,
            ...(preservedTarget ? { sessionTarget: preservedTarget } : {}),
          };
          persisted.set(sessionKey, row);
          return row as never;
        },
        listAcpSessions: async () => [],
        requireRuntimeBackend: () => ({ id: "arc", runtime: activeRuntime }),
        harnessEndpoint: {
          ...DEFAULT_DEPS.harnessEndpoint,
          routingAccount: async () => "routes",
          wasRouted: async () => true,
          servedModels: async () => ({ main: "gpt-5.4", served: [] }),
          stopOf: async () => undefined,
          ensureKey: async () => true,
          endKey: async () => {},
        },
        harnessSessionStart: async ({ cwd }) => ({
          cwd: cwd ?? workdir,
          additionalDirectories: [],
          readOnly: false,
          computer,
        }),
        harnessAgentRouting: async () => ({ machine: "pc" }),
      });

    const manager = makeManager();

    // First create a real ACP session id on S_RESUME, then close it so we can explicitly resume it at cap.
    await manager.initializeSession({ cfg, sessionKey: S_RESUME, agent: "codex", mode: "persistent", cwd: workdir });
    await manager.runTurn({ cfg, sessionKey: S_RESUME, text: "seed", mode: "prompt", requestId: "req-seed" });
    const storedAcp = persisted.get(S_RESUME)?.acp as
      | { identity?: { acpxSessionId?: string; agentSessionId?: string } }
      | undefined;
    const storedResumeId =
      storedAcp?.identity?.agentSessionId ?? storedAcp?.identity?.acpxSessionId ?? "fake-session-1";
    await manager.closeSession({ cfg, sessionKey: S_RESUME, reason: "reaped" });
    expect(nodeProcessStreamCountForNode(NODE_RES)).toBe(0);

    // Occupy the sole stream slot with a busy holder.
    let releaseBlocker = registerNodeProcessStream("resume-blocker-1", {
      nodeId: NODE_RES,
      onOutput: () => {},
      onExit: () => {},
      onBroken: () => {},
      holder: { owner: "agent:existing:busy" },
    });

    // 1. Explicit-resume initializeSession at cap queues in FIFO, surfaces waiting shape, and succeeds once slot frees.
    const seenWaits: Array<{
      resource: string;
      seats: number;
      held: number;
      position: number;
      ahead: number;
      message: string;
    }> = [];
    const resuming = manager.initializeSession({
      cfg,
      sessionKey: S_RESUME,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
      resumeSessionId: storedResumeId,
      onWaiting: (wait) => {
        seenWaits.push(wait);
      },
    });
    await vi.waitFor(() => expect(nodeProcessStreamQueueLength(NODE_RES)).toBe(1));
    expect(seenWaits).toEqual([
      expect.objectContaining({
        resource: `stream:${NODE_RES}`,
        seats: 1,
        held: 1,
        position: 1,
        ahead: 0,
        message: "waiting for a stream slot on PC (1/1 streams in use); 0 ahead",
      }),
    ]);

    releaseBlocker();
    notifyNodeProcessStreamSlotFreed(NODE_RES);
    const resumedInit = await resuming;
    expect(resumedInit.seatWait).toBeUndefined();
    expect(nodeProcessStreamQueueLength(NODE_RES)).toBe(0);
    expect(nodeProcessStreamCountForNode(NODE_RES)).toBe(1);
    await manager.closeSession({ cfg, sessionKey: S_RESUME, reason: "done" });
    expect(nodeProcessStreamCountForNode(NODE_RES)).toBe(0);

    // Re-occupy the sole stream slot for abort, cancelTurnForStop, timeout, disconnect, and real-caller tests.
    releaseBlocker = registerNodeProcessStream("resume-blocker-2", {
      nodeId: NODE_RES,
      onOutput: () => {},
      onExit: () => {},
      onBroken: () => {},
      holder: { owner: "agent:existing:busy" },
    });

    // 2. Caller signal abort while queued leaves zero leaked seat, stream, or FIFO entry.
    const ac = new AbortController();
    const abortedResume = manager.initializeSession({
      cfg,
      sessionKey: S_ABORT,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
      resumeSessionId: storedResumeId,
      signal: ac.signal,
    });
    await vi.waitFor(() => expect(nodeProcessStreamQueueLength(NODE_RES)).toBe(1));
    ac.abort();
    await expect(abortedResume).rejects.toThrow(/aborted/i);
    expect(nodeProcessStreamQueueLength(NODE_RES)).toBe(0);
    expect(await lockStatus(RES_SEAT)).toEqual([]);

    // 3. cancelTurnForStop aborts a queued explicit-resume initializeSession cleanly.
    const stoppedResume = manager.initializeSession({
      cfg,
      sessionKey: S_STOP,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
      resumeSessionId: storedResumeId,
    });
    await vi.waitFor(() => expect(nodeProcessStreamQueueLength(NODE_RES)).toBe(1));
    expect(manager.cancelTurnForStop(S_STOP)).toBe(true);
    await expect(stoppedResume).rejects.toThrow(/aborted/i);
    expect(nodeProcessStreamQueueLength(NODE_RES)).toBe(0);
    expect(await lockStatus(RES_SEAT)).toEqual([]);

    // 4. Timeout fails naming holders and frees seat + FIFO cleanly.
    const shortManager = makeManager(40, 10);
    await expect(
      shortManager.initializeSession({
        cfg,
        sessionKey: S_TIMEOUT,
        agent: "codex",
        mode: "persistent",
        cwd: workdir,
        resumeSessionId: storedResumeId,
      }),
    ).rejects.toThrow(/agent:existing:busy/i);
    expect(nodeProcessStreamQueueLength(NODE_RES)).toBe(0);
    expect(await lockStatus(RES_SEAT)).toEqual([]);

    // 5. Real caller (`openHarnessAgentChat`) opens cleanly at cap without hanging past the wait budget.
    const callerOpening = await openHarnessAgentChat(
      {
        cfg,
        sessionKey: S_CALLER,
        readEntry: () => persisted.get(S_CALLER) as never,
        byPerson: true,
      },
      {
        initialize: async (p) => {
          const res = await manager.initializeSession({
            cfg: p.cfg,
            sessionKey: p.sessionKey,
            agent: p.agent,
            mode: "persistent",
            cwd: p.cwd,
          });
          expect(res.seatWait).toMatchObject({
            resource: `stream:${NODE_RES}`,
            message: "waiting for a stream slot on PC (1/1 streams in use); 0 ahead",
          });
        },
        models: async () => ({ available: ["gpt-5.4"], main: "gpt-5.4", served: ["gpt-5.4"] }) as never,
        stampOperatorOrigin: async () => {},
      },
    );
    expect(callerOpening).toMatchObject({ kind: "opened" });
    await manager.closeSession({ cfg, sessionKey: S_CALLER, reason: "done" });

    // 6. Computer disconnect while queued fails promptly and cleans up seat + FIFO.
    const dcResume = manager.initializeSession({
      cfg,
      sessionKey: S_DC,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
      resumeSessionId: storedResumeId,
    });
    await vi.waitFor(() => expect(nodeProcessStreamQueueLength(NODE_RES)).toBe(1));
    connected = false;
    notifyNodeProcessStreamNodeDisconnected(NODE_RES);
    await expect(dcResume).rejects.toThrow(/PC disconnected/i);
    expect(nodeProcessStreamQueueLength(NODE_RES)).toBe(0);
    expect(await lockStatus(RES_SEAT)).toEqual([]);

    releaseBlocker();
    expect(nodeProcessStreamCountForNode(NODE_RES)).toBe(0);
  });

  it("releases a seat promoted during explicit-resume wait, clears the session row waiting status on stream timeout, and releases reservations on failed open", async () => {
    const AGENT_M = "agy-explicit-resume-mut";
    const RES_M = "machine:pc-explicit-resume-mut";
    const NODE_M = "node-pc-explicit-resume-mut";
    const S_HOLDER = `agent:${AGENT_M}:acp:20202020-2020-4020-8020-202020202020`;
    const S_RES = `agent:${AGENT_M}:acp:21212121-2121-4121-8121-212121212121`;
    const S_FAIL_OPEN = `agent:${AGENT_M}:acp:22222222-2222-4222-8222-222222222223`;

    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_M, "codex"),
      seat: { resource: RES_M, seats: 1, onFull: "queue" },
    });
    seedEndpoint(S_RES);
    seedEndpoint(S_FAIL_OPEN);

    const logPath = path.join(dir, "acp-explicit-resume-mut.jsonl");
    const computerHome = path.join(dir, "computer-home-explicit-resume-mut");
    const workdir = path.join(computerHome, ".player-one", "agents", "explicit-resume-mut");
    fs.mkdirSync(workdir, { recursive: true });

    const computer = { name: "PC", nodeId: NODE_M, reach: "computer" as const };
    const localTransport = new LocalProcessTransport();
    let failOpen = false;
    const transport: AcpTransport = {
      async open(launch: AcpLaunch) {
        if (failOpen) {
          throw new Error("simulated open failure");
        }
        return await localTransport.open(launch);
      },
    };
    const activeRuntime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 0,
      doneProcessIdleMs: 0,
      ownProcessIdleSweepMs: 60 * 60_000,
      streamLimitCap: 1,
      computer: {
        transport: () => transport,
        facts: () => ({ connected: true, platform: "linux", displayName: computer.name, relay: true }),
        publicEndpoints: () => ({
          anthropic: "https://example.test/proxy/anthropic",
          openai: "https://example.test/proxy/openai/v1",
        }),
        ensureHome: async () => workdir,
        writeFolder: async ({ harness, folder, files }) => {
          const target = path.join(computerHome, ".player-one", "harnesses", harness, ...folder.split("/"));
          fs.mkdirSync(target, { recursive: true, mode: 0o700 });
          for (const [name, content] of Object.entries(files)) {
            fs.writeFileSync(path.join(target, name), content, { mode: 0o600 });
          }
          return target;
        },
      },
    });
    runtime = activeRuntime;
    registerAcpRuntimeBackend({ id: "arc", runtime: activeRuntime });
    const cfg: PlayerOneConfig = {
      acp: { enabled: true, backend: "arc", dispatch: { enabled: true } },
    };

    // Seed a real SessionStore row so writeSeatWaitRowStatus and clearSeatWaitRowStatus mutate SQLite.
    const { storePath } = resolveSessionStorePathForAcp({ cfg, sessionKey: S_RES });
    await SessionStore.mutate(storePath, S_RES, () => ({
      sessionId: `sid-${S_RES}`,
      updatedAt: Date.now(),
    }));

    const manager = new AcpSessionManager({
      ...DEFAULT_DEPS,
      streamSlotWaitMs: 80,
      streamSlotPollMs: 10,
      readSessionEntry: ({ cfg: readCfg, sessionKey }) => {
        const entry = SessionStore.get(storePath, sessionKey);
        return entry
          ? ({ cfg: readCfg, storePath, sessionKey, storeSessionKey: sessionKey, entry, acp: entry.acp } as never)
          : null;
      },
      upsertSessionMeta: async ({ sessionKey, mutate }) => {
        const entry = SessionStore.get(storePath, sessionKey);
        const nextAcp = mutate(entry?.acp as never, entry as never);
        if (nextAcp === undefined) {
          return entry as never;
        }
        return (await SessionStore.mutate(storePath, sessionKey, (current) => ({
          sessionId: current?.sessionId ?? `sid-${sessionKey}`,
          updatedAt: Date.now(),
          ...current,
          acp: nextAcp ?? undefined,
        }))) as never;
      },
      listAcpSessions: async () => [],
      requireRuntimeBackend: () => ({ id: "arc", runtime: activeRuntime }),
      harnessEndpoint: {
        ...DEFAULT_DEPS.harnessEndpoint,
        routingAccount: async () => "routes",
        wasRouted: async () => true,
        servedModels: async () => ({ main: "gpt-5.4", served: [] }),
        stopOf: async () => undefined,
        ensureKey: async () => true,
        endKey: async () => {},
      },
      harnessSessionStart: async ({ cwd }) => ({
        cwd: cwd ?? workdir,
        additionalDirectories: [],
        readOnly: false,
        computer,
      }),
      harnessAgentRouting: async () => ({ machine: "pc" }),
    });

    // Hold the 1-place machine seat and the sole stream slot before explicit resume starts.
    expect((await claimHarnessSeatForStart({ sessionKey: S_HOLDER })).status).toBe("held");
    const releaseBlocker = registerNodeProcessStream("mut-stream-blocker", {
      nodeId: NODE_M,
      onOutput: () => {},
      onExit: () => {},
      onBroken: () => {},
      holder: { owner: "agent:existing:busy" },
    });

    const seenWaits: Array<{ resource: string; message: string }> = [];
    const resuming = manager.initializeSession({
      cfg,
      sessionKey: S_RES,
      agent: "codex",
      mode: "persistent",
      cwd: workdir,
      resumeSessionId: "stored-resume-id",
      onWaiting: (wait) => {
        seenWaits.push({ resource: wait.resource, message: wait.message });
      },
    });

    // S_RES queues on the 1-place machine seat first and stamps waiting status on its real SessionStore row.
    await vi.waitFor(() => expect(seenWaits.some((w) => w.resource === RES_M)).toBe(true));
    expect(SessionStore.get(storePath, S_RES)?.status).toBe("waiting");

    // Releasing S_HOLDER promotes S_RES to the seat (bumping its seat generation); S_RES then queues on the
    // full stream slot, stamps stream waiting status on the row, and times out after the short wait budget.
    await releaseHarnessSeat({ sessionKey: S_HOLDER, why: "done" });
    await expect(resuming).rejects.toThrow(/agent:existing:busy/i);

    expect(seenWaits.map((w) => w.resource)).toEqual([RES_M, `stream:${NODE_M}`]);
    expect(nodeProcessStreamQueueLength(NODE_M)).toBe(0);
    // Kills Ma: promoted seat generation must be released on stream timeout.
    expect(await lockStatus(RES_M)).toEqual([]);
    // Kills Mc: waiting status and statusLine written to the real session row must be cleared on stream timeout.
    expect(SessionStore.get(storePath, S_RES)?.status).toBeUndefined();
    expect(SessionStore.get(storePath, S_RES)?.statusLine).toBeUndefined();

    // Free the blocker and verify a granted stream reservation is released immediately in finally when
    // runtime.ensureSession fails before registering a stream (kills Mb).
    releaseBlocker();
    failOpen = true;
    await expect(
      manager.initializeSession({
        cfg,
        sessionKey: S_FAIL_OPEN,
        agent: "codex",
        mode: "persistent",
        cwd: workdir,
        resumeSessionId: "stored-resume-id",
      }),
    ).rejects.toThrow(/simulated open failure/i);
    expect(
      previewNodeProcessStreamWait({
        nodeId: NODE_M,
        computerName: computer.name,
        owner: "agent:other:session",
        cap: 1,
      }).waiting,
    ).toBe(false);
    expect(await lockStatus(RES_M)).toEqual([]);
  });

  it("does not promote or start a seat-waiting turn when ArcHarnessRuntime.stop() runs during shutdown", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });
    const logPath = path.join(dir, "shutdown-waiter.jsonl");
    const workdir = path.join(dir, "shutdown-workdir");
    fs.mkdirSync(workdir, { recursive: true });
    seedEndpoint(SESSION_1);
    runtime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 60_000,
      doneProcessIdleMs: 60_000,
      ownProcessIdleSweepMs: 60 * 60_000,
    });
    const h1 = await runtime.ensureSession({ sessionKey: SESSION_1, agent: "codex", mode: "persistent", cwd: workdir });
    await runTurn(runtime, h1, "hold-seat");
    expect((await lockStatus(RESOURCE)).map((r) => [r.sessionKey, r.state])).toEqual([[SESSION_1, "held"]]);

    const cfg: PlayerOneConfig = {
      acp: { enabled: true, backend: "arc", dispatch: { enabled: true } },
    };
    const { storePath } = resolveSessionStorePathForAcp({ cfg, sessionKey: SESSION_2 });
    await SessionStore.mutate(storePath, SESSION_2, () => ({
      sessionId: "sid-shutdown-waiter",
      updatedAt: Date.now(),
      acp: {
        backend: "arc",
        agent: "codex",
        runtimeSessionName: "sid-shutdown-waiter",
        mode: "persistent",
        state: "idle",
        lastActivityAt: Date.now(),
      },
    }));

    const requireRuntimeBackend = vi.fn(() => {
      throw new Error("shutdown must not resolve runtime backend for a seat-waiting turn");
    });
    const manager = new AcpSessionManager({
      ...DEFAULT_DEPS,
      readSessionEntry: ({ cfg: readCfg, sessionKey }) => {
        const entry = SessionStore.get(storePath, sessionKey);
        return entry
          ? ({ cfg: readCfg, storePath, sessionKey, storeSessionKey: sessionKey, entry, acp: entry.acp } as never)
          : null;
      },
      upsertSessionMeta: async ({ sessionKey, mutate }) => {
        const entry = SessionStore.get(storePath, sessionKey);
        const nextAcp = mutate(entry?.acp as never, entry as never);
        if (nextAcp === undefined) {
          return entry as never;
        }
        return (await SessionStore.mutate(storePath, sessionKey, (current) => ({
          sessionId: current?.sessionId ?? `sid-${sessionKey}`,
          updatedAt: Date.now(),
          ...current,
          acp: nextAcp ?? undefined,
        }))) as never;
      },
      requireRuntimeBackend,
    });

    let waitingSeen = false;
    const turnOutcome = manager
      .runTurn({
        cfg,
        sessionKey: SESSION_2,
        text: "First task before restart",
        mode: "prompt",
        requestId: "req-shutdown-waiter",
        onEvent: (event) => {
          if (event.type === "status") {
            waitingSeen = true;
          }
        },
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    await vi.waitFor(() => expect(waitingSeen).toBe(true));

    markGatewayDraining("restart");
    unregisterAcpRuntimeBackend("arc");
    try {
      await runtime.stop();
      const caught = await turnOutcome;
      expect(caught).toBeInstanceOf(Error);
      expect(isGatewayDrainingError((caught as { cause?: unknown }).cause)).toBe(true);
      expect(requireRuntimeBackend).not.toHaveBeenCalled();
      expect(await lockStatus(RESOURCE)).toEqual([]);
    } finally {
      resetAllLanes();
    }
  });

  it("rejects with GatewayDrainingError and releases its lock if a waiter is promoted while draining", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_ID, "codex"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });
    expect((await claimHarnessSeatForStart({ sessionKey: SESSION_1 })).status).toBe("held");

    let waitingSeen = false;
    const onGranted = vi.fn();
    const waitOutcome = acquireHarnessSeatForProcess({
      sessionKey: SESSION_2,
      onWaiting: () => {
        waitingSeen = true;
      },
      onGranted,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(waitingSeen).toBe(true));

    markGatewayDraining("restart");
    try {
      // Simulate the held session exiting first, promoting SESSION_2 while the gateway is draining.
      await releaseHarnessSeat({ sessionKey: SESSION_1, resource: RESOURCE, why: "process-lost" });
      const caught = await waitOutcome;
      expect(isGatewayDrainingError(caught)).toBe(true);
      expect(onGranted).not.toHaveBeenCalled();
      expect(await lockStatus(RESOURCE)).toEqual([]);
    } finally {
      resetAllLanes();
    }
  });
});
