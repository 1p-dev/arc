#!/usr/bin/env node
// E2E (webhook shape): order-webhook, full live verification.
//
//   1. COMPILES — assert an accepted v6 build (produced by recompile-flow.mjs).
//   2. WORKS — POST a large-refund order event at the flow's webhook trigger; the
//      LLM should judge it needs attention and the operator gets a notification.
//      We route the operator to the frank+op@ tester alias and confirm the
//      summary email actually lands in the inbox (the "inbox shows sensible
//      stuff" check), not just that the run completed.
//   3. IDEMPOTENT — redeliver the same event_id; the operator must not be
//      notified twice.
//
// This flow is one-way (no human reply): the verification is the right outbound.
// Run after the flow has an accepted v6 build:  node evals/drivers/e2e-order-webhook.mjs
import {
  WS, EMAIL_ACCOUNT, EMAIL_ADDRESS, requireEnv, alias, log, sleep,
  openContext, closeContext, pollUntil, imapBaseline, imapScan,
} from "./concierge-helpers.mjs";
import { waitForStatus, runEvents } from "./e2e-helpers.mjs";

requireEnv();
const FLOW = "order-webhook";
const ts = Date.now();
const OP = alias("op");
const OP_ROW = `temp-op-${ts}`;
const NOW_ISO = new Date().toISOString();
const EVENT_ID = `evt_e2e_${ts}`;
const REF = `ORD-E2E-${ts}`;
// Shape matches the flow's configured paths (eventId/id, reference, customer.*,
// total, status) — a realistic shop order-event envelope.
const CUSTOMER = alias("tom");
const ORDER = { eventId: EVENT_ID, id: EVENT_ID, reference: REF, orderRef: REF, customer: { name: "Test Tom", email: CUSTOMER }, email: CUSTOMER, total: 1499.0, status: "refunded" };
const msgFor = (o) => ({ webhook: { name: "order-events", headers: { "content-type": "application/json" }, bodyParsed: o, bodyRaw: JSON.stringify(o), sourceIp: "203.0.113.9", receivedAt: new Date().toISOString() } });

let pass = 0, fail = 0;
const check = (label, ok, detail) => { if (ok) { pass++; log(`PASS ${label}`); } else { fail++; log(`FAIL ${label}`, detail ?? ""); } };
const q = (sql) => ctx.ssh.queryDb(sql).catch(() => []);

const ctx = await openContext();
try {
  const builds = await q(`SELECT status, acceptedAt, substr(runtimeVersion,1,12) rv FROM flow_builds WHERE flowName='${FLOW}' AND status='built' AND acceptedAt IS NOT NULL ORDER BY createdAt DESC LIMIT 1`);
  check("COMPILES: accepted v6 build present", !!builds[0] && !!builds[0].rv, builds[0]);

  await ctx.ssh.queryDb(`INSERT INTO contact_channels (id,contactId,channel,account,address,urgencies,priority,verified,notifyVia,createdAt,updatedAt,listId) VALUES ('${OP_ROW}','frank','email','${EMAIL_ACCOUNT}','${OP}','[]',9,1,NULL,'${NOW_ISO}','${NOW_ISO}','list_main')`);
  log("operator routed to", OP);
  const baseline = await imapBaseline(ctx);

  // --- 2. WORKS: post the large-refund order event ---
  // Fed via flow.runs.start (extractWebhookEnvelope reads rt.input), exercising
  // the same entry as a live webhook POST without needing the trigger registered.
  log("posting order event", REF);
  const started = await ctx.client.request("flow.runs.start", { workspaceId: WS, flowName: FLOW, input: msgFor(ORDER) });
  const run = { id: started?.run?.id };
  const settled = await waitForStatus(ctx, run.id, ["completed", "failed"], 150000);
  log("run", `${run.id} -> ${settled.status}`);
  const evs = await runEvents(ctx, run.id, 200);
  const result = evs.find((e) => e.kind === "result_saved");
  check("WORKS: run completed + flagged for attention", settled.status === "completed" && /notif|attention|flag/i.test(result?.p ?? ""), result?.p);

  // operator notify lands in the inbox
  const notify = await pollUntil(60000, async () => {
    const m = (await imapScan(ctx, baseline)).filter((x) => new RegExp(REF, "i").test(`${x.subject} ${x.snippet}`));
    return m.length ? m : null;
  }, "operator notify email", 5000).catch(() => []);
  console.log("\n--- operator notification (inbox) ---");
  for (const m of notify.slice(0, 3)) console.log(`  [${m.subject}] ${m.snippet.slice(0, 140)}`);
  check("WORKS: operator notification landed in the inbox", notify.length >= 1, notify.length);

  // --- 3. IDEMPOTENT: redeliver the same event_id ---
  const before = notify.length;
  const dup = await ctx.client.request("flow.runs.start", { workspaceId: WS, flowName: FLOW, input: msgFor(ORDER) });
  await waitForStatus(ctx, dup?.run?.id, ["completed", "failed"], 60000).catch(() => null);
  const dupResult = (await runEvents(ctx, dup?.run?.id, 120)).find((e) => e.kind === "result_saved");
  log("duplicate run result", dupResult?.p ?? "(none)");
  await sleep(8000);
  const after = (await imapScan(ctx, baseline)).filter((x) => new RegExp(REF, "i").test(`${x.subject} ${x.snippet}`));
  log("notifications after redelivery", `${after.length} (was ${before})`);
  const dedup = /"outcome":"duplicate"|duplicate.*true|duplicate_order_event/i.test(dupResult?.p ?? "");
  check("IDEMPOTENT: duplicate event flagged + did not re-notify", dedup && after.length <= before, `dedup=${dedup} after=${after.length} before=${before}`);

  log(`\nOUTCOME: ${fail === 0 ? "PASS" : "FAIL"} (${pass} passed, ${fail} failed)`);
} catch (e) {
  console.error("order-webhook e2e error:", e?.message ?? e);
  fail++;
} finally {
  try { await ctx.ssh.queryDb(`DELETE FROM contact_channels WHERE id='${OP_ROW}'`); } catch { /* best effort */ }
  await closeContext(ctx);
}
process.exit(fail === 0 ? 0 : 1);
