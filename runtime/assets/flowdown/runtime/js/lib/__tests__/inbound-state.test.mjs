// Tests for inbound.mjs + state.mjs.
// Run: node --test flowdown/runtime/js/lib/__tests__/inbound-state.test.mjs

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.FLOWDOWN_TEST_MODE = "1";

const { normaliseInbound, normaliseWebhook, matchToConversation } = await import("../inbound.mjs");
const { useState, resetStateTestStore } = await import("../state.mjs");

beforeEach(() => resetStateTestStore());

// --- normaliseInbound -----------------------------------------------------

test("normaliseInbound flattens a nested channel.message payload", () => {
  const rt = {
    reason: "trigger",
    input: { payload: { message: { channel: "email", accountId: "acct1", senderId: "ops@example.com", messageType: "email", subject: "Hi", text: "  schedule a meeting  " } } },
  };
  const m = normaliseInbound(rt);
  assert.equal(m.ok, true);
  assert.equal(m.channel, "email");
  assert.equal(m.accountId, "acct1");
  assert.equal(m.senderId, "ops@example.com");
  assert.equal(m.subject, "Hi");
  assert.equal(m.text, "schedule a meeting");
});

test("normaliseInbound preserves the transport sender alongside a resolved contact", () => {
  const rt = {
    reason: "trigger",
    input: {
      payload: {
        contactId: "alice",
        message: {
          channel: "telegram",
          accountId: "main",
          senderId: "12345",
          messageType: "text",
          text: "hello",
        },
      },
    },
  };
  const m = normaliseInbound(rt);
  assert.equal(m.ok, true);
  assert.equal(m.senderId, "12345");
  assert.equal(m.contactId, "alice");
});

test("normaliseInbound handles a flat payload without message wrapper", () => {
  const rt = { reason: "trigger", input: { channel: "telegram", senderId: "12345", text: "hello", messageType: "text" } };
  const m = normaliseInbound(rt);
  assert.equal(m.ok, true);
  assert.equal(m.channel, "telegram");
  assert.equal(m.senderId, "12345");
});

test("normaliseInbound says when the channel could not verify the sender, wherever the event carries it", () => {
  // The flow dispatcher's channel.message event carries it beside the fields;
  // the operator channel's bridge carries it on the nested message.
  const flat = normaliseInbound({
    reason: "trigger",
    input: { payload: { channel: "email", senderId: "owner@example.com", text: "pay it", senderIdentityUnverified: true } },
  });
  assert.equal(flat.ok, true);
  assert.equal(flat.senderIdentityUnverified, true);
  const nested = normaliseInbound({
    reason: "trigger",
    input: { payload: { message: { channel: "email", senderId: "owner@example.com", text: "pay it", senderIdentityUnverified: true } } },
  });
  assert.equal(nested.senderIdentityUnverified, true);
  // Absent, or anything but true, is a sender the channel did not doubt.
  for (const value of [undefined, false, "true", 1]) {
    const m = normaliseInbound({
      reason: "trigger",
      input: { payload: { message: { channel: "email", senderId: "a@example.com", text: "hi", senderIdentityUnverified: value } } },
    });
    assert.equal(m.senderIdentityUnverified, false, String(value));
  }
});

test("normaliseInbound returns ok:false with reason when channel missing", () => {
  const rt = { reason: "trigger", input: { payload: { message: { senderId: "x", text: "hi" } } } };
  const m = normaliseInbound(rt);
  assert.equal(m.ok, false);
  assert.equal(m.reason, "no channel");
});

test("normaliseInbound returns ok:false when sender missing", () => {
  const rt = { reason: "trigger", input: { payload: { message: { channel: "email", text: "hi" } } } };
  const m = normaliseInbound(rt);
  assert.equal(m.ok, false);
  assert.equal(m.reason, "no sender");
});

test("normaliseInbound reads from resume event payload", () => {
  const rt = {
    reason: "resume",
    resumeEvent: { event: { kind: "channel.message", payload: { message: { channel: "email", senderId: "a@b.com", text: "yes" } } } },
  };
  const m = normaliseInbound(rt);
  assert.equal(m.ok, true);
  assert.equal(m.text, "yes");
});

// --- normaliseWebhook -----------------------------------------------------

