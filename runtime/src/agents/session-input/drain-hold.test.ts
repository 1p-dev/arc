import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { isMessageHeldForNextProcess } from "./drain-hold.js";
import { createSessionInputQueueStore } from "./store.js";

// The card of a turn the drain refused tells the person whether to send the message again. "Your message is kept" is a
// promise, so each state is checked against what the next process would claim from the same queue.

const CHAT = "agent:main:aa:drain-words";
const KEY = "message-1";
const held = (sessionKey = CHAT) => isMessageHeldForNextProcess({ sessionKey, clientMessageId: KEY });

let dir = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "drain-words-"));
  setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
});

afterEach(() => {
  setPlayerOneDbPathForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

function queueMessage(sessionKey = CHAT) {
  const store = createSessionInputQueueStore(getPlayerOneDb());
  store.enqueueComposerMessage({
    delivery: { sessionKey, idempotencyKey: KEY, input: { kind: "user", text: "Hi" }, steerMode: "defer" },
    displayText: "Hi",
    steerMode: "defer",
    now: 1_000,
  });
  return store;
}

/** What the next process takes from the queue by itself. */
const nextProcessClaims = (store: ReturnType<typeof createSessionInputQueueStore>) =>
  store
    .claimReadyHeads({ owner: "next-process", now: Date.now() + 60_000, leaseMs: 1_000, limit: 5 })
    .map((item) => item.idempotencyKey);

describe("whether a message the drain refused is answered by the next process", () => {
  it("is held while its row waits in the queue, and the next process claims it", () => {
    const store = queueMessage();
    expect(held()).toBe(true);
    expect(nextProcessClaims(store)).toEqual([KEY]);
  });

  it("is held while this process still has it claimed", () => {
    const store = queueMessage();
    store.claimReadyHeads({ owner: "this-process", now: Date.now(), leaseMs: 30_000, limit: 1 });
    expect(held()).toBe(true);
    expect(nextProcessClaims(store)).toEqual([KEY]);
  });

  it.each(["user", "error"] as const)("isn't certain in a queue paused by %s: the next process leaves it", (reason) => {
    const store = queueMessage();
    store.setComposerQueuePaused({ sessionKey: CHAT, paused: true, pauseReason: reason });
    expect(held()).toBeUndefined();
    expect(nextProcessClaims(store)).toEqual([]);
  });

  it("doesn't ask for a message again that somebody discarded", () => {
    const store = queueMessage();
    store.cancel({ sessionKey: CHAT, idempotencyKey: KEY });
    expect(held()).toBeUndefined();
    expect(nextProcessClaims(store)).toEqual([]);
  });

  it("isn't held when it never was in the queue", () => {
    expect(held()).toBe(false);
  });

  it("isn't certain without the message's own id, or for Engram, whose admission ends with the process", () => {
    queueMessage("agent:engram:main");
    expect(held("agent:engram:main")).toBeUndefined();
    expect(isMessageHeldForNextProcess({ sessionKey: CHAT })).toBeUndefined();
    expect(isMessageHeldForNextProcess({ clientMessageId: KEY })).toBeUndefined();
  });

  it("isn't certain when the queue can't be read", () => {
    getPlayerOneDb().exec("DROP TABLE session_input_queue");
    expect(held()).toBeUndefined();
  });
});
