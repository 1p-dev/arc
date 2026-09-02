#!/usr/bin/env node
// E2E (cron + BATCH shape): ticket-digest, full live verification.
//
//   1. COMPILES — assert an accepted v6 build (produced by recompile-flow.mjs).
//   2. WORKS — start a run with a realistic batch of open tickets supplied inline
//      (the flow's dryRun path, so no live Zendesk needed); the flow classifies
//      each ticket with an LLM, tallies, composes one digest, and emails it to the
//      operator. We confirm the run completes with a digest_sent result AND that
//      the digest email actually lands in the inbox (the "inbox shows sensible
//      stuff" check).
//
// One-way flow (no human reply): the verification is the right outbound digest.
// Run after the flow has an accepted v6 build:  node evals/drivers/e2e-ticket-digest.mjs
import {
  WS, EMAIL_ACCOUNT, requireEnv, alias, log,
  openContext, closeContext, pollUntil, imapBaseline, imapScan,
} from "./concierge-helpers.mjs";
import { waitForStatus, runEvents } from "./e2e-helpers.mjs";

requireEnv();
const FLOW = "ticket-digest";
const ts = Date.now();
const OP = alias("op");
const OP_ROW = `temp-op-${ts}`;
const NOW_ISO = new Date().toISOString();
const TICKETS = [
  { id: `ZD-${ts}-1`, subject: "Charged twice for May", body: "My card was charged two times this month. Can someone look into a refund for the duplicate?", openedAt: NOW_ISO },
  { id: `ZD-${ts}-2`, subject: "Dashboard export returns a 500", body: "Clicking export on the reports page throws a server error every time since this morning.", openedAt: NOW_ISO },
  { id: `ZD-${ts}-3`, subject: "How do I invite a teammate?", body: "I would like to add a colleague to our workspace but cannot find where to do it.", openedAt: NOW_ISO },
  { id: `ZD-${ts}-4`, subject: "Production login completely down", body: "Nobody on our team can log in, we get connection refused. This is urgent and affecting production.", openedAt: NOW_ISO },
];

let pass = 0, fail = 0;
const check = (label, ok, detail) => { if (ok) { pass++; log(`PASS ${label}`); } else { fail++; log(`FAIL ${label}`, detail ?? ""); } };
const q = (sql) => ctx.ssh.queryDb(sql).catch(() => []);

const ctx = await openContext();
try {
  const builds = await q(`SELECT status, acceptedAt, substr(runtimeVersion,1,12) rv, shape FROM flow_builds WHERE flowName='${FLOW}' AND status='built' AND acceptedAt IS NOT NULL ORDER BY createdAt DESC LIMIT 1`);
  log("accepted build", JSON.stringify(builds[0] ?? null));
  check("COMPILES: accepted v6 build present", !!builds[0] && !!builds[0].rv, builds[0]);

  await ctx.ssh.queryDb(`INSERT INTO contact_channels (id,contactId,channel,account,address,urgencies,priority,verified,notifyVia,createdAt,updatedAt,listId) VALUES ('${OP_ROW}','frank','email','${EMAIL_ACCOUNT}','${OP}','[]',9,1,NULL,'${NOW_ISO}','${NOW_ISO}','list_main')`);
  log("operator routed to", OP);
  const baseline = await imapBaseline(ctx);

  // --- 2. WORKS: start a digest run over the inline ticket batch ---
  const started = await ctx.client.request("flow.runs.start", { workspaceId: WS, flowName: FLOW, input: { payload: { tickets: TICKETS } } });
  const runId = started?.run?.id;
  log("run", runId);
  const settled = await waitForStatus(ctx, runId, ["completed", "failed"], 180000);
  log("settled", `status=${settled.status} terminalReason=${settled.terminalReason ?? "-"}`);

  const evs = await runEvents(ctx, runId, 250);
  const result = evs.find((e) => e.kind === "result_saved");
  log("result", result?.p ?? "(none)");
  check("WORKS: run completed + digest sent", settled.status === "completed" && /digest_sent|"notified":true|notified.*true/i.test(result?.p ?? ""), result?.p);

  // digest email lands in the inbox
  const seen = await pollUntil(60000, async () => {
    const m = (await imapScan(ctx, baseline)).filter((x) => /digest|open support ticket/i.test(`${x.subject} ${x.snippet}`));
    return m.length ? m : null;
  }, "digest email in inbox", 5000).catch(() => []);
  console.log("\n--- digest email (inbox) ---");
  for (const m of seen.slice(0, 2)) console.log(`  [${m.subject}] ${m.snippet.slice(0, 200)}`);
  check("WORKS: digest email landed in the inbox", seen.length >= 1, seen.length);

  log(`\nOUTCOME: ${fail === 0 ? "PASS" : "FAIL"} (${pass} passed, ${fail} failed)`);
} catch (e) {
  console.error("ticket-digest e2e error:", e?.message ?? e);
  fail++;
} finally {
  try { await ctx.ssh.queryDb(`DELETE FROM contact_channels WHERE id='${OP_ROW}'`); } catch { /* best effort */ }
  await closeContext(ctx);
}
process.exit(fail === 0 ? 0 : 1);
