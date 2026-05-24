// E2E: build an agent-shape flow with NO artifact and assert flow_build
// auto-instantiates the shared concierge backbone (no codegen) and vendors the
// runtime as a real copy (a pinned, stable build).
//
// Ships a tiny `shape: agent` charter into the main workspace, calls the
// flow.build gateway method without an `artifact`, then checks:
//   - the build registered with shape=agent + a runtimeVersion,
//   - the smoke passed (the backbone started cleanly),
//   - the flow dir has the copied backbone artifact.mjs,
//   - node_modules/flowdown-runtime is a REAL directory, not a symlink.

import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { openContext, closeContext, banner, log } from "./e2e-helpers.mjs";

const FLOW = "v6-agent-smoke";
const FIXTURE = nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), "fixtures", `${FLOW}.FLOW.md`);
const FLOW_DIR = `~/.openclaw/workspaces/main/flows/${FLOW}`;
const ABS_FLOW_DIR = "/home/operator/.openclaw/workspaces/main/flows/" + FLOW;

let passed = 0, failed = 0;
const check = (label, cond, detail) => {
  if (cond) { passed++; log(`PASS ${label}`); } else { failed++; log(`FAIL ${label}`, detail ?? ""); }
};

async function main() {
  banner("E2E: agent-shape auto-instantiate (flow_build, no artifact)");
  const ctx = await openContext();
  try {
    // Fresh start: ship only the FLOW.md (no artifact, no node_modules).
    await ctx.ssh.exec(`rm -rf ${FLOW_DIR} && mkdir -p ${FLOW_DIR}`);
    const content = nodeFs.readFileSync(FIXTURE, "utf-8");
    const b64 = Buffer.from(content, "utf-8").toString("base64");
    await ctx.ssh.exec(`printf %s '${b64}' | base64 -d > ${FLOW_DIR}/FLOW.md`);
    log("shipped charter (FLOW.md only)", FLOW_DIR);

    // Build with NO artifact -> runFlowBuild must auto-instantiate the backbone.
    const res = await ctx.client.request("flow.build", {
      workspaceId: "main",
      flowName: FLOW,
      flowPath: `${ABS_FLOW_DIR}/FLOW.md`,
    });
    const build = res?.build;
    const acceptance = res?.acceptance;
    log("build", { shape: build?.shape, runtimeVersion: build?.runtimeVersion, status: build?.status });
    log("acceptance", { ok: acceptance?.ok, finalStatus: acceptance?.finalStatus ?? acceptance?.status });

    check("build registered", !!build?.id, res);
    check("build shape is agent", build?.shape === "agent", build?.shape);
    check("runtimeVersion recorded (pinned)", typeof build?.runtimeVersion === "string" && build.runtimeVersion.length > 0, build?.runtimeVersion);
    const smokeOk = acceptance?.ok === true || acceptance?.status === "passed" || acceptance?.finalStatus === "passed";
    check("acceptance smoke passed", smokeOk, acceptance);

    // On disk: backbone copied + runtime vendored as a real dir.
    const lsArtifact = (await ctx.ssh.exec(`test -f ${FLOW_DIR}/artifact.mjs && echo yes || echo no`)).trim();
    check("backbone artifact.mjs copied into the flow dir", lsArtifact.endsWith("yes"), lsArtifact);
    const rtType = (await ctx.ssh.exec(
      `if [ -L ${FLOW_DIR}/node_modules/flowdown-runtime ]; then echo symlink; elif [ -d ${FLOW_DIR}/node_modules/flowdown-runtime ]; then echo dir; else echo missing; fi`,
    )).trim();
    check("runtime vendored as a REAL dir (not a symlink)", rtType.endsWith("dir"), rtType);
    const rtEntry = (await ctx.ssh.exec(`test -f ${FLOW_DIR}/node_modules/flowdown-runtime/flowdown-runtime.mjs && echo yes || echo no`)).trim();
    check("vendored runtime has its entry file", rtEntry.endsWith("yes"), rtEntry);

    banner(`OUTCOME: ${failed === 0 ? "PASS" : "FAIL"} (${passed} passed, ${failed} failed)`);
  } finally {
    // Tidy: remove the throwaway flow so it doesn't linger in the library.
    try { await ctx.ssh.exec(`rm -rf ${FLOW_DIR}`); } catch { /* best effort */ }
    await closeContext(ctx);
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => { console.error("agent-instantiate E2E threw:", err); process.exit(1); });
