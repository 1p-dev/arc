#!/usr/bin/env node
// E2E (state-machine APPROVAL shape): expense-approval, full live loop.
//
//   1. COMPILES — proven by scripts/probes/recompile-flow.mjs (a fresh v6 build). Here we
//      just assert the flow has an accepted build before driving it.
//   2. WORKS — testFire a realistic employee submission; the flow categorises the
//      line items with an LLM and asks the finance operator to approve. We route
//      the operator to the frank+op@ tester alias, watch the approval-request
//      email land, reply AS the operator in natural prose ("approved, go ahead"),
//      and confirm the flow resumes, finalises, and emails the employee the
//      outcome.
//   3. HUMAN-LIKE — the approval is a sentence a person would write, not an
//      instruction to the flow.
//
// The operator ask normally resolves to frank@ (the flow's own inbox), so we add
// a temporary high-priority operator email row at frank+op@ (a tester alias we
// can send from and read) and remove it on teardown. Run after the flow has an
// accepted v6 build:  node evals/drivers/e2e-expense-approval.mjs
import {
  WS, EMAIL_ACCOUNT, EMAIL_ADDRESS, requireEnv, alias, log, sleep,
  openContext, closeContext, pollUntil, brevoSend, imapBaseline, imapScan,
} from "./concierge-helpers.mjs";
import { waitForStatus, runEvents } from "./e2e-helpers.mjs";

requireEnv();
const FLOW = "expense-approval";
const ts = Date.now();
const OP = alias("op");       // finance operator (approver) — Test Operator
const EMP = alias(process.env.EXP_EMP || "tom"); // employee submitting the claim (override via EXP_EMP to avoid the dedup window)
const OP_ROW = `temp-op-${ts}`;
const NOW_ISO = new Date().toISOString();
// Fully unique claim per run (distinct city, item and amount) so the flow's
// "remember recent decisions" memory never dedupes a re-run as a duplicate claim.
const CITIES = ["Edinburgh", "Bristol", "Leeds", "Cardiff", "Glasgow", "Norwich", "Plymouth", "Dundee"];
const CITY = CITIES[ts % CITIES.length];
const UNIQ = 100 + (ts % 800); // distinct GBP figure each run, above the routine limit
const SUBMISSION = {
  channel: "email", accountId: EMAIL_ACCOUNT, senderId: EMP, messageType: "text",
  messageId: `exp-msg-${ts}`,
  subject: `Expense claim ${ts} - ${CITY} conference`,
  text: [
    `Hi, submitting my expenses from the ${CITY} industry conference (ref ${ts}).`,
    "",
    `- Conference delegate pass, ${CITY}: GBP ${UNIQ}.00`,
    `- Airport transfer in ${CITY}: GBP ${20 + (ts % 30)}.50`,
    "",
    `Total is GBP ${UNIQ + 20 + (ts % 30)}.50 (ref ${ts}). Receipts attached. Could you approve when you get a chance? Thanks`,
  ].join("\n"),
};
// Human-like operator approval — a sentence, not an instruction to the flow.
const APPROVAL = "Looks fine to me, all reasonable for the trip. Approved, go ahead and reimburse him. Thanks";

let pass = 0, fail = 0;
const check = (label, ok, detail) => { if (ok) { pass++; log(`PASS ${label}`); } else { fail++; log(`FAIL ${label}`, detail ?? ""); } };
const q = (sql) => ctx.ssh.queryDb(sql).catch(() => []);

