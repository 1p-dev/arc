/**
 * The installation's lock pool end to end over a real 1p.db file: claim,
 * release, the queue, shared seats, time-outs, the operator's break, and a
 * restart in between. Only a release or a time-out fires a wake, and every
 * wake goes through the session-input delivery the timer's callbacks use,
 * here a recording stand-in.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionInputTargetNotFoundError, type DeliverSessionInputParams } from "../agents/session-input/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { startGrantedClaim } from "./grant-start.js";
import { setLockServiceDepsForTests } from "./service-state.js";
import {
  breakLock,
  claimLock,
  giveUpUnstartedLocks,
  leaveLockQueues,
  lockStatus,
  releaseLock,
  releaseLocksOfSessions,
  updateSharedLockSeats,
} from "./service.js";
import { listEndedLockRows } from "./store.js";
import { lockTimerArmedFor, runLockTick, startLockService, stopLockService } from "./sweeper.js";
import type { LockHolder } from "./types.js";
import { readLockClaim, type LockClaimInput } from "./validate.js";

const MIN = 60_000;
const START = Date.UTC(2026, 10, 11, 12, 0, 0);

let scratch = "";
let now = START;
let ids = 0;
let delivered: DeliverSessionInputParams[] = [];

function holder(name: string): LockHolder {
  return { sessionKey: `agent:main:${name}`, agentId: "main" };
}

function claim(over: Record<string, unknown> = {}): LockClaimInput {
  const input = readLockClaim({ resource: "test-runner", reason: "lint #1", ttl_minutes: 10, ...over });
  if ("error" in input) {
    throw new Error(input.error);
  }
  return input;
}

function events(): Array<[string, unknown, string | undefined]> {
  return delivered.map((d) => [d.sessionKey, (d.input as { data?: { event?: unknown } }).data?.event, d.steerMode]);
}

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "locks-service-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  now = START;
  ids = 0;
  delivered = [];
  setLockServiceDepsForTests({
    now: () => now,
    newId: () => `claim-${++ids}`,
    deliver: async (params) => {
      delivered.push(params);
      return { deliveryId: `d${delivered.length}`, status: "queued" };
    },
  });
  await startLockService();
});

afterEach(() => {
  stopLockService();
  setLockServiceDepsForTests(null);
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("claim and release", () => {
  it("a free lock is held at once; a held one is busy to claim and queued to wait", async () => {
    const first = await claimLock(holder("a"), claim(), { queue: false });
    expect(first).toMatchObject({ status: "held", claim: { id: "claim-1", expiresAt: START + 10 * MIN } });

    const busy = await claimLock(holder("b"), claim(), { queue: false });
    expect(busy.status).toBe("busy");

    const queued = await claimLock(holder("b"), claim(), { queue: true });
    expect(queued).toMatchObject({ status: "queued", position: 1 });
    expect((await lockStatus("test-runner")).map((e) => [e.sessionKey, e.state])).toEqual([
      ["agent:main:a", "held"],
      ["agent:main:b", "waiting"],
    ]);
  });

  it("a session never queues behind itself: claiming again renews its own claim", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    now += 5 * MIN;
    const again = await claimLock(holder("a"), claim({ ttl_minutes: 30 }), { queue: true });
    expect(again).toMatchObject({ status: "held", renewed: true, claim: { expiresAt: now + 30 * MIN } });
    expect(await lockStatus()).toHaveLength(1);
  });

  it("a release serves the next waiter first in, first out, and wakes only it", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    await claimLock(holder("c"), claim(), { queue: true });
    expect(delivered).toEqual([]);

    expect((await releaseLock("agent:main:a", "test-runner")).status).toBe("released");
    expect(events()).toEqual([["agent:main:b", "granted", "interrupt"]]);
    expect(delivered[0]?.idempotencyKey).toBe("lock:claim-2:granted");
    expect(delivered[0]?.input).toMatchObject({ kind: "system", type: "lock" });
    const board = await lockStatus("test-runner");
    expect(board.map((e) => [e.sessionKey, e.state, e.position])).toEqual([
      ["agent:main:b", "held", undefined],
      ["agent:main:c", "waiting", 1],
    ]);
  });

  it("leaving the queue wakes nobody and lets the one behind move up", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    await claimLock(holder("c"), claim(), { queue: true });
    expect((await releaseLock("agent:main:b", "test-runner")).status).toBe("left");
    expect(delivered).toEqual([]);
    expect((await lockStatus("test-runner")).find((e) => e.sessionKey === "agent:main:c")?.position).toBe(1);
  });
});

// A position's last holder, when a replacement takes it over, gives up what it
// holds and waits for (agents/team-chat/position-takeover.ts), as a chat moved
// to the Trash does: the replacement cannot know how far that work got.
describe("releaseLocksOfSessions: everything a session holds or waits for", () => {
  it("releases its holds and leaves its waits, whatever the case of its key, and serves the queue behind it", async () => {
    await claimLock(holder("old"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    await claimLock(holder("b"), claim({ resource: "deploy-mai" }), { queue: false });
    await claimLock(holder("old"), claim({ resource: "deploy-mai" }), { queue: true });

    expect(await releaseLocksOfSessions(["Agent:Main:OLD"])).toEqual({
      left: ["deploy-mai"],
      released: ["test-runner"],
    });
    expect((await lockStatus()).map((e) => [e.resource, e.sessionKey, e.state])).toEqual([
      ["deploy-mai", "agent:main:b", "held"],
      ["test-runner", "agent:main:b", "held"],
    ]);
    // The next in line is told it holds the lock now; the session that gave it up is told nothing.
    expect(delivered.map((d) => d.sessionKey)).toEqual(["agent:main:b"]);
  });

  it("gives up nothing for a session that holds and waits for nothing", async () => {
    await claimLock(holder("a"), claim(), { queue: false });

    expect(await releaseLocksOfSessions(["agent:main:old", " "])).toEqual({ left: [], released: [] });
    expect(delivered).toEqual([]);
  });
});

// A halt takes a session out of every queue it waits in (agents/session-branch-halt.ts).
// Roll 52: a harness queued and ended its turn, was killed between turns, and
// the grant started it again.
describe("a halt leaves the session's queues", () => {
  it("dequeues it with no notice, and a later release grants the next waiter, never it", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    await claimLock(holder("c"), claim(), { queue: true });
    // b also holds another lock, which the halt leaves held.
    await claimLock(holder("b"), claim({ resource: "deploy-mai" }), { queue: false });

    expect(await leaveLockQueues("agent:main:b")).toEqual(["test-runner"]);
    expect(delivered).toEqual([]);
    expect((await lockStatus()).map((e) => [e.resource, e.sessionKey, e.state])).toEqual([
      ["deploy-mai", "agent:main:b", "held"],
      ["test-runner", "agent:main:a", "held"],
      ["test-runner", "agent:main:c", "waiting"],
    ]);

    await releaseLock("agent:main:a", "test-runner");
    expect(events()).toEqual([["agent:main:c", "granted", "interrupt"]]);
  });

  it("with nobody behind it, a later release grants no one and wakes no one", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });

    expect(await leaveLockQueues("agent:main:b")).toEqual(["test-runner"]);
    expect((await releaseLock("agent:main:a", "test-runner")).board).toEqual([]);
    expect(delivered).toEqual([]);
    expect(await leaveLockQueues("agent:main:b")).toEqual([]);
  });

  it("gives up a grant whose turn has not started, so the session is never granted it again", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    await claimLock(holder("c"), claim(), { queue: true });
    await releaseLock("agent:main:a", "test-runner");

    expect(await leaveLockQueues("agent:main:b")).toEqual([]);
    expect(await giveUpUnstartedLocks("agent:main:b")).toEqual(["test-runner"]);
    expect(await startGrantedClaim("claim-3")).toBe(true);
    now += 6 * MIN;
    await runLockTick();
    await releaseLock("agent:main:c", "test-runner");
    expect(await lockStatus()).toEqual([]);
    expect(events()).toEqual([
      ["agent:main:b", "granted", "interrupt"],
      ["agent:main:c", "granted", "interrupt"],
    ]);
  });

  it("keeps a lock whose turn has started", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    await releaseLock("agent:main:a", "test-runner");
    expect(await startGrantedClaim("claim-2")).toBe(true);

    expect(await giveUpUnstartedLocks("agent:main:b")).toEqual([]);
    expect((await lockStatus()).map((e) => [e.sessionKey, e.state])).toEqual([["agent:main:b", "held"]]);
  });
});

describe("shared seats", () => {
  it("holds up to its seat count, then queues, and a seat given back lets the next in", async () => {
    const seat = { resource: "machine:box", kind: "shared", seats: 2 };
    expect((await claimLock(holder("a"), claim(seat), { queue: true })).status).toBe("held");
    expect((await claimLock(holder("b"), claim(seat), { queue: true })).status).toBe("held");
    expect((await claimLock(holder("c"), claim(seat), { queue: true })).status).toBe("queued");
    expect((await claimLock(holder("d"), claim({ resource: "machine:box" }), { queue: false })).status).toBe("busy");
    expect(delivered).toEqual([]);

    await releaseLock("agent:main:a", "machine:box");
    expect(events()).toEqual([["agent:main:c", "granted", "interrupt"]]);
  });

  it("claiming again with fewer seats lowers the count, and with none stated keeps it", async () => {
    const seat = { resource: "machine:box", kind: "shared" };
    await claimLock(holder("a"), claim({ ...seat, seats: 2 }), { queue: false });
    const fewer = await claimLock(holder("a"), claim({ ...seat, seats: 1 }), { queue: false });
    expect(fewer).toMatchObject({ status: "held", renewed: true, claim: { seats: 1 } });
    expect((await claimLock(holder("b"), claim({ ...seat, seats: 2 }), { queue: false })).status).toBe("busy");

    const unstated = await claimLock(holder("a"), claim(seat), { queue: false });
    expect(unstated).toMatchObject({ status: "held", renewed: true, claim: { seats: 1 } });
  });

  it("claiming again with more seats serves the waiter they make room for, and wakes only it", async () => {
    const seat = { resource: "machine:box", kind: "shared" };
    await claimLock(holder("a"), claim({ ...seat, seats: 1 }), { queue: false });
    expect((await claimLock(holder("b"), claim({ ...seat, seats: 2 }), { queue: true })).status).toBe("queued");
    expect((await claimLock(holder("c"), claim({ ...seat, seats: 2 }), { queue: true })).status).toBe("queued");

    await claimLock(holder("a"), claim({ ...seat, seats: 2 }), { queue: false });
    expect((await lockStatus("machine:box")).map((e) => [e.sessionKey, e.state])).toEqual([
      ["agent:main:a", "held"],
      ["agent:main:b", "held"],
      ["agent:main:c", "waiting"],
    ]);
    expect(events()).toEqual([["agent:main:b", "granted", "interrupt"]]);
  });

  it("a waiter whose own new seat count lets it in is told by the result, not by a wake", async () => {
    const seat = { resource: "machine:box", kind: "shared" };
    await claimLock(holder("a"), claim({ ...seat, seats: 2 }), { queue: false });
    expect((await claimLock(holder("b"), claim({ ...seat, seats: 1 }), { queue: true })).status).toBe("queued");

    const again = await claimLock(holder("b"), claim({ ...seat, seats: 2, ttl_minutes: 20 }), { queue: true });
    expect(again).toMatchObject({ status: "held", claim: { seats: 2, expiresAt: now + 20 * MIN } });
    expect(delivered).toEqual([]);
  });

  it("a seat with no stated count shuts nobody out", async () => {
    for (const name of ["a", "b", "c", "d"]) {
      expect(
        (await claimLock(holder(name), claim({ resource: "machine:box", kind: "shared" }), { queue: false })).status,
      ).toBe("held");
    }
  });

  it("updating stated seats on matching shared claims promotes queued waiters immediately", async () => {
    const seat = { resource: "machine:box", kind: "shared", seats: 1 };
    await claimLock(holder("a"), claim(seat), { queue: false });
    expect((await claimLock(holder("b"), claim(seat), { queue: true })).status).toBe("queued");
    expect((await claimLock(holder("c"), claim(seat), { queue: true })).status).toBe("queued");

    const changed = await updateSharedLockSeats({
      resource: "machine:box",
      seats: 2,
      match: (row) => row.agentId === "main",
    });
    expect(changed).toBeGreaterThan(0);
    expect((await lockStatus("machine:box")).map((e) => [e.sessionKey, e.state, e.seats])).toEqual([
      ["agent:main:a", "held", 2],
      ["agent:main:b", "held", 2],
      ["agent:main:c", "waiting", 2],
    ]);
    expect(events()).toEqual([["agent:main:b", "granted", "interrupt"]]);
  });
});

describe("time-outs", () => {
  it("wakes the old holder (wake: its next turn) and the next waiter, who now holds the lock", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim({ ttl_minutes: 20 }), { queue: true });
    now += 10 * MIN - 1;
    await runLockTick();
    expect(delivered).toEqual([]);

    now += 1;
    await runLockTick();
    expect(events()).toEqual([
      ["agent:main:a", "expired", undefined],
      ["agent:main:b", "granted", "interrupt"],
    ]);
    expect((await lockStatus("test-runner"))[0]).toMatchObject({
      sessionKey: "agent:main:b",
      state: "held",
      // Its 20 minutes start with its turn (`grant-start.ts`).
      startBy: now + 5 * MIN,
    });
  });

  it("tells a coding harness its claim timed out, as any holder, and serves the next waiter", async () => {
    // A harness's turn takes the notice as its prompt (`acp/harness-system-notice.ts`).
    const harnessKey = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
    await claimLock({ sessionKey: harnessKey, agentId: "claude" }, claim(), { queue: false });
    await claimLock(holder("b"), claim({ ttl_minutes: 20 }), { queue: true });
    now += 10 * MIN;
    await runLockTick();
    expect(events()).toEqual([
      [harnessKey, "expired", undefined],
      ["agent:main:b", "granted", "interrupt"],
    ]);
    expect(lockTimerArmedFor()).toBe(now + 5 * MIN);
  });

  it("an interrupt claim is told on the interrupt path, joining a running turn", async () => {
    await claimLock(holder("a"), claim({ on_expire: "interrupt" }), { queue: false });
    now += 10 * MIN;
    await runLockTick();
    expect(events()).toEqual([["agent:main:a", "expired", "interrupt"]]);
  });

  it("a waiter whose wait runs out is told, and leaves the queue", async () => {
    await claimLock(holder("a"), claim({ ttl_minutes: 60 }), { queue: false });
    await claimLock(holder("b"), claim({ wait_minutes: 5 }), { queue: true });
    now += 5 * MIN;
    await runLockTick();
    expect(events()).toEqual([["agent:main:b", "wait-expired", undefined]]);
    expect(await lockStatus("test-runner")).toHaveLength(1);
  });

  it("status settles a time-out that is due before it answers", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    now += 11 * MIN;
    expect(await lockStatus()).toEqual([]);
    expect(events()).toEqual([["agent:main:a", "expired", undefined]]);
  });
});

describe("nothing fires but a release or a time-out", () => {
  it("claims, queueing, renewals, busy answers and status deliver nothing", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    await claimLock(holder("a"), claim({ ttl_minutes: 15 }), { queue: false });
    await claimLock(holder("b"), claim({ wait_minutes: 30 }), { queue: true });
    await lockStatus();
    await releaseLock("agent:main:nobody", "test-runner");
    now += 5 * MIN;
    await runLockTick();
    expect(delivered).toEqual([]);
  });
});

describe("the operator's break", () => {
  it("releases the holder with a recorded reason, tells it, and wakes the next waiter", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    const outcome = await breakLock({ resource: "test-runner", reason: "the runner is wedged" });
    expect(outcome.status).toBe("broken");
    expect(events()).toEqual([
      ["agent:main:a", "broken", undefined],
      ["agent:main:b", "granted", "interrupt"],
    ]);
    expect(delivered[0]?.input.text).toContain("the runner is wedged");
    expect(listEndedLockRows("test-runner", 5)[0]).toMatchObject({
      sessionKey: "agent:main:a",
      endReason: "broken",
      endNote: "the runner is wedged",
    });
  });

  it("breaks one seat when a claim id is named, and nothing when nobody holds it", async () => {
    const seat = { resource: "machine:box", kind: "shared" };
    await claimLock(holder("a"), claim(seat), { queue: false });
    await claimLock(holder("b"), claim(seat), { queue: false });
    await breakLock({ resource: "machine:box", reason: "stale", claimId: "claim-2" });
    expect((await lockStatus("machine:box")).map((e) => e.sessionKey)).toEqual(["agent:main:a"]);
    expect((await breakLock({ resource: "deploy-mai", reason: "x" })).status).toBe("not-held");
  });
});

describe("across a restart", () => {
  it("the claims and the queue survive the store reopening, and a time-out that fell due while down fires at boot", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    stopLockService();
    closePlayerOneDb();

    now += 30 * MIN;
    await startLockService();
    expect(events()).toEqual([
      ["agent:main:a", "expired", undefined],
      ["agent:main:b", "granted", "interrupt"],
    ]);
    expect((await lockStatus("test-runner"))[0]).toMatchObject({ sessionKey: "agent:main:b", state: "held" });
  });

  it("a wake the queue did not accept before the restart is sent by the next boot, under the same key", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async () => {
        throw new Error("queue unavailable");
      },
    });
    now += 10 * MIN;
    await runLockTick();
    stopLockService();
    closePlayerOneDb();

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => {
        delivered.push(params);
        return { deliveryId: "d", status: "queued" };
      },
    });
    await startLockService();
    expect(delivered.map((d) => d.idempotencyKey)).toEqual(["lock:claim-1:expired"]);
    await runLockTick();
    expect(delivered).toHaveLength(1);
  });
});

describe("the caller's own claim settles quietly", () => {
  it("a holder claiming again after its time-out, before the sweep, is not told it timed out", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    now += 11 * MIN;
    const again = await claimLock(holder("a"), claim(), { queue: false });
    expect(again).toMatchObject({ status: "held", renewed: false });
    expect(delivered).toEqual([]);
  });

  it("a waiter promoted inside its own claim call is told by the result, not by a wake", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    now += 10 * MIN;
    const again = await claimLock(holder("b"), claim(), { queue: true });
    expect(again).toMatchObject({ status: "held", renewed: true });
    expect(events()).toEqual([["agent:main:a", "expired", undefined]]);
  });

  it("refuses to renew a claim as another kind", async () => {
    await claimLock(holder("a"), claim({ resource: "machine:box", kind: "shared" }), { queue: false });
    const other = await claimLock(holder("a"), claim({ resource: "machine:box" }), { queue: false });
    expect(other.status).toBe("kind-mismatch");
    expect((await lockStatus("machine:box"))[0]?.kind).toBe("shared");
  });
});

describe("a wake the queue did not take", () => {
  function failWith(error: Error) {
    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async () => {
        throw error;
      },
    });
  }

  it("is tried again in 30 seconds even when nothing else is held or queued", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    failWith(new Error("queue unavailable"));
    now += 10 * MIN;
    await runLockTick();
    expect(lockTimerArmedFor()).toBe(now + 30_000);
  });

  it("is kept while the chat's agent is unavailable, and dropped once the chat is gone", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    failWith(new SessionInputTargetNotFoundError("agent away", "agent_unavailable"));
    now += 10 * MIN;
    await runLockTick();
    expect(lockTimerArmedFor()).toBe(now + 30_000);

    failWith(new SessionInputTargetNotFoundError("gone", "session_missing"));
    await runLockTick();
    expect(lockTimerArmedFor()).toBeUndefined();
  });

  it("never stops later claims and releases from working", async () => {
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    failWith(new Error("queue unavailable"));
    await expect(releaseLock("agent:main:a", "test-runner")).resolves.toMatchObject({ status: "released" });
    await expect(claimLock(holder("c"), claim(), { queue: true })).resolves.toMatchObject({ status: "queued" });
  });
});

describe("grant wakes: interrupt promptly, never deliver stale grants", () => {
  it("cancels a held claim's grant notice on release, break, and expiry, and never on leaving a wait", async () => {
    const cancelled: Array<{ sessionKey: string; idempotencyKey: string }> = [];
    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => {
        delivered.push(params);
        return { deliveryId: `d${delivered.length}`, status: "queued" };
      },
      cancel: async (params) => {
        cancelled.push(params);
        return { cancelled: true };
      },
    });

    await claimLock(holder("a"), claim({ ttl_minutes: 10 }), { queue: false });
    await claimLock(holder("b"), claim({ ttl_minutes: 10 }), { queue: true });
    await claimLock(holder("c"), claim({ ttl_minutes: 10 }), { queue: true });
    await claimLock(holder("d"), claim({ ttl_minutes: 10 }), { queue: true });

    // Leaving a wait never held a claim, so no grant cancel is issued.
    await releaseLock("agent:main:d", "test-runner");
    expect(cancelled).toEqual([]);

    // Releasing a held claim cancels its grant idempotency key and promotes b.
    await releaseLock("agent:main:a", "test-runner");
    expect(cancelled).toEqual([{ sessionKey: "agent:main:a", idempotencyKey: "lock:claim-1:granted" }]);

    // Breaking b's held claim cancels b's grant notice and promotes c.
    cancelled.length = 0;
    await breakLock({ resource: "test-runner", reason: "operator break" });
    expect(cancelled).toEqual([{ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }]);

    // Expiring c's held claim cancels c's grant notice.
    cancelled.length = 0;
    expect(await startGrantedClaim("claim-3")).toBe(true);
    now += 10 * MIN;
    await runLockTick();
    expect(cancelled).toEqual([{ sessionKey: "agent:main:c", idempotencyKey: "lock:claim-3:granted" }]);
  });

  it("drops an owed granted notice instead of enqueueing it when the claim is no longer current", async () => {
    await claimLock(holder("a"), claim({ ttl_minutes: 10 }), { queue: false });
    await claimLock(holder("b"), claim({ ttl_minutes: 5 }), { queue: true });

    // Queue rejects the grant when a releases, leaving locks.notice = 'granted' in 1p.db.
    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async () => {
        throw new Error("queue unavailable");
      },
    });
    await releaseLock("agent:main:a", "test-runner");

    // b's turn starts all the same, and its 5 minutes run out before the retry fires, without sweeping first.
    expect(await startGrantedClaim("claim-2")).toBe(true);
    now += 6 * MIN;
    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => {
        delivered.push(params);
        return { deliveryId: `d${delivered.length}`, status: "queued" };
      },
    });

    // Claiming another resource triggers afterLockChange -> deliverOwed without settling test-runner.
    await claimLock(holder("other"), claim({ resource: "other-resource" }), { queue: false });
    expect(delivered).toEqual([]);
  });
});
