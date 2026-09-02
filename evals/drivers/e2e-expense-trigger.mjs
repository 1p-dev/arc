#!/usr/bin/env node
// E2E (approval shape): fire the live expense-approval email trigger and prove
// the run reaches the human-in-the-loop suspend -- trigger dispatch ->
// normaliseInbound -> LLM route -> operator ask -> run suspends with the ask open.
//
// Run from the repo root: node evals/drivers/e2e-expense-trigger.mjs
import {
  EMAIL_ACCOUNT, alias, log, banner, openContext, closeContext,
  resolveTriggerId, testFire, waitForRun, waitForStatus, runEvents, runAsks, printEvents,
} from "./e2e-helpers.mjs";

const FLOW_NAME = "expense-approval";
const START_ISO = new Date().toISOString();

const INBOUND = {
  channel: "email",
  accountId: EMAIL_ACCOUNT,
  senderId: alias("tom"),
  messageType: "text",
  subject: "Expense reimbursement claim",
  text: "I am submitting a new expense reimbursement claim for approval. Line items: (1) Train fare to client site, GBP 48.50, category travel. (2) Team lunch, GBP 32.00, category meals. Total GBP 80.50. Please approve my reimbursement.",
};

banner("E2E: fire live expense-approval trigger, watch it suspend on the operator ask");

const ctx = await openContext();
try {
  const triggerId = await resolveTriggerId(ctx.client, FLOW_NAME, { channel: "email" });
  log("firing email trigger", triggerId);
  log("testFire returned", JSON.stringify(await testFire(ctx, triggerId, INBOUND)).slice(0, 200));

  const run = await waitForRun(ctx, FLOW_NAME, START_ISO);
  log(`run ${run.id} status=${run.status}`);

  const settled = await waitForStatus(ctx, run.id, ["suspended", "completed", "failed", "waiting"], 120_000);
  log(`settled: status=${settled.status} terminalReason=${settled.terminalReason ?? "(null)"}`);

  const events = await runEvents(ctx, run.id);
  printEvents(events);
  const asks = await runAsks(ctx, run.id);
  printEvents(asks.map((a) => ({ kind: a.correlationId, p: `kind=${a.kind} status=${a.status}` })), "pending asks");

  const checks = {
    runCreated: !!run.id,
    artifactStarted: events.some((e) => /artifact_started|runtime_log/.test(e.kind)),
    operatorAsked: asks.length > 0,
    suspendedOrWaiting: ["suspended", "waiting"].includes(String(settled.status)),
  };
  banner("OUTCOME");
  for (const [k, v] of Object.entries(checks)) log(`${v ? "✓" : "✗"} ${k}`);
  log(`OUTCOME: ${Object.values(checks).every(Boolean) ? "PASS" : "CHECK"}`);
} catch (e) {
  console.error("e2e error:", e.message);
} finally {
  await closeContext(ctx);
}
