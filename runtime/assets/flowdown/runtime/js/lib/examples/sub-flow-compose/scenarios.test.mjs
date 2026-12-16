// REFERENCE scenarios.test.mjs (v5) — for sub-flow-compose (the PARENT).
//
// Copy this shape. flow_build runs `node scenarios.test.mjs` before smoke
// and rejects the build if it exits non-zero. Each scenario drives the real
// parent artifact in test mode and asserts on what the primitives recorded.
//
// Sub-flow composition twist: the parent calls rt.askFlow, which the
// scenario runner's default mock rt does NOT provide (it only stubs human /
// agent / webhook primitives). So we pass a custom `makeRt` that adds an
// askFlow stub — it records the call and returns a {correlationId}, exactly
// like the real runtime. We DON'T actually spawn the child here; instead we
// drive the parent's resume with a synthetic `ask.completed` carrying the
// child's result payload (the multi-wake form), mirroring how the reference
// flow feeds an operator reply / payment webhook on a later wake.

import { ScenarioRunner } from "flowdown-runtime/scenario-runner";
import { main } from "./artifact.mjs";

// A mock rt that mirrors the scenario runner's default, plus an askFlow
// stub. The runner's applyEvent() mutates reason / resumeEvent / input /
// trigger on this same object across wakes, so state persists like a real
// flow. We record askFlow calls so a scenario can assert the child was
// called with the right typed input.
function makeRt() {
  const askFlowCalls = [];
  const rt = {
    reason: "trigger",
    input: {},
    trigger: null,
    resumeEvent: null,
    __result: null,
    __askFlowCalls: askFlowCalls,
    state: {
      _s: new Map(),
      async get({ key }) { return { value: this._s.get(key) ?? null }; },
      async set({ key, value }) { this._s.set(key, value); return { ok: true }; },
      async delete({ key }) { this._s.delete(key); return { ok: true }; },
    },
    async log() {},
    async result(data) { this.__result = data; return data; },
    // The sub-flow call. In test mode we never spawn the child; we record
    // the call and hand back a correlationId. The child's result is fed on
    // the next wake as a synthetic ask.completed.
    async askFlow(options) {
      const correlationId = `child_${askFlowCalls.length + 1}`;
      askFlowCalls.push({ ...options, correlationId });
      return { correlationId };
    },
    async awaitMatch() { return { ok: true, registered: true }; },
  };
  return rt;
}

const runner = new ScenarioRunner({ main, makeRt });

// A child ask.completed resume wake carrying the child's structured result.
const childCompleted = (payload) => ({
  reason: "resume",
  resumeEvent: { event: { kind: "ask.completed", payload } },
});

// 1. Happy path: routes via LLM, calls the child, handles the child's
//    successful result, notifies the operator with the combined outcome.
runner.scenario("quote request: routes, calls child, handles child success", (t) => {
  t.feedAgent("router", "route", { kind: "quote_request" });
  t.feedAgent("router", "extract", { weightKg: 5, distanceKm: 200, priority: "standard" });
  return {
    wakes: [
      // wake 1: requester's inbound -> route, extract, askFlow child (suspends)
      { channel: "email", senderId: "ops@example.com", text: "quote shipping 5kg over 200km standard" },
      // wake 2: the child flow's terminal -> ask.completed with its result
      childCompleted({ ok: true, quoteId: "QUOTE-7X", costMinor: 1700, currency: "GBP", etaDays: 5 }),
    ],
    expect: (x) => {
      x.usedLlmRouter("router");                 // routing is LLM-driven
      x.routedVia("quoted");                      // final wake returns quoted
      x.resultContains({ ok: true, routeKind: "quoted", quoteId: "QUOTE-7X", costMinor: 1700 });
      x.sent("operator", /QUOTE-7X/);             // operator told the combined outcome
      x.sent("operator", /£17\.00/);
      x.notSent(/quote shipping 5kg/);            // never echoes the raw inbound
      x.observed(
        (log) => {
          const calls = x.rt.__askFlowCalls;
          return calls.length === 1
            && calls[0].flowName === "sub-flow-compose-child"
            && calls[0].input.weightKg === 5
            && calls[0].input.distanceKm === 200
            && calls[0].input.priority === "standard";
        },
        "askFlow called once with typed child input",
      );
    },
  };
});

// 2. Child failure / declined path: the child returns ok:false; the parent
//    records child_failed and notifies the operator of the failure.
runner.scenario("quote request: child fails, parent notifies failure", (t) => {
  t.feedAgent("router", "route", { kind: "quote_request" });
  t.feedAgent("router", "extract", { weightKg: 12, distanceKm: 540, priority: "express" });
  return {
    wakes: [
      { channel: "email", senderId: "ops@example.com", text: "express quote 12kg to 540km" },
      childCompleted({ ok: false, code: "INVALID_INPUT", reason: "route not serviceable" }),
    ],
    expect: (x) => {
      x.routedVia("child_failed");
      x.resultContains({ ok: true, outcome: "child_failed" });
      x.sent("operator", /FAILED/);
      x.sent("operator", /route not serviceable/);
      x.observed(
        () => x.rt.__askFlowCalls[0]?.input.priority === "express",
        "child called with express priority from the extraction",
      );
    },
  };
});

// 3. Non-child branch: an inbound that routes to something OTHER than a
//    quote request. The parent must NOT call the child — just FYI the
//    operator.
runner.scenario("non-quote message: operator gets an FYI, child never called", (t) => {
  t.feedAgent("router", "route", { kind: "question" });
  return {
    trigger: { channel: "email", senderId: "bob@example.com", text: "what's the status of yesterday's quote?" },
    expect: (x) => {
      x.usedLlmRouter("router");
      x.routedVia("question");
      x.resultContains({ ok: true, routeKind: "question" });
      x.observed(
        () => x.rt.__askFlowCalls.length === 0,
        "child flow NOT called on a non-quote route",
      );
      x.observed(
        (log) => log.some((o) => o.conversationKind === "human" && o.kind === "send" && o.conversationId === "operator"),
        "operator gets an FYI send",
      );
    },
  };
});

// 4. Validation guard: a quote_request whose extraction is invalid never
//    spawns a child run — bails with INVALID_REQUEST.
runner.scenario("invalid extraction: no child call, operator told it's invalid", (t) => {
  t.feedAgent("router", "route", { kind: "quote_request" });
  t.feedAgent("router", "extract", { weightKg: -1, distanceKm: 200 });
  return {
    trigger: { channel: "email", senderId: "ops@example.com", text: "quote -1kg over 200km" },
    expect: (x) => {
      x.resultContains({ ok: false, code: "INVALID_REQUEST" });
      x.sent("operator", /Could not read a valid shipping request/);
      x.observed(
        () => x.rt.__askFlowCalls.length === 0,
        "child flow NOT called when extraction is invalid",
      );
    },
  };
});

await runner.run();
