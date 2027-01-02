/**
 * End-to-end lock grant wake delivery through `createGatewaySessionInputDeliveryService`
 * against a real SQLite 1p.db (`locks` + `session_input_queue`):
 *
 * 1. A waiting session that stays in a running FIFO turn receives its `granted`
 *    notice immediately on the interrupt steer path instead of waiting behind
 *    `inFlightSessions` until the turn finishes.
 * 2. A queued `granted` notice whose claim was released, broken, or expired
 *    before delivery is dropped with a receipt on both the interrupt and FIFO
 *    paths — including if the claim ends while an armed steer waits — so no
 *    stale grant ever steers or starts a turn.
 * 3. Non-grant lock notices (`expired`, `broken`, `wait-expired`) and ordinary
 *    deliveries are untouched.
 * 4. A `granted` notice given up on after its tries passes the lock on: the next
 *    in line gets it, and the session's chat and its lead are told which lock.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteAgentRunWorkStarted } from "../../infra/agent-run-work.js";
import { startGrantedClaim } from "../../locks/grant-start.js";
import { setLockServiceDepsForTests } from "../../locks/service-state.js";
import { claimLock, listActiveLocksForResource, releaseLock } from "../../locks/service.js";
import { stopLockService } from "../../locks/sweeper.js";
import { readLockClaim } from "../../locks/validate.js";
import { getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createSessionInputQueueStore } from "./store.js";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn((sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    entry: { sessionId: `sid:${sessionKey}` } as { sessionId: string; label?: string; spawnedBy?: string },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  })),
  steerSystemEntryIntoActiveRun: vi.fn<(...args: unknown[]) => boolean>(() => false),
  steerIntoActiveRun: vi.fn<(...args: unknown[]) => boolean>(() => false),
  appendSystemEntryInSessionLane: vi.fn(async (_entry: unknown) => ({ ok: true })),
  appendInlineUserTurnRejectionSystemEntry: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: mocks.loadSessionEntry,
}));

vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: mocks.steerSystemEntryIntoActiveRun,
  steerIntoActiveRun: mocks.steerIntoActiveRun,
  withdrawMidTurnSteer: () => "unknown",
}));

vi.mock("../../gateway/system-entry.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../gateway/system-entry.js")>();
  return {
    ...original,
    appendSystemEntryInSessionLane: mocks.appendSystemEntryInSessionLane,
  };
});

vi.mock("../../gateway/inline-user-turn-limit.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../gateway/inline-user-turn-limit.js")>();
  return {
    ...original,
    appendInlineUserTurnRejectionSystemEntry: mocks.appendInlineUserTurnRejectionSystemEntry,
  };
});

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

const MIN = 60_000;
const START = Date.UTC(2026, 11, 11, 10, 0, 0);

let scratch = "";
let now = START;
let ids = 0;
let services: Array<ReturnType<typeof createGatewaySessionInputDeliveryService>> = [];

function claim(over: Record<string, unknown> = {}) {
  const input = readLockClaim({ resource: "machine:worker-1", reason: "worker-1 run", ttl_minutes: 20, ...over });
  if ("error" in input) {
    throw new Error(input.error);
  }
  return input;
}

function holder(name: string) {
  return { sessionKey: `agent:main:${name}`, agentId: "main" };
}

type GatewayServiceParams = Parameters<typeof createGatewaySessionInputDeliveryService>[0];

function createService(overrides?: {
  runFromStoredAuthority?: GatewayServiceParams["runFromStoredAuthority"];
  waitForRun?: GatewayServiceParams["subagent"]["waitForRun"];
  isLockClaimHeld?: GatewayServiceParams["isLockClaimHeld"];
}) {
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const runFromStoredAuthority = vi.fn<GatewayServiceParams["runFromStoredAuthority"]>(
    overrides?.runFromStoredAuthority ?? (async () => ({ runId: "run-1" })),
  );
  const waitForRun = vi.fn<GatewayServiceParams["subagent"]["waitForRun"]>(
    overrides?.waitForRun ?? (async () => ({ status: "ok" as const })),
  );
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const service = createGatewaySessionInputDeliveryService({
    store,
    now: () => now,
    logger,
    subagent: { waitForRun },
    runFromStoredAuthority,
    isLockClaimHeld: overrides?.isLockClaimHeld,
  });
  services.push(service);
  return { service, store, runFromStoredAuthority, waitForRun, logger };
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-lock-grant-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  now = START;
  ids = 0;
  services = [];
  mocks.loadSessionEntry.mockClear();
  mocks.steerSystemEntryIntoActiveRun.mockReset().mockReturnValue(false);
  mocks.steerIntoActiveRun.mockReset().mockReturnValue(false);
});

afterEach(() => {
  for (const service of services.splice(0)) {
    service.stop();
  }
  stopLockService();
  setLockServiceDepsForTests(null);
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("lock grant wake delivery through session-input", () => {
  it("steers a grant into a running FIFO turn promptly instead of waiting for the turn to end", async () => {
    let finishBusyTurn!: () => void;
    const busyTurn = new Promise<{ status: "ok" }>((resolve) => {
      finishBusyTurn = () => resolve({ status: "ok" });
    });
    const waitForRun = vi.fn(() => busyTurn);
    const { service, runFromStoredAuthority } = createService({ waitForRun });
    service.start();

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: async (params) => await service.cancel(params),
    });

    // Session B starts a long-running FIFO turn (occupying inFlightSessions).
    await service.deliver({
      sessionKey: "agent:main:b",
      idempotencyKey: "busy-turn-1",
      input: { kind: "user", text: "work while waiting" },
    });
    await vi.waitFor(() => expect(runFromStoredAuthority).toHaveBeenCalledTimes(1));

    // A holds worker-1, B queues with default on_expire ("wake").
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });

    // B's running turn is streaming and accepts mid-turn system steers.
    mocks.steerSystemEntryIntoActiveRun.mockImplementation((_sessionId, _entry, opts) => {
      const callbacks = opts as { onQueued?: () => void; onDrained?: () => void };
      callbacks.onQueued?.();
      callbacks.onDrained?.();
      return true;
    });

    // A releases worker-1 while B's FIFO turn is still in flight.
    await releaseLock("agent:main:a", "machine:worker-1");

    // The grant notice reaches B's active run immediately via interrupt steering.
    await vi.waitFor(() => expect(mocks.steerSystemEntryIntoActiveRun).toHaveBeenCalledTimes(1));
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "processed" });
    // No second turn was needed; B's original FIFO turn is still running.
    expect(runFromStoredAuthority).toHaveBeenCalledTimes(1);

    finishBusyTurn();
    await service.waitForIdle();
  });

  it("drops a stale queued grant notice on the FIFO path after the claim was released", async () => {
    const { service, store, runFromStoredAuthority, logger } = createService();

    // Queue notices while the delivery service is not yet started (simulates a notice
    // trapped behind a busy turn or surviving a restart without cancel having run).
    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: undefined,
    });

    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    await claimLock(holder("c"), claim(), { queue: true });

    // A releases -> B is granted claim-2, notice queued in session_input_queue.
    await releaseLock("agent:main:a", "machine:worker-1");
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "queued" });

    // B releases claim-2 (promoting C to claim-3) before B's grant notice is delivered.
    await releaseLock("agent:main:b", "machine:worker-1");

    // Start draining: B's stale grant must be dropped without steering or starting a turn,
    // while C's current grant for claim-3 IS delivered.
    service.start();
    await service.drainNow();
    await service.waitForIdle();

    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "dropped" });
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:c", idempotencyKey: "lock:claim-3:granted" }),
    ).toMatchObject({ status: "processed" });
    expect(mocks.steerSystemEntryIntoActiveRun).not.toHaveBeenCalledWith(
      "sid:agent:main:b",
      expect.anything(),
      expect.anything(),
    );
    expect(runFromStoredAuthority).toHaveBeenCalledTimes(1);
    expect(runFromStoredAuthority).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: "agent:main:c", clientMessageId: "lock:claim-3:granted" }),
      undefined,
      undefined,
      undefined,
      expect.any(Number),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(AbortSignal),
    );
    expect(store.countQueued()).toBe(0);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("evt=session-input-dropped-before-delivery"));
  });

  it("drops a stale grant notice on the interrupt path without steering or falling back to FIFO", async () => {
    const { service, runFromStoredAuthority } = createService();
    service.start();

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async () => ({ deliveryId: "noop", status: "queued" }),
      cancel: undefined,
    });

    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    await releaseLock("agent:main:a", "machine:worker-1");
    // B releases claim-2 before the interrupt delivery is processed.
    await releaseLock("agent:main:b", "machine:worker-1");

    // Even if a live run would accept steering, the pre-delivery check drops the stale grant first.
    mocks.steerSystemEntryIntoActiveRun.mockReturnValue(true);

    await service.deliver({
      sessionKey: "agent:main:b",
      idempotencyKey: "lock:claim-2:granted",
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: "lock",
        text: 'You now hold the exclusive lock "machine:worker-1".',
        data: { source: "lock", event: "granted", resource: "machine:worker-1", claimId: "claim-2", kind: "exclusive" },
      },
    });
    await service.waitForIdle();

    expect(mocks.steerSystemEntryIntoActiveRun).not.toHaveBeenCalled();
    expect(runFromStoredAuthority).not.toHaveBeenCalled();
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "dropped" });
  });

  it("drops a grant notice whose claim has passed expiresAt even before the sweeper settles it", async () => {
    const { service, runFromStoredAuthority } = createService();

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: undefined,
    });

    await claimLock(holder("a"), claim({ ttl_minutes: 10 }), { queue: false });
    await claimLock(holder("b"), claim({ ttl_minutes: 10 }), { queue: true });
    await releaseLock("agent:main:a", "machine:worker-1");

    // B's turn has started its time; advance past its 10-minute TTL without running sweepDueLocks.
    expect(await startGrantedClaim("claim-2")).toBe(true);
    now += 11 * MIN;

    service.start();
    await service.drainNow();
    await service.waitForIdle();

    expect(runFromStoredAuthority).not.toHaveBeenCalled();
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "dropped" });
  });

  it("re-checks currentness before runTurn if a claim ends while an armed steer waits", async () => {
    const { service, runFromStoredAuthority } = createService();

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: undefined,
    });

    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    await releaseLock("agent:main:a", "machine:worker-1");

    let expireArmed!: () => void;
    mocks.steerSystemEntryIntoActiveRun.mockImplementation((_sessionId, _entry, opts) => {
      const nextRun = (opts as { nextRun?: { onArmed?: () => void; onExpired?: () => void } }).nextRun;
      if (!nextRun?.onArmed || !nextRun.onExpired) {
        return false;
      }
      nextRun.onArmed();
      expireArmed = nextRun.onExpired;
      return true;
    });

    service.start();
    await service.drainNow();
    await vi.waitFor(() => expect(expireArmed).toBeDefined());

    // Claim is released while the armed steer is waiting.
    await releaseLock("agent:main:b", "machine:worker-1");
    expireArmed();
    await service.waitForIdle();

    expect(runFromStoredAuthority).not.toHaveBeenCalled();
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "dropped" });
  });

  it("leaves non-grant lock notices and other deliveries untouched", async () => {
    const { service, runFromStoredAuthority } = createService();

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: undefined,
    });

    await claimLock(holder("a"), claim({ ttl_minutes: 5 }), { queue: false });
    await releaseLock("agent:main:a", "machine:worker-1");

    // Enqueue an `expired` lock notice for the already-ended claim plus a normal user message.
    await service.deliver({
      sessionKey: "agent:main:a",
      idempotencyKey: "lock:claim-1:expired",
      input: {
        kind: "system",
        type: "lock",
        text: 'Your lock "machine:worker-1" timed out.',
        data: { source: "lock", event: "expired", resource: "machine:worker-1", claimId: "claim-1", kind: "exclusive" },
      },
    });
    await service.deliver({
      sessionKey: "agent:main:other",
      idempotencyKey: "user-msg-1",
      input: { kind: "user", text: "hello" },
    });

    service.start();
    await service.drainNow();
    await service.waitForIdle();

    expect(
      service.deliveryStatus({ sessionKey: "agent:main:a", idempotencyKey: "lock:claim-1:expired" }),
    ).toMatchObject({ status: "processed" });
    expect(service.deliveryStatus({ sessionKey: "agent:main:other", idempotencyKey: "user-msg-1" })).toMatchObject({
      status: "processed",
    });
    expect(runFromStoredAuthority).toHaveBeenCalledTimes(2);
  });

  it("passes the lock on when a grant is given up on, and names it to the session's chat and its lead", async () => {
    const { service, runFromStoredAuthority } = createService({
      runFromStoredAuthority: async (run) => ({ runId: `run:${run.sessionKey}` }),
      waitForRun: async ({ runId }) =>
        runId === "run:agent:main:b"
          ? { status: "error" as const, error: "the computer is not connected" }
          : { status: "ok" as const },
    });
    mocks.appendSystemEntryInSessionLane.mockClear();
    mocks.loadSessionEntry.mockImplementation((sessionKey: string) => ({
      cfg: { agents: { list: [{ id: "main", default: true }] } },
      entry: {
        sessionId: `sid:${sessionKey}`,
        ...(sessionKey === "agent:main:b" ? { label: "coder-1", spawnedBy: "agent:main:lead" } : {}),
      },
      canonicalKey: sessionKey,
      storePath: "missing-sessions.db",
    }));
    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: async (params) => await service.cancel(params),
    });
    try {
      await claimLock(holder("a"), claim(), { queue: false });
      await claimLock(holder("b"), claim(), { queue: true });
      await claimLock(holder("c"), claim(), { queue: true });
      service.start();
      await releaseLock("agent:main:a", "machine:worker-1");

      // Three tries, each after its wait, then the grant is given up on.
      for (let i = 0; i < 6; i += 1) {
        await service.waitForIdle();
        now += 10_000;
        await service.drainNow();
      }
      await service.waitForIdle();
    } finally {
      mocks.loadSessionEntry.mockReset().mockImplementation((sessionKey: string) => ({
        cfg: { agents: { list: [{ id: "main", default: true }] } },
        entry: { sessionId: `sid:${sessionKey}` },
        canonicalKey: sessionKey,
        storePath: "missing-sessions.db",
      }));
    }

    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "dropped" });
    expect(listActiveLocksForResource("machine:worker-1").map((row) => [row.sessionKey, row.state])).toEqual([
      ["agent:main:c", "held"],
    ]);
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:c", idempotencyKey: "lock:claim-3:granted" }),
    ).toMatchObject({ status: "processed" });

    expect(mocks.appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);
    expect(mocks.appendSystemEntryInSessionLane).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:b",
        type: "session-input-failed",
        text: expect.stringContaining('The lock "machine:worker-1" came free for you'),
      }),
    );
    const toLead = runFromStoredAuthority.mock.calls
      .map(([run]) => run)
      .filter((run) => run.sessionKey === "agent:main:lead");
    expect(toLead).toHaveLength(1);
    expect(toLead[0]?.message).toContain('The lock "machine:worker-1" came free for coder-1 (session agent:main:b)');
    expect(toLead[0]?.message).toContain("It does not hold the lock and no longer waits for it.");
    expect(toLead[0]?.message).not.toContain("not connected");
  });

  it("fails closed without delivering when the claim check throws, then retries on a later drain", async () => {
    let checkThrows = true;
    const isLockClaimHeldMock = vi.fn((_claimId: string, _nowMs: number) => {
      if (checkThrows) {
        throw new Error("sqlite busy");
      }
      return true;
    });
    const { service, runFromStoredAuthority, logger } = createService({
      isLockClaimHeld: isLockClaimHeldMock,
    });

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: undefined,
    });

    await claimLock(holder("a"), claim({ ttl_minutes: 5 }), { queue: false });
    await claimLock(holder("b"), claim({ ttl_minutes: 5 }), { queue: true });
    await releaseLock("agent:main:a", "machine:worker-1");

    service.start();
    await service.drainNow();
    await service.waitForIdle();

    // First attempt failed closed: no steer, no turn, logged warning, queued for retry.
    expect(mocks.steerSystemEntryIntoActiveRun).not.toHaveBeenCalled();
    expect(runFromStoredAuthority).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("session input pre-delivery check failed"));
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "queued" });

    // Once the check recovers and retry backoff elapses, the grant is delivered normally.
    checkThrows = false;
    now += 2_000;
    await service.drainNow();
    await service.waitForIdle();

    expect(runFromStoredAuthority).toHaveBeenCalledTimes(1);
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "processed" });
  });

  it("keeps the lock held, names it in the chat, and notifies the lead when a grant turn stops partway", async () => {
    mocks.loadSessionEntry.mockImplementation((sessionKey: string) => ({
      cfg: { agents: { list: [{ id: "main", default: true }] } },
      entry:
        sessionKey === "agent:main:b"
          ? { sessionId: `sid:${sessionKey}`, label: "coder-1", spawnedBy: "agent:main:lead" }
          : { sessionId: `sid:${sessionKey}` },
      canonicalKey: sessionKey,
      storePath: "missing-sessions.db",
    }));

    const runFromStoredAuthority = vi.fn(
      async (run: { sessionKey: string; idempotencyKey?: string; message: string }) => {
        if (run.sessionKey === "agent:main:b") {
          // Simulate work starting (e.g. tool call or ACP prompt sent) before the turn fails.
          noteAgentRunWorkStarted(run.idempotencyKey, "tool");
          throw new Error("harness pipe lost mid-turn");
        }
        return { runId: run.idempotencyKey ?? "lead-run" };
      },
    );

    const { service } = createService({
      runFromStoredAuthority: runFromStoredAuthority as unknown as GatewayServiceParams["runFromStoredAuthority"],
    });

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: undefined,
    });

    await claimLock(holder("a"), claim({ ttl_minutes: 10 }), { queue: false });
    await claimLock(holder("b"), claim({ ttl_minutes: 10 }), { queue: true });
    await claimLock(holder("c"), claim({ ttl_minutes: 10 }), { queue: true });
    await releaseLock("agent:main:a", "machine:worker-1");

    service.start();
    await service.drainNow();
    await service.waitForIdle();

    // Did not retry b, and did NOT pass the lock on to c (b still holds it, c still waits).
    const bCalls = runFromStoredAuthority.mock.calls.filter(([run]) => run.sessionKey === "agent:main:b");
    expect(bCalls).toHaveLength(1);
    expect(listActiveLocksForResource("machine:worker-1").map((row) => [row.sessionKey, row.state])).toEqual([
      ["agent:main:b", "held"],
      ["agent:main:c", "waiting"],
    ]);

    // Target chat notice names the lock and states it stopped partway.
    expect(mocks.appendSystemEntryInSessionLane).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:b",
        type: "session-input-failed",
        text: expect.stringContaining('The turn for lock "machine:worker-1" stopped partway after running a tool'),
        data: expect.objectContaining({
          stoppedPartway: "tool",
          resource: "machine:worker-1",
        }),
      }),
    );

    // Lead is notified naming the lock, session, and that it may still hold the lock.
    const toLead = runFromStoredAuthority.mock.calls
      .map(([run]) => run)
      .filter((run) => run.sessionKey === "agent:main:lead");
    expect(toLead).toHaveLength(1);
    expect(toLead[0]?.message).toContain('The lock "machine:worker-1" was granted to coder-1 (session agent:main:b)');
    expect(toLead[0]?.message).toContain("stopped partway after running a tool");
    expect(toLead[0]?.message).toContain("may still hold the lock");
  });
});
