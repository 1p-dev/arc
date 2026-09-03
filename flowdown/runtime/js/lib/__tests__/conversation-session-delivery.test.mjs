// #592. A HumanConversation whose target is a SESSION could be constructed and
// could pass the build's acceptance smoke, and then could not deliver: send()
// handed the target to notify_human, which refuses a session target by design
// ("it needs a concrete (channel, address) destination"). The shakedown e2e
// flow was compiled into exactly that construct and failed on its first real
// run, three seconds in.
//
// A separate file from conversation.test.mjs on purpose: that one sets
// FLOWDOWN_TEST_MODE=1 at module scope, so send() dry-runs there and the
// delivery path it is about is unreachable.
//
// Run: node --test flowdown/runtime/js/lib/__tests__/conversation-session-delivery.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";

delete process.env.FLOWDOWN_TEST_MODE;
delete process.env.FLOWDOWN_ACCEPTANCE_SMOKE;
delete process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS;

const { HumanConversation } = await import("../conversation.mjs");

function rtSpy() {
  const calls = { notifyHuman: [], injectIntoSession: [] };
  return {
    calls,
    reason: "trigger",
    input: {},
    resumeEvent: null,
    state: {
      _store: new Map(),
      async get({ key }) { return { value: this._store.get(key) ?? null }; },
      async set({ key, value }) { this._store.set(key, value); return { ok: true }; },
    },
    // What the runtime really does with a session target, so the test fails
    // the way production failed rather than in a way of its own.
    async notifyHuman(args) {
      calls.notifyHuman.push(args);
      throw new Error(
        'runtime HTTP 500: {"error":"notify_no_destination","message":"notify_human requires a concrete (channel, address) destination — kind=\'session\' targets are not pushable"}',
      );
    },
    async injectIntoSession(args) {
      calls.injectIntoSession.push(args);
      return { ok: true };
    },
  };
}

test("send() to a session target delivers, rather than handing it to notify_human", async () => {
  const rt = rtSpy();
  const conversation = new HumanConversation(rt, {
    id: "shakedown-watching-chat",
    target: { kind: "session", sessionKey: "agent:main:e2e:592" },
  });

  await conversation.send("ack: nonce-592");

  assert.equal(rt.calls.injectIntoSession.length, 1, "the session target should be delivered by injection");
  assert.equal(rt.calls.injectIntoSession[0].sessionKey, "agent:main:e2e:592");
  assert.equal(rt.calls.injectIntoSession[0].message, "ack: nonce-592");
  assert.equal(rt.calls.notifyHuman.length, 0, "notify_human refuses this shape and must not be asked");
});

test("a channel target is untouched, which is the inversion that must not move", async () => {
  const rt = rtSpy();
  rt.notifyHuman = async (args) => { rt.calls.notifyHuman.push(args); return { ok: true }; };
  const conversation = new HumanConversation(rt, {
    id: "emailed-party",
    target: { kind: "channel", channel: "email", address: "someone@example.com" },
    subject: "Subject line",
  });

  await conversation.send("body text");

  assert.equal(rt.calls.notifyHuman.length, 1, "a concrete destination still goes to notify_human");
  assert.equal(rt.calls.injectIntoSession.length, 0);
  assert.equal(rt.calls.notifyHuman[0].subject, "Subject line", "and keeps the subject it was given");
});
