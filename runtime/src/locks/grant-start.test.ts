/** A granted lock's time starts with its session's turn, over a real 1p.db file and the runtime's own events. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimHarnessSeatForStart, releaseHarnessSeat, resetHarnessSeatRegistryForTests } from "../acp/harness-seat.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { emitAgentEvent, resetAgentEventsForTest } from "../infra/agent-events.js";
import { setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { buildSystemEntryMessage } from "../sessions/system-entry.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { startSeatedGrants } from "./grant-start.js";
import { setLockServiceDepsForTests } from "./service-state.js";
import { claimLock, listActiveLocksForResource, lockStatus, releaseLock } from "./service.js";
import { isLockClaimHeld, readLockRow } from "./store.js";
import { runLockTick, startLockService, stopLockService } from "./sweeper.js";
import { readLockClaim } from "./validate.js";

const MIN = 60_000;
const START = Date.UTC(2026, 11, 24, 12, 0, 0);

let scratch = "";
let now = START;
let ids = 0;
let delivered: DeliverSessionInputParams[] = [];

const holder = (name: string) => ({ sessionKey: `agent:main:${name}`, agentId: "main" });

function claim() {
  const input = readLockClaim({ resource: "browser", reason: "a check", ttl_minutes: 10 });
  if ("error" in input) {
    throw new Error(input.error);
  }
  return input;
}

const board = async () => (await lockStatus("browser")).map((entry) => [entry.sessionKey, entry.state]);
const keys = () => delivered.map((sent) => sent.idempotencyKey);

/** The grant's own entry is written into the chat, as the transcript guard announces it. */
function chatReadsGrant(claimId: string): void {
  emitSessionTranscriptUpdate({
    sessionFile: "/tmp/chat.jsonl",
    message: buildSystemEntryMessage({
      type: "lock",
      text: "You now hold the lock.",
      data: { source: "lock", event: "granted", claimId },
    }),
  });
}

