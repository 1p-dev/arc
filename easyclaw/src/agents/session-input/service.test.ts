import { afterEach, describe, expect, it, vi } from "vitest";
import { migrateEasyDb } from "../../easy-db/schema.js";
import { requireNodeSqlite } from "../../memory/sqlite.js";
import { createSessionInputDeliveryService, type SessionInputSteerCallbacks } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function createHarness(
  overrides: Partial<Parameters<typeof createSessionInputDeliveryService>[0]> = {},
) {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migrateEasyDb(db);
  const store = createSessionInputQueueStore(db);
  let clock = 1_000;
  const deps: Parameters<typeof createSessionInputDeliveryService>[0] = {
    store,
    hasPersisted: vi.fn(() => false),
    trySteer: vi.fn(() => false),
    runTurn: vi.fn(async () => {}),
    appendFailureNotice: vi.fn(async () => {}),
    logger: { debug: vi.fn(), warn: vi.fn() },
    now: () => clock,
    leaseMs: 1_000,
    pollMs: 60_000,
    retryDelayMs: () => 1,
    ...overrides,
  };
  const service = createSessionInputDeliveryService(deps);
  service.start();
  return {
    db,
    store,
    deps,
    service,
    advance(ms: number) {
      clock += ms;
    },
  };
}

const harnesses: Array<ReturnType<typeof createHarness>> = [];

afterEach(() => {
  for (const harness of harnesses.splice(0)) {
    harness.service.stop();
    harness.db.close();
  }
});

