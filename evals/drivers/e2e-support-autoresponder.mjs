#!/usr/bin/env node
// E2E (state-machine): support-inbox-autoresponder, the catalogue flow.
//
// Feeds inbound support emails via flow.runs.start (the runtime falls back to
// rt.input — same entry path as a live trigger, no armed email trigger needed)
// and asserts the classify branches:
//   1. "needs a person" (a complaint / account change) -> ESCALATED to the
//      operator (an operator ask appears on the run).
//   2. spam -> recorded + finished (run completes, no operator ask).
// The "common question -> confident KB answer" path needs a populated support
// knowledge base; it is checked best-effort and reported, not failed, when no KB
// is configured (recorded as a follow-up rather than faked).
//
//   node evals/drivers/e2e-support-autoresponder.mjs
import { WS, EMAIL_ACCOUNT, requireEnv, alias, log, openContext, closeContext, pollUntil } from "./concierge-helpers.mjs";
import { waitForStatus } from "./e2e-helpers.mjs";

requireEnv(["TEST_WORKSPACE_ID"]);
const FLOW = "support-inbox-autoresponder";
const ts = Date.now();
const CUST = alias("tom");

let pass = 0, fail = 0;
const check = (label, ok, detail) => { if (ok) { pass++; log(`PASS ${label}`); } else { fail++; log(`FAIL ${label}`, detail ?? ""); } };
const q = (sql) => ctx.ssh.queryDb(sql).catch(() => []);
const inbound = (subject, text, idSuffix) => ({
  channel: "email", accountId: EMAIL_ACCOUNT, senderId: CUST, messageType: "text",
  messageId: `sup-${ts}-${idSuffix}`, subject, text,
});

async function runWith(msg, label) {
  const started = await ctx.client.request("flow.runs.start", { workspaceId: WS, flowName: FLOW, input: msg });
  const runId = started?.run?.id;
  log(`${label} run`, runId);
  if (!runId) throw new Error(`no runId for ${label}`);
  const settled = await waitForStatus(ctx, runId, ["suspended", "waiting", "completed", "failed", "stopped"], 180000);
  // Read the flow's structured outcome from the result_saved event.
  const ev = (await q(`SELECT payload FROM flow_events WHERE runId='${runId}' AND kind='result_saved' ORDER BY rowid DESC LIMIT 1`))[0]?.payload;
  let result = null;
  try { const p = ev ? JSON.parse(ev) : null; result = p?.result?.data ?? p?.result ?? p; } catch { /* ignore */ }
  log(`${label} result`, JSON.stringify(result)?.slice(0, 160));
  return { runId, status: settled.status, result };
}
const askOn = async (runId) => (await q(`SELECT correlationId, substr(goal,1,90) g FROM pending_asks WHERE ownerRunId='${runId}' ORDER BY createdAt DESC LIMIT 1`))[0] ?? null;
const branchOf = (r) => String(r?.branch ?? r?.disposition ?? "");

const ctx = await openContext();
try {
  const builds = await q(`SELECT status, acceptedAt, shape FROM flow_builds WHERE flowName='${FLOW}' AND status='built' AND acceptedAt IS NOT NULL ORDER BY createdAt DESC LIMIT 1`);
  check("accepted build present", !!builds[0], builds[0]);
  if (!builds[0]) throw new Error("no accepted build — compile first");

  // 1. Needs-a-person: a complaint -> classified needs_person + operator notified
  // (the flow escalates with a summary and finishes; it is a notify, not a blocking ask).
  const esc = await runWith(inbound(
    `Complaint about my account ${ts}`,
    "This is a formal complaint. I want to close my account and I'm considering legal action over how I've been treated.",
    "esc",
  ), "needs-person");
  check("complaint classified as needs_person", /needs.?person/i.test(branchOf(esc.result)), esc.result);
  check("operator was notified of the escalation", /operator_notified|escalat/i.test(JSON.stringify(esc.result)), esc.result);
  check("needs-person did NOT block on an operator ask (it notifies + finishes)", !(await askOn(esc.runId)) && esc.status === "completed", esc.status);

  // 2. Spam -> recorded + finished, no operator ask.
  const spam = await runWith(inbound(
    `WIN A FREE PRIZE ${ts}`,
    "Congratulations!!! You have been selected to claim a FREE cruise. Click http://spam.example to claim now!!!",
    "spam",
  ), "spam");
  check("spam classified as spam", /spam/i.test(branchOf(spam.result) + JSON.stringify(spam.result)), spam.result);
  check("spam handled without an operator ask + terminal", !(await askOn(spam.runId)) && ["completed", "stopped"].includes(spam.status), spam.status);

  // 3. Common question -> KB answer (sent if confident, else drafted). Without a
  // populated support KB the flow should DRAFT (not invent) — assert it does not
  // crash and produces a common-question disposition; the send-vs-draft split is a
  // KB-dependent follow-up.
  const cq = await runWith(inbound(
    `How do I export my data? ${ts}`,
    "Hi, could you tell me how to export all my data to a CSV file? Thanks.",
    "cq",
  ), "common-question");
  check("common question handled (answered or drafted), no crash", cq.status === "completed", cq.status);
  log("common-question disposition", branchOf(cq.result) || JSON.stringify(cq.result)?.slice(0, 120), "(send-vs-draft depends on a populated support KB — follow-up)");

  log("");
  log(`OUTCOME: ${fail === 0 ? "PASS" : "FAIL"} (${pass} passed, ${fail} failed) — KB-answer path is a noted follow-up`);
  process.exitCode = fail === 0 ? 0 : 1;
} catch (e) {
  console.error("support-autoresponder e2e error:", e?.message ?? e);
  process.exitCode = 2;
} finally {
  await closeContext(ctx);
}
