import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import {
  createSessionInputDeliveryService,
  type SessionInputPreHaltGuard,
  type SessionInputSteerCallbacks,
} from "./service.js";
import { createSessionInputQueueStore, dropQueuedSessionInputsForSession } from "./store.js";

/**
 * A halt means the session runs nothing that was queued before it (roll 103: a
 * note handed to a turn the kill then cut was released, claimed again by the
 * drain, and the killed worker started a turn on it). The delivery service asks
 * a guard before it runs a row: a session a stop is cutting the turn of is held,
 * and a halted session's row queued before its halt is dropped and kept. Every
 * way a row is claimed and delivered goes through the same question, and every
 * session that is not halted goes on exactly as before.
 */

/** A steer the live turn accepts once; after that turn is cut there is no run to steer into. */
function acceptsOnce() {
  let held: SessionInputSteerCallbacks | undefined;
  const trySteer = vi.fn((_item: unknown, steer: SessionInputSteerCallbacks) => {
    const first = held === undefined;
    held ??= steer;
    return first;
  });
  return { trySteer, callbacks: () => held };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const WORKER = "agent:main:subagent:worker";
const OTHER = "agent:main:subagent:other";
const HALTED_AT = 5_000;

type Guard = SessionInputPreHaltGuard & {
  fenced: Set<string>;
  haltedAt: Map<string, number>;
  kept: string[];
};

function createGuard(): Guard {
  const fenced = new Set<string>();
  const haltedAt = new Map<string, number>();
  const kept: string[] = [];
  return {
    fenced,
    haltedAt,
    kept,
    heldSessions: () => [...fenced],
    shouldDrop: (item) => {
      const at = haltedAt.get(item.sessionKey);
      return at !== undefined && item.createdAt < at;
    },
    keep: (item) => {
      kept.push(item.idempotencyKey);
    },
  };
}

function createHarness(
  overrides: Partial<Parameters<typeof createSessionInputDeliveryService>[0]> = {},
  guard: SessionInputPreHaltGuard | undefined = createGuard(),
) {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  let clock = 1_000;
  const deps: Parameters<typeof createSessionInputDeliveryService>[0] = {
    store,
    hasPersisted: vi.fn(() => false),
    trySteer: vi.fn(() => false),
    runTurn: vi.fn(async () => {}),
    appendFailureNotice: vi.fn(async () => {}),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    now: () => clock,
    leaseMs: 1_000,
    pollMs: 60_000,
    retryDelayMs: () => 1,
    ...(guard ? { preHalt: guard } : {}),
    ...overrides,
  };
  const service = createSessionInputDeliveryService(deps);
  service.start();
  return {
    db,
    store,
    deps,
    service,
    guard,
    at(ms: number) {
      clock = ms;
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

const user = (text: string) => ({ kind: "user" as const, text });
/** Interrupt delivery is for a teammate's message (or a system signal): it joins a running turn. */
const teammate = (text: string) => ({
  kind: "user" as const,
  text,
  inputProvenance: { kind: "inter_session" as const, sourceSessionKey: OTHER, sourceTool: "teammate" },
});
const request = (sessionKey: string, idempotencyKey: string, text = "Hello") => ({
  sessionKey,
  idempotencyKey,
  input: user(text),
});

describe("a halted session's row queued before its halt is not run", () => {
  it("is dropped with a receipt and kept, and a row written after the halt is delivered as before", async () => {
    const harness = createHarness();
    harnesses.push(harness);
    (harness.guard as Guard).haltedAt.set(WORKER, HALTED_AT);
    harness.service.deliver(request(WORKER, "before"));
    harness.at(6_000);
    harness.service.deliver(request(WORKER, "after"));

    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.service.deliveryStatus({ sessionKey: WORKER, idempotencyKey: "before" }).status).toBe("dropped");
    expect((harness.guard as Guard).kept).toEqual(["before"]);
    const ran = (harness.deps.runTurn as ReturnType<typeof vi.fn>).mock.calls.map(([item]) => item.idempotencyKey);
    expect(ran).toEqual(["after"]);
  });

  it("leaves another session's rows alone, whatever it queued, halted or not", async () => {
    const harness = createHarness();
    harnesses.push(harness);
    (harness.guard as Guard).haltedAt.set(WORKER, HALTED_AT);
    harness.service.deliver(request(OTHER, "other-1"));
    harness.service.deliver(request(WORKER, "worker-1"));

    await harness.service.drainNow();
    await harness.service.waitForIdle();

    const ran = (harness.deps.runTurn as ReturnType<typeof vi.fn>).mock.calls.map(([item]) => item.idempotencyKey);
    expect(ran).toEqual(["other-1"]);
  });

  it("drops a row a failed attempt had put back, claimed again after the halt", async () => {
    const harness = createHarness({ runTurn: vi.fn(async () => Promise.reject(new Error("model down"))) });
    harnesses.push(harness);
    harness.service.deliver(request(WORKER, "retried"));
    await harness.service.drainNow();
    await harness.service.waitForIdle();
    expect(harness.deps.runTurn).toHaveBeenCalledTimes(1);

    // The halt lands while the row waits for its retry.
    (harness.guard as Guard).haltedAt.set(WORKER, HALTED_AT);
    harness.at(6_000);
    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.deps.runTurn).toHaveBeenCalledTimes(1);
    expect(harness.service.deliveryStatus({ sessionKey: WORKER, idempotencyKey: "retried" }).status).toBe("dropped");
  });

  // Every entry the service has takes the same claim, so each is dropped the same way.
  it.each([
    [
      "deliver",
      (service: ReturnType<typeof createSessionInputDeliveryService>, key: string) =>
        service.deliver({ sessionKey: WORKER, idempotencyKey: key, input: user("Plain") }),
    ],
    [
      "deliverWithRunAuthority",
      (service: ReturnType<typeof createSessionInputDeliveryService>, key: string) =>
        service.deliverWithRunAuthority(
          {
            sessionKey: WORKER,
            idempotencyKey: key,
            input: { kind: "system", type: "connection-status", text: "Connection ready" },
          },
          "owner",
        ),
    ],
    [
      "deliverWithModelOverrideAuthorization",
      (service: ReturnType<typeof createSessionInputDeliveryService>, key: string) =>
        service.deliverWithModelOverrideAuthorization({
          sessionKey: WORKER,
          idempotencyKey: key,
          steerMode: "defer",
          input: { kind: "user", text: "Switch", sessionOverrides: { model: "some-model" } },
        }),
    ],
    [
      "an interrupt-steered teammate message",
      (service: ReturnType<typeof createSessionInputDeliveryService>, key: string) =>
        service.deliver({
          sessionKey: WORKER,
          idempotencyKey: key,
          steerMode: "interrupt",
          input: {
            kind: "user",
            text: "From a teammate",
            inputProvenance: { kind: "inter_session", sourceSessionKey: OTHER, sourceTool: "teammate" },
          },
        }),
    ],
  ])("%s", async (_entry, send) => {
    const harness = createHarness({ trySteer: vi.fn(() => true) });
    harnesses.push(harness);
    (harness.guard as Guard).haltedAt.set(WORKER, HALTED_AT);

    send(harness.service, "queued-before");
    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.deps.runTurn).not.toHaveBeenCalled();
    expect(harness.deps.trySteer).not.toHaveBeenCalled();
    expect(harness.service.deliveryStatus({ sessionKey: WORKER, idempotencyKey: "queued-before" }).status).toBe(
      "dropped",
    );
  });

  it("leaves a consume-on-claim row alone: a restart continuation is settled at its claim, as before", async () => {
    const harness = createHarness();
    harnesses.push(harness);
    (harness.guard as Guard).haltedAt.set(WORKER, HALTED_AT);
    harness.service.deliver({
      sessionKey: WORKER,
      idempotencyKey: "continuation",
      steerMode: "defer",
      consumeOnClaim: true,
      input: { kind: "system", type: "tool-call-recovery", text: "Recover." },
    });

    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.deps.runTurn).toHaveBeenCalledTimes(1);
  });

  it("is delivered as before when the halt check itself fails, and says so", async () => {
    const guard = createGuard();
    guard.shouldDrop = () => {
      throw new Error("store is locked");
    };
    const harness = createHarness({}, guard);
    harnesses.push(harness);
    harness.service.deliver(request(WORKER, "queued"));

    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.deps.runTurn).toHaveBeenCalledTimes(1);
    expect(harness.deps.logger.warn).toHaveBeenCalledWith(expect.stringContaining("halt check failed"));
  });

  it("is still dropped when what a person wrote cannot be kept, and says so", async () => {
    const guard = createGuard();
    guard.keep = () => {
      throw new Error("session row is locked");
    };
    const harness = createHarness({}, guard);
    harnesses.push(harness);
    guard.haltedAt.set(WORKER, HALTED_AT);
    harness.service.deliver(request(WORKER, "queued"));

    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.deps.runTurn).not.toHaveBeenCalled();
    expect(harness.service.deliveryStatus({ sessionKey: WORKER, idempotencyKey: "queued" }).status).toBe("dropped");
    expect(harness.deps.logger.warn).toHaveBeenCalledWith(expect.stringContaining("could not be kept"));
  });
});

