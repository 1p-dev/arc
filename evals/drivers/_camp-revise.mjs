// Wave C: drive a CODE-LEVEL revise (not a config patch) via the agent on a built
// flow, then confirm a new accepted build + the change landed in code + scenarios.
//   node evals/drivers/_camp-revise.mjs
import { openContext, closeContext, log, sleep } from "./concierge-helpers.mjs";

const FLOW = "subscription-nudge";
const FLOWS_ROOT = process.env.EVAL_FLOWS_ROOT ?? "~/.1p/workspaces/main/flows";
const DIR = `${FLOWS_ROOT}/${FLOW}`;
const RAW = `camp-revise-${Date.now()}`;
const START_ISO = new Date().toISOString();

const ctx = await openContext();
try {
  const before = await ctx.ssh.queryDb(`SELECT substr(id,1,16) id FROM flow_builds WHERE flowName='${FLOW}' AND status='built' ORDER BY createdAt DESC LIMIT 1`);
  log("build before revise:", JSON.stringify(before[0] ?? {}));

  const msg =
    `Please update the "${FLOW}" flow with a small change: in the high-value heads-up you send the operator, ` +
    `include each customer's renewal AMOUNT and renewal DATE next to their name, not just the name. Keep ` +
    `everything else exactly the same. This is a wording/structure change in the flow's logic, not a new step. ` +
    `Apply it the cheap way (revise the built flow, don't recompile from scratch) and tell me once the build is ` +
    `re-accepted.`;
  const sent = await ctx.client.sendMessage(RAW, msg, "main");
  log("asked main to revise", sent?.runId ?? "(no runId)");

  // Poll for a NEW accepted build (createdAt after START_ISO).
  const WAIT = 12 * 60_000;
  const started = Date.now();
  let newBuild = null;
  while (Date.now() - started < WAIT) {
    const rows = await ctx.ssh.queryDb(`SELECT substr(id,1,16) id,status,acceptedAt FROM flow_builds WHERE flowName='${FLOW}' AND createdAt >= '${START_ISO}' AND status='built' AND acceptedAt IS NOT NULL ORDER BY createdAt DESC LIMIT 1`);
    if (rows[0]) { newBuild = rows[0]; break; }
    log(`[t+${Math.round((Date.now() - started) / 60000)}m] waiting for re-accepted build…`);
    await sleep(20000);
  }

  // Did the change land in code (business-logic) + a scenario?
  const codeHit = (await ctx.ssh.exec(`grep -ci "amount\\|renewal date\\|renewalDate\\|renewalAmount" ${DIR}/business-logic.mjs 2>/dev/null || echo 0`)).trim();
  const reviewHit = (await ctx.ssh.exec(`grep -ci "amount\\|date" ${DIR}/REVIEW.md 2>/dev/null || echo 0`)).trim();
  const scen = await ctx.ssh.exec(`cd ${DIR} && timeout 120 node scenarios.test.mjs 2>&1 | tail -1`);

  log("");
  log("==================== CODE-LEVEL REVISE (Wave C) ====================");
  log(`re-accepted build (new row):       ${newBuild ? "PASS (" + newBuild.id + ")" : "FAIL / still building"}`);
  log(`change present in business-logic:  ${Number(codeHit) > 0 ? "PASS" : "(not detected by grep)"}`);
  log(`correction recorded in REVIEW.md:  ${Number(reviewHit) > 0 ? "PASS" : "(not detected)"}`);
  log(`scenarios pass after revise:       ${/passed/.test(scen) ? scen.trim() : "FAIL: " + scen.trim()}`);
  log("===================================================================");
  process.exitCode = 0;
} catch (e) {
  console.error("revise e2e error:", e?.message ?? e);
  process.exitCode = 1;
} finally { await closeContext(ctx); }
