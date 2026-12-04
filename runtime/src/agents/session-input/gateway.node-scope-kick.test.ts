import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext, GatewayRequestOptions } from "../../gateway/server-methods/types.js";
import {
  setFallbackGatewayContext,
  setFallbackGatewayContextResolver,
  __testing as serverPluginsTesting,
} from "../../gateway/server-plugins.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
  type PluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn((sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    entry: { sessionId: "main-session" },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  })),
  steerSystemEntryIntoActiveRun: vi.fn(() => false),
  steerIntoActiveRun: vi.fn(() => false),
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: mocks.loadSessionEntry,
}));

vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: mocks.steerSystemEntryIntoActiveRun,
  steerIntoActiveRun: mocks.steerIntoActiveRun,
}));

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

const databases: Array<{ close(): void }> = [];
const services: Array<{ stop(): void }> = [];

function createFallbackContext(completedRunIds: string[]): GatewayRequestContext {
  const dedupe = new Map<
    string,
    { ts: number; ok: boolean; payload?: unknown; error?: { code: string; message: string } }
  >();
  for (const runId of completedRunIds) {
    dedupe.set(`agent:${runId}`, {
      ts: Date.now(),
      ok: true,
      payload: { runId, status: "ok", startedAt: 1, endedAt: 2 },
    });
  }
  return {
    chatAbortControllers: new Map(),
    dedupe,
    logGateway: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
  } as unknown as GatewayRequestContext;
}

function createNodeScope(context: GatewayRequestContext): PluginRuntimeGatewayRequestScope {
  return {
    context,
    client: {
      connect: {
        role: "node",
        scopes: [],
      },
    } as unknown as GatewayRequestOptions["client"],
    isWebchatConnect: () => false,
  };
}

function createRealAgentWaitSubagent() {
  return {
    async waitForRun(params: { runId: string; timeoutMs?: number }) {
      const payload = await serverPluginsTesting.dispatchGatewayMethod<{
        status?: "ok" | "error" | "timeout";
        waitExpired?: boolean;
        error?: string;
      }>("agent.wait", {
        runId: params.runId,
        ...(params.timeoutMs != null ? { timeoutMs: params.timeoutMs } : {}),
      });
      return {
        status: payload.status ?? "error",
        ...(payload.waitExpired ? { waitExpired: true } : {}),
        ...(payload.error ? { error: payload.error } : {}),
      };
    },
  };
}

afterEach(() => {
  for (const service of services.splice(0)) {
    service.stop();
  }
  for (const db of databases.splice(0)) {
    db.close();
  }
  setFallbackGatewayContextResolver(() => undefined);
  mocks.loadSessionEntry.mockClear();
  mocks.steerSystemEntryIntoActiveRun.mockClear();
  mocks.steerIntoActiveRun.mockClear();
});