/** `a` had the lock; `b`, and `c` behind it, wait. `b` is granted it as claim-2. */
async function grantToB(behind = true): Promise<void> {
  await claimLock(holder("a"), claim(), { queue: false });
  await claimLock(holder("b"), claim(), { queue: true });
  if (behind) {
    await claimLock(holder("c"), claim(), { queue: true });
  }
  await releaseLock("agent:main:a", "browser");
}

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "locks-grant-start-"));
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
  resetAgentEventsForTest();
  resetHarnessSeatRegistryForTests();
  setLockServiceDepsForTests(null);
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("a granted lock's time", () => {
  it("starts when the grant is written into the chat", async () => {
    await grantToB();
    now += 4 * MIN;
    chatReadsGrant("claim-2");
    await vi.waitFor(() => expect(readLockRow("claim-2")?.startBy).toBeUndefined());
    expect(readLockRow("claim-2")).toMatchObject({ state: "held", expiresAt: now + 10 * MIN });
  });

  it("starts when a coding harness's turn starts, and not with another session's", async () => {
    await grantToB();
    now += MIN;
    emitAgentEvent({
      runId: "r0",
      sessionKey: "agent:main:c",
      stream: "lifecycle",
      data: { phase: "start" },
    });
    emitAgentEvent({
      runId: "r1",
      sessionKey: "agent:main:b",
      stream: "lifecycle",
      data: { phase: "queued" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(readLockRow("claim-2")?.startBy).toBeDefined();
    emitAgentEvent({
      runId: "r1",
      sessionKey: "agent:main:b",
      stream: "lifecycle",
      data: { phase: "start" },
    });
    await vi.waitFor(() => expect(readLockRow("claim-2")).toMatchObject({ expiresAt: now + 10 * MIN }));
  });

  it("starts at the grant when the session is in a turn already, and not once that turn has ended", async () => {
    const turn = (phase: string) =>
      emitAgentEvent({ runId: "r1", sessionKey: "agent:main:b", stream: "lifecycle", data: { phase } });
    turn("start");
    await grantToB();
    expect(readLockRow("claim-2")).toMatchObject({ state: "held", expiresAt: now + 10 * MIN });
    expect(readLockRow("claim-2")?.startBy).toBeUndefined();
    turn("end");
    await releaseLock("agent:main:b", "browser");
    await claimLock(holder("b"), claim(), { queue: true });
    await releaseLock("agent:main:c", "browser");
    expect(readLockRow("claim-4")).toMatchObject({ state: "held", startBy: now + 5 * MIN });
  });

  it("starts with the session's own claim on it", async () => {
    await grantToB();
    now += 6 * MIN;
    expect(await claimLock(holder("b"), claim(), { queue: false })).toMatchObject({
      status: "held",
      renewed: true,
    });
    expect(readLockRow("claim-2")?.startBy).toBeUndefined();
  });
});

describe("a session whose turn does not start in time", () => {
  it("is passed over, says so in the status, and is granted it again under a key of its own", async () => {
    await grantToB();
    now += 5 * MIN;
    await runLockTick();
    expect(await board()).toEqual([
      ["agent:main:b", "waiting"],
      ["agent:main:c", "held"],
    ]);
    expect((await lockStatus("browser"))[0]).toMatchObject({
      position: 1,
      passedOver: 1,
      passedOverAt: now,
    });
    expect(isLockClaimHeld("claim-2", now)).toBe(false);

    await releaseLock("agent:main:c", "browser");
    expect(keys()).toEqual(["lock:claim-2:granted", "lock:claim-3:granted", "lock:claim-2:granted:2"]);
  });

  it("keeps the lock while nobody else waits, and gives it up to the first that comes after the limit", async () => {
    await grantToB(false);
    now += 12 * MIN;
    await runLockTick();
    expect(await board()).toEqual([["agent:main:b", "held"]]);
    expect(isLockClaimHeld("claim-2", now + 60 * MIN)).toBe(true);

    expect(await claimLock(holder("c"), claim(), { queue: true })).toMatchObject({
      status: "held",
    });
    expect(await board()).toEqual([
      ["agent:main:b", "waiting"],
      ["agent:main:c", "held"],
    ]);
  });

  it("gives it up to a plain claim after the limit, stays first in the queue and is woken at the release", async () => {
    await grantToB(false);
    now += 4 * MIN;
    expect(await claimLock(holder("c"), claim(), { queue: false })).toMatchObject({ status: "busy" });
    now += 2 * MIN;
    const taken = await claimLock(holder("c"), claim(), { queue: false });
    expect(taken).toMatchObject({ status: "held", renewed: false, claim: { expiresAt: now + 10 * MIN } });
    expect(await claimLock(holder("d"), claim(), { queue: false })).toMatchObject({ status: "busy" });
    await claimLock(holder("e"), claim(), { queue: true });
    expect(await board()).toEqual([
      ["agent:main:b", "waiting"],
      ["agent:main:c", "held"],
      ["agent:main:e", "waiting"],
    ]);
    expect(keys()).toEqual(["lock:claim-2:granted"]);

    await releaseLock("agent:main:c", "browser");
    expect(keys()).toEqual(["lock:claim-2:granted", "lock:claim-2:granted:2"]);
  });

  it.each([
    ["a plain claim", false],
    ["a queued one", true],
  ])("goes on with another late shared holder to an exclusive claim, %s", async (_name, queue) => {
    const shared = () => ({ ...claim(), kind: "shared" as const });
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), shared(), { queue: true });
    await claimLock(holder("c"), shared(), { queue: true });
    await releaseLock("agent:main:a", "browser");
    now += 6 * MIN;
    expect(await claimLock(holder("d"), claim(), { queue })).toMatchObject({ status: "held", renewed: false });
    expect(await board()).toEqual([
      ["agent:main:b", "waiting"],
      ["agent:main:c", "waiting"],
      ["agent:main:d", "held"],
    ]);

    await releaseLock("agent:main:d", "browser");
    expect(keys().slice(2).toSorted()).toEqual(["lock:claim-2:granted:2", "lock:claim-3:granted:2"]);
  });

  it("does not give it up to a plain claim that would go past a session in the queue", async () => {
    const shared = () => ({ ...claim(), kind: "shared" as const });
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), shared(), { queue: true });
    await claimLock(holder("c"), shared(), { queue: true });
    await claimLock(holder("d"), claim(), { queue: true });
    await releaseLock("agent:main:a", "browser");
    chatReadsGrant("claim-3");
    await vi.waitFor(() => expect(readLockRow("claim-3")?.startBy).toBeUndefined());
    now += 6 * MIN;
    expect(await claimLock(holder("e"), shared(), { queue: false })).toMatchObject({ status: "busy" });
    expect(await board()).toEqual([
      ["agent:main:b", "held"],
      ["agent:main:c", "held"],
      ["agent:main:d", "waiting"],
    ]);
  });

  it("is told so when it read the grant just as the lock went on", async () => {
    await grantToB();
    now += 5 * MIN;
    await runLockTick();
    chatReadsGrant("claim-2");
    await vi.waitFor(() => expect(keys()).toContain("lock:claim-2:passed-over:1"));
    expect(await board()).toContainEqual(["agent:main:c", "held"]);
  });
});

