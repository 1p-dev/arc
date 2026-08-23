// #593(b). The acceptance smoke never exercised `send()` delivery at all: it
// returns a dry run BEFORE resolving the target, so an artifact whose only
// human-facing act is a send could be accepted with nothing having attempted to
// deliver it. #592 was accepted that way and failed three seconds into its
// first real run.
//
// The operator's choice of the three options on #593: resolve the target and
// assert it is deliverable, WITHOUT calling the verb. So the smoke still sends
// nothing, and a target the runtime could not deliver to fails the build.
//
// Run: node --test flowdown/runtime/js/lib/__tests__/smoke-send-deliverable.test.mjs

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

process.env.FLOWDOWN_ACCEPTANCE_SMOKE = "1";
const { HumanConversation, resetConversationTestState } = await import("../conversation.mjs");

function rt() {
  return {
    reason: "trigger",
    input: {},
    resumeEvent: null,
    state: {
      _store: new Map(),
      async get({ key }) { return { value: this._store.get(key) ?? null }; },
      async set({ key, value }) { this._store.set(key, value); return { ok: true }; },
    },
    notifyHuman: async () => { throw new Error("the smoke must not call the verb"); },
    injectIntoSession: async () => { throw new Error("the smoke must not call the verb"); },
  };
}

beforeEach(() => { resetConversationTestState?.(); });
afterEach(() => { resetConversationTestState?.(); });

test("a deliverable channel target still dry-runs, and the verb is never called", async () => {
  const c = new HumanConversation(rt(), {
    id: "ok-channel",
    target: { kind: "channel", channel: "email", address: "someone@example.com" },
  });
  const result = await c.send("hello");
  assert.equal(result.dryRun, true);
});

test("a deliverable session target still dry-runs", async () => {
  const c = new HumanConversation(rt(), {
    id: "ok-session",
    target: { kind: "session", sessionKey: "agent:main:e2e" },
  });
  const result = await c.send("hello");
  assert.equal(result.dryRun, true);
});

test("a channel target with no address fails acceptance, and the message names the target", async () => {
  const c = new HumanConversation(rt(), {
    id: "bad-channel",
    target: { kind: "channel", channel: "email" },
  });
  await assert.rejects(() => c.send("hello"), (err) => {
    assert.match(err.message, /deliver/i);
    assert.match(err.message, /email/, "the message must name the target, or the build says only that something is wrong");
    return true;
  });
});

test("a session target with no sessionKey fails acceptance", async () => {
  const c = new HumanConversation(rt(), {
    id: "bad-session",
    target: { kind: "session" },
  });
  await assert.rejects(() => c.send("hello"), (err) => {
    assert.match(err.message, /deliver/i);
    assert.match(err.message, /session/);
    return true;
  });
});

test("an unknown target kind fails acceptance rather than passing quietly", async () => {
  const c = new HumanConversation(rt(), { id: "odd", target: { kind: "carrier-pigeon" } });
  await assert.rejects(() => c.send("hello"), (err) => {
    assert.match(err.message, /carrier-pigeon/);
    return true;
  });
});
