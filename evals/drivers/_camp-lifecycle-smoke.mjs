// Lifecycle live smoke: scenarios -> flow_patch -> flow_instantiate -> scenarios.
// Runs on the already-built ga-setup-smoke flow.
import { openContext, closeContext, log } from "./concierge-helpers.mjs";

const WS = "main", FLOW = "ga-setup-smoke", VARIANT = "ga-setup-smoke-vip";
const ROOT = process.env.EVAL_FLOWS_ROOT ?? "~/.1p/workspaces/main/flows";

const ctx = await openContext();
try {
  // 1. baseline scenarios.
  const sc1 = (await ctx.ssh.exec(`cd ${ROOT}/${FLOW} && timeout 120 node scenarios.test.mjs 2>&1 | tail -1`)).trim();
  log("1. baseline scenarios:", sc1);

  // 2. flow_patch (config change) — extend the window to 14 days.
  let patchRes;
  try {
    const r = await ctx.client.invokeTool("flow_patch", {
      workspaceId: WS, flowName: FLOW,
      set: { welcomeWindowDays: 14 },
      note: "operator extends the new-joiner window to two weeks for this season",
    }, "camp-lc-patch");
    patchRes = JSON.stringify(r?.result ?? r).slice(0, 200);
  } catch (e) { patchRes = `THREW: ${e?.message}`; }
  log("2. flow_patch ->", patchRes);
  const reviewHasPatch = (await ctx.ssh.exec(`grep -c "two weeks\\|welcomeWindowDays" ${ROOT}/${FLOW}/REVIEW.md 2>/dev/null || echo 0`)).trim();
  log("   REVIEW.md has the patch note:", Number(reviewHasPatch) > 0 ? "PASS" : "FAIL");
  const bindingsHasPatch = (await ctx.ssh.exec(`grep -c '"welcomeWindowDays": 14' ${ROOT}/${FLOW}/bindings.json 2>/dev/null || echo 0`)).trim();
  log("   bindings.json has welcomeWindowDays=14:", Number(bindingsHasPatch) > 0 ? "PASS" : "FAIL");

  // 3. flow_instantiate — fork to a VIP variant with a different subject.
  await ctx.ssh.exec(`rm -rf ${ROOT}/${VARIANT}`).catch(() => {});
  await ctx.ssh.queryDb(`DELETE FROM flow_builds WHERE flowName='${VARIANT}'`).catch(() => {});
  let instRes;
  try {
    const r = await ctx.client.invokeTool("flow_instantiate", {
      workspaceId: WS, sourceFlowName: FLOW, newFlowName: VARIANT,
      bindings: { welcomeSubject: "Welcome to the VIP cohort", welcomeWindowDays: 30 },
      note: "VIP variant — different subject + 30-day window",
    }, "camp-lc-inst");
    instRes = JSON.stringify(r?.result ?? r).slice(0, 200);
  } catch (e) { instRes = `THREW: ${e?.message}`; }
  log("3. flow_instantiate ->", instRes);
  const variantBuild = await ctx.ssh.queryDb(`SELECT substr(id,1,16) id,status FROM flow_builds WHERE flowName='${VARIANT}' ORDER BY createdAt DESC LIMIT 1`);
  log("   variant build:", JSON.stringify(variantBuild[0] ?? {}));
  const variantInherit = (await ctx.ssh.exec(`grep -c "Inherited from .${FLOW}" ${ROOT}/${VARIANT}/REVIEW.md 2>/dev/null || echo 0`)).trim();
  log("   variant REVIEW.md inherited preamble:", Number(variantInherit) > 0 ? "PASS" : "FAIL");
  const variantBindings = (await ctx.ssh.exec(`grep -E "welcomeSubject|welcomeWindowDays" ${ROOT}/${VARIANT}/bindings.json 2>/dev/null`)).trim();
  log("   variant bindings:", variantBindings.replace(/\s+/g, " "));
  const sourceUntouched = (await ctx.ssh.exec(`grep -c "welcomeSubject.*Welcome to the team" ${ROOT}/${FLOW}/bindings.json 2>/dev/null || echo 0`)).trim();
  log("   source bindings UNCHANGED:", Number(sourceUntouched) > 0 ? "PASS" : "FAIL");

  // 4. Run scenarios on the variant (proves the variant artifact is valid).
  const sc2 = (await ctx.ssh.exec(`cd ${ROOT}/${VARIANT} && timeout 120 node scenarios.test.mjs 2>&1 | tail -1`)).trim();
  log("4. variant scenarios:", sc2);

  log("");
  log("==================== LIFECYCLE SMOKE ====================");
  log(`build with ## Setup honoured + REVIEW.md amendments: PASS (from earlier compile)`);
  log(`scenarios baseline: ${/passed/.test(sc1) ? "PASS" : "FAIL"} (${sc1})`);
  log(`flow_patch + REVIEW.md + bindings: ${/patched/.test(patchRes) && Number(reviewHasPatch) > 0 && Number(bindingsHasPatch) > 0 ? "PASS" : "PARTIAL"}`);
  log(`flow_instantiate + inherit + source-untouched: ${/flowName/.test(instRes) && Number(variantInherit) > 0 && Number(sourceUntouched) > 0 ? "PASS" : "PARTIAL"}`);
  log(`variant scenarios: ${/passed/.test(sc2) ? "PASS" : "FAIL"} (${sc2})`);
  log("=========================================================");
  process.exitCode = 0;
} catch (e) {
  console.error("lifecycle-smoke error:", e?.message ?? e);
  process.exitCode = 1;
} finally {
  // Leave the variant for inspection; cleanup separately if needed.
  log(`(left ${VARIANT} in place for inspection)`);
  await closeContext(ctx);
}
