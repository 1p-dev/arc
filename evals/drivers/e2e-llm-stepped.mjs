// E2E: drive an llm-stepped flow through the flow_step pull loop and assert the
// harness keeps the LLM on rails — the StepBriefing scopes each step, branch
// resolution works, and the run completes. The flow_step tool reads the FLOW.md
// directly (no compile), so the fixture just needs to exist in the workspace
// flows dir: platform-tests/fixtures/v6-stepped-smoke.FLOW.md, shipped to
// ~/.openclaw/workspaces/main/flows/v6-stepped-smoke/FLOW.md.
//
// We act as the LLM step-executor: call flow_step start/complete/branch and
// check the briefing the harness hands back each turn.

import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { openContext, closeContext, banner, log } from "./e2e-helpers.mjs";

const FLOW = "v6-stepped-smoke";
const FIXTURE = nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), "fixtures", `${FLOW}.FLOW.md`);

// Ship the fixture FLOW.md into the main workspace so flow_step can resolve it
// (it reads the FLOW.md directly — no compile). Idempotent.
async function shipFixture(ctx) {
  const content = nodeFs.readFileSync(FIXTURE, "utf-8");
  const dir = "~/.openclaw/workspaces/main/flows/" + FLOW;
  const b64 = Buffer.from(content, "utf-8").toString("base64");
  await ctx.ssh.exec(`mkdir -p ${dir} && printf %s '${b64}' | base64 -d > ${dir}/FLOW.md`);
  log("shipped fixture", `${dir}/FLOW.md`);
}

// flow_step returns the MCP {content:[{type:"text",text:JSON}]} shape; unwrap it.
function unwrap(result) {
  const text = result?.content?.[0]?.text;
  if (typeof text === "string") {
    try { return JSON.parse(text); } catch { return { _raw: text }; }
  }
  return result;
}

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) { passed++; log(`PASS ${label}`); }
  else { failed++; log(`FAIL ${label}`, detail ?? ""); }
}

async function step(ctx, params) {
  return unwrap(await ctx.client.invokeTool("flow_step", params));
}

async function main() {
  banner("E2E: llm-stepped flow_step walk (scope + branch + completion)");
  const ctx = await openContext();
  try {
    await shipFixture(ctx);
    // 1. start → first step briefing (workspaceId targets the flow's workspace;
    //    the test client has no agent-workspace context of its own)
    const s1 = await step(ctx, { action: "start", flowName: FLOW, workspaceId: "main" });
    const runId = s1.runId;
    log("started", { runId, step: s1.step });
    check("start returned a runId", typeof runId === "string" && runId.length > 0, s1);
    check("first step is 'Read the request'", s1.step === "Read the request", s1.step);
    check("briefing carries a scope", typeof s1.scope === "string" && s1.scope.length > 0, s1.scope);
    check(
      "scope keeps us off the next step",
      typeof s1.scope === "string" && /do NOT/i.test(s1.scope) && /Classify/i.test(s1.scope),
      s1.scope,
    );

    // 2. complete step 1 → Classify (the branch step)
    const s2 = await step(ctx, { action: "complete", runId, result: "user asked for help, mentions urgent" });
    log("advanced", { step: s2.step });
    check("second step is 'Classify priority'", s2.step === "Classify priority", s2.step);
    check("branch step exposes a branch map", s2.branches && typeof s2.branches === "object", s2.branches);

    // 3. take the ELSE branch → Summarise (proves branch resolution + scoping;
    //    the branch bodies carry no terminator, so this advances cleanly)
    const elseId = s2.branches && Object.keys(s2.branches).find((k) => /else/i.test(k) || /else/i.test(String(s2.branches[k])));
    check("found an ELSE branch id", typeof elseId === "string", s2.branches);
    const s3 = await step(ctx, { action: "branch", runId, branchId: elseId ?? "else", result: "normal priority" });
    log("branched", { step: s3.step });
    check("third step is 'Summarise'", s3.step === "Summarise", s3.step);

    // 4. complete the last step → run completes
    const s4 = await step(ctx, { action: "complete", runId, result: "help request, normal priority" });
    log("final", { status: s4.status });
    check("run reached completed", s4.status === "completed", s4);

    banner(`OUTCOME: ${failed === 0 ? "PASS" : "FAIL"} (${passed} checks passed, ${failed} failed)`);
  } finally {
    await closeContext(ctx);
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("llm-stepped E2E threw:", err);
  process.exit(1);
});
