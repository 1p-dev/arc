#!/usr/bin/env node
// E2E: catering-quote-estimator (direct-callable building block). Asserts an
// accepted build, then calls it twice with the SAME inputs via flow.runs.start
// and checks it returns a structured quote (ref, total, currency, breakdown) and
// that the quote is DETERMINISTIC (identical inputs -> identical quote).
//
//   node evals/drivers/e2e-catering-quote.mjs
import { WS, requireEnv, log, sleep, openContext, closeContext, pollUntil } from "./concierge-helpers.mjs";
import { waitForStatus } from "./e2e-helpers.mjs";

requireEnv(["TEST_WORKSPACE_ID"]);
const FLOW = "catering-quote-estimator";
const INPUT = { headcount: 80, menuTier: "premium", distanceKm: 25, eventDate: "2026-06-06" };

let pass = 0, fail = 0;
const check = (label, ok, detail) => { if (ok) { pass++; log(`PASS ${label}`); } else { fail++; log(`FAIL ${label}`, detail ?? ""); } };
const q = (sql, ctx) => ctx.ssh.queryDb(sql).catch(() => []);

const ctx = await openContext();
try {
  const builds = await q(`SELECT status, acceptedAt, shape FROM flow_builds WHERE flowName='${FLOW}' AND status='built' AND acceptedAt IS NOT NULL ORDER BY createdAt DESC LIMIT 1`, ctx);
  check("accepted build present", !!builds[0], builds[0]);

  async function runOnce(tag) {
    // Use the flow_runs_start TOOL (not the raw RPC) — it sets invocationReason
    // "direct" and validates entry-point input, which a direct-callable flow needs
    // (the RPC defaults to "trigger", which this trigger-less flow rejects).
    const startedRaw = await ctx.client.invokeTool("flow_runs_start", { workspaceId: WS, flowName: FLOW, input: INPUT }, `catering-test`);
    const started = typeof startedRaw === "string" ? (() => { try { return JSON.parse(startedRaw); } catch { return {}; } })() : startedRaw;
    let runId = started?.run?.id;
    if (!runId) {
      // Fall back to the DB (tool result shape can vary through /tools/invoke).
      const rows = await q(`SELECT id FROM flow_runs WHERE flowName='${FLOW}' ORDER BY startedAt DESC LIMIT 1`, ctx);
      runId = rows[0]?.id;
    }
    log(`${tag} run`, `${runId} (start=${JSON.stringify(started).slice(0, 120)})`);
    if (!runId) throw new Error(`no runId (start returned ${JSON.stringify(started).slice(0, 200)})`);
    await waitForStatus(ctx, runId, ["completed", "failed", "stopped"], 120000);
    // The result is on the result_saved event (most reliable).
    const evt = await pollUntil(30000, async () => {
      const rows = await q(`SELECT payload FROM flow_events WHERE runId='${runId}' AND kind='result_saved' ORDER BY rowid DESC LIMIT 1`, ctx);
      return rows[0]?.payload ?? null;
    }, `${tag} result_saved`).catch(() => null);
    const status = (await q(`SELECT status FROM flow_runs WHERE id='${runId}'`, ctx))[0]?.status;
    return { runId, status, payload: evt ? JSON.parse(evt) : null };
  }

  const a = await runOnce("call#1");
  check("call#1 completed", a.status === "completed", a.status);
  // Dig the quote out of the result payload ({result:{...}} or {result:{data:{...}}}).
  const r1 = a.payload?.result?.data ?? a.payload?.result ?? a.payload ?? {};
  log("quote#1", JSON.stringify(r1).slice(0, 300));
  const hasFields = r1 && (r1.total != null || r1.totalCost != null) && (r1.quoteRef || r1.quoteReference || r1.ref) && (r1.currency || r1.breakdown);
  check("quote has ref + total + currency/breakdown", !!hasFields, r1);

  const b = await runOnce("call#2");
  check("call#2 completed", b.status === "completed", b.status);
  const r2 = b.payload?.result?.data ?? b.payload?.result ?? b.payload ?? {};
  const total1 = r1.total ?? r1.totalCost, total2 = r2.total ?? r2.totalCost;
  const ref1 = r1.quoteRef ?? r1.quoteReference ?? r1.ref, ref2 = r2.quoteRef ?? r2.quoteReference ?? r2.ref;
  check("deterministic: same total for same inputs", total1 != null && total1 === total2, `${total1} vs ${total2}`);
  check("deterministic: same quote ref for same inputs", !!ref1 && ref1 === ref2, `${ref1} vs ${ref2}`);

  log("");
  log(`OUTCOME: ${fail === 0 ? "PASS" : "FAIL"} (${pass} passed, ${fail} failed)`);
  process.exitCode = fail === 0 ? 0 : 1;
} catch (e) {
  console.error("catering e2e error:", e?.message ?? e);
  process.exitCode = 2;
} finally {
  await closeContext(ctx);
}