describe("node-scoped session-input delivery kick", () => {
  it("runs kicked turns and agent.wait outside the caller's role: node scope without loosening agent.wait auth", async () => {
    const context = createFallbackContext(["run-interrupt", "run-defer"]);
    setFallbackGatewayContext(context);
    const nodeScope = createNodeScope(context);
    const realSubagent = createRealAgentWaitSubagent();

    // Negative control: direct agent.wait inside a node scope is still refused.
    await expect(
      withPluginRuntimeGatewayRequestScope(nodeScope, () =>
        realSubagent.waitForRun({ runId: "run-interrupt", timeoutMs: 1_000 }),
      ),
    ).rejects.toThrow("unauthorized role: node");

    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const recordFailureSpy = vi.spyOn(store, "recordFailure");
    const waitForRunSpy = vi.spyOn(realSubagent, "waitForRun");

    const seenScopesInSteer: Array<PluginRuntimeGatewayRequestScope | undefined> = [];
    const seenScopesInRun: Array<PluginRuntimeGatewayRequestScope | undefined> = [];
    const infoLogs: string[] = [];
    const warnLogs: string[] = [];

    mocks.steerIntoActiveRun.mockImplementation(() => {
      seenScopesInSteer.push(getPluginRuntimeGatewayRequestScope());
      return false;
    });

    const runIds = ["run-interrupt", "run-defer"];
    const runFromStoredAuthority = vi.fn(async () => {
      seenScopesInRun.push(getPluginRuntimeGatewayRequestScope());
      return { runId: runIds.shift() ?? "run-extra" };
    });

    const service = createGatewaySessionInputDeliveryService({
      store,
      logger: {
        info: (message) => infoLogs.push(message),
        warn: (message) => warnLogs.push(message),
      },
      subagent: realSubagent,
      runFromStoredAuthority,
    });
    services.push(service);
    service.start();

    // Deliver with steerMode: "interrupt" (matches Sidekick/teammate deliveries on mai:
    // exercises both kickInterrupt() -> releaseInterrupt() -> kick() and direct kick()).
    const interruptReceipt = await withPluginRuntimeGatewayRequestScope(nodeScope, () =>
      service.deliver({
        sessionKey: "agent:main:main",
        idempotencyKey: "node-kicked-interrupt",
        steerMode: "interrupt",
        input: {
          kind: "user",
          text: "from node interrupt",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:arc-coder:acp:test",
            sourceTool: "teammate",
          },
        },
      }),
    );
    expect(interruptReceipt.status).toBe("queued");

    await service.waitForIdle();

    // Also deliver with steerMode: "defer" (direct kick() from deliver()).
    const deferReceipt = await withPluginRuntimeGatewayRequestScope(nodeScope, () =>
      service.deliver({
        sessionKey: "agent:main:main",
        idempotencyKey: "node-kicked-defer",
        steerMode: "defer",
        input: { kind: "user", text: "from node defer" },
      }),
    );
    expect(deferReceipt.status).toBe("queued");

    await service.waitForIdle();

    // Processed receipts omit `attempts` (store.ts returns `{ deliveryId, status }`), so
    // pin single-attempt completion via exact dispatch/wait counts and zero recorded failures.
    expect(runFromStoredAuthority).toHaveBeenCalledTimes(2);
    expect(waitForRunSpy).toHaveBeenCalledTimes(2);
    expect(recordFailureSpy).not.toHaveBeenCalled();
    expect(seenScopesInSteer.length).toBeGreaterThan(0);
    expect(seenScopesInSteer.every((scope) => scope === undefined)).toBe(true);
    expect(seenScopesInRun).toEqual([undefined, undefined]);

    expect(
      service.deliveryStatus({
        sessionKey: "agent:main:main",
        idempotencyKey: "node-kicked-interrupt",
      }),
    ).toMatchObject({ status: "processed" });
    expect(
      service.deliveryStatus({
        sessionKey: "agent:main:main",
        idempotencyKey: "node-kicked-defer",
      }),
    ).toMatchObject({ status: "processed" });
    expect([...infoLogs, ...warnLogs].some((line) => line.includes("unauthorized role: node"))).toBe(false);
    expect([...infoLogs, ...warnLogs].some((line) => line.includes("evt=session-input-retry"))).toBe(false);
  });

  it("clears ambient node scope on direct drainNow() calls", async () => {
    const context = createFallbackContext(["run-drain"]);
    setFallbackGatewayContext(context);
    const nodeScope = createNodeScope(context);

    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const recordFailureSpy = vi.spyOn(store, "recordFailure");
    const realSubagent = createRealAgentWaitSubagent();
    const waitForRunSpy = vi.spyOn(realSubagent, "waitForRun");

    const seenScopesInRun: Array<PluginRuntimeGatewayRequestScope | undefined> = [];
    const logs: string[] = [];
    const runFromStoredAuthority = vi.fn(async () => {
      seenScopesInRun.push(getPluginRuntimeGatewayRequestScope());
      return { runId: "run-drain" };
    });
    const service = createGatewaySessionInputDeliveryService({
      store,
      logger: {
        info: (message) => logs.push(message),
        warn: (message) => logs.push(message),
      },
      subagent: realSubagent,
      runFromStoredAuthority,
    });
    services.push(service);

    await service.deliver({
      sessionKey: "agent:main:main",
      idempotencyKey: "node-direct-drain",
      steerMode: "defer",
      input: { kind: "user", text: "from direct drain" },
    });

    service.start();
    await withPluginRuntimeGatewayRequestScope(nodeScope, () => service.drainNow());
    await service.waitForIdle();

    expect(runFromStoredAuthority).toHaveBeenCalledTimes(1);
    expect(waitForRunSpy).toHaveBeenCalledTimes(1);
    expect(recordFailureSpy).not.toHaveBeenCalled();
    expect(seenScopesInRun).toEqual([undefined]);
    expect(
      service.deliveryStatus({
        sessionKey: "agent:main:main",
        idempotencyKey: "node-direct-drain",
      }),
    ).toMatchObject({ status: "processed" });
    expect(logs.some((line) => line.includes("unauthorized role: node"))).toBe(false);
    expect(logs.some((line) => line.includes("evt=session-input-retry"))).toBe(false);
  });

  it("clears ambient node scope on poll-timer drains when start() runs inside a node scope", async () => {
    const context = createFallbackContext(["run-poll"]);
    setFallbackGatewayContext(context);
    const nodeScope = createNodeScope(context);

    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const recordFailureSpy = vi.spyOn(store, "recordFailure");
    const realSubagent = createRealAgentWaitSubagent();
    const waitForRunSpy = vi.spyOn(realSubagent, "waitForRun");

    // Enqueue with a future availableAt so start()'s immediate kick() finds nothing
    // ready and only the poll interval drains the row.
    const now = Date.now();
    store.enqueue(
      {
        sessionKey: "agent:main:main",
        idempotencyKey: "node-poll-timer",
        input: { kind: "user", text: "from poll timer" },
        steerMode: "defer",
      },
      { now, availableAt: now + 35 },
    );

    const seenScopesInRun: Array<PluginRuntimeGatewayRequestScope | undefined> = [];
    let resolveDrained!: () => void;
    const drained = new Promise<void>((resolve) => {
      resolveDrained = resolve;
    });

    const service = createSessionInputDeliveryService({
      store,
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async (_item, _signal, onDispatchStart) => {
        onDispatchStart();
        seenScopesInRun.push(getPluginRuntimeGatewayRequestScope());
        const waited = await realSubagent.waitForRun({ runId: "run-poll", timeoutMs: 1_000 });
        expect(waited.status).toBe("ok");
        resolveDrained();
      },
      appendFailureNotice: async () => {},
      logger: { warn: vi.fn() },
      pollMs: 10,
    });
    services.push(service);

    withPluginRuntimeGatewayRequestScope(nodeScope, () => service.start());

    await Promise.race([
      drained,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("poll timer did not drain within 2000ms")), 2_000),
      ),
    ]);
    await service.waitForIdle();

    expect(waitForRunSpy).toHaveBeenCalledTimes(1);
    expect(recordFailureSpy).not.toHaveBeenCalled();
    expect(seenScopesInRun).toEqual([undefined]);
    expect(
      service.deliveryStatus({
        sessionKey: "agent:main:main",
        idempotencyKey: "node-poll-timer",
      }),
    ).toMatchObject({ status: "processed" });
  });
});