describe("a session a stop is cutting the turn of is held until its halt is done", () => {
  it("claims nothing for it while it is fenced, and everything once the fence is lifted with no halt", async () => {
    const harness = createHarness();
    harnesses.push(harness);
    const guard = harness.guard as Guard;
    guard.fenced.add(WORKER);
    harness.service.deliver(request(WORKER, "held"));
    harness.service.deliver(request(OTHER, "free"));

    await harness.service.drainNow();
    await harness.service.waitForIdle();
    expect((harness.deps.runTurn as ReturnType<typeof vi.fn>).mock.calls.map(([item]) => item.idempotencyKey)).toEqual([
      "free",
    ]);

    // A stop that halted nothing: the fence runs out, and the row is delivered.
    guard.fenced.delete(WORKER);
    await harness.service.drainNow();
    await harness.service.waitForIdle();
    expect((harness.deps.runTurn as ReturnType<typeof vi.fn>).mock.calls.map(([item]) => item.idempotencyKey)).toEqual([
      "free",
      "held",
    ]);
  });

  it("puts an interrupt-steered row back rather than steering it into the turn that is going", async () => {
    const harness = createHarness({ trySteer: vi.fn(() => true) });
    harnesses.push(harness);
    (harness.guard as Guard).fenced.add(WORKER);
    harness.service.deliver({
      sessionKey: WORKER,
      idempotencyKey: "note",
      steerMode: "interrupt",
      input: teammate("Hi"),
    });

    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.deps.trySteer).not.toHaveBeenCalled();
    expect(harness.service.deliveryStatus({ sessionKey: WORKER, idempotencyKey: "note" }).status).toBe("queued");
  });

  // Roll 103's case: the note was handed to the live turn, the kill cut the turn, the worker let the note go and
  // kicked the drain, and the killed session started a turn on it.
  it("a note handed to a turn that is cut is not run by the session that was stopped, and is kept for its position", async () => {
    const steering = acceptsOnce();
    const harness = createHarness({ trySteer: steering.trySteer as never });
    harnesses.push(harness);
    const guard = harness.guard as Guard;
    harness.service.deliver({
      sessionKey: WORKER,
      idempotencyKey: "note",
      steerMode: "interrupt",
      input: teammate("Use plain prose."),
    });
    await vi.waitFor(() => expect(steering.callbacks()).toBeDefined());

    // The halt's own sweep skips a row a turn holds a lease on, which is why this row is left.
    expect(dropQueuedSessionInputsForSession(harness.db, WORKER, { queuedBefore: 5_500, now: 1_500 })).toEqual({
      dropped: 0,
      leased: 1,
    });

    // The kill: fenced first, then the turn is cut and the worker is told it was lost.
    guard.fenced.add(WORKER);
    steering.callbacks()?.onLost("aborted");
    await harness.service.drainNow();
    await harness.service.waitForIdle();
    expect(harness.deps.runTurn).not.toHaveBeenCalled();

    // The halt is written, and the fence lifted: the row, queued before it, is dropped and kept, never run.
    harness.at(6_000);
    guard.haltedAt.set(WORKER, 5_500);
    guard.fenced.delete(WORKER);
    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.deps.runTurn).not.toHaveBeenCalled();
    expect(harness.service.deliveryStatus({ sessionKey: WORKER, idempotencyKey: "note" }).status).toBe("dropped");
    expect(guard.kept).toEqual(["note"]);
  });
});