const ctx = await openContext();
try {
  // --- 1. COMPILES: assert an accepted build exists ---
  const builds = await q(`SELECT status, acceptedAt, substr(runtimeVersion,1,12) rv, shape FROM flow_builds WHERE flowName='${FLOW}' AND status='built' AND acceptedAt IS NOT NULL ORDER BY createdAt DESC LIMIT 1`);
  const accepted = builds[0];
  log("accepted build", JSON.stringify(accepted ?? null));
  check("COMPILES: accepted v6 build present", !!accepted && !!accepted.rv, accepted);

  // --- route the operator ask to a tester alias we can answer from ---
  await ctx.ssh.queryDb(`INSERT INTO contact_channels (id,contactId,channel,account,address,urgencies,priority,verified,notifyVia,createdAt,updatedAt,listId) VALUES ('${OP_ROW}','frank','email','${EMAIL_ACCOUNT}','${OP}','[]',9,1,NULL,'${NOW_ISO}','${NOW_ISO}','list_main')`);
  log("operator routed to", OP);

  const baseline = await imapBaseline(ctx);

  // --- 2. WORKS: start the run with a realistic employee submission ---
  // We feed the inbound directly via flow.runs.start (the runtime's normaliseInbound
  // falls back to rt.input), which exercises the same entry path as a live trigger
  // without depending on the email trigger being registered/active.
  log("starting run with submission from", EMP);
  const started = await ctx.client.request("flow.runs.start", { workspaceId: WS, flowName: FLOW, input: SUBMISSION });
  const run = { id: started?.run?.id, status: started?.run?.status };
  log("run", `${run.id} status=${run.status}`);
  const settled = await waitForStatus(ctx, run.id, ["suspended", "waiting", "completed", "failed"], 180000);
  log("settled", `status=${settled.status} terminalReason=${settled.terminalReason ?? "-"}`);

  // The flow should have categorised + asked the operator. Poll for ANY ask on
  // the run so we can see WHERE it routed (the operator walks frank's channel
  // rows by priority; we expect our frank+op@ alias to win at priority 9).
  const ask = await pollUntil(60000, async () => {
    const rows = await q(`SELECT correlationId, status, json_extract(target,'$.resolved.address') addr, json_extract(target,'$.pattern') pat, json_extract(metadata,'$.subject') subj, substr(goal,1,80) g FROM pending_asks WHERE ownerRunId='${run.id}' ORDER BY createdAt DESC LIMIT 1`);
    return rows[0] ?? null;
  }, "operator approval ask").catch(() => null);
  log("operator ask", JSON.stringify(ask ?? null));
  check("WORKS: flow categorised + asked the operator to approve", !!ask, ask);
  if (ask && ask.addr !== OP) {
    log(`NOTE: operator ask resolved to ${ask.addr} (pattern=${ask.pat}), not the ${OP} alias — ` +
        `a higher-priority active session won the walk. The email reply below will not correlate; ` +
        `lower frank's other operator rows or bind a session to ${OP} to force the alias.`);
  }

  // Show the approval-request email landing (best-effort, non-fatal).
  try {
    const seen = (await imapScan(ctx, baseline)).filter((m) => /expense|approv|claim/i.test(`${m.subject} ${m.snippet}`));
    console.log("\n--- approval-request email (best-effort) ---");
    for (const m of seen.slice(0, 3)) console.log(`  [${m.subject}] ${m.snippet.slice(0, 120)}`);
  } catch (e) { log("approval-email scan skipped:", e?.message ?? e); }

  // --- reply AS the operator, in natural prose, with the coded subject ---
  const coded = ask?.subj || "Re: expense claim";
  const replySubject = /^re:/i.test(coded) ? coded : `Re: ${coded}`;
  log("reply subject", replySubject);
  log("operator reply:", await brevoSend({ name: "Test Operator", from: OP, to: EMAIL_ADDRESS, subject: replySubject, text: APPROVAL }));

  // --- flow must resume, RECORD AN APPROVAL, and email the employee ---
  // The reply correlates to the ask, so the resume path runs. A genuine PASS is
  // an "approved" outcome recorded + the employee told. We must NOT accept the
  // ask merely flipping to completed: if the resume can't read the prose reply it
  // records "unclear" and asks for clarification (a second ask opens) — that is a
  // FAIL of the human-like-reply requirement.
  // The approval is recorded in a child RESUME run, so look across all of the
  // flow's runs since start, not just the trigger run.
  const outcome = await pollUntil(180000, async () => {
    const approved = (await q(`SELECT substr(e.payload,1,200) p FROM flow_events e JOIN flow_runs r ON e.runId=r.id WHERE r.flowName='${FLOW}' AND r.startedAt>='${NOW_ISO}' AND e.kind='result_saved' AND e.payload LIKE '%"outcome":"approved"%' ORDER BY e.rowid DESC LIMIT 1`))[0];
    if (approved) return { kind: "approved", p: approved.p };
    const clar = Number((await q(`SELECT count(*) n FROM pending_asks pa JOIN flow_runs r ON pa.ownerRunId=r.id WHERE r.flowName='${FLOW}' AND r.startedAt>='${NOW_ISO}' AND pa.goal LIKE '%clarif%'`))?.[0]?.n ?? 0);
    if (clar > 0) return { kind: "clarification" };
    return null;
  }, "approval recorded or clarification", 5000).catch(() => null);
  log("outcome", JSON.stringify(outcome ?? null));
  check("WORKS: flow understood the prose approval + recorded 'approved'", outcome?.kind === "approved", outcome);

  // outcome email to the employee, stating approval (the inbox signal)
  const out = (await imapScan(ctx, baseline)).filter((m) => /approved/i.test(`${m.subject} ${m.snippet}`) && /expense claim|reimburse|train ticket/i.test(`${m.subject} ${m.snippet}`));
  console.log("\n--- employee approval email (inbox) ---");
  for (const m of out.slice(0, 2)) console.log(`  [${m.subject}] ${m.snippet.slice(0, 140)}`);
  check("WORKS: employee told the claim was approved", out.length >= 1, out.length);

  // outcome email to the employee (best-effort)
  try {
    const out = (await imapScan(ctx, baseline)).filter((m) => /approv/i.test(`${m.subject} ${m.snippet}`) && /tom|reimburse|expense|claim/i.test(`${m.subject} ${m.snippet}`));
    console.log("\n--- outcome email to employee (best-effort) ---");
    for (const m of out.slice(-3)) console.log(`  [${m.subject}] ${m.snippet.slice(0, 140)}`);
    log(`outcome email seen (best-effort): ${out.length}`);
  } catch (e) { log("outcome scan skipped:", e?.message ?? e); }

  log(`\nOUTCOME: ${fail === 0 ? "PASS" : "FAIL"} (${pass} passed, ${fail} failed)`);
} catch (e) {
  console.error("expense-approval e2e error:", e?.message ?? e);
  fail++;
} finally {
  try { await ctx.ssh.queryDb(`DELETE FROM contact_channels WHERE id='${OP_ROW}'`); } catch { /* best effort */ }
  await closeContext(ctx);
}
process.exit(fail === 0 ? 0 : 1);
