/**
 * The lock pool's rules over one resource's rows: exclusive and shared
 * admission, first in first out, and the time-outs, with the notice each
 * change owes.
 */

import { describe, expect, it } from "vitest";
import { admits, breakRow, GRANT_START_LIMIT_MS, releaseRow, settleResource, startClaim } from "./decide.js";
import type { LockRow } from "./types.js";

const MIN = 60_000;

let counter = 0;
function row(over: Partial<LockRow>): LockRow {
  counter += 1;
  return {
    id: `c${counter}`,
    resource: "test-runner",
    kind: "exclusive",
    state: "held",
    sessionKey: `agent:main:s${counter}`,
    agentId: "main",
    reason: "why",
    wakeMode: "wake",
    ttlMs: 10 * MIN,
    expiresAt: 100 * MIN,
    createdAt: counter,
    updatedAt: counter,
    ...over,
  };
}

describe("admits", () => {
  it("an exclusive claim is held alone", () => {
    expect(admits([], { kind: "exclusive" })).toBe(true);
    expect(admits([{ kind: "exclusive" }], { kind: "exclusive" })).toBe(false);
    expect(admits([{ kind: "shared" }], { kind: "exclusive" })).toBe(false);
    expect(admits([{ kind: "exclusive" }], { kind: "shared" })).toBe(false);
  });

  it("a shared claim sits beside others up to the smallest seat count stated, or without limit", () => {
    expect(admits([{ kind: "shared" }, { kind: "shared" }], { kind: "shared" })).toBe(true);
    expect(admits([{ kind: "shared", seats: 2 }], { kind: "shared", seats: 2 })).toBe(true);
    expect(admits([{ kind: "shared", seats: 2 }, { kind: "shared" }], { kind: "shared" })).toBe(false);
    expect(admits([{ kind: "shared", seats: 5 }], { kind: "shared", seats: 1 })).toBe(false);
  });
});

describe("settleResource", () => {
  it("changes nothing when nothing is due and the queue cannot move", () => {
    const holder = row({});
    const waiter = row({ state: "waiting" });
    expect(settleResource([holder, waiter], 50 * MIN)).toEqual([]);
  });

  it("a time-out ends the holder with an expired notice and grants the next waiter first in, first out", () => {
    const holder = row({ expiresAt: 10 * MIN });
    const first = row({ state: "waiting", expiresAt: 200 * MIN });
    const second = row({ state: "waiting", expiresAt: 200 * MIN });
    const changed = settleResource([holder, first, second], 10 * MIN);
    expect(changed).toHaveLength(2);
    expect(changed[0]).toMatchObject({ id: holder.id, state: "ended", endReason: "expired", notice: "expired" });
    expect(changed[1]).toMatchObject({
      id: first.id,
      state: "held",
      notice: "granted",
      grantedAt: 10 * MIN,
      startBy: 10 * MIN + GRANT_START_LIMIT_MS,
      expiresAt: 10 * MIN + GRANT_START_LIMIT_MS,
    });
  });

  it("a waiter that cannot be admitted holds back everyone behind it", () => {
    const seat = row({ kind: "shared", seats: 1, expiresAt: 10 * MIN });
    const exclusive = row({ state: "waiting", expiresAt: 200 * MIN });
    const otherHolder = row({ kind: "shared" });
    const seatWaiter = row({ kind: "shared", state: "waiting", expiresAt: 200 * MIN });
    const changed = settleResource([seat, otherHolder, exclusive, seatWaiter], 10 * MIN);
    // The exclusive waiter is next and cannot sit beside the other seat, so the seat waiter behind it waits too.
    expect(changed.map((r) => [r.id, r.state])).toEqual([[seat.id, "ended"]]);
  });

  it("a waiter whose wait ran out leaves the queue with its own notice", () => {
    const holder = row({});
    const waiter = row({ state: "waiting", expiresAt: 5 * MIN });
    expect(settleResource([holder, waiter], 5 * MIN)).toEqual([
      expect.objectContaining({ id: waiter.id, state: "ended", endReason: "wait-expired", notice: "wait-expired" }),
    ]);
  });

  it("the claim being made now is granted without a notice: its own tool result says so", () => {
    const waiter = row({ state: "waiting", expiresAt: 200 * MIN });
    expect(settleResource([waiter], MIN, waiter.id)[0]).toMatchObject({ state: "held", notice: undefined });
  });
});