describe("a row claimed just before the stop began is not run by the session being stopped", () => {
  it("is put back when the fence goes up while it waits to be dispatched, held, and dropped once the halt is written", async () => {
    const gate = deferred();
    const harness = createHarness({
      hasPersisted: vi.fn(async () => {
        await gate.promise;
        return false;
      }),
    });
    harnesses.push(harness);
    const guard = harness.guard as Guard;
    harness.service.deliver(request(WORKER, "note"));
    await harness.service.drainNow();

    // The kill lands between the claim and the dispatch: the turn is cut, so no steer finds a run.
    guard.fenced.add(WORKER);
    gate.resolve();
    await harness.service.waitForIdle();
    expect(harness.deps.runTurn).not.toHaveBeenCalled();
    expect(harness.service.deliveryStatus({ sessionKey: WORKER, idempotencyKey: "note" }).status).toBe("queued");

    harness.at(6_000);
    guard.haltedAt.set(WORKER, 5_500);
    guard.fenced.delete(WORKER);
    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.deps.runTurn).not.toHaveBeenCalled();
    expect(harness.service.deliveryStatus({ sessionKey: WORKER, idempotencyKey: "note" }).status).toBe("dropped");
    expect(guard.kept).toEqual(["note"]);
  });

  it("is settled as processed, not kept, when the stopped turn had already read it", async () => {
    const harness = createHarness({ hasPersisted: vi.fn(async () => true) });
    harnesses.push(harness);
    const guard = harness.guard as Guard;
    guard.haltedAt.set(WORKER, HALTED_AT);
    harness.service.deliver(request(WORKER, "read"));

    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.service.deliveryStatus({ sessionKey: WORKER, idempotencyKey: "read" }).status).toBe("processed");
    expect(guard.kept).toEqual([]);
  });
});