describe("a granted lock's time for a coding agent that waits for its machine seat", () => {
  const SEAT = "machine:grant-start-test";
  const agy = (name: string) => ({ sessionKey: `agent:agy:acp:${name}`, agentId: "agy" });
  const turnStarts = (sessionKey: string, runId = "r1") =>
    emitAgentEvent({ runId, sessionKey, stream: "lifecycle", data: { phase: "start" } });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const seated = async (name: string) => await claimHarnessSeatForStart({ sessionKey: `agent:agy:acp:${name}` });
  /** `a` had the lock; the coding agent `agy:b`, and `c` behind it, wait. `b` is granted it as claim-2. */
  async function grantToAgy(behind = true): Promise<void> {
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(agy("b"), claim(), { queue: true });
    if (behind) {
      await claimLock(holder("c"), claim(), { queue: true });
    }
    await releaseLock("agent:main:a", "browser");
  }

  beforeEach(async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy", "codex"),
      seat: { resource: SEAT, seats: 1, onFull: "queue" },
    });
    await setAgentHarness({ ...defaultAgentHarnessRow("plain", "codex"), seat: null });
  });

  it("does not start with its turn while the seat is not held, and starts when it is", async () => {
    await grantToAgy();
    now += MIN;
    turnStarts("agent:agy:acp:b");
    await settle();
    expect(readLockRow("claim-2")?.startBy).toBeDefined();

    await seated("b");
    await startSeatedGrants("agent:agy:acp:b");
    expect(readLockRow("claim-2")).toMatchObject({ state: "held", expiresAt: now + 10 * MIN });
    expect(readLockRow("claim-2")?.startBy).toBeUndefined();
  });

  it("does not start when the grant is written into the chat, or at the grant in a turn that waits for the seat", async () => {
    turnStarts("agent:agy:acp:b");
    await grantToAgy();
    expect(readLockRow("claim-2")?.startBy).toBeDefined();
    chatReadsGrant("claim-2");
    await settle();
    expect(readLockRow("claim-2")?.startBy).toBeDefined();
  });

  it("goes on to the next in line five minutes after the grant, and keeps its place", async () => {
    await grantToAgy();
    turnStarts("agent:agy:acp:b");
    now += 5 * MIN;
    await runLockTick();
    expect(await board()).toEqual([
      ["agent:agy:acp:b", "waiting"],
      ["agent:main:c", "held"],
    ]);
    await releaseLock("agent:main:c", "browser");
    expect(keys()).toEqual(["lock:claim-2:granted", "lock:claim-3:granted", "lock:claim-2:granted:2"]);

    await seated("b");
    await startSeatedGrants("agent:agy:acp:b");
    expect(readLockRow("claim-2")).toMatchObject({ state: "held", expiresAt: now + 10 * MIN });
  });

  it("keeps the lock while nobody else waits, with its full time once it is seated", async () => {
    await grantToAgy(false);
    turnStarts("agent:agy:acp:b");
    now += 12 * MIN;
    await runLockTick();
    expect(await board()).toEqual([["agent:agy:acp:b", "held"]]);

    await seated("b");
    await startSeatedGrants("agent:agy:acp:b");
    expect(readLockRow("claim-2")).toMatchObject({ state: "held", expiresAt: now + 10 * MIN });
  });

  it("starts as before for an agent that has its seat, one without a seat setting, and Arc's own agents", async () => {
    const rowOf = (sessionKey: string) =>
      listActiveLocksForResource("browser").find((row) => row.sessionKey === sessionKey);
    const plain = (name: string) => ({ sessionKey: `agent:plain:acp:${name}`, agentId: "plain" });
    await seated("b");
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(agy("b"), claim(), { queue: true });
    await claimLock(plain("p"), claim(), { queue: true });
    await claimLock(holder("m"), claim(), { queue: true });
    await releaseLock("agent:main:a", "browser");
    turnStarts("agent:agy:acp:b");
    await vi.waitFor(() => expect(rowOf("agent:agy:acp:b")?.startBy).toBeUndefined());
    expect(rowOf("agent:agy:acp:b")?.expiresAt).toBe(now + 10 * MIN);

    await releaseLock("agent:agy:acp:b", "browser");
    turnStarts("agent:plain:acp:p", "r2");
    await vi.waitFor(() => expect(rowOf("agent:plain:acp:p")?.startBy).toBeUndefined());
    expect(rowOf("agent:plain:acp:p")?.expiresAt).toBe(now + 10 * MIN);

    await releaseLock("agent:plain:acp:p", "browser");
    turnStarts("agent:main:m", "r3");
    await vi.waitFor(() => expect(rowOf("agent:main:m")?.startBy).toBeUndefined());
  });

  it("starts the seat's own claim at once when it is granted from the queue, and never passes it on", async () => {
    expect((await seated("x")).status).toBe("held");
    expect((await seated("b")).status).toBe("queued");
    await releaseHarnessSeat({ sessionKey: "agent:agy:acp:x", why: "test" });
    const seat = listActiveLocksForResource(SEAT).find((row) => row.sessionKey === "agent:agy:acp:b");
    expect(seat).toMatchObject({ state: "held" });
    expect(readLockRow(seat?.id ?? "")?.startBy).toBeUndefined();
    now += 6 * MIN;
    await runLockTick();
    expect(listActiveLocksForResource(SEAT).find((row) => row.sessionKey === "agent:agy:acp:b")).toMatchObject({
      state: "held",
    });
  });
});
