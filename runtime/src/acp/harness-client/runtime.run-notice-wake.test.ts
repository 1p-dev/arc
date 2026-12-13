// End-to-end run_notice delivery into a coding harness (T-1201):
// 1. An own-process harness session whose adapter process was reaped for idleness (#1251) respawns, resumes, and
//    receives the `run-result` prompt when the notice arrives.
// 2. An own-process harness session whose turn is still open receives the `run-result` immediately via mid-turn
//    `session/prompt` steering instead of blocking behind the open turn.
// 3. When delivery cannot complete (for example, respawn/turn fails across attempts), the gateway logs
//    `evt=run-notice-delivery-failed` and notifies the session's lead.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANTIGRAVITY_HARNESS,
  CLAUDE_HARNESS,
  CODEX_HARNESS,
  type HarnessDefinition,
} from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { runResultDelivery } from "../../run-notice/notice.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import { resetHarnessTurnOriginsForTests, withHarnessTurnOrigin } from "../control-plane/harness-turn-origin.js";
import { handOverHash } from "../control-plane/manager.hand-over-meta.js";
import type { AcpSessionManager as AcpSessionManagerType } from "../control-plane/manager.js";
import type { AcpSessionManagerDeps } from "../control-plane/manager.types.js";
import { buildHarnessSystemNoticeText } from "../harness-system-notice.js";
import type { AcpRuntimeEvent } from "../runtime/types.js";
import { ArcHarnessRuntime } from "./runtime.js";

const FAKE_AGENT = path.join(path.dirname(fileURLToPath(import.meta.url)), "test-fixtures", "fake-acp-agent.mjs");
const KEY = "agent:agy-pc:acp:bd81cd28-335f-4695-9ac6-d3d110967d89";
const LEAD = "agent:arc-manager:subagent:lead";
const cfg: PlayerOneConfig = {
  acp: { enabled: true, backend: "arc", dispatch: { enabled: true } },
  agents: { list: [{ id: "arc-manager", default: true }, { id: "agy-pc" }] },
};

const hoisted = vi.hoisted(() => ({
  manager: undefined as AcpSessionManagerType | undefined,
  meta: undefined as SessionAcpMeta | undefined,
  readSessionEntry: undefined as (() => unknown) | undefined,
}));

vi.mock("../control-plane/manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../control-plane/manager.js")>();
  return {
    ...actual,
    getAcpSessionManager: () => hoisted.manager as AcpSessionManagerType,
  };
});

vi.mock("../runtime/session-meta.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime/session-meta.js")>()),
  readAcpSessionEntry: (params: { sessionKey: string }) =>
    params.sessionKey === KEY ? hoisted.readSessionEntry?.() : undefined,
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: (sessionKey: string) => {
    if (sessionKey === KEY) {
      return {
        cfg,
        entry: {
          sessionId: "s-agy-1",
          updatedAt: Date.now(),
          spawnedBy: LEAD,
          label: "worker-1",
          ...(hoisted.meta ? { acp: hoisted.meta } : {}),
        },
        canonicalKey: KEY,
        storePath: "missing-sessions.db",
      };
    }
    return {
      cfg,
      entry: { sessionId: `session-${sessionKey}`, updatedAt: Date.now() },
      canonicalKey: sessionKey,
      storePath: "missing-sessions.db",
    };
  },
}));

vi.mock("../../agents/session-agent-authority.js", () => ({
  isAuthorizedSessionAgent: () => true,
}));

vi.mock("../../agents/harness-permissions/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/harness-permissions/index.js")>()),
  harnessAgentUseRefusal: () => Promise.resolve(undefined),
}));

const { AcpSessionManager } = await import("../control-plane/manager.js");
const { createGatewaySessionInputDeliveryService } = await import("../../agents/session-input/gateway.js");
const { createSessionInputQueueStore } = await import("../../agents/session-input/store.js");