describe("a session no manager halted changes nothing", () => {
  it("a note lost with its turn is put back and run as before: an ordinary chat's own Stop", async () => {
    const steering = acceptsOnce();
    const harness = createHarness({ trySteer: steering.trySteer as never });
    harnesses.push(harness);
    harness.service.deliver({
      sessionKey: WORKER,
      idempotencyKey: "note",
      steerMode: "interrupt",
      input: teammate("Hi"),
    });
    await vi.waitFor(() => expect(steering.callbacks()).toBeDefined());

    steering.callbacks()?.onLost("aborted");
    await vi.waitFor(() => expect(harness.deps.runTurn).toHaveBeenCalledTimes(1));
    await harness.service.waitForIdle();

    expect(harness.guard && (harness.guard as Guard).kept).toEqual([]);
  });

  it("every row is delivered, dropped or held by nobody, when no guard is given at all", async () => {
    const harness = createHarness({}, undefined);
    harnesses.push(harness);
    harness.service.deliver(request(WORKER, "a"));
    harness.service.deliver(request(OTHER, "b"));

    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.deps.runTurn).toHaveBeenCalledTimes(2);
  });
});

// A-1125-49: a row written after the halt by someone who cannot resume the session starts no turn. The guard says
// whether it was held for the resume or dropped at the row's cap; either way the queue settles it and runs nothing,
// and the rows behind it, the lead's message among them, are not blocked.
describe("a halted session's row from someone who cannot resume it", () => {
  function holdingGuard(outcome: (key: string) => "held" | "dropped" | "run") {
    const asked: string[] = [];
    const guard: SessionInputPreHaltGuard = {
      heldSessions: () => [],
      shouldDrop: () => false,
      holdAfterHalt: async (item) => {
        asked.push(item.idempotencyKey);
        return outcome(item.idempotencyKey);
      },
    };
    return { guard, asked };
  }

  it("starts no turn when held or dropped, settles each, and runs the lead's message behind them", async () => {
    const { guard, asked } = holdingGuard((key) =>
      key === "outsider-1" ? "held" : key === "outsider-2" ? "dropped" : "run",
    );
    const harness = createHarness({}, guard);
    harnesses.push(harness);
    harness.service.deliver({ sessionKey: WORKER, idempotencyKey: "outsider-1", input: teammate("status?") });
    harness.service.deliver({ sessionKey: WORKER, idempotencyKey: "outsider-2", input: teammate("and now?") });
    harness.service.deliver({ sessionKey: WORKER, idempotencyKey: "lead", input: teammate("carry on") });

    for (let i = 0; i < 3; i += 1) {
      await harness.service.drainNow();
      await harness.service.waitForIdle();
    }

    expect(asked).toEqual(["outsider-1", "outsider-2", "lead"]);
    const ran = (harness.deps.runTurn as ReturnType<typeof vi.fn>).mock.calls.map(([item]) => item.idempotencyKey);
    expect(ran).toEqual(["lead"]);
    expect(harness.service.deliveryStatus({ sessionKey: WORKER, idempotencyKey: "outsider-1" }).status).toBe(
      "processed",
    );
    expect(harness.service.deliveryStatus({ sessionKey: WORKER, idempotencyKey: "outsider-2" }).status).toBe("dropped");
  });

  it("fails closed when the guard's hold fails: no turn, the row is tried again later", async () => {
    const guard: SessionInputPreHaltGuard = {
      heldSessions: () => [],
      shouldDrop: () => false,
      holdAfterHalt: async () => {
        throw new Error("store busy");
      },
    };
    const harness = createHarness({}, guard);
    harnesses.push(harness);
    harness.service.deliver({ sessionKey: WORKER, idempotencyKey: "m", input: teammate("status?") });

    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.deps.runTurn).not.toHaveBeenCalled();
    expect(harness.service.deliveryStatus({ sessionKey: WORKER, idempotencyKey: "m" })).toMatchObject({
      status: "queued",
      attempts: 1,
      lastError: expect.stringContaining("store busy"),
    });
  });
});