describe("session input delivery service", () => {
  it("consumes an active-run steer only when its drain callback fires", async () => {
    let callbacks: SessionInputSteerCallbacks | undefined;
    const harness = createHarness({
      trySteer: vi.fn((_item, nextCallbacks) => {
        callbacks = nextCallbacks;
        return true;
      }),
    });
    harnesses.push(harness);
    const request = {
      sessionKey: "agent:main:active",
      idempotencyKey: "active-1",
      input: { kind: "system" as const, type: "connection-status" as const, text: "Connected" },
    };
    harness.service.deliver(request);
    await harness.service.drainNow();

    await vi.waitFor(() => expect(callbacks).toBeDefined());
    expect(harness.store.countQueued()).toBe(1);
    callbacks?.onDrained();
    await harness.service.waitForIdle();

    expect(harness.store.countQueued()).toBe(0);
    expect(harness.deps.runTurn).not.toHaveBeenCalled();
    expect(harness.service.deliver(request).status).toBe("processed");
  });

  it("runs idle input as a queued turn", async () => {
    const harness = createHarness();
    harnesses.push(harness);
    harness.service.deliver({
      sessionKey: "agent:main:idle",
      idempotencyKey: "idle-1",
      input: { kind: "user", text: "Please continue" },
    });

    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.deps.runTurn).toHaveBeenCalledOnce();
    expect(harness.store.countQueued()).toBe(0);
  });

  it("defers reply-bearing input to a dedicated queued turn", async () => {
    const harness = createHarness({ trySteer: vi.fn(() => true) });
    harnesses.push(harness);
    harness.service.deliver({
      sessionKey: "agent:main:reply-bearing",
      idempotencyKey: "reply-bearing-1",
      steerMode: "defer",
      input: { kind: "user", text: "Please answer this separately" },
    });

    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.deps.trySteer).not.toHaveBeenCalled();
    expect(harness.deps.runTurn).toHaveBeenCalledOnce();
  });

  it("consumes at-most-once input before adapter work without overlapping its chat", async () => {
    const firstRun = deferred();
    const runTurn = vi.fn(async (item: { idempotencyKey: string }) => {
      if (item.idempotencyKey === "restart-once") {
        await firstRun.promise;
      }
    });
    const harness = createHarness({
      runTurn: runTurn as Parameters<typeof createSessionInputDeliveryService>[0]["runTurn"],
    });
    harnesses.push(harness);
    const restartRequest = {
      sessionKey: "agent:main:restart-once",
      idempotencyKey: "restart-once",
      input: {
        kind: "system" as const,
        type: "gateway-restart" as const,
        text: "Review the interrupted turn",
      },
      consumeOnClaim: true as const,
    };
    harness.service.deliver(restartRequest);
    harness.advance(1);
    harness.service.deliver({
      sessionKey: restartRequest.sessionKey,
      idempotencyKey: "later-input",
      input: { kind: "user", text: "Later input" },
    });

    await harness.service.drainNow();
    await vi.waitFor(() => expect(runTurn).toHaveBeenCalledOnce());
    expect(harness.store.countQueued(restartRequest.sessionKey)).toBe(1);
    expect(harness.service.deliver(restartRequest).status).toBe("processed");

    await harness.service.drainNow();
    expect(runTurn).toHaveBeenCalledOnce();

    firstRun.resolve();
    await vi.waitFor(() => expect(runTurn).toHaveBeenCalledTimes(2));
    await harness.service.waitForIdle();
    expect(runTurn.mock.calls.map(([item]) => item.idempotencyKey)).toEqual([
      "restart-once",
      "later-input",
    ]);
  });

  it("does not retry at-most-once input when its adapter attempt fails", async () => {
    const runTurn = vi.fn(async () => {
      throw new Error("gateway stopped before run start");
    });
    const harness = createHarness({ runTurn });
    harnesses.push(harness);
    const request = {
      sessionKey: "agent:main:restart-failure",
      idempotencyKey: "restart-failure",
      input: {
        kind: "system" as const,
        type: "gateway-restart" as const,
        text: "Review the interrupted turn",
      },
      consumeOnClaim: true as const,
    };
    harness.service.deliver(request);

    await harness.service.drainNow();
    await harness.service.waitForIdle();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      harness.advance(2_000);
      await harness.service.drainNow();
    }

    expect(runTurn).toHaveBeenCalledOnce();
    expect(harness.store.countQueued()).toBe(0);
    expect(harness.service.deliver(request).status).toBe("processed");
    expect(harness.deps.appendFailureNotice).not.toHaveBeenCalled();
  });

  it("does not reclaim at-most-once input after the old gateway stops", async () => {
    const first = createHarness({
      runTurn: vi.fn(
        async (_item, signal) =>
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          ),
      ),
    });
    harnesses.push(first);
    const request = {
      sessionKey: "agent:main:restart-once-service",
      idempotencyKey: "restart-once-service-1",
      input: {
        kind: "system" as const,
        type: "gateway-restart" as const,
        text: "Review the interrupted turn",
      },
      consumeOnClaim: true as const,
    };
    first.service.deliver(request);
    await first.service.drainNow();
    await vi.waitFor(() => expect(first.deps.runTurn).toHaveBeenCalledOnce());
    expect(first.store.countQueued()).toBe(0);
    first.service.stop();
    await first.service.waitForIdle();

    const secondRunTurn = vi.fn(async () => {});
    const second = createSessionInputDeliveryService({
      store: first.store,
      hasPersisted: vi.fn(() => false),
      trySteer: vi.fn(() => false),
      runTurn: secondRunTurn,
      appendFailureNotice: vi.fn(async () => {}),
      logger: { debug: vi.fn(), warn: vi.fn() },
      now: () => 5_000,
      leaseMs: 1_000,
      pollMs: 60_000,
    });
    second.start();
    await second.drainNow();
    await second.waitForIdle();

    expect(secondRunTurn).not.toHaveBeenCalled();
    expect(second.deliver(request).status).toBe("processed");
    second.stop();
  });

  it("drops one repeatedly failing head and continues the same chat queue", async () => {
    const runTurn = vi.fn(async (item: { payload: { input: { text: string } } }) => {
      if (item.payload.input.text === "bad") throw new Error("permanent adapter failure");
    });
    const appendFailureNotice = vi.fn(async () => {});
    const harness = createHarness({
      runTurn: runTurn as Parameters<typeof createSessionInputDeliveryService>[0]["runTurn"],
      appendFailureNotice,
    });
    harnesses.push(harness);
    const bad = {
      sessionKey: "agent:main:ordered",
      idempotencyKey: "bad-1",
      input: { kind: "user" as const, text: "bad" },
    };
    const good = {
      sessionKey: "agent:main:ordered",
      idempotencyKey: "good-1",
      input: { kind: "user" as const, text: "good" },
    };
    harness.service.deliver(bad);
    harness.advance(1);
    harness.service.deliver(good);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      harness.advance(2);
      await harness.service.drainNow();
      await harness.service.waitForIdle();
    }
    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(appendFailureNotice).toHaveBeenCalledOnce();
    expect(runTurn.mock.calls.map(([item]) => item.payload.input.text)).toEqual([
      "bad",
      "bad",
      "bad",
      "good",
    ]);
    expect(harness.store.countQueued()).toBe(0);
    expect(harness.service.deliver(bad).status).toBe("dropped");
    expect(harness.service.deliver(good).status).toBe("processed");
  });

  it("does not let a blocked chat prevent another chat from completing", async () => {
    const blocked = deferred();
    const runTurn = vi.fn(async (item: { sessionKey: string }) => {
      if (item.sessionKey.endsWith("slow")) await blocked.promise;
    });
    const harness = createHarness({
      maxConcurrent: 2,
      runTurn: runTurn as Parameters<typeof createSessionInputDeliveryService>[0]["runTurn"],
    });
    harnesses.push(harness);
    harness.service.deliver({
      sessionKey: "agent:main:slow",
      idempotencyKey: "slow-1",
      input: { kind: "user", text: "wait" },
    });
    harness.advance(1);
    harness.service.deliver({
      sessionKey: "agent:main:fast",
      idempotencyKey: "fast-1",
      input: { kind: "user", text: "go" },
    });

    await harness.service.drainNow();
    await vi.waitFor(() => expect(harness.store.countQueued("agent:main:fast")).toBe(0));
    expect(harness.store.countQueued("agent:main:slow")).toBe(1);
    blocked.resolve();
    await harness.service.waitForIdle();
    expect(harness.store.countQueued()).toBe(0);
  });

  it("advances at most two chat queues concurrently by default", async () => {
    const gates = new Map([
      ["agent:main:one", deferred()],
      ["agent:main:two", deferred()],
      ["agent:main:three", deferred()],
    ]);
    const started: string[] = [];
    const runTurn = vi.fn(async (item: { sessionKey: string }) => {
      started.push(item.sessionKey);
      await gates.get(item.sessionKey)?.promise;
    });
    const harness = createHarness({
      runTurn: runTurn as Parameters<typeof createSessionInputDeliveryService>[0]["runTurn"],
    });
    harnesses.push(harness);
    for (const [index, sessionKey] of [...gates.keys()].entries()) {
      harness.advance(1);
      harness.service.deliver({
        sessionKey,
        idempotencyKey: `delivery-${index}`,
        input: { kind: "user", text: `message ${index}` },
      });
    }

    await harness.service.drainNow();
    await vi.waitFor(() => expect(started).toHaveLength(2));
    expect(started).toEqual(["agent:main:one", "agent:main:two"]);

    gates.get("agent:main:one")?.resolve();
    await vi.waitFor(() => expect(started).toHaveLength(3));
    expect(started[2]).toBe("agent:main:three");
    gates.get("agent:main:two")?.resolve();
    gates.get("agent:main:three")?.resolve();
    await harness.service.waitForIdle();
    expect(harness.store.countQueued()).toBe(0);
  });

  it("resumes an in-flight chat queue after the old gateway lease expires", async () => {
    const first = createHarness({
      runTurn: vi.fn(
        async (_item, signal) =>
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          ),
      ),
    });
    harnesses.push(first);
    first.service.deliver({
      sessionKey: "agent:main:restart-service",
      idempotencyKey: "restart-service-1",
      input: { kind: "user", text: "resume after restart" },
    });
    await first.service.drainNow();
    await vi.waitFor(() => expect(first.deps.runTurn).toHaveBeenCalledOnce());
    first.service.stop();
    await first.service.waitForIdle();

    let secondClock = 1_999;
    const secondRunTurn = vi.fn(async () => {});
    const second = createSessionInputDeliveryService({
      store: first.store,
      hasPersisted: vi.fn(() => false),
      trySteer: vi.fn(() => false),
      runTurn: secondRunTurn,
      appendFailureNotice: vi.fn(async () => {}),
      logger: { debug: vi.fn(), warn: vi.fn() },
      now: () => secondClock,
      leaseMs: 1_000,
      pollMs: 60_000,
    });
    second.start();
    await second.drainNow();
    expect(secondRunTurn).not.toHaveBeenCalled();

    secondClock = 2_000;
    await second.drainNow();
    await second.waitForIdle();
    expect(secondRunTurn).toHaveBeenCalledOnce();
    expect(first.store.countQueued()).toBe(0);
    second.stop();
  });
});
