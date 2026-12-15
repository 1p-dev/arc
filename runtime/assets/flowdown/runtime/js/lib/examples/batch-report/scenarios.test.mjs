// REFERENCE scenarios.test.mjs (v5) — for batch-report (BATCH-PIPELINE shape).
//
// Copy this shape. flow_build runs `node scenarios.test.mjs` before smoke
// and rejects the build if it exits non-zero. Each scenario drives the real
// artifact in test mode and asserts on what the primitives recorded.
//
// The batch is handed in inline on the trigger (payload.message.items), so a
// scenario controls exactly which tickets the Pipeline sees. The classifier
// is one AgentConversation; each ticket is a distinct step `classify:<id>`,
// so we feed one scripted reply per ticket.

import { ScenarioRunner } from "flowdown-runtime/scenario-runner";
import { main } from "./artifact.mjs";

const runner = new ScenarioRunner({ main });

// --- scenario 1: happy batch -- every ticket classified, operator digested.
runner.scenario("happy batch: all tickets classified, operator gets a digest", (t) => {
  t.feedAgent("classifier", "classify:TCK-1", { category: "billing", priority: "high" });
  t.feedAgent("classifier", "classify:TCK-2", { category: "bug", priority: "normal" });
  t.feedAgent("classifier", "classify:TCK-3", { category: "howto", priority: "low" });
  return {
    trigger: {
      date: "2026-05-22",
      items: [
        { id: "TCK-1", subject: "Charged twice", body: "Two charges on my acme invoice." },
        { id: "TCK-2", subject: "Export broken", body: "Export button does nothing." },
        { id: "TCK-3", subject: "Add a teammate", body: "How do I invite bob to the workspace?" },
      ],
    },
    expect: (x) => {
      x.usedLlmRouter("classifier");                  // the Pipeline ran the LLM step
      x.asked("classifier", "classify:TCK-1");
      x.asked("classifier", "classify:TCK-3");
      x.routedVia("digest_sent");
      x.resultContains({ ok: true, total: 3, processed: 3, failed: 0 });
      x.sent("operator", /Processed 3\/3 tickets/);
      x.sent("operator", /billing: 1/);
      x.notSent(/No tickets to process/);
    },
  };
});

// --- scenario 2: one item fails mid-pipeline -- recorded, batch continues.
runner.scenario("a ticket fails mid-pipeline: recorded, batch continues", (t) => {
  // TCK-1 and TCK-3 classify fine. TCK-2 has an empty body so it throws in
  // the `validate` step before reaching classify — no scripted reply needed
  // for it. The batch must still finish and notify.
  t.feedAgent("classifier", "classify:TCK-1", { category: "billing", priority: "normal" });
  t.feedAgent("classifier", "classify:TCK-3", { category: "other", priority: "high" });
  return {
    trigger: {
      date: "2026-05-22",
      items: [
        { id: "TCK-1", subject: "Charged twice", body: "Two charges on my invoice." },
        { id: "TCK-2", subject: "Empty one", body: "   " },   // fails validate
        { id: "TCK-3", subject: "Outage", body: "The dashboard is down." },
      ],
    },
    expect: (x) => {
      x.asked("classifier", "classify:TCK-1");
      x.asked("classifier", "classify:TCK-3");
      x.routedVia("digest_sent");
      x.resultContains({ ok: true, total: 3, processed: 2, failed: 1 });
      x.sent("operator", /Processed 2\/3 tickets \(1 failed\)/);
      x.sent("operator", /step validate/);             // the failure is in the digest
      // The failing ticket never reached the classify step.
      x.observed(
        (log) => !log.some((o) => o.conversationId === "classifier" && o.step === "classify:TCK-2"),
        "no classify call for the ticket that failed validation",
      );
    },
  };
});

// --- scenario 3: empty batch -- no Pipeline, still notify the operator.
runner.scenario("empty batch: no classification, operator told nothing to do", (t) => {
  return {
    trigger: { date: "2026-05-22", items: [] },
    expect: (x) => {
      x.routedVia("empty");
      x.resultContains({ ok: true, total: 0 });
      x.sent("operator", /No tickets to process today/);
      // The LLM classifier must NOT have run for an empty batch.
      x.observed(
        (log) => !log.some((o) => o.conversationKind === "agent" && o.conversationId === "classifier"),
        "no LLM classifier call for an empty batch",
      );
    },
  };
});

await runner.run();
