#!/usr/bin/env node
// E2E (RACE shape): incident-triage, live verification.
//
//   1. COMPILES — assert an accepted v6 build (produced by recompile-flow.mjs).
//   2. WORKS — start a run with a realistic incident report; the flow classifies
//      it as a genuine incident and races the on-call engineer (human) against the
//      auto-triage assistant (LLM) — asked at the SAME time, first answer wins. In
//      a test the assistant answers first (the on-call human does not reply), so
//      the flow records the assistant's triage and emails the reporter an
//      acknowledgement with the severity + first action. We confirm the triage
//      outcome AND that the reporter's acknowledgement email lands in the inbox.
//
// The "human reply wins the race" path is not reproducible against an LLM that
// answers in seconds, so this verifies the assistant-wins path (the common case)
// end to end. Run after the flow has an accepted v6 build:
//   node evals/drivers/e2e-incident-triage.mjs
import {
  WS, EMAIL_ACCOUNT, requireEnv, alias, log,
  openContext, closeContext, pollUntil, imapBaseline, imapScan,
} from "./concierge-helpers.mjs";
import { flowEventsSince } from "./e2e-helpers.mjs";

requireEnv();
const FLOW = "incident-triage";
const ts = Date.now();
const OP = alias("op");
const OP_ROW = `temp-op-${ts}`;
const REPORTER = alias("lena");
const NOW_ISO = new Date().toISOString();
const SUBJECT = `Incident: checkout returning 500s (${ts})`;
const INCIDENT = {
  channel: "email", accountId: EMAIL_ACCOUNT, senderId: REPORTER, messageType: "text",
  subject: SUBJECT, messageId: `inc-${ts}`,
  text: "Checkout has been throwing HTTP 500 for every customer since about 09:00. Card payments are failing across the board. This is urgent and affecting production.",
};

let pass = 0, fail = 0;
const check = (label, ok, detail) => { if (ok) { pass++; log(`PASS ${label}`); } else { fail++; log(`FAIL ${label}`, detail ?? ""); } };
const q = (sql) => ctx.ssh.queryDb(sql).catch(() => []);

const ctx = await openContext();
try {
  const builds = await q(`SELECT status, acceptedAt, substr(runtimeVersion,1,12) rv, shape FROM flow_builds WHERE flowName='${FLOW}' AND status='built' AND acceptedAt IS NOT NULL ORDER BY createdAt DESC LIMIT 1`);
  log("accepted build", JSON.stringify(builds[0] ?? null));
  check("COMPILES: accepted v6 build present", !!builds[0] && !!builds[0].rv, builds[0]);

  // operator routing (only used if the race times out and escalates)
  await ctx.ssh.queryDb(`INSERT INTO contact_channels (id,contactId,channel,account,address,urgencies,priority,verified,notifyVia,createdAt,updatedAt,listId) VALUES ('${OP_ROW}','frank','email','${EMAIL_ACCOUNT}','${OP}','[]',9,1,NULL,'${NOW_ISO}','${NOW_ISO}','list_main')`);
  const baseline = await imapBaseline(ctx);

  // --- 2. WORKS: start the run with the incident report ---
  const started = await ctx.client.request("flow.runs.start", { workspaceId: WS, flowName: FLOW, input: INCIDENT });
  log("run", started?.run?.id);

  // The trigger run suspends on the race; a resume run records the winner. Watch
  // across all of the flow's runs since start for the triaged outcome.
  const triaged = await pollUntil(150000, async () => {
    const evs = await flowEventsSince(ctx, FLOW, NOW_ISO, 200);
    const t = evs.find((e) => e.kind === "result_saved" && /"kind":"triaged"|triaged/.test(e.p ?? ""));
    return t ?? null;
  }, "triage outcome", 5000).catch(() => null);
  log("triaged result", triaged?.p ?? "(none)");
  check("WORKS: race resolved + triage recorded", !!triaged, triaged);

  // reporter acknowledgement email lands in the inbox
  const ack = await pollUntil(60000, async () => {
    const m = (await imapScan(ctx, baseline)).filter((x) => /triaged|first action|sev\d|severity/i.test(`${x.subject} ${x.snippet}`) && /checkout|incident|500/i.test(`${x.subject} ${x.snippet}`));
    return m.length ? m : null;
  }, "reporter acknowledgement email", 5000).catch(() => []);
  console.log("\n--- reporter acknowledgement (inbox) ---");
  for (const m of ack.slice(0, 2)) console.log(`  [${m.subject}] ${m.snippet.slice(0, 160)}`);
  check("WORKS: reporter acknowledgement landed in the inbox", ack.length >= 1, ack.length);

  log(`\nOUTCOME: ${fail === 0 ? "PASS" : "FAIL"} (${pass} passed, ${fail} failed)`);
} catch (e) {
  console.error("incident-triage e2e error:", e?.message ?? e);
  fail++;
} finally {
  try { await ctx.ssh.queryDb(`DELETE FROM contact_channels WHERE id='${OP_ROW}'`); } catch { /* best effort */ }
  await closeContext(ctx);
}
process.exit(fail === 0 ? 0 : 1);
