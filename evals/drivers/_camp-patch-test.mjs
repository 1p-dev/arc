// Wave C: exercise flow_patch on a built flow — a valid config key re-accepts in
// seconds + records to REVIEW.md; an out-of-schema key is rejected (needs recompile).
//   node evals/drivers/_camp-patch-test.mjs <flowName> <validKey> <validValueJSON>
import { openContext, closeContext, log } from "./concierge-helpers.mjs";

const [flow, key, valueJson] = process.argv.slice(2);
if (!flow || !key) { console.error("usage: node evals/drivers/_camp-patch-test.mjs <flow> <validKey> <valueJSON>"); process.exit(2); }
const value = valueJson ? JSON.parse(valueJson) : 259200000;
const FLOWS_ROOT = process.env.EVAL_FLOWS_ROOT ?? "~/.1p/workspaces/main/flows";
const DIR = `${FLOWS_ROOT}/${flow}`;

async function patch(ctx, set, note) {
  try {
    const r = await ctx.client.invokeTool("flow_patch", { workspaceId: "main", flowName: flow, set, note }, "camp-patch");
    const p = r?.result ?? r;
    return typeof p === "string" ? p : JSON.stringify(p);
  } catch (e) { return `THREW: ${e?.message ?? e}`; }
}

const ctx = await openContext();
try {
  log(`valid patch: ${key}=${JSON.stringify(value)}`);
  const ok = await patch(ctx, { [key]: value }, `campaign test: set ${key}`);
  log("  ->", ok.slice(0, 180));
  const okReaccepted = /patched/i.test(ok) && /pass|accept/i.test(ok);

  log("invalid patch: bogusKeyNotInSchema=1");
  const bad = await patch(ctx, { bogusKeyNotInSchema_camp: 1 }, "campaign test: bogus key");
  log("  ->", bad.slice(0, 180));
  const rejected = /not in|schema|recompile|reject|code change|fail/i.test(bad) && !/patched.*bogusKeyNotInSchema/i.test(bad);

  const review = (await ctx.ssh.exec(`grep -c "${key}" ${DIR}/REVIEW.md 2>/dev/null || echo 0`)).trim();
  const scen = await ctx.ssh.exec(`cd ${DIR} && timeout 120 node scenarios.test.mjs 2>&1 | tail -1`);

  log("");
  log("==================== FLOW_PATCH (Wave C) ====================");
  log(`valid key re-accepts in seconds:        ${okReaccepted ? "PASS" : "FAIL"}`);
  log(`out-of-schema key rejected (recompile): ${rejected ? "PASS" : "FAIL"}`);
  log(`correction recorded in REVIEW.md:       ${Number(review) > 0 ? "PASS" : "FAIL"}`);
  log(`scenarios still pass after patch:       ${/passed/.test(scen) ? scen.trim() : "FAIL: " + scen.trim()}`);
  log("============================================================");
  process.exitCode = 0;
} catch (e) {
  console.error("patch-test error:", e?.message ?? e);
  process.exitCode = 1;
} finally { await closeContext(ctx); }