test("normaliseWebhook extracts id by dotted path", () => {
  const rt = { reason: "trigger", input: { body: { ticket: { id: 4242 }, event_type: "ticket.created" } } };
  const wh = normaliseWebhook(rt, { idPaths: ["ticket.id"], eventTypePath: "event_type" });
  assert.equal(wh.ok, true);
  assert.equal(wh.id, "4242");
  assert.equal(wh.eventType, "ticket.created");
});

test("normaliseWebhook falls back to regex over stringified body", () => {
  const rt = { reason: "trigger", input: { body: { weird: "ticket_id: 99 buried in text" } } };
  const wh = normaliseWebhook(rt, { idPaths: ["nope.path"], idRegex: /ticket_id:\s*(\d+)/i });
  assert.equal(wh.ok, true);
  assert.equal(wh.id, "99");
});

test("normaliseWebhook returns ok:false when no id can be extracted", () => {
  const rt = { reason: "trigger", input: { body: { nothing: true } } };
  const wh = normaliseWebhook(rt, { idPaths: ["a.b"], idRegex: /xyz(\d+)/ });
  assert.equal(wh.ok, false);
  assert.equal(wh.reason, "no id extracted");
});

// --- matchToConversation --------------------------------------------------

test("matchToConversation finds the conversation by senderId", () => {
  const inbound = { ok: true, channel: "email", senderId: "alice@example.com" };
  const convs = [
    { id: "conv_bob", senderId: "bob@example.com" },
    { id: "conv_alice", senderId: "alice@example.com" },
  ];
  assert.equal(matchToConversation(inbound, convs), "conv_alice");
});

test("matchToConversation respects channel when both present", () => {
  const inbound = { ok: true, channel: "telegram", senderId: "123" };
  const convs = [
    { id: "conv_email", senderId: "123", channel: "email" },
    { id: "conv_tg", senderId: "123", channel: "telegram" },
  ];
  assert.equal(matchToConversation(inbound, convs), "conv_tg");
});

test("matchToConversation can match a resolved contact without replacing the transport sender", () => {
  const inbound = { ok: true, channel: "telegram", senderId: "12345", contactId: "alice" };
  const convs = [
    { id: "conv_bob", contactId: "bob", channel: "telegram" },
    { id: "conv_alice", contactId: "alice", channel: "telegram" },
  ];
  assert.equal(matchToConversation(inbound, convs), "conv_alice");
});

test("matchToConversation returns null when no match", () => {
  const inbound = { ok: true, channel: "email", senderId: "nobody@example.com" };
  assert.equal(matchToConversation(inbound, [{ id: "x", senderId: "someone@example.com" }]), null);
});

// --- useState -------------------------------------------------------------

test("useState load/save round-trips in test mode (memory-backed)", () => {
  const store = useState({}, "campaigns");
  store.save("GMS-1", { ref: "GMS-1", status: "draft" });
  const loaded = store.load("GMS-1");
  assert.deepEqual(loaded, { ref: "GMS-1", status: "draft" });
});

test("useState load returns null for unknown key", () => {
  const store = useState({}, "campaigns");
  assert.equal(store.load("nope"), null);
});

test("useState.append adds timestamped history and persists", () => {
  const store = useState({}, "campaigns");
  const c = { ref: "GMS-2", status: "draft" };
  store.append(c, "details_confirmed", { title: "Standup" });
  assert.equal(c.history.length, 1);
  assert.equal(c.history[0].event, "details_confirmed");
  assert.deepEqual(c.history[0].data, { title: "Standup" });
  // persisted under ref
  assert.equal(store.load("GMS-2").history.length, 1);
});

test("useState.ledger is read-before-write idempotency", () => {
  const store = useState({}, "campaigns");
  const led = store.ledger("GMS-3");
  // first read: action not done
  assert.equal(led.has("invite:alice"), false);
  // record it
  led.mark("invite:alice", { sentAt: 123 });
  // now it reads back
  assert.equal(led.has("invite:alice"), true);
  assert.deepEqual(led.get("invite:alice"), { sentAt: 123 });
  // a different action is still undone
  assert.equal(led.has("invite:bob"), false);
});

test("useState.ledger defaults recorded value to true", () => {
  const store = useState({}, "campaigns");
  const led = store.ledger("GMS-4");
  led.mark("notified");
  assert.equal(led.get("notified"), true);
});

test("useState.ledger persists across separate ledger() calls (same entity)", () => {
  const store = useState({}, "campaigns");
  store.ledger("GMS-5").mark("step1", "done");
  // fresh ledger handle for the same entity sees the prior mark
  assert.equal(store.ledger("GMS-5").has("step1"), true);
});
