// REFERENCE scenarios.test.mjs (v5) — for webhook-triggered.
//
// Copy this shape. flow_build runs `node scenarios.test.mjs` before smoke
// and rejects the build if it exits non-zero. Each scenario drives the real
// artifact in test mode and asserts on what the primitives recorded.
//
// THE PERSISTENT-TRIGGER form: every wake is a fresh webhook trigger (a new
// HTTP POST), NOT a resume. Each scenario is one POST → one run. The runner's
// default trigger sugar wraps the wake under input.payload.message; the
// artifact's envelope extractor handles that location (and the production
// input.payload.webhook location) the same way.
//
// A webhook wake here is shaped { webhook: <runtime envelope> }, where the
// envelope mirrors what the ingress publishes: { name, headers, bodyRaw,
// bodyParsed, sourceIp, receivedAt }. bodyParsed is the parsed event JSON.

import { ScenarioRunner } from "flowdown-runtime/scenario-runner";
import { HumanConversation, AgentConversation } from "flowdown-runtime/conversation";
import { main } from "./artifact.mjs";

const runner = new ScenarioRunner({ main });

// Build a runtime webhook envelope around a parsed event body.
function webhookWake(event) {
  return {
    webhook: {
      name: "form-events",
      headers: { "content-type": "application/json" },
      bodyRaw: JSON.stringify(event),
      bodyParsed: event,
      sourceIp: "203.0.113.5",
      receivedAt: "2026-05-22T10:00:00.000Z",
    },
  };
}

runner.scenario("valid form.submitted: classified by LLM, operator notified", (t) => {
  t.feedAgent("classifier", "priority", { priority: "high", reason: "VIP form" });
  return {
    wakes: [
      webhookWake({
        event_id: "evt_alice_1",
        event_type: "form.submitted",
        form_id: "contact_alice",
        list_id: "list_main",
        submitted_at: "2026-05-22T10:00:00.000Z",
      }),
    ],
    expect: (x) => {
      x.usedLlmRouter("classifier");                       // priority classify ran
      x.asked("classifier", "priority");
      x.sent("operator", /contact_alice/);                 // operator got the notice
      x.sent("operator", /\[high\]/);                      // priority is in the notice
      x.notSent(/evt_alice_1.*evt_alice_1/);               // no accidental double-send
      x.resultContains({ ok: true, outcome: "notified", priority: "high", eventId: "evt_alice_1" });
    },
  };
});

runner.scenario("ignored event type (form.viewed): recorded, no LLM, no notify", (t) => {
  // No classifier feed: an actionable branch would throw for lack of a
  // scripted reply, so this also proves the artifact never reaches it.
  return {
    wakes: [
      webhookWake({ event_id: "evt_view_7", event_type: "form.viewed", form_id: "contact_bob" }),
    ],
    expect: (x) => {
      x.resultContains({ ok: true, outcome: "ignored", klass: "ignored", eventType: "form.viewed" });
      const agentCalls = AgentConversation.__test.observe();
      x.observed(() => agentCalls.length === 0, "no LLM classify for an inert event type");
      const sends = HumanConversation.__test.observe().filter((o) => o.kind === "send");
      x.observed(() => sends.length === 0, "no operator notification for an inert event type");
    },
  };
});

runner.scenario("malformed webhook (no event id): structured rejection, no work", (t) => {
  return {
    wakes: [
      // event_type present but NO id field anywhere normaliseWebhook looks.
      webhookWake({ event_type: "form.submitted", form_id: "contact_alice" }),
    ],
    expect: (x) => {
      x.resultContains({ ok: false, code: "MALFORMED_WEBHOOK" });
      const sends = HumanConversation.__test.observe().filter((o) => o.kind === "send");
      x.observed(() => sends.length === 0, "malformed webhook triggers no operator notification");
    },
  };
});

runner.scenario("unparseable body: structured rejection", (t) => {
  return {
    wakes: [
      {
        webhook: {
          name: "form-events",
          headers: { "content-type": "application/json" },
          bodyRaw: "{not json",   // bodyParsed null + bodyRaw unparseable
          bodyParsed: null,
          sourceIp: "203.0.113.5",
          receivedAt: "2026-05-22T10:00:00.000Z",
        },
      },
    ],
    expect: (x) => {
      x.resultContains({ ok: false, code: "UNPARSEABLE_BODY" });
    },
  };
});

runner.scenario("duplicate delivery: same eventId across two POSTs notifies once", (t) => {
  t.feedAgent("classifier", "priority", { priority: "normal" });
  const event = { event_id: "evt_dupe_1", event_type: "form.submitted", form_id: "contact_alice" };
  return {
    // Two POSTs with the same eventId hit the SAME rt (state persists), as a
    // provider retry would. The ledger makes the second a no-op. Distinct
    // wake objects, identical payload — exactly like two real deliveries.
    wakes: [webhookWake(event), webhookWake(event)],
    expect: (x) => {
      // The retry (final wake) short-circuits as a duplicate — the load-bearing
      // idempotency guarantee, read from the artifact's own result.
      x.resultContains({ ok: true, outcome: "duplicate", eventId: "evt_dupe_1" });
      // And the operator was notified exactly once across both POSTs. Read the
      // live primitive store here (not the runner's pre-snapshot) so the count
      // reflects the deduped end-state.
      const liveSends = HumanConversation.__test.observe().filter((o) => o.kind === "send" && o.conversationId === "operator");
      x.observed(() => liveSends.length === 1, `operator notified exactly once, got ${liveSends.length}`);
    },
  };
});

await runner.run();
