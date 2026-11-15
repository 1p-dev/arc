import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { setLockServiceDepsForTests } from "../locks/service-state.js";
import { claimLock, lockStatus } from "../locks/service.js";
import { startLockService, stopLockService } from "../locks/sweeper.js";
import { readLockClaim } from "../locks/validate.js";
import { releaseTrashedChatLocks } from "./chat-trash-locks.js";

/**
 * Roll 55 on mai: a coding harness moved to the Trash held its lock until the
 * claim timed out, and the time-out's notice then tried three times to run a
 * turn in the trashed chat. A chat moved to the Trash releases what it holds
 * and leaves the queues it waits in, and the queue behind it is served.
 */

let scratch = "";
let delivered: DeliverSessionInputParams[] = [];

function claim(resource: string) {
  const input = readLockClaim({ resource, reason: "roll 55", ttl_minutes: 20 });
  if ("error" in input) {
    throw new Error(input.error);
  }
  return input;
}

function holder(sessionKey: string) {
  return { sessionKey, agentId: "main" };
}

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "trash-locks-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  delivered = [];
  setLockServiceDepsForTests({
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

describe("a chat moved to the Trash", () => {
  it("releases what it holds and leaves the queues it waits in; the next waiter is granted", async () => {
    const trashed = "agent:claude:acp:b7c741a1";
    await claimLock(holder(trashed), claim("lc-r55"), { queue: false });
    await claimLock(holder("agent:main:aa:other"), claim("lc-r55"), { queue: true });
    await claimLock(holder("agent:main:aa:other"), claim("deploy-mai"), { queue: false });
    await claimLock(holder(trashed), claim("deploy-mai"), { queue: true });

    // The Trash names the chat as its index does, which may differ in case.
    expect(await releaseTrashedChatLocks([trashed.toUpperCase(), "agent:main:aa:unrelated"])).toBe(2);

    const board = (await lockStatus()).map((entry) => [entry.resource, entry.sessionKey, entry.state].join(" "));
    expect(board.toSorted()).toEqual([
      "deploy-mai agent:main:aa:other held",
      "lc-r55 agent:main:aa:other held",
    ]);
    // The waiter behind the trashed chat is told it has the lock; the trashed chat is told nothing.
    expect(delivered.map((params) => params.sessionKey)).toEqual(["agent:main:aa:other"]);
  });

  it("wakes no chat moved to the Trash with it: a manager and the harness waiting behind it", async () => {
    const manager = "agent:main:aa:arc";
    const harness = "agent:claude:acp:h-2";
    await claimLock(holder(manager), claim("lc-r55"), { queue: false });
    await claimLock(holder(harness), claim("lc-r55"), { queue: true });

    expect(await releaseTrashedChatLocks([manager, harness])).toBe(2);

    expect(await lockStatus()).toEqual([]);
    expect(delivered).toEqual([]);
  });

  it("with no locks, changes nothing", async () => {
    await claimLock(holder("agent:main:aa:other"), claim("lc-r55"), { queue: false });
    expect(await releaseTrashedChatLocks(["agent:claude:acp:none"])).toBe(0);
    expect(await lockStatus()).toHaveLength(1);
  });
});