let dir: string;
let logPath: string;
let runtime: ArcHarnessRuntime | undefined;
let savedStateDir: string | undefined;
const databases: Array<{ close(): void }> = [];

function logged(method: string): Array<{ pid: number; params: Record<string, unknown> }> {
  if (!fs.existsSync(logPath)) {
    return [];
  }
  return fs
    .readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { pid: number; method: string; params: Record<string, unknown> })
    .filter((entry) => entry.method === method);
}

function resumes(): Array<{ pid: number; params: Record<string, unknown> }> {
  return [...logged("session/resume"), ...logged("session/load")];
}

function readReceiptOutcome(
  db: InstanceType<ReturnType<typeof requireNodeSqlite>["DatabaseSync"]>,
  sessionKey: string,
  idempotencyKey: string,
): string | undefined {
  const row = db
    .prepare("SELECT outcome FROM session_input_receipts WHERE session_key = ? AND idempotency_key = ?")
    .get(sessionKey, idempotencyKey) as { outcome?: string } | undefined;
  return row?.outcome;
}

function setupHarness(now: () => number, opts: { claudeToolCut?: boolean } = {}) {
  const workdir = path.join(dir, "work");
  fs.mkdirSync(workdir, { recursive: true });
  const definition: HarnessDefinition = opts.claudeToolCut
    ? {
        ...CLAUDE_HARNESS,
        acp: {
          ...CLAUDE_HARNESS.acp,
          command: `${process.execPath} ${FAKE_AGENT} --steering --log ${logPath}`,
        },
      }
    : {
        ...CODEX_HARNESS,
        acp: {
          ...CODEX_HARNESS.acp,
          command: `${process.execPath} ${FAKE_AGENT} --prompt-steering --log ${logPath}`,
          steering: ANTIGRAVITY_HARNESS.acp.steering,
        },
      };
  const harnessAgent = opts.claudeToolCut ? "claude" : "codex";
  runtime = new ArcHarnessRuntime({
    definitionOf: (agent) => (agent === harnessAgent || agent === "agy-pc" ? definition : undefined),
    sharedProcessCwd: () => workdir,
    ownProcessIdleMs: 20 * 60_000,
    ownProcessIdleSweepMs: 60_000,
    now,
  });

  hoisted.meta = {
    backend: "arc",
    agent: harnessAgent,
    runtimeSessionName: KEY,
    mode: "persistent",
    cwd: workdir,
    state: "idle",
    lastActivityAt: now(),
  };

  const entry = () => ({
    cfg,
    storePath: path.join(dir, "sessions.db"),
    sessionKey: KEY,
    storeSessionKey: KEY,
    ...(hoisted.meta ? { acp: hoisted.meta } : {}),
    entry: {
      sessionId: "s-agy-1",
      updatedAt: now(),
      spawnedBy: LEAD,
      label: "worker-1",
      ...(hoisted.meta ? { acp: hoisted.meta } : {}),
    },
  });
  hoisted.readSessionEntry = entry;

  const deps: AcpSessionManagerDeps = {
    listAcpSessions: vi.fn(() => Promise.resolve([])),
    readSessionEntry: vi.fn(() => entry()) as never,
    upsertSessionMeta: vi.fn(
      (params: { mutate: (current: SessionAcpMeta | undefined, e: unknown) => SessionAcpMeta | null | undefined }) => {
        const next = params.mutate(hoisted.meta, entry());
        if (next) {
          hoisted.meta = next;
        }
        return Promise.resolve(next ? { ...entry(), acp: next } : null);
      },
    ) as never,
    requireRuntimeBackend: vi.fn(() => ({ id: "arc", runtime: runtime as ArcHarnessRuntime })),
    isInArc: vi.fn(() => Promise.resolve(false)),
    loadArcWorkerSkill: vi.fn(() => Promise.resolve(undefined)),
    harnessEndpoint: {
      routingAccount: vi.fn(() => Promise.resolve("routes" as const)),
      wasRouted: vi.fn(() => Promise.resolve(true)),
      servedModels: vi.fn(() => Promise.resolve({ main: undefined, served: [] })),
      ensureKey: vi.fn(({ sessionKey, harness }: { sessionKey: string; harness: string }) => {
        holdHarnessSessionKey({
          keyId: `k-${sessionKey}`,
          sessionKey,
          harness,
          access: {
            token: "ehk-run-notice-wake-fixture", // secret-scan-ok: a fixture, no real key
            endpoints: { anthropic: "http://127.0.0.1:9/anthropic", openai: "http://127.0.0.1:9/openai/v1" },
          },
        });
        return Promise.resolve(true);
      }),
      endKey: vi.fn(() => Promise.resolve()),
    },
    harnessSessionStart: vi.fn(() =>
      Promise.resolve({
        cwd: workdir,
        additionalDirectories: [],
        readOnly: false,
        handOver: { text: "# You are worker-1", hash: handOverHash("# You are worker-1") },
      }),
    ),
    harnessAgentRouting: vi.fn(() => Promise.resolve(undefined)),
  };

  const manager = new AcpSessionManager(deps);
  hoisted.manager = manager;
  return { manager, runtime, workdir };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-run-notice-wake-"));
  logPath = path.join(dir, "agent.jsonl");
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = path.join(dir, "state");
  resetHarnessSessionKeysForTests();
  resetHarnessTurnOriginsForTests();
});

