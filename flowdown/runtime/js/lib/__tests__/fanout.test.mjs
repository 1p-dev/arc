// Tests for fanout.mjs.
// Run: node --test flowdown/runtime/js/lib/__tests__/fanout.test.mjs

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.FLOWDOWN_TEST_MODE = "1";

const { Fanout, evaluateRule } = await import("../fanout.mjs");
const { HumanConversation, resetConversationTestState } = await import("../conversation.mjs");

beforeEach(() => resetConversationTestState());

function mockRt() {
  return { reason: "trigger", input: {}, state: { async get() { return { value: null }; }, async set() {} } };
}

const parties = [
  { id: "alice", target: { kind: "contact", id: "contact_alice" } },
  { id: "bob", target: { kind: "contact", id: "contact_bob" } },
  { id: "carol", target: { kind: "contact", id: "contact_carol" } },
];

// --- evaluateRule (pure) --------------------------------------------------

test("rule all: satisfied only when everyone responded", () => {
  const ctx = (responded) => ({ total: 3, responded, partyIds: ["alice", "bob", "carol"] });
  assert.equal(evaluateRule({ kind: "all" }, ctx(["alice", "bob"])), false);
  assert.equal(evaluateRule({ kind: "all" }, ctx(["alice", "bob", "carol"])), true);
});

test("rule any: satisfied at first response", () => {
  assert.equal(evaluateRule({ kind: "any" }, { total: 3, responded: [], partyIds: [] }), false);
  assert.equal(evaluateRule({ kind: "any" }, { total: 3, responded: ["alice"], partyIds: [] }), true);
});

test("rule quorum n", () => {
  assert.equal(evaluateRule({ kind: "quorum", n: 2 }, { total: 3, responded: ["alice"], partyIds: [] }), false);
  assert.equal(evaluateRule({ kind: "quorum", n: 2 }, { total: 3, responded: ["alice", "bob"], partyIds: [] }), true);
});

test("rule quorum fraction rounds up", () => {
  // half of 3 -> ceil(1.5) = 2
  assert.equal(evaluateRule({ kind: "quorum", fraction: 0.5 }, { total: 3, responded: ["alice"], partyIds: [] }), false);
  assert.equal(evaluateRule({ kind: "quorum", fraction: 0.5 }, { total: 3, responded: ["alice", "bob"], partyIds: [] }), true);
});

test("rule required: specific ids must respond", () => {
  const r = { kind: "required", ids: ["alice", "carol"] };
  assert.equal(evaluateRule(r, { total: 3, responded: ["alice", "bob"], partyIds: [] }), false);
  assert.equal(evaluateRule(r, { total: 3, responded: ["alice", "carol"], partyIds: [] }), true);
});

test("rule and/or compose", () => {
  const rule = {
    kind: "and",
    rules: [{ kind: "required", ids: ["alice"] }, { kind: "quorum", n: 2 }],
  };
  assert.equal(evaluateRule(rule, { total: 3, responded: ["alice"], partyIds: [] }), false);
  assert.equal(evaluateRule(rule, { total: 3, responded: ["alice", "bob"], partyIds: [] }), true);

  const orRule = { kind: "or", rules: [{ kind: "all" }, { kind: "required", ids: ["alice"] }] };
  assert.equal(evaluateRule(orRule, { total: 3, responded: ["alice"], partyIds: [] }), true);
});

test("rule unknown kind throws", () => {
  assert.throws(() => evaluateRule({ kind: "bogus" }, { total: 1, responded: [], partyIds: [] }), /unknown fanout rule/);
});

// --- Fanout ---------------------------------------------------------------

test("Fanout.sendAll fires one send per party (recorded in test mode)", async () => {
  const f = new Fanout(mockRt(), { id: "invites", parties, rule: { kind: "all" } });
  await f.sendAll("Are you free Tuesday?");
  const sends = HumanConversation.__test.observe({ kind: "send" });
  assert.equal(sends.length, 3);
});

test("Fanout.record + isSatisfied with quorum rule", () => {
  const f = new Fanout(mockRt(), { id: "invites", parties, rule: { kind: "quorum", n: 2 } });
  assert.equal(f.isSatisfied(), false);
  f.record("alice", { slot: "tue" });
  assert.equal(f.isSatisfied(), false);
  f.record("bob", { slot: "wed" });
  assert.equal(f.isSatisfied(), true);
});

test("Fanout.responded and pending track state", () => {
  const f = new Fanout(mockRt(), { id: "invites", parties, rule: { kind: "all" } });
  f.record("alice", { ok: true });
  assert.deepEqual(f.responded(), ["alice"]);
  assert.deepEqual(f.pending().sort(), ["bob", "carol"]);
});

test("Fanout.record rejects unknown party", () => {
  const f = new Fanout(mockRt(), { id: "invites", parties, rule: { kind: "all" } });
  assert.throws(() => f.record("dave", {}), /unknown party/);
});

test("Fanout.hydrate restores responses on resume", () => {
  const f = new Fanout(mockRt(), { id: "invites", parties, rule: { kind: "quorum", n: 2 } });
  f.hydrate({ alice: { slot: "tue" }, bob: { slot: "tue" } });
  assert.equal(f.isSatisfied(), true);
  assert.deepEqual(f.responded().sort(), ["alice", "bob"]);
});

test("Fanout.party returns a usable conversation", async () => {
  const f = new Fanout(mockRt(), { id: "invites", parties, rule: { kind: "all" } });
  const aliceConv = f.party("alice");
  await aliceConv.send("ping alice only");
  const sends = HumanConversation.__test.observe({ kind: "send" });
  assert.equal(sends.length, 1);
});

test("Fanout constructor validation", () => {
  assert.throws(() => new Fanout(mockRt(), { parties: [] }), /non-empty parties/);
  assert.throws(() => new Fanout(mockRt(), { parties: [{ target: {} }] }), /needs an id/);
  assert.throws(() => new Fanout(mockRt(), { parties: [{ id: "x" }] }), /needs a target/);
});
