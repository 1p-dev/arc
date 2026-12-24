/** A lock whose grant could not be delivered goes to the next in line, over a real 1p.db file. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readHarnessLockNote } from "../acp/harness-lock-note.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { setLockServiceDepsForTests } from "./service-state.js";
import { claimLock, lockStatus, releaseLock } from "./service.js";
import { listUntoldPassedOnGrants, readLockRow } from "./store.js";
import { startLockService, stopLockService } from "./sweeper.js";
import { giveUpUndeliveredGrant } from "./undelivered-grant.js";
import { readLockClaim } from "./validate.js";

const MIN = 60_000;
const START = Date.UTC(2026, 11, 1, 12, 0, 0);

let scratch = "";
let now = START;
let ids = 0;
let delivered: DeliverSessionInputParams[] = [];

const holder = (name: string) => ({ sessionKey: `agent:main:${name}`, agentId: "main" });

function claim(over: Record<string, unknown> = {}) {
  const input = readLockClaim({ resource: "test-runner", reason: "a run", ttl_minutes: 10, ...over });
  if ("error" in input) {
    throw new Error(input.error);
  }
  return input;
}

const events = () =>
  delivered.map((d) => [d.sessionKey, (d.input as { data?: { event?: unknown } }).data?.event] as const);
const board = async () => (await lockStatus("test-runner")).map((entry) => [entry.sessionKey, entry.state]);

/** `a` had the lock, `b` was next and is granted it as claim-2, `c` waits behind. */
async function grantToB(): Promise<void> {
  await claimLock(holder("a"), claim(), { queue: false });
  await claimLock(holder("b"), claim(), { queue: true });
  await claimLock(holder("c"), claim(), { queue: true });
  now += 1_000;
  await releaseLock("agent:main:a", "test-runner");
}

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "locks-undelivered-"));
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

describe("a grant that could not be delivered", () => {
  it("passes the lock to the next in line at once, which is told", async () => {
    await grantToB();
    now += 10_000;
    expect(await giveUpUndeliveredGrant("claim-2")).toBe(true);
    expect(await board()).toEqual([["agent:main:c", "held"]]);
    expect(events()).toEqual([
      ["agent:main:b", "granted"],
      ["agent:main:c", "granted"],
    ]);
    expect(readLockRow("claim-2")).toMatchObject({ state: "ended", endReason: "released" });
    // Given up once: a second word about the same grant takes nothing from the new holder.
    expect(await giveUpUndeliveredGrant("claim-2")).toBe(false);
    expect(await board()).toEqual([["agent:main:c", "held"]]);
  });

  it("leaves a claim alone that its session has renewed, released or lost since", async () => {
    await grantToB();
    now += 1_000;
    await claimLock(holder("b"), claim(), { queue: false });
    expect(await giveUpUndeliveredGrant("claim-2")).toBe(false);
    expect((await board())[0]).toEqual(["agent:main:b", "held"]);

    await releaseLock("agent:main:b", "test-runner");
    expect(await giveUpUndeliveredGrant("claim-2")).toBe(false);
    expect(listUntoldPassedOnGrants("agent:main:b")).toEqual([]);
    expect(await giveUpUndeliveredGrant("no-such-claim")).toBe(false);
  });
});

describe("the note in a harness's next prompt", () => {
  it("names the lock that was passed on, until a prompt with it has gone out", async () => {
    await grantToB();
    await giveUpUndeliveredGrant("claim-2");

    const first = readHarnessLockNote("agent:main:b");
    const prompt = first.withNote("Carry on.");
    expect(prompt.startsWith("Carry on.\n\n[System notice from Arc (lock).")).toBe(true);
    expect(prompt).toContain('The lock "test-runner" came free for you while you could not be reached');
    expect(prompt).toContain("You do not hold it and no longer wait for it.");

    // The prompt never went out: the next one says it again.
    expect(readHarnessLockNote("agent:main:b").withNote("Carry on.")).toBe(prompt);
    await first.sent();
    expect(readHarnessLockNote("agent:main:b").withNote("Carry on.")).toBe("Carry on.");
  });

  it("says nothing to another session, or once the session has queued again", async () => {
    await grantToB();
    await giveUpUndeliveredGrant("claim-2");
    expect(readHarnessLockNote("agent:main:c").withNote("Carry on.")).toBe("Carry on.");

    now += MIN;
    await claimLock(holder("b"), claim(), { queue: true });
    expect(readHarnessLockNote("agent:main:b").withNote("Carry on.")).toBe("Carry on.");
  });
});