afterEach(async () => {
  await runtime?.stop();
  runtime = undefined;
  hoisted.manager = undefined;
  hoisted.meta = undefined;
  hoisted.readSessionEntry = undefined;
  resetHarnessTurnOriginsForTests();
  for (const db of databases.splice(0)) {
    db.close();
  }
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("run_notice wake for own-process harness sessions (T-1201)", () => {
  it("respawns an idle-reaped harness process and delivers the run-result prompt as a turn", async () => {
    let clock = Date.now();
    const { manager, runtime: rt } = setupHarness(() => clock);

    // Turn 1 runs on the initial process and ends cleanly.
    await manager.runTurn(
      withHarnessTurnOrigin(
        { cfg, sessionKey: KEY, text: "start remote check", mode: "prompt", requestId: "r-1" },
        { origin: "operator", passedOn: true },
      ),
    );
    const firstPid = logged("session/prompt")[0]?.pid;
    expect(firstPid).toBeDefined();
    expect((await rt.doctor()).message).toContain("1 adapter processes");

    // Idle reaper ends the own-process adapter while the coder waits on the remote run.
    clock += 25 * 60_000;
    expect(await rt.sweepIdleOwnProcesses()).toBe(1);
    expect((await rt.doctor()).message).toContain("0 adapter processes");

    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn: vi.fn() },
      subagent: { waitForRun: vi.fn(() => Promise.resolve({ status: "ok" as const })) },
      runFromStoredAuthority: async (params) => {
        const promptText = params.inputSystemEntry
          ? buildHarnessSystemNoticeText([params.inputSystemEntry])
          : params.message;
        const runId = params.idempotencyKey ?? "run-reaped";
        await manager.runTurn(
          withHarnessTurnOrigin(
            {
              cfg,
              sessionKey: params.sessionKey,
              text: promptText,
              mode: params.inputSystemEntry ? "steer" : "prompt",
              requestId: runId,
            },
            { origin: "operator", passedOn: true },
          ),
        );
        return { runId };
      },
      now: () => clock,
      processStartedAt: clock,
      pollIntervalMs: 10,
    });
    service.start();
    try {
      const delivery = runResultDelivery({
        endpointId: "whk_reaped",
        sessionKey: KEY,
        origin: "operator",
        result: { status: "pass", check: "tsgo", runner: "runner-a", rc: 0, log: "/logs/runner-a.log" },
      });
      await service.deliver(delivery);

      await vi.waitFor(() => {
        expect(readReceiptOutcome(db, KEY, delivery.idempotencyKey)).toBe("processed");
      });

      expect((await rt.doctor()).message).toContain("1 adapter processes");
      expect(resumes()).toHaveLength(1);
      const prompts = logged("session/prompt");
      expect(prompts).toHaveLength(2);
      expect(prompts[1]?.pid).not.toBe(firstPid);
      const secondPrompt = JSON.stringify(prompts[1]?.params.prompt);
      expect(secondPrompt).toMatch(/Arc ended your idle process, and has resumed your conversation in a new one/u);
      expect(secondPrompt).toContain("it passed (tsgo, on runner-a, exit code 0)");
      expect(secondPrompt).toContain("/logs/runner-a.log");
    } finally {
      service.stop();
    }
  });

  it("steers a run-result directly into an open running harness turn instead of blocking behind it", async () => {
    let clock = Date.now();
    const { manager } = setupHarness(() => clock);

    const turn1Events: AcpRuntimeEvent[] = [];
    const steeredRows: Array<Record<string, unknown>> = [];
    const turn1Abort = new AbortController();
    const turn1 = manager.runTurn(
      withHarnessTurnOrigin(
        {
          cfg,
          sessionKey: KEY,
          text: "start build box run #prompt-steerable",
          mode: "prompt",
          requestId: "r-open",
          signal: turn1Abort.signal,
          onEvent: (event) => void turn1Events.push(event),
          onSteered: (row) => {
            steeredRows.push(row);
          },
        },
        { origin: "operator", passedOn: true },
      ),
    );
    void turn1.catch(() => {});
    await vi.waitFor(() => expect(logged("session/prompt")).toHaveLength(1));

    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const runFromStoredAuthority = vi.fn(
      async (params: { idempotencyKey?: string; sessionKey: string; message: string }) => {
        const runId = params.idempotencyKey ?? "run-fallback";
        await manager.runTurn(
          withHarnessTurnOrigin(
            {
              cfg,
              sessionKey: params.sessionKey,
              text: params.message,
              mode: "steer",
              requestId: runId,
            },
            { origin: "operator", passedOn: true },
          ),
        );
        return { runId };
      },
    );
    const service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn: vi.fn() },
      subagent: { waitForRun: vi.fn(() => Promise.resolve({ status: "ok" as const })) },
      runFromStoredAuthority,
      now: () => clock,
      processStartedAt: clock,
      pollIntervalMs: 10,
    });
    service.start();
    try {
      const delivery = runResultDelivery({
        endpointId: "whk_open",
        sessionKey: KEY,
        origin: "operator",
        result: { status: "pass", check: "tsgo", runner: "runner-a", rc: 0, log: "/logs/runner-a.log" },
      });
      await service.deliver(delivery);

      // The run-result steers into the open turn immediately, settling both Turn 1 and the queue receipt.
      await vi.waitFor(() => {
        expect(readReceiptOutcome(db, KEY, delivery.idempotencyKey)).toBe("processed");
      });
      await turn1;

      expect(runFromStoredAuthority).not.toHaveBeenCalled();
      const prompts = logged("session/prompt");
      expect(prompts).toHaveLength(2);
      const steeredPrompt = JSON.stringify(prompts[1]?.params.prompt);
      expect(steeredPrompt).toContain("[System notice from Arc (run-result). Not the operator, and not your manager.]");
      expect(steeredPrompt).toContain("it passed (tsgo, on runner-a, exit code 0)");
      expect(steeredRows).toHaveLength(1);
      expect(steeredRows[0]).toMatchObject({
        role: "user",
        idempotencyKey: "run-result:whk_open",
        playerOneSystem: {
          type: "run-result",
          data: expect.objectContaining({
            endpointId: "whk_open",
            status: "pass",
            runner: "runner-a",
          }),
        },
      });
      const textChunks = turn1Events
        .filter((e): e is Extract<AcpRuntimeEvent, { type: "text_delta" }> => e.type === "text_delta")
        .map((e) => e.text)
        .join("");
      expect(textChunks).toContain("steered:");
      expect(textChunks).toContain("it passed (tsgo, on runner-a, exit code 0)");
    } finally {
      turn1Abort.abort();
      service.stop();
      await turn1.catch(() => {});
    }
  });

  it("logs evt=run-notice-delivery-failed and notifies the lead when a run-result cannot be delivered", async () => {
    let clock = Date.now();
    setupHarness(() => clock);

    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const warn = vi.fn();
    const leadDeliveries: Array<{ sessionKey: string; text: string }> = [];
    const service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn },
      subagent: { waitForRun: vi.fn(() => Promise.resolve({ status: "ok" as const })) },
      runFromStoredAuthority: (params) => {
        if (params.sessionKey === KEY) {
          return Promise.reject(new Error("ACP session respawn failed: computer offline"));
        }
        leadDeliveries.push({ sessionKey: params.sessionKey, text: params.message });
        return Promise.resolve({ runId: params.idempotencyKey ?? "lead-run-1" });
      },
      now: () => clock,
      processStartedAt: clock,
      maxAttempts: 1,
      retryDelayMs: () => 0,
      pollIntervalMs: 10,
    });
    service.start();
    try {
      const delivery = runResultDelivery({
        endpointId: "whk_dead",
        sessionKey: KEY,
        origin: "operator",
        result: {
          status: "fail",
          check: "vitest",
          runner: "runner-b",
          rc: 1,
          log: "/logs/runner-b.log",
        },
      });
      const queued = await service.deliver(delivery);

      await vi.waitFor(() => {
        expect(readReceiptOutcome(db, KEY, delivery.idempotencyKey)).toBe("dropped");
      });
      await vi.waitFor(() => {
        expect(readReceiptOutcome(db, LEAD, `${queued.deliveryId}:run-notice-lead-failed`)).toBe("processed");
      });

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `evt=run-notice-delivery-failed deliveryId=${queued.deliveryId} sessionKey=${KEY} endpointId=whk_dead attempts=1 lead=${LEAD}`,
        ),
      );
      expect(leadDeliveries).toHaveLength(1);
      expect(leadDeliveries[0]?.sessionKey).toBe(LEAD);
      expect(leadDeliveries[0]?.text).toContain("worker-1");
      expect(leadDeliveries[0]?.text).toContain("whk_dead");
      expect(leadDeliveries[0]?.text).toContain("/logs/runner-b.log");
    } finally {
      service.stop();
    }
  });

  // Review P3-1: with the open turn's own unsettled row holding the FIFO head, only `steerMode: "interrupt"` lets
  // the `run-result` bypass the occupied FIFO head and steer into the open turn.
  it("steers a run-result past an earlier unsettled FIFO row holding the session head (P3-1)", async () => {
    const clock = Date.now();
    const { manager } = setupHarness(() => clock);

    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const steeredRows: Array<Record<string, unknown>> = [];
    const turn1Abort = new AbortController();
    let releaseTurn1Wait: (() => void) | undefined;
    const turn1Wait = new Promise<void>((resolve) => {
      releaseTurn1Wait = resolve;
    });

    const service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn: vi.fn() },
      subagent: {
        waitForRun: vi.fn(async ({ runId }: { runId: string }) => {
          if (runId === "run-fifo-head") {
            await turn1Wait;
          }
          return { status: "ok" as const };
        }),
      },
      runFromStoredAuthority: (params) => {
        if (params.message.includes("#prompt-steerable")) {
          const turn = manager.runTurn(
            withHarnessTurnOrigin(
              {
                cfg,
                sessionKey: params.sessionKey,
                text: params.message,
                mode: "prompt",
                requestId: "run-fifo-head",
                signal: turn1Abort.signal,
                onSteered: (row) => {
                  steeredRows.push(row);
                },
              },
              { origin: "operator", passedOn: true },
            ),
          );
          void turn.finally(() => releaseTurn1Wait?.()).catch(() => {});
          return Promise.resolve({ runId: "run-fifo-head" });
        }
        return Promise.resolve({ runId: params.idempotencyKey ?? "run-fallback" });
      },
      now: () => clock,
      processStartedAt: clock,
      pollIntervalMs: 10,
    });
    service.start();
    try {
      // Row 1 holds the session's FIFO head while its turn stays open.
      await service.deliver({
        sessionKey: KEY,
        idempotencyKey: "turn-1-fifo-head",
        steerMode: "defer",
        input: {
          kind: "user",
          text: "start build box run #prompt-steerable",
          inputProvenance: { kind: "inter_session", sourceSessionKey: LEAD, origin: "operator" },
        },
      });
      await vi.waitFor(() => expect(logged("session/prompt")).toHaveLength(1));

      // Row 2 is the run-result: with `steerMode: "interrupt"`, the interrupt worker bypasses the occupied FIFO head.
      const delivery = runResultDelivery({
        endpointId: "whk_fifo_head",
        sessionKey: KEY,
        origin: "operator",
        result: { status: "pass", check: "tsgo", runner: "runner-a", rc: 0, log: "/logs/runner-a.log" },
      });
      await service.deliver(delivery);

      await vi.waitFor(() => {
        expect(readReceiptOutcome(db, KEY, delivery.idempotencyKey)).toBe("processed");
      });
      await vi.waitFor(() => {
        expect(readReceiptOutcome(db, KEY, "turn-1-fifo-head")).toBe("processed");
      });
      expect(logged("session/prompt")).toHaveLength(2);
      expect(steeredRows).toHaveLength(1);
    } finally {
      turn1Abort.abort();
      releaseTurn1Wait?.();
      service.stop();
    }
  });

  // Review P3-2: outside-origin (`api`) and unstamped `run-result` notices must be refused by the real origin gate
  // and never steer into an operator-origin running turn.
  it("refuses outside-origin and unstamped run-result steers through the real origin gate (P3-2)", async () => {
    const clock = Date.now();
    const { manager } = setupHarness(() => clock);

    const steeredRows: Array<Record<string, unknown>> = [];
    const turn1Abort = new AbortController();
    const turn1 = manager.runTurn(
      withHarnessTurnOrigin(
        {
          cfg,
          sessionKey: KEY,
          text: "start build box run #prompt-steerable",
          mode: "prompt",
          requestId: "r-origin-gate",
          signal: turn1Abort.signal,
          onSteered: (row) => {
            steeredRows.push(row);
          },
        },
        { origin: "operator", passedOn: true },
      ),
    );
    void turn1.catch(() => {});
    await vi.waitFor(() => expect(logged("session/prompt")).toHaveLength(1));

    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const infos: string[] = [];
    const service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn: vi.fn(), info: (msg: string) => void infos.push(msg) },
      subagent: { waitForRun: vi.fn(() => Promise.resolve({ status: "ok" as const })) },
      runFromStoredAuthority: vi.fn((params: { idempotencyKey?: string }) =>
        Promise.resolve({ runId: params.idempotencyKey ?? "fallback" }),
      ),
      now: () => clock,
      processStartedAt: clock,
      pollIntervalMs: 10,
    });
    service.start();
    try {
      const apiNotice = runResultDelivery({
        endpointId: "whk_api",
        sessionKey: KEY,
        origin: "api",
        originRecorded: true,
        result: { status: "pass", check: "tsgo", runner: "runner-a", rc: 0 },
      });
      const unstampedNotice = runResultDelivery({
        endpointId: "whk_unstamped",
        sessionKey: KEY,
        result: { status: "pass", check: "tsgo", runner: "runner-a", rc: 0 },
      });
      await service.deliver(apiNotice);
      await service.deliver(unstampedNotice);

      await vi.waitFor(() => {
        expect(
          infos.filter((line) => line.includes("evt=harness-steer-refused") && line.includes("reason=origin-differs"))
            .length,
        ).toBeGreaterThanOrEqual(2);
      });
      expect(logged("session/prompt")).toHaveLength(1);
      expect(steeredRows).toHaveLength(0);
    } finally {
      turn1Abort.abort();
      service.stop();
      await turn1.catch(() => {});
    }
  });

  // Review P2-1: on a harness whose steer cuts running tool calls (`CLAUDE_HARNESS` `steerCutsToolCalls`), a
  // `run-result` does not steer while a tool call is in flight (returns `unsupported`), while a teammate user message
  // still steers immediately as before.
  it("does not steer a run-result while tool calls are in flight on a steerCutsToolCalls harness, while teammate user messages still steer (P2-1)", async () => {
    const clock = Date.now();
    const { manager } = setupHarness(() => clock, { claudeToolCut: true });

    const turn1Events: AcpRuntimeEvent[] = [];
    const steeredRows: Array<Record<string, unknown>> = [];
    const turn1Abort = new AbortController();
    const turn1 = manager.runTurn(
      withHarnessTurnOrigin(
        {
          cfg,
          sessionKey: KEY,
          text: "work on mcp #steerable",
          mode: "prompt",
          requestId: "r-claude-tool",
          signal: turn1Abort.signal,
          onEvent: (event) => void turn1Events.push(event),
          onSteered: (row) => {
            steeredRows.push(row);
          },
        },
        { origin: "operator", passedOn: true },
      ),
    );
    void turn1.catch(() => {});
    // Wait until the fake adapter has announced `tool_call` `t1` (pending) and entered its `#steerable` wait.
    await vi.waitFor(() =>
      expect(turn1Events.some((event) => event.type === "text_delta" && event.text.includes("working"))).toBe(true),
    );

    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const infos: string[] = [];
    const fallbackCalls: string[] = [];
    const service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn: vi.fn(), info: (msg: string) => void infos.push(msg) },
      subagent: { waitForRun: vi.fn(() => Promise.resolve({ status: "ok" as const })) },
      runFromStoredAuthority: vi.fn((params: { idempotencyKey?: string }) => {
        fallbackCalls.push(params.idempotencyKey ?? "?");
        return Promise.resolve({ runId: params.idempotencyKey ?? "fallback" });
      }),
      now: () => clock,
      processStartedAt: clock,
      pollIntervalMs: 10,
    });
    service.start();
    try {
      const notice = runResultDelivery({
        endpointId: "whk_claude_tool",
        sessionKey: KEY,
        origin: "operator",
        result: { status: "pass", check: "tsgo", runner: "runner-a", rc: 0 },
      });
      await service.deliver(notice);

      await vi.waitFor(() => {
        expect(
          infos.some((line) => line.includes("evt=harness-steer-refused") && line.includes("reason=unsupported")),
        ).toBe(true);
      });
      expect(logged("_session/steering")).toHaveLength(0);
      expect(steeredRows).toHaveLength(0);
      expect(fallbackCalls.length).toBeGreaterThanOrEqual(1);

      // A teammate user message into the same turn with the same tool call in flight still steers immediately.
      await service.deliver({
        sessionKey: KEY,
        idempotencyKey: "teammate-follow-up-1",
        steerMode: "interrupt",
        input: {
          kind: "user",
          text: "change course now",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: LEAD,
            sourceTool: "teammate",
            origin: "operator",
          },
        },
      });
      await vi.waitFor(() => {
        expect(readReceiptOutcome(db, KEY, "teammate-follow-up-1")).toBe("processed");
      });
      await turn1;

      expect(logged("_session/steering")).toHaveLength(1);
      expect(steeredRows).toHaveLength(1);
      expect(steeredRows[0]).toMatchObject({ role: "user", content: "change course now" });
    } finally {
      turn1Abort.abort();
      service.stop();
      await turn1.catch(() => {});
    }
  });
});
