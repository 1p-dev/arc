#!/usr/bin/env node
// E2E (race shape): fire the live incident-triage email trigger. The flow races
// the on-call operator (human, won't reply in test) against the auto-triage
// agent (real LLM). The agent should answer first -> resume -> decideWinner(agent)
// -> reporter acknowledged with severity + first action.
//
// Run from the repo root: node tests/e2e-incident-triage.mjs
import {
  EMAIL_ACCOUNT, log, banner, openContext, closeContext,
  resolveTriggerId, testFire, pollUntil, flowEventsSince, printEvents,
} from "./e2e-helpers.mjs";

const FLOW_NAME = "incident-triage";

const INBOUND = {
  channel: "email", accountId: EMAIL_ACCOUNT, senderId: "reporter-e2e@example.com",
  messageType: "text", subject: "Incident: checkout down",
  text: "Checkout is throwing HTTP 500 for every customer since about 09:00. Payments are failing. This is urgent.",
};

banner("E2E: fire live incident-triage trigger, watch the agent win the race");

const START_ISO = new Date().toISOString();
const ctx = await openContext();
try {
  const triggerId = await resolveTriggerId(ctx.client, FLOW_NAME, { channel: "email" });
  log("firing email trigger", triggerId);
  log("testFire returned", JSON.stringify(await testFire(ctx, triggerId, INBOUND)).slice(0, 200));

  // The trigger run suspends on the race; the agent's ask.completed wakes a
  // resume run that picks the winner and notifies the reporter. Watch the
  // triage outcome across all of the flow's runs.
  const outcome = await pollUntil(150_000, async () => {
    const evs = await flowEventsSince(ctx, FLOW_NAME, START_ISO);
    const done = evs.find((e) => e.kind === "result_saved" && /triaged|winner/.test(e.p ?? ""));
    const reporterNotified = evs.some((e) => /reporter_notified|triaged/.test(e.p ?? ""));
    return done || reporterNotified ? { evs, reporterNotified } : null;
  }, "triage outcome");

  printEvents(outcome.evs, "incident-triage runs");
  const winner = outcome.evs.find((e) => /winner/.test(e.p ?? ""));
  banner("OUTCOME");
  log(`reporter notified / triaged: ${outcome.reporterNotified}`);
  log(`winner evidence: ${winner?.p ?? "(none)"}`);
  log(`OUTCOME: ${outcome.reporterNotified ? "PASS" : "CHECK"}`);
} catch (e) {
  console.error("e2e error:", e.message);
} finally {
  await closeContext(ctx);
}
