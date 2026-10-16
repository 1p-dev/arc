// Tests for scenario-runner.mjs -- proves the runner detects both passing
// and failing scenarios by driving a tiny fake artifact built on the
// real primitives.
// Run: node --test flowdown/runtime/js/lib/__tests__/scenario-runner.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";

process.env.FLOWDOWN_TEST_MODE = "1";

const { ScenarioRunner } = await import("../scenario-runner.mjs");
const { HumanConversation, AgentConversation } = await import("../conversation.mjs");
const { normaliseInbound } = await import("../inbound.mjs");

// A tiny fake artifact: routes inbound via the LLM (correct v5 pattern),
// then asks the operator to confirm if it's a new campaign.
async function goodArtifact(rt) {
  const inbound = normaliseInbound(rt);
  const router = new AgentConversation(rt, { id: "router", agentId: "main" });
  const route = await router.ask("route", `What action? ${inbound.text}`, {
    type: "object", required: ["kind"], properties: { kind: { type: "string" } },
  });
  if (route.kind === "start_campaign") {
    const op = new HumanConversation(rt, { id: "operator", target: { kind: "operator" } });
    await op.ask("confirm_details", "Confirm the meeting?", { type: "object" });
    return { routeKind: "start_campaign" };
  }
  return { routeKind: route.kind };
}

// A bad artifact: routes by regex on text (the anti-pattern v5 forbids).
async function badArtifact(rt) {
  const inbound = normaliseInbound(rt);
  if (/GMS-/.test(inbound.text)) return { routeKind: "reply" };
  return { routeKind: "start_campaign" };
}

test("runner passes a scenario the good artifact satisfies", async () => {
  const runner = new ScenarioRunner({ main: goodArtifact });
  runner.scenario("kickoff routes via LLM and asks operator", (t) => {
    t.feedAgent("router", "route", { kind: "start_campaign" });
    t.feedHuman("operator", "confirm_details", { outcome: "confirmed" });
    return {
      trigger: { channel: "email", senderId: "ops@example.com", text: "schedule a meeting" },
      expect: (x) => {
        x.usedLlmRouter("router");
        x.asked("operator", "confirm_details");
        x.routedVia("start_campaign");
      },
    };
  });
  const result = await runner.run();
  assert.equal(result.ok, true);
  assert.equal(result.passed, 1);
  process.exitCode = 0; // reset -- runner sets it on failure paths in other tests
});

test("runner FAILS when the bad artifact uses no LLM router", async () => {
  const runner = new ScenarioRunner({ main: badArtifact });
  runner.scenario("kickoff must route via LLM", (t) => {
    return {
      trigger: { channel: "email", senderId: "ops@example.com", text: "schedule a meeting" },
      expect: (x) => {
        x.usedLlmRouter("router"); // bad artifact never calls the LLM -> fail
      },
    };
  });
  const result = await runner.run();
  assert.equal(result.ok, false);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0].error, /routing is not LLM-driven/);
  process.exitCode = 0;
});

test("runner detects a wrong route value", async () => {
  const runner = new ScenarioRunner({ main: goodArtifact });
  runner.scenario("expects reply but gets start_campaign", (t) => {
    t.feedAgent("router", "route", { kind: "start_campaign" });
    t.feedHuman("operator", "confirm_details", { outcome: "confirmed" });
    return {
      trigger: { channel: "email", senderId: "ops@example.com", text: "hi" },
      expect: (x) => x.routedVia("reply"),
    };
  });
  const result = await runner.run();
  assert.equal(result.ok, false);
  assert.match(result.failures[0].error, /expected route "reply"/);
  process.exitCode = 0;
});

test("each observation appears once in the assertion log, in recorded order", async () => {
  // Both conversation classes share one observation store. The runner used to
  // concatenate HumanConversation's and AgentConversation's unfiltered reads of
  // it, so every entry appeared twice and a count over the log was doubled.
  const artifactThatSendsOnce = async (rt) => {
    const routed = await goodArtifact(rt);
    const op = new HumanConversation(rt, { id: "operator", target: { kind: "operator" } });
    await op.send("Booked.");
    return routed;
  };
  let seen = null;
  const runner = new ScenarioRunner({ main: artifactThatSendsOnce });
  runner.scenario("one route, one confirmation, one send", (t) => {
    t.feedAgent("router", "route", { kind: "start_campaign" });
    t.feedHuman("operator", "confirm_details", { outcome: "confirmed" });
    return {
      trigger: { channel: "email", senderId: "ops@example.com", text: "schedule a meeting" },
      expect: (x) => {
        x.observed((log) => {
          seen = log.map((o) => `${o.conversationKind}:${o.kind}`);
          return true;
        });
        x.observed((log) => log.filter((o) => o.kind === "send").length === 1, "exactly one send");
        x.observed((log) => log.filter((o) => o.kind === "callAgent").length === 1, "exactly one router call");
        x.sent("operator", "Booked.");
      },
    };
  });
  const result = await runner.run();
  assert.equal(result.ok, true, JSON.stringify(result.failures));
  assert.deepEqual(seen, ["agent:callAgent", "agent:agentReply", "human:ask", "human:reply", "human:send"]);
  process.exitCode = 0;
});

test("notSent passes when no matching send occurred", async () => {
  const runner = new ScenarioRunner({ main: goodArtifact });
  runner.scenario("no regex-fallback send", (t) => {
    t.feedAgent("router", "route", { kind: "question" });
    return {
      trigger: { channel: "email", senderId: "ops@example.com", text: "what is this?" },
      expect: (x) => {
        x.routedVia("question");
        x.notSent(/fallback/);
      },
    };
  });
  const result = await runner.run();
  assert.equal(result.ok, true);
  process.exitCode = 0;
});

test("runner drives a direct-callable artifact with typed input", async () => {
  const directArtifact = async (rt) => {
    await rt.result({
      ok: true,
      reason: rt.reason,
      doubled: Number(rt.input.value) * 2,
    });
  };
  const runner = new ScenarioRunner({ main: directArtifact });
  runner.scenario("direct input reaches the artifact", () => ({
    direct: { value: 21 },
    expect: (x) => x.resultContains({
      ok: true,
      reason: "direct",
      doubled: 42,
    }),
  }));
  const result = await runner.run();
  assert.equal(result.ok, true);
  process.exitCode = 0;
});

test("runner exposes the captured result through a safe public accessor", async () => {
  const saved = { ok: true, code: "ready", value: 42 };
  const runner = new ScenarioRunner({
    main: async (rt) => rt.result(saved),
  });
  runner.scenario("custom assertions inspect the saved result", () => ({
    direct: {},
    expect: (x) => assert.deepEqual(x.result, saved),
  }));
  const result = await runner.run();
  assert.equal(result.ok, true);
  process.exitCode = 0;
});

test("runner fails a custom assertion that reads a missing result", async () => {
  const runner = new ScenarioRunner({ main: async () => undefined });
  runner.scenario("missing result cannot pass vacuously", () => ({
    direct: {},
    expect: (x) => void x.result,
  }));
  const result = await runner.run();
  assert.equal(result.ok, false);
  assert.match(result.failures[0].error, /expected a result, none captured/);
  process.exitCode = 0;
});

test("runner reports artifact throw as failure", async () => {
  const runner = new ScenarioRunner({ main: async () => { throw new Error("boom"); } });
  runner.scenario("artifact crashes", () => ({
    trigger: { channel: "email", senderId: "x", text: "y" },
    expect: () => {},
  }));
  const result = await runner.run();
  assert.equal(result.ok, false);
  assert.match(result.failures[0].error, /artifact threw: boom/);
  process.exitCode = 0;
});
