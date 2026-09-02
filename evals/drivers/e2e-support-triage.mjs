#!/usr/bin/env node
// E2E (LLM-STEPPED shape): support-triage walked through the flow_step pull loop.
//
//   1. COMPILES — the llm-stepped shape reads the FLOW.md directly (no compile),
//      so "compiles" = flow_step resolves the source and hands back a scoped first
//      step. We ship the fixture and assert start works.
//   2. WORKS — drive the steps as the LLM step-executor with realistic results:
//      read -> classify (branch) -> handle (branch) -> record -> complete. We
//      assert the StepBriefing SCOPES each step (keeps the LLM off later steps),
//      both IF/ELSE branches resolve, and the run completes. A second run takes
//      the escalate branch and confirms it lands on the operator-gate step.
//
// Run after shipping the fixture:  node evals/drivers/e2e-support-triage.mjs
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { openContext, closeContext, banner, log } from "./e2e-helpers.mjs";

const FLOW = "support-triage";
const FIXTURE = nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), "fixtures", `${FLOW}.FLOW.md`);

async function shipFixture(ctx) {
  const dir = "~/.openclaw/workspaces/main/flows/" + FLOW;
  const b64 = Buffer.from(nodeFs.readFileSync(FIXTURE, "utf-8"), "utf-8").toString("base64");
  await ctx.ssh.exec(`mkdir -p ${dir} && printf %s '${b64}' | base64 -d > ${dir}/FLOW.md`);
  log("shipped fixture", `${dir}/FLOW.md`);
}

function unwrap(result) {
  const text = result?.content?.[0]?.text;
  if (typeof text === "string") { try { return JSON.parse(text); } catch { return { _raw: text }; } }
  return result;
}

let passed = 0, failed = 0;
const check = (label, cond, detail) => { if (cond) { passed++; log(`PASS ${label}`); } else { failed++; log(`FAIL ${label}`, detail ?? ""); } };
const step = async (ctx, params) => unwrap(await ctx.client.invokeTool("flow_step", params));
// branch step exposes a { branches } map; pick the id whose label/body matches a regex
const pickBranch = (s, re) => s.branches && Object.keys(s.branches).find((k) => re.test(k) || re.test(String(s.branches[k])));

async function main() {
  banner("E2E: support-triage (llm-stepped) flow_step walk — scope + branches + escalation gate");
  const ctx = await openContext();
  try {
    await shipFixture(ctx);

    // --- routine path: a polite how-to ticket -> drafted reply ---
    const s1 = await step(ctx, { action: "start", flowName: FLOW, workspaceId: "main" });
    const runId = s1.runId;
    log("start", { runId, step: s1.step });
    check("COMPILES: start resolved the source + first step", typeof runId === "string" && /read the ticket/i.test(s1.step ?? ""), s1);
    check("first step carries a scope", typeof s1.scope === "string" && s1.scope.length > 0, s1.scope);
    check("scope keeps us off later steps (classify)", typeof s1.scope === "string" && /do NOT|only/i.test(s1.scope) && /classif/i.test(s1.scope), s1.scope);

    const s2 = await step(ctx, { action: "complete", runId, result: "Customer asks how to export their data to CSV; polite tone." });
    log("after read", { step: s2.step, hasBranches: !!s2.branches });
    check("advanced to 'Classify the ticket'", /classify/i.test(s2.step ?? ""), s2.step);
    check("classify is a branch step", s2.branches && typeof s2.branches === "object", s2.branches);

    const routineId = pickBranch(s2, /else|routine/i);
    check("found the routine (ELSE) branch", typeof routineId === "string", s2.branches);
    const s3 = await step(ctx, { action: "branch", runId, branchId: routineId ?? "else", result: "routine; category how-to" });
    log("after classify(routine)", { step: s3.step });
    check("advanced to 'Handle the ticket'", /handle/i.test(s3.step ?? ""), s3.step);

    const draftId = pickBranch(s3, /else|draft|routine/i);
    const s4 = await step(ctx, { action: "branch", runId, branchId: draftId ?? "else", result: "Drafted: 'Go to Settings > Export and choose CSV...'" });
    log("after handle(draft)", { step: s4.step });
    check("advanced to 'Record the outcome'", /record/i.test(s4.step ?? ""), s4.step);

    const s5 = await step(ctx, { action: "complete", runId, result: "routine how-to; reply drafted, not sent" });
    log("final", { status: s5.status });
    check("WORKS: routine ticket walked to completion", s5.status === "completed", s5);

    // --- escalate path: confirm a refund lands on the operator-gate step ---
    const e1 = await step(ctx, { action: "start", flowName: FLOW, workspaceId: "main" });
    await step(ctx, { action: "complete", runId: e1.runId, result: "Customer demands a refund and is angry." });
    const e2 = await step(ctx, { action: "start", flowName: FLOW, workspaceId: "main" });
    // re-walk cleanly: read -> classify -> escalate branch
    const er = await step(ctx, { action: "complete", runId: e2.runId, result: "Customer demands a full refund, threatening a chargeback; angry." });
    const escId = pickBranch(er, /if|escalat|refund/i);
    const e3 = await step(ctx, { action: "branch", runId: e2.runId, branchId: escId ?? "if", result: "escalate; refund + angry" });
    log("escalate branch", { step: e3.step });
    check("WORKS: escalate branch reaches the operator-gate step", /handle/i.test(e3.step ?? "") , e3);
    // the gate = the handle step exposes a distinct "IF escalate" branch (its body
    // is the ask-operator-and-wait instruction the LLM executes on that branch)
    const gateBranch = e3.branches && Object.values(e3.branches).find((b) => /escalat/i.test(String(b)));
    check("escalate path exposes the operator-gate (IF escalate) branch", !!gateBranch, e3.branches);

    banner(`OUTCOME: ${failed === 0 ? "PASS" : "FAIL"} (${passed} passed, ${failed} failed)`);
  } finally {
    try { await ctx.ssh.exec(`rm -rf ~/.openclaw/workspaces/main/flows/${FLOW}`); } catch { /* best effort */ }
    await closeContext(ctx);
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error("support-triage e2e threw:", e?.message ?? e); process.exit(1); });
