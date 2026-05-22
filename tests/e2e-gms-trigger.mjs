#!/usr/bin/env node
// E2E test of the LIVE round-13 group-meeting-scheduler artifact.
//
// Does NOT touch claw-code (the artifact is already compiled + accepted).
// Fires a real channel.message trigger at the registered email trigger and
// inspects the resulting run to prove the v5 artifact works end-to-end
// through the runtime: trigger dispatch -> normaliseInbound -> LLM router
// -> operator ask (suspend).
//
// Run from tests/: node e2e-gms-trigger.mjs

import { config as dotenvConfig } from "dotenv";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenvConfig({ path: resolve(__dirname, ".env.test") });
const { createTestContext, teardownTestContext } = await import("openclaw-test");

const FLOW_NAME = "group-meeting-scheduler";
const EMAIL_TRIGGER_ID = "flow_trigger_3b6dbe78c144384cf6d7b43207fcb550";
const EMAIL_ACCOUNT = "operator-slug"; // configured workspace email account (runtime config, not committed PII)
const START_ISO = new Date().toISOString();

// Synthetic inbound — neutral test sender, no operator PII.
const INBOUND = {
  channel: "email",
  accountId: EMAIL_ACCOUNT,
  senderId: "alice-e2e@example.com",
  messageType: "text",
  subject: "Team meeting next week",
  text: "Please schedule a 60-minute team meeting next week with alice-e2e@example.com and bob-e2e@example.com. Mornings are best.",
};

const log = (m, d) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`, d ?? "");

async function pollUntil(deadlineMs, fn, label) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < deadlineMs) {
    try { last = await fn(); if (last != null) return last; } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`timed out: ${label}`);
}

console.log("─".repeat(72));
console.log("E2E: fire live group-meeting-scheduler trigger, watch the run");
console.log("─".repeat(72));

const ctx = await createTestContext({ connectSsh: true });
const report = { firedAt: START_ISO, runId: null, status: null, routedVia: null, operatorAsked: false, events: [] };

try {
  log("firing email trigger", EMAIL_TRIGGER_ID);
  const fired = await ctx.client.request("flowdown.triggers.testFire", {
    id: EMAIL_TRIGGER_ID,
    message: INBOUND,
  });
  log("testFire returned", JSON.stringify(fired).slice(0, 300));

  log("waiting for the flow run to appear");
  const run = await pollUntil(60_000, async () => {
    const rows = await ctx.ssh.queryDb(
      `SELECT id, status, terminalReason FROM flow_runs WHERE flowName='${FLOW_NAME}' AND startedAt >= '${START_ISO}' ORDER BY startedAt DESC LIMIT 1`,
    );
    return rows[0] ?? null;
  }, "flow run to appear");
  report.runId = run.id;
  log(`✓ run ${run.id} status=${run.status}`);

  log("waiting for the run to settle (suspend on operator ask, or terminate)");
  const settled = await pollUntil(120_000, async () => {
    const rows = await ctx.ssh.queryDb(`SELECT id, status, terminalReason FROM flow_runs WHERE id='${run.id}'`);
    const r = rows[0];
    if (!r) return null;
    return ["suspended", "completed", "failed", "waiting"].includes(String(r.status)) ? r : null;
  }, "run to settle");
  report.status = settled.status;
  log(`✓ run settled: status=${settled.status} terminalReason=${settled.terminalReason ?? "(null)"}`);

  // Inspect events: did it route via the LLM + ask the operator?
  const events = await ctx.ssh.queryDb(
    `SELECT kind, substr(payload,1,160) as payload FROM flow_events WHERE runId='${run.id}' ORDER BY rowid`,
  );
  report.events = events.map((e) => e.kind);
  console.log("\n--- run events ---");
  for (const e of events) console.log(`  ${e.kind}: ${e.payload ?? ""}`);

  // Did it create a pending ask to the operator?
  const asks = await ctx.ssh.queryDb(
    `SELECT correlationId, kind, status, substr(target,1,60) as target, substr(goal,1,80) as goal FROM pending_asks WHERE ownerRunId='${run.id}'`,
  ).catch(() => []);
  report.operatorAsked = asks.length > 0;
  console.log("\n--- pending asks ---");
  for (const a of asks) console.log(`  ${a.correlationId} kind=${a.kind} status=${a.status} target=${a.target ?? ""} goal=${a.goal ?? ""}`);

  // Check the route: look for an ask_agent / routeInbound log line.
  const routeLog = events.find((e) => /route|start_campaign|ask_agent|callAgent/i.test(e.payload ?? ""));
  report.routedVia = routeLog ? routeLog.payload : null;

  console.log("\n" + "─".repeat(72));
  console.log("OUTCOME");
  console.log("─".repeat(72));
  const checks = {
    runCreated: !!report.runId,
    runStartedArtifact: report.events.includes("artifact_started") || report.events.some((k) => /artifact|runtime_log/.test(k)),
    operatorAsked: report.operatorAsked,
    suspendedOrWaiting: ["suspended", "waiting"].includes(report.status),
  };
  for (const [k, v] of Object.entries(checks)) log(`${v ? "✓" : "✗"} ${k}`);
  report.outcome = checks.runCreated && checks.operatorAsked && checks.suspendedOrWaiting ? "PASS" : "PARTIAL/FAIL";
  log(`\nOUTCOME: ${report.outcome}`);
} catch (e) {
  console.error("e2e error:", e.message);
  report.outcome = "ERROR";
} finally {
  await teardownTestContext(ctx);
}
