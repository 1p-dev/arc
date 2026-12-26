import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionInputDeliveryService } from "../../agents/session-input/service.js";
import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import type { SessionInput } from "../../agents/session-input/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { SESSION_TARGET_VERSION, type HarnessSessionTarget, type SessionAcpMeta } from "../../config/sessions/types.js";
import {
  nodeProcessStreamQueueLength,
  notifyNodeProcessStreamSlotFreed,
  registerNodeProcessStream,
  resetNodeProcessStreamsForTests,
} from "../../infra/node-process-streams.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import {
  __testing as startupTesting,
  acpComputerStartupWaitMs,
  holdAcpBackendsForStartup,
} from "../runtime/backend-startup.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } from "../runtime/registry.js";
import type { AcpRuntime } from "../runtime/types.js";
import { AcpSessionManager } from "./manager.js";
import { DEFAULT_DEPS } from "./manager.types.js";

const SESSION_KEY = "agent:codex:acp:reconnect-1";
const NODE_PC = "node-work-pc";
const COMPUTER_NAME = "work-pc";

const cfg: PlayerOneConfig = {
  acp: { enabled: true, backend: "arc", dispatch: { enabled: true } },
};

function makeSessionTarget(sessionKey: string): HarnessSessionTarget {
  return {
    version: SESSION_TARGET_VERSION,
    sessionKey,
    agentId: "codex",
    recordedAt: 1_000,
    kind: "harness",
    harness: "codex",
    place: { kind: "sidekick", name: COMPUTER_NAME, nodeId: NODE_PC },
  };
}

function makeReadyMeta(): SessionAcpMeta {
  return {
    backend: "arc",
    agent: "codex",
    runtimeSessionName: "runtime:codex:1",
    mode: "persistent",
    cwd: "/work/repo",
    state: "idle",
    lastActivityAt: 1_000,
    identity: {
      state: "resolved",
      source: "status",
      acpxSessionId: "acp-stored-1",
      lastUpdatedAt: 1_000,
    },
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for test condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function createScenario(opts: {
  initialConnected: boolean;
  cap?: number;
  waitForConnected?: (nodeId: string, waitOpts: { timeoutMs: number; signal?: AbortSignal }) => Promise<boolean>;
  /** The runtime can hear a computer connect, so the queue's gate waits for it. */
  waitForComputerConnected?: AcpRuntime["waitForComputerConnected"];
}) {
  let connected = opts.initialConnected;
  const cap = opts.cap ?? 1;
  let waitCalls = 0;
  let ensureCalls = 0;
  const deliveredTexts: string[] = [];

  const runtime: AcpRuntime = {
    isComputerConnected: (nodeId) => nodeId === NODE_PC && connected,
    ...(opts.waitForComputerConnected ? { waitForComputerConnected: opts.waitForComputerConnected } : {}),
    streamLimitCap: () => cap,
    ensureSession: async (input) => {
      if (!connected) {
        const budgetMs =
          input.waitForComputer?.maxWaitMs !== undefined
            ? Math.max(0, input.waitForComputer.maxWaitMs)
            : acpComputerStartupWaitMs();
        if (input.waitForComputer && budgetMs > 0 && opts.waitForConnected) {
          waitCalls += 1;
          const ok = await opts.waitForConnected(NODE_PC, {
            timeoutMs: budgetMs,
            ...(input.waitForComputer.signal ? { signal: input.waitForComputer.signal } : {}),
          });
          if (!ok) {
            throw new AcpRuntimeError(
              "ACP_SESSION_INIT_FAILED",
              `${COMPUTER_NAME} did not reconnect within 1s after gateway startup, so Codex cannot start there. Open Sidekick on it, then send again.`,
            );
          }
        }
        if (!connected) {
          throw new AcpRuntimeError(
            "ACP_SESSION_INIT_FAILED",
            `${COMPUTER_NAME} is offline, so Codex cannot start there.`,
          );
        }
      }
      ensureCalls += 1;
      return {
        sessionKey: input.sessionKey,
        backend: "arc",
        runtimeSessionName: "runtime:codex:1",
        cwd: input.cwd ?? "/work/repo",
        backendSessionId: "acp-stored-1",
        agentSessionId: "acp-stored-1",
      };
    },
    runTurn: async function* (input) {
      deliveredTexts.push(input.text);
      yield { type: "done" as const };
    },
    getCapabilities: async () => ({
      controls: ["session/set_mode" as const, "session/set_config_option" as const, "session/status" as const],
    }),
    getStatus: async () => ({ summary: "status=alive", details: { status: "alive" } }),
    setMode: async () => {},
    setConfigOption: async () => {},
    cancel: async () => {},
    close: async () => {},
    routesThroughEndpoint: () => true,
  };

  registerAcpRuntimeBackend({ id: "arc", runtime });

  const persisted = new Map<string, Record<string, unknown>>([
    [
      SESSION_KEY,
      {
        sessionId: `sid-${SESSION_KEY}`,
        updatedAt: 1_000,
        acp: makeReadyMeta(),
        sessionTarget: makeSessionTarget(SESSION_KEY),
      },
    ],
  ]);

  const manager = new AcpSessionManager({
    ...DEFAULT_DEPS,
    streamSlotWaitMs: 5_000,
    streamSlotPollMs: 10,
    isInArc: async () => false,
    loadArcWorkerSkill: async () => undefined,
    listAcpSessions: async () => [],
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
    requireRuntimeBackend: () => ({ id: "arc", runtime }),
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
      cwd: cwd ?? "/work/repo",
      additionalDirectories: [],
      readOnly: false,
      computer: { nodeId: NODE_PC, name: COMPUTER_NAME, reach: "computer" as const },
    }),
    harnessAgentRouting: async () => ({ machine: COMPUTER_NAME }),
  });

  return {
    manager,
    setConnected: (next: boolean) => {
      connected = next;
    },
    get waitCalls() {
      return waitCalls;
    },
    get ensureCalls() {
      return ensureCalls;
    },
    deliveredTexts,
  };
}