describe("a grant whose session has not started its turn", () => {
  const granted = (over: Partial<LockRow> = {}) =>
    row({ grantedAt: 0, startBy: GRANT_START_LIMIT_MS, expiresAt: GRANT_START_LIMIT_MS, waitUntil: 90 * MIN, ...over });
  const waiting = (over: Partial<LockRow> = {}) => row({ state: "waiting", expiresAt: 200 * MIN, ...over });

  it("gets its whole time from the start of the turn", () => {
    expect(startClaim(granted(), 4 * MIN)).toMatchObject({
      startBy: undefined,
      expiresAt: 14 * MIN,
    });
  });

  it("goes to the next in line at the limit, and its session keeps its place at the front", () => {
    const [late, next, last] = [granted(), waiting(), waiting()];
    expect(settleResource([late, next, last], 5 * MIN - 1)).toEqual([]);
    const changed = settleResource([late, next, last], 5 * MIN);
    expect(changed.map((r) => [r.id, r.state])).toEqual([
      [late.id, "waiting"],
      [next.id, "held"],
    ]);
    expect(changed[0]).toMatchObject({
      passedOver: 1,
      passedOverAt: 5 * MIN,
      createdAt: late.createdAt,
      expiresAt: 90 * MIN,
    });
    expect(changed[0]?.notice).toBeUndefined();
  });

  it("stays the holder's while nobody else waits, or nobody else can have it", () => {
    const late = granted();
    expect(settleResource([late], 5 * MIN)).toEqual([
      expect.objectContaining({
        id: late.id,
        state: "held",
        startBy: late.startBy,
        expiresAt: 10 * MIN,
      }),
    ]);
    const seat = granted({ kind: "shared" });
    const other = row({ kind: "shared" });
    expect(settleResource([seat, other, waiting()], 5 * MIN).map((r) => [r.id, r.state])).toEqual([[seat.id, "held"]]);
  });

  it("goes on with every other late shared grant that keeps the next in line out", () => {
    const shared = (over: Partial<LockRow> = {}) => granted({ kind: "shared", ...over });
    const [first, second] = [shared(), shared()];
    const exclusive = waiting();
    expect(settleResource([first, second, exclusive], 5 * MIN).map((r) => [r.id, r.state])).toEqual([
      [first.id, "waiting"],
      [second.id, "waiting"],
      [exclusive.id, "held"],
    ]);
    // Only as many as stand in the way: one of the two makes room for a claim of two seats, and both for one of one.
    const pair = waiting({ kind: "shared", seats: 2 });
    expect(settleResource([first, second, pair], 5 * MIN).map((r) => [r.id, r.state])).toEqual([
      [first.id, "waiting"],
      [pair.id, "held"],
      [second.id, "held"],
    ]);
    const single = waiting({ kind: "shared", seats: 1 });
    expect(settleResource([first, second, single], 5 * MIN).map((r) => [r.id, r.state])).toEqual([
      [first.id, "waiting"],
      [second.id, "waiting"],
      [single.id, "held"],
    ]);
  });

  it("stays with every late shared holder while one whose turn has started keeps the next in line out", () => {
    const started = row({ kind: "shared" });
    const late = [granted({ kind: "shared" }), granted({ kind: "shared" })];
    const changed = settleResource([started, ...late, waiting()], 5 * MIN);
    expect(changed.map((r) => [r.id, r.state, r.expiresAt])).toEqual(late.map((r) => [r.id, "held", 10 * MIN]));
  });

  it("goes past a session already passed over, to one behind it that was not", () => {
    const passed = waiting({ passedOver: 1, passedOverAt: MIN });
    const late = granted();
    const behind = waiting();
    expect(settleResource([passed, late, behind], 5 * MIN).map((r) => [r.id, r.state])).toEqual([
      [late.id, "waiting"],
      [behind.id, "held"],
    ]);
  });
});

describe("release and break", () => {
  it("a session's own release owes nobody a notice; leaving the queue is a leave", () => {
    expect(releaseRow(row({}), 1)).toMatchObject({ state: "ended", endReason: "released", notice: undefined });
    expect(releaseRow(row({ state: "waiting" }), 1)).toMatchObject({ endReason: "left", notice: undefined });
  });

  it("a break records its reason and tells the holder", () => {
    expect(breakRow(row({}), 1, "wedged runner")).toMatchObject({
      state: "ended",
      endReason: "broken",
      endNote: "wedged runner",
      notice: "broken",
    });
  });
});
