// Tests for HumanConversation + AgentConversation primitives.
// Run: node --test flowdown/runtime/js/lib/__tests__/conversation.test.mjs

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

// Force test mode BEFORE importing the primitive so isTestMode() reads it.
process.env.FLOWDOWN_TEST_MODE = "1";

const {
  HumanConversation,
  AgentConversation,
  resetConversationTestState,
} = await import("../conversation.mjs");

// Minimal mock runtime. In test mode the primitives never call these,
// but constructing a conversation needs a truthy rt with a reason.
function mockRt(overrides = {}) {
  return {
    reason: "trigger",
    input: {},
    resumeEvent: null,
    state: {
      _store: new Map(),
      async get({ key }) { return { value: this._store.get(key) ?? null }; },
      async set({ key, value }) { this._store.set(key, value); return { ok: true }; },
    },
    askHuman: async () => { throw new Error("askHuman should not be called in test mode"); },
    notifyHuman: async () => { throw new Error("notifyHuman should not be called in test mode"); },
    callAgentJson: async () => { throw new Error("callAgentJson should not be called in test mode"); },
    awaitMatch: async () => { throw new Error("awaitMatch should not be called in test mode"); },
    ...overrides,
  };
}

beforeEach(() => {
  resetConversationTestState();
});

test("HumanConversation.ask returns the scripted reply in test mode", async () => {
  const rt = mockRt();
  const conv = new HumanConversation(rt, { id: "operator", target: { kind: "operator" } });

  HumanConversation.__test.feed("operator", "confirm_details", { outcome: "confirmed", title: "Standup" });

  const reply = await conv.ask("confirm_details", "Confirm the meeting?", { type: "object" });
  assert.deepEqual(reply, { outcome: "confirmed", title: "Standup" });
});

test("HumanConversation.ask records an observation the runner can read", async () => {
  const rt = mockRt();
  const conv = new HumanConversation(rt, { id: "operator", target: { kind: "operator" } });
  HumanConversation.__test.feed("operator", "confirm_details", { outcome: "confirmed" });

  await conv.ask("confirm_details", "Confirm?", { type: "object" });

  const asks = HumanConversation.__test.observe({ conversationKind: "human", kind: "ask" });
  assert.equal(asks.length, 1);
  assert.equal(asks[0].step, "confirm_details");
  assert.deepEqual(asks[0].target, { kind: "operator" });
});

test("HumanConversation.ask throws if no scripted reply is fed", async () => {
  const rt = mockRt();
  const conv = new HumanConversation(rt, { id: "operator", target: { kind: "operator" } });
  await assert.rejects(
    () => conv.ask("unfed_step", "Confirm?", { type: "object" }),
    /no scripted reply/,
  );
});

test("HumanConversation.send is a dry-run in test mode and is recorded", async () => {
  const rt = mockRt();
  const conv = new HumanConversation(rt, { id: "invitee_alice", target: { kind: "contact", id: "contact_alice" } });

  const result = await conv.send("Are you free Tuesday?");
  assert.deepEqual(result, { ok: true, dryRun: true });

  const sends = HumanConversation.__test.observe({ kind: "send" });
  assert.equal(sends.length, 1);
  assert.equal(sends[0].message, "Are you free Tuesday?");
});

test("pendingAsks lists asks with no fed reply", async () => {
  const rt = mockRt();
  const conv = new HumanConversation(rt, { id: "operator", target: { kind: "operator" } });
  HumanConversation.__test.feed("operator", "step_a", { ok: true });

  await conv.ask("step_a", "A?", { type: "object" });
  // step_b is asked but its reply is fed; step_c is not fed -> but to ask it,
  // we must feed it (ask throws otherwise). So pendingAsks is about asks that
  // were RECORDED before a reply existed. Simulate by checking after feed.
  const pending = HumanConversation.__test.pendingAsks();
  assert.equal(pending.length, 0, "step_a was fed, so not pending");
});

test("AgentConversation.ask returns the scripted structured reply", async () => {
  const rt = mockRt();
  const conv = new AgentConversation(rt, { id: "router", agentId: "classifier" });
  AgentConversation.__test.feed("router", "classify", { kind: "start_campaign", confidence: 0.9 });

  const reply = await conv.ask("classify", "What kind of message is this?", {
    type: "object",
    properties: { kind: { type: "string" }, confidence: { type: "number" } },
  });
  assert.deepEqual(reply, { kind: "start_campaign", confidence: 0.9 });
});