afterEach(() => {
  unregisterAcpRuntimeBackend("arc");
  startupTesting.resetAcpBackendStartupForTests();
  resetNodeProcessStreamsForTests();
});

describe("paired-computer reconnect wait before stream slot queueing", () => {
  it.each<{
    label: string;
    idempotencyKey: string;
    consumeOnClaim?: true;
    input: SessionInput;
  }>([
    {
      label: "restart notice (consume on claim)",
      idempotencyKey: "restart-notice-1",
      consumeOnClaim: true,
      input: { kind: "system", type: "gateway-restart", text: "Runtime restarted; continue." },
    },
    {
      label: "lock grant",
      idempotencyKey: "lock-grant-1",
      input: { kind: "system", type: "lock", text: "You now hold lock." },
    },
    {
      label: "ordinary message",
      idempotencyKey: "ordinary-msg-1",
      input: { kind: "user", text: "Continue work." },
    },
  ])(
    "waits during the boot window and delivers $label exactly once when the computer reconnects",
    async ({ idempotencyKey, consumeOnClaim, input }) => {
      holdAcpBackendsForStartup({ computerMaxWaitMs: 60_000 });
      let resolveReconnect: ((connected: boolean) => void) | undefined;
      let waitStarted = false;
      const turnErrors: string[] = [];
      const scenario = createScenario({
        initialConnected: false,
        waitForConnected: async () => {
          waitStarted = true;
          return await new Promise<boolean>((resolve) => {
            resolveReconnect = resolve;
          });
        },
      });

      const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
      migratePlayerOneDb(db);
      const store = createSessionInputQueueStore(db);
      const appendFailureNotice = vi.fn(async () => {});
      const service = createSessionInputDeliveryService({
        store,
        hasPersisted: () => false,
        trySteer: () => false,
        streamGate: scenario.manager.createSessionInputStreamGate({ getConfig: () => cfg }),
        runTurn: async (item) => {
          try {
            await scenario.manager.runTurn({
              cfg,
              sessionKey: item.sessionKey,
              text: item.payload.input.text,
              mode: "prompt",
              requestId: item.deliveryId,
            });
          } catch (error) {
            turnErrors.push(error instanceof Error ? error.message : String(error));
            throw error;
          }
        },
        appendFailureNotice,
        notifySender: vi.fn(async () => {}),
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
        leaseMs: 60_000,
        pollMs: 5,
        retryDelayMs: () => 5,
      });

      try {
        service.start();
        const queued = service.deliver({
          sessionKey: SESSION_KEY,
          idempotencyKey,
          ...(consumeOnClaim ? { consumeOnClaim: true as const } : {}),
          steerMode: "defer",
          input,
        });
        expect(queued.status).toBe("queued");

        void service.drainNow();
        // A turn that skips the reconnect wait fails instead, so stop on either and report the turn's own error first.
        await waitUntil(() => waitStarted || turnErrors.length > 0, 30_000);
        expect(turnErrors).toEqual([]);
        expect(waitStarted).toBe(true);
        expect(scenario.deliveredTexts).toEqual([]);

        scenario.setConnected(true);
        resolveReconnect?.(true);
        await service.waitForIdle();

        expect(turnErrors).toEqual([]);
        expect(scenario.waitCalls).toBe(1);
        expect(scenario.deliveredTexts).toEqual([input.text]);
        expect(appendFailureNotice).not.toHaveBeenCalled();
        expect(store.get(queued.deliveryId)).toBeUndefined();
        expect(service.deliveryStatus({ sessionKey: SESSION_KEY, idempotencyKey }).status).toBe("processed");
      } finally {
        service.stop();
        db.close();
      }
    },
  );

  it("fails with the reconnect-timeout error after waiting when the computer never comes back", async () => {
    holdAcpBackendsForStartup({ computerMaxWaitMs: 5_000 });
    const scenario = createScenario({
      initialConnected: false,
      waitForConnected: async () => false,
    });

    await expect(
      scenario.manager.runTurn({
        cfg,
        sessionKey: SESSION_KEY,
        text: "resume after restart",
        mode: "prompt",
        requestId: "req-timeout",
      }),
    ).rejects.toMatchObject({
      code: "ACP_SESSION_INIT_FAILED",
      message: expect.stringMatching(/work-pc did not reconnect within \d+s after gateway startup/u),
    });
    expect(scenario.waitCalls).toBe(1);
    expect(scenario.deliveredTexts).toEqual([]);
  });

  it("fails immediately outside a boot window when the computer is offline", async () => {
    const scenario = createScenario({
      initialConnected: false,
      waitForConnected: async () => true,
    });

    await expect(
      scenario.manager.runTurn({
        cfg,
        sessionKey: SESSION_KEY,
        text: "ordinary turn while offline",
        mode: "prompt",
        requestId: "req-offline",
      }),
    ).rejects.toMatchObject({
      code: "ACP_SESSION_INIT_FAILED",
      message: expect.stringMatching(/work-pc is offline/u),
    });
    expect(scenario.waitCalls).toBe(0);
    expect(scenario.deliveredTexts).toEqual([]);
  });

  it("holds a queued message without a try while the computer is away, and delivers it when the computer connects", async () => {
    let connect: (() => void) | undefined;
    const scenario = createScenario({
      initialConnected: false,
      waitForComputerConnected: (_nodeId, { signal }) =>
        new Promise((resolve) => {
          connect = () => {
            scenario.setConnected(true);
            resolve(true);
          };
          signal?.addEventListener("abort", () => resolve(false), { once: true });
        }),
    });
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const service = createSessionInputDeliveryService({
      store,
      hasPersisted: () => false,
      trySteer: () => false,
      streamGate: scenario.manager.createSessionInputStreamGate({ getConfig: () => cfg }),
      runTurn: async (item) => {
        await scenario.manager.runTurn({
          cfg,
          sessionKey: item.sessionKey,
          text: item.payload.input.text,
          mode: "prompt",
          requestId: item.deliveryId,
        });
      },
      appendFailureNotice: vi.fn(async () => {}),
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      pollMs: 5,
      retryDelayMs: () => 5,
    });
    try {
      service.start();
      const { deliveryId } = service.deliver({
        sessionKey: SESSION_KEY,
        idempotencyKey: "away-1",
        steerMode: "defer",
        input: { kind: "user", text: "Carry on when you are back." },
      });
      await waitUntil(() => connect !== undefined);
      expect(store.get(deliveryId)).toMatchObject({ attempts: 0 });
      expect(scenario.manager.absentComputerNameOf({ cfg, sessionKey: SESSION_KEY })).toBe(COMPUTER_NAME);

      connect?.();
      await service.waitForIdle();
      expect(scenario.deliveredTexts).toEqual(["Carry on when you are back."]);
      expect(scenario.manager.absentComputerNameOf({ cfg, sessionKey: SESSION_KEY })).toBeUndefined();
    } finally {
      service.stop();
      db.close();
    }
  });

  it("still queues in the stream-slot FIFO when the computer is connected and full", async () => {
    const scenario = createScenario({ initialConnected: true, cap: 1 });
    const releaseBusy = registerNodeProcessStream("stream-busy-1", {
      nodeId: NODE_PC,
      onOutput: () => {},
      onExit: () => {},
      onBroken: () => {},
      holder: {
        owner: "agent:existing:busy",
        idleSince: () => undefined,
        reclaim: async () => {},
      },
    });

    try {
      const turnPromise = scenario.manager.runTurn({
        cfg,
        sessionKey: SESSION_KEY,
        text: "queued turn",
        mode: "prompt",
        requestId: "req-full",
      });

      await waitUntil(() => nodeProcessStreamQueueLength(NODE_PC) === 1);
      expect(scenario.ensureCalls).toBe(0);
      expect(scenario.deliveredTexts).toEqual([]);

      releaseBusy();
      notifyNodeProcessStreamSlotFreed(NODE_PC);
      await turnPromise;

      expect(nodeProcessStreamQueueLength(NODE_PC)).toBe(0);
      expect(scenario.ensureCalls).toBe(1);
      expect(scenario.deliveredTexts).toEqual(["queued turn"]);
    } finally {
      releaseBusy();
    }
  });
});
