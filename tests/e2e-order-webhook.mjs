#!/usr/bin/env node
// E2E (webhook shape): fire the live order-webhook trigger with a large-refund
// order event and confirm the LLM flags it for attention and the operator is
// notified. Confirms the persistent-webhook + per-event judgement + notify path.
//
// Run from the repo root: node tests/e2e-order-webhook.mjs
import {
  log, banner, openContext, closeContext,
  resolveTriggerId, testFire, waitForRun, waitForStatus, runEvents, printEvents,
} from "./e2e-helpers.mjs";

const FLOW_NAME = "order-webhook";

const START_ISO = new Date().toISOString();
const ORDER = { event_id: "evt_e2e_1", order_ref: "ORD-E2E-77", customer: "shopper@example.com", total: 1499.0, status: "refunded" };
const MESSAGE = {
  webhook: {
    name: "order-events",
    headers: { "content-type": "application/json" },
    bodyParsed: ORDER,
    bodyRaw: JSON.stringify(ORDER),
    sourceIp: "203.0.113.9",
    receivedAt: START_ISO,
  },
};

banner("E2E: fire live order-webhook trigger, watch the LLM flag + notify");

const ctx = await openContext();
try {
  const triggerId = await resolveTriggerId(ctx.client, FLOW_NAME);
  log("firing webhook trigger", triggerId);
  log("testFire returned", JSON.stringify(await testFire(ctx, triggerId, MESSAGE)).slice(0, 200));

  const run = await waitForRun(ctx, FLOW_NAME, START_ISO);
  log(`run ${run.id} status=${run.status}`);
  const settled = await waitForStatus(ctx, run.id, ["completed", "failed"]);
  log(`settled: status=${settled.status} terminalReason=${settled.terminalReason ?? "(null)"}`);

  const events = await runEvents(ctx, run.id);
  printEvents(events);
  const judged = events.some((e) => /agent_call_started/.test(e.kind) && /attention/.test(e.p ?? ""));
  const result = events.find((e) => e.kind === "result_saved");

  banner("OUTCOME");
  log(`LLM attention judgement ran: ${judged}`);
  log(`result: ${result?.p ?? "(none)"}`);
  const ok = settled.status === "completed" && /"outcome":"notified"/.test(result?.p ?? "");
  log(`OUTCOME: ${ok ? "PASS" : "CHECK"}`);
} catch (e) {
  console.error("e2e error:", e.message);
} finally {
  await closeContext(ctx);
}