test("acceptance sends an exact agent fixture marker through the runtime RPC", async () => {
  process.env.FLOWDOWN_ACCEPTANCE_SMOKE = "1";
  let received;
  const rt = mockRt({
    callAgentJson: async (params) => {
      received = params;
      return { data: { kind: "start_campaign" } };
    },
  });
  try {
    const conv = new AgentConversation(rt, { id: "router", agentId: "classifier" });
    await conv.ask("classify", "What kind of message is this?", {
      type: "object",
      properties: { kind: { type: "string" } },
    });
  } finally {
    delete process.env.FLOWDOWN_ACCEPTANCE_SMOKE;
  }

  assert.equal(
    received.metadata.__rt.smokeKey,
    "call_agent:conversation=router:step=classify",
  );
});

test("acceptance keeps a human ask on the runtime path with its owner step", async () => {
  process.env.FLOWDOWN_ACCEPTANCE_SMOKE = "1";
  let received;
  const rt = mockRt({
    askHuman: async (params) => {
      received = params;
      return { correlationId: "human-1" };
    },
    awaitMatch: async () => ({ ok: true }),
  });
  try {
    const conv = new HumanConversation(rt, { id: "operator", target: { kind: "operator" } });
    await conv.ask("approve", "Approve this?", { type: "object" });
  } finally {
    delete process.env.FLOWDOWN_ACCEPTANCE_SMOKE;
  }

  assert.equal(received.ownerStep, "approve");
  assert.equal(received.metadata.__rt.smokeKey, "ask_human:step=approve");
});

test("AgentConversation.ask requires a schema", async () => {
  const rt = mockRt();
  const conv = new AgentConversation(rt, { id: "router", agentId: "classifier" });
  await assert.rejects(
    () => conv.ask("classify", "prompt", undefined),
    /requires a JSON schema/,
  );
});

test("AgentConversation records callAgent observations distinct from human asks", async () => {
  const rt = mockRt();
  const human = new HumanConversation(rt, { id: "operator", target: { kind: "operator" } });
  const agent = new AgentConversation(rt, { id: "router", agentId: "classifier" });

  HumanConversation.__test.feed("operator", "confirm", { outcome: "confirmed" });
  AgentConversation.__test.feed("router", "classify", { kind: "reply" });

  await agent.ask("classify", "classify this", { type: "object" });
  await human.ask("confirm", "confirm this", { type: "object" });

  const agentCalls = AgentConversation.__test.observe({ conversationKind: "agent", kind: "callAgent" });
  const humanAsks = HumanConversation.__test.observe({ conversationKind: "human", kind: "ask" });
  assert.equal(agentCalls.length, 1);
  assert.equal(humanAsks.length, 1);
  assert.equal(agentCalls[0].step, "classify");
  assert.equal(humanAsks[0].step, "confirm");
});

test("replyTo extracts ask.completed payload on resume", async () => {
  const rt = mockRt({
    reason: "resume",
    resumeEvent: { event: { kind: "ask.completed", payload: { outcome: "approved" } } },
  });
  const conv = new HumanConversation(rt, { id: "operator", target: { kind: "operator" } });
  const reply = conv.replyTo("approve");
  assert.deepEqual(reply, { outcome: "approved" });
});

test("replyTo throws on ask.timeout", async () => {
  const rt = mockRt({
    reason: "resume",
    resumeEvent: { event: { kind: "ask.timeout" } },
  });
  const conv = new HumanConversation(rt, { id: "operator", target: { kind: "operator" } });
  assert.throws(() => conv.replyTo("approve"), /timed out/);
});

test("replyTo returns null on initial trigger", () => {
  const rt = mockRt({ reason: "trigger" });
  const conv = new HumanConversation(rt, { id: "operator", target: { kind: "operator" } });
  assert.equal(conv.replyTo("approve"), null);
});

test("reset clears observations between scenarios", async () => {
  const rt = mockRt();
  const conv = new HumanConversation(rt, { id: "operator", target: { kind: "operator" } });
  HumanConversation.__test.feed("operator", "step_a", { ok: true });
  await conv.ask("step_a", "A?", { type: "object" });
  assert.ok(HumanConversation.__test.observe().length > 0);

  resetConversationTestState();
  assert.equal(HumanConversation.__test.observe().length, 0);
});

test("constructor validation: HumanConversation needs a target", () => {
  const rt = mockRt();
  assert.throws(() => new HumanConversation(rt, { id: "x" }), /requires opts.target/);
});

test("constructor validation: conversation needs rt", () => {
  assert.throws(() => new HumanConversation(null, { target: { kind: "operator" } }), /requires a runtime/);
});
