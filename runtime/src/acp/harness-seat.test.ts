import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHarnessBlock } from "../agents/agent-harness/creation.js";
import { defaultAgentHarnessRow, getAgentHarness, setAgentHarness } from "../agents/agent-harness/store.js";
import { planHarnessUpdate } from "../agents/agent-harness/update.js";
import { CODEX_HARNESS, type HarnessDefinition } from "../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../config/config.js";
import { maybeMarkHarnessDoneAtRunEnd } from "../gateway/harness-done-reap.js";
import { setLockServiceDepsForTests } from "../locks/service-state.js";
import { claimLock, lockStatus, releaseLock } from "../locks/service.js";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
} from "../mcp-server/harness-session/credential.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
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
  reconcileStaleHarnessSeatsOnBoot,
  releaseHarnessSeat,
  resetHarnessSeatRegistryForTests,
} from "./harness-seat.js";
import { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } from "./runtime/registry.js";
import type { AcpRuntimeEvent, AcpRuntimeHandle } from "./runtime/types.js";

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
    await expect(waiter).resolves.toEqual({ acquired: true, resource: RESOURCE });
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
    runtime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? fakeCodexDefinition(logPath) : undefined),
      transport: spyTransport,
      sharedProcessCwd: () => dir,
      ownProcessIdleMs: 0,
      doneProcessIdleMs: 0,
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
    await expect(waiter).resolves.toEqual({ acquired: true, resource: RESOURCE });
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
      readSessionEntry: ({ sessionKey }) => persisted.get(sessionKey) as never,
      upsertSessionMeta: async ({ sessionKey, mutate }) => {
        const current = persisted.get(sessionKey) as { acp?: unknown } | undefined;
        const nextAcp = mutate(current?.acp as never, current as never);
        const row = { sessionId: `sid-${sessionKey}`, updatedAt: Date.now(), acp: nextAcp };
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
      readOpenWaits: () => [],
      liveness: () => ({ alive: true as const }),
      activeRunNotices: () => 0,
      pendingWork: async () => [] as const,
      markDoneIdle: (key: string) => {
        marked.push(key);
        return true;
      },
    };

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

  it("disables done-session fast reaping when doneProcessIdleMs is 0", async () => {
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
});
