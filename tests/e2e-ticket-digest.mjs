#!/usr/bin/env node
// E2E (batch shape): fire the live ticket-digest cron trigger with inline
// tickets and watch the batch pipeline classify each (real LLM) and send the
// operator a digest. Confirms the scheduled-batch + per-item-classify path.
//
// Run from the repo root: node tests/e2e-ticket-digest.mjs
import {
  log, banner, openContext, closeContext,
  resolveTriggerId, testFire, waitForRun, waitForStatus, runEvents, printEvents,
} from "./e2e-helpers.mjs";

const FLOW_NAME = "ticket-digest";

const MESSAGE = {
  date: new Date().toISOString().slice(0, 10),
  items: [
    { id: "TCK-9001", subject: "Dashboard is down for everyone", body: "The whole dashboard returns 500 since 09:00. No one on our team can log in." },
    { id: "TCK-9002", subject: "Charged twice for May", body: "I see two identical charges on my invoice this month." },
    { id: "TCK-9003", subject: "How do I add a teammate?", body: "Where in settings do I invite another user?" },
  ],
};

banner("E2E: fire live ticket-digest cron trigger, watch the batch classify + digest");

const START_ISO = new Date().toISOString();
const ctx = await openContext();
try {
  const triggerId = await resolveTriggerId(ctx.client, FLOW_NAME);
  log("firing cron trigger", triggerId);
  log("testFire returned", JSON.stringify(await testFire(ctx, triggerId, MESSAGE)).slice(0, 200));

  const run = await waitForRun(ctx, FLOW_NAME, START_ISO);
  log(`run ${run.id} status=${run.status}`);
  const settled = await waitForStatus(ctx, run.id, ["completed", "failed"]);
  log(`settled: status=${settled.status} terminalReason=${settled.terminalReason ?? "(null)"}`);

  const events = await runEvents(ctx, run.id);
  printEvents(events);
  const classifyCalls = events.filter((e) => /agent_call_started/.test(e.kind) && /classify/.test(e.p ?? "")).length;
  const result = events.find((e) => e.kind === "result_saved");

  banner("OUTCOME");
  log(`classify agent calls: ${classifyCalls}`);
  log(`result: ${result?.p ?? "(none)"}`);
  const ok = settled.status === "completed" && /digest_sent|digest/.test(result?.p ?? "");
  log(`OUTCOME: ${ok ? "PASS" : "CHECK"}`);
} catch (e) {
  console.error("e2e error:", e.message);
} finally {
  await closeContext(ctx);
}
