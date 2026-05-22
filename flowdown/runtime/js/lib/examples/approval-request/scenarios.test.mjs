// REFERENCE scenarios.test.mjs (v5) — for approval-request.
//
// Copy this shape. flow_build runs `node scenarios.test.mjs` before smoke
// and rejects the build if it exits non-zero. Each scenario drives the real
// artifact in test mode and asserts on what the primitives recorded.
//
// Shows the multi-wake form: a scenario can fire several events at the same
// rt (state persists across them) — trigger, then operator reply, then the
// payment webhook — exactly as the real flow wakes.

import { ScenarioRunner } from "flowdown-runtime/scenario-runner";
import { main } from "./artifact.mjs";

const runner = new ScenarioRunner({ main });

runner.scenario("new request routes via LLM and asks the operator", (t) => {
  t.feedAgent("router", "route", { kind: "new_request" });
  t.feedAgent("router", "extract", { summary: "New monitor", amount: 200 });
  t.feedHuman("operator", "approve", { outcome: "approved" });
  return {
    trigger: { channel: "email", senderId: "alice@example.com", text: "please approve £200 for a new monitor" },
    expect: (x) => {
      x.usedLlmRouter("router");
      x.asked("operator", "approve");
      x.routedVia("new_request");
      x.notSent(/please approve £200/); // never echoes the raw inbound
    },
  };
});

runner.scenario("non-request message: operator gets an FYI, no approval ask", (t) => {
  t.feedAgent("router", "route", { kind: "question" });
  return {
    trigger: { channel: "email", senderId: "bob@example.com", text: "what's the status of last week's request?" },
    expect: (x) => {
      x.usedLlmRouter("router");
      x.routedVia("question");
      x.observed(
        (log) => !log.some((o) => o.conversationKind === "human" && o.kind === "ask" && o.conversationId === "operator"),
        "no operator approval ask for a non-request",
      );
    },
  };
});

runner.scenario("approved request: full lifecycle to paid across three wakes", (t) => {
  t.feedAgent("router", "route", { kind: "new_request" });
  t.feedAgent("router", "extract", { summary: "Standing desk", amount: 350 });
  t.feedHuman("operator", "approve", { outcome: "approved", reason: "within budget" });
  return {
    wakes: [
      // wake 1: requester's inbound -> route, extract, ask operator (suspends)
      { channel: "email", senderId: "carol@example.com", text: "approve £350 for a standing desk" },
      // wake 2: operator approves -> create reimbursement (stubbed) + register webhook (suspends)
      { reason: "resume", resumeEvent: { event: { kind: "ask.completed", payload: { outcome: "approved", reason: "within budget" } } } },
      // wake 3: accounting system POSTs payment confirmation -> notify requester, done
      { reason: "resume", resumeEvent: { event: { kind: "webhook.fired", payload: { settled: true } } } },
    ],
    expect: (x) => {
      x.asked("operator", "approve");
      x.routedVia("paid");                       // final wake returns paid
      x.resultContains({ ok: true, routeKind: "paid" });
      x.sent("requester", /standing desk/i);      // requester told it's paid
    },
  };
});

runner.scenario("rejected request: requester told, no reimbursement", (t) => {
  t.feedAgent("router", "route", { kind: "new_request" });
  t.feedAgent("router", "extract", { summary: "Gold stapler", amount: 5000 });
  t.feedHuman("operator", "approve", { outcome: "rejected", reason: "not justified" });
  return {
    wakes: [
      { channel: "email", senderId: "dave@example.com", text: "approve £5000 for a gold stapler" },
      { reason: "resume", resumeEvent: { event: { kind: "ask.completed", payload: { outcome: "rejected", reason: "not justified" } } } },
    ],
    expect: (x) => {
      x.routedVia("decision_recorded");
      x.resultContains({ ok: true, outcome: "rejected" });
      x.sent("requester", /rejected/i);
    },
  };
});

await runner.run();
