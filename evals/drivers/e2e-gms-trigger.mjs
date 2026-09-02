#!/usr/bin/env node
// E2E (fanout shape): fire the live group-meeting-scheduler email trigger and
// prove the multi-stage flow reaches its first human-in-the-loop suspend --
// trigger -> normaliseInbound -> LLM router -> operator ask -> run suspends with
// exactly one await open (the correct single-await suspend, not a completed run
// with orphaned asks).
//
// Run from the repo root: node evals/drivers/e2e-gms-trigger.mjs
import {
  EMAIL_ACCOUNT, alias, log, banner, openContext, closeContext,
  resolveTriggerId, testFire, waitForRun, waitForStatus, runEvents, runAsks, printEvents,
} from "./e2e-helpers.mjs";

const FLOW_NAME = "group-meeting-scheduler";
const START_ISO = new Date().toISOString();

// Synthetic inbound -- approved tester identities only.
const INBOUND = {
  channel: "email",
  accountId: EMAIL_ACCOUNT,
  senderId: alias("alice"),
  messageType: "text",
  subject: "Team meeting next week",
  text: `Please schedule a 60-minute team meeting next week with ${alias("bob")} and ${alias("lena")}. Mornings are best.`,
};

banner("E2E: fire live group-meeting-scheduler trigger, watch the run suspend");

const ctx = await openContext();
try {
  const triggerId = await resolveTriggerId(ctx.client, FLOW_NAME, { channel: "email" });
  log("firing email trigger", triggerId);
  log("testFire returned", JSON.stringify(await testFire(ctx, triggerId, INBOUND)).slice(0, 200));

  const run = await waitForRun(ctx, FLOW_NAME, START_ISO);
  log(`run ${run.id} status=${run.status}`);

  // The router runs, then the first operator ask suspends the run. A correct
  // suspend yields exactly one await; give it room for the live agent call.
  const settled = await waitForStatus(ctx, run.id, ["suspended", "completed", "failed", "waiting"], 300_000);
  log(`settled: status=${settled.status} terminalReason=${settled.terminalReason ?? "(null)"}`);

  const events = await runEvents(ctx, run.id);
  printEvents(events);
  const asks = await runAsks(ctx, run.id);
  printEvents(asks.map((a) => ({ kind: a.correlationId, p: `kind=${a.kind} status=${a.status}` })), "pending asks");

  const awaits = events.filter((e) => e.kind === "artifact_awaiting").length;
  const checks = {
    runCreated: !!run.id,
    artifactStarted: events.some((e) => /artifact_started|runtime_log/.test(e.kind)),
    operatorAsked: asks.length > 0,
    suspendedNotCompleted: ["suspended", "waiting"].includes(String(settled.status)),
    singleAwait: awaits === 1,
  };
  banner("OUTCOME");
  for (const [k, v] of Object.entries(checks)) log(`${v ? "✓" : "✗"} ${k}`);
  log(`OUTCOME: ${Object.values(checks).every(Boolean) ? "PASS" : "CHECK"}`);
} catch (e) {
  console.error("e2e error:", e.message);
} finally {
  await closeContext(ctx);
}