// A-1125-49, the Arc lead: a halted session that is mid-turn (woken by a callback, say) does not take an outsider's
// message into that turn either. The hold is asked before any steer.
describe("an outsider's message to a halted session that is mid-turn", () => {
  it("is held, not steered into the running turn, and starts no turn of its own", async () => {
    const asked: string[] = [];
    const guard: SessionInputPreHaltGuard = {
      heldSessions: () => [],
      shouldDrop: () => false,
      holdAfterHalt: async (item) => {
        asked.push(item.idempotencyKey);
        return "held";
      },
    };
    // A running turn that would take any steer.
    const trySteer = vi.fn(() => true);
    const harness = createHarness({ trySteer }, guard);
    harnesses.push(harness);
    harness.service.deliver({
      sessionKey: WORKER,
      idempotencyKey: "outsider-mid-turn",
      input: teammate("status?"),
      steerMode: "interrupt",
    });

    for (let i = 0; i < 3; i += 1) {
      await harness.service.drainNow();
      await harness.service.waitForIdle();
    }

    expect(asked).toContain("outsider-mid-turn");
    expect(trySteer).not.toHaveBeenCalled();
    expect(harness.deps.runTurn).not.toHaveBeenCalled();
    expect(harness.service.deliveryStatus({ sessionKey: WORKER, idempotencyKey: "outsider-mid-turn" }).status).toBe(
      "processed",
    );
  });
});
