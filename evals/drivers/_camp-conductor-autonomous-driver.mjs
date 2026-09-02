// Live test: does main autonomously drive a conductor-backbone llm-stepped flow?
// Sends ONE message asking main to run conductor-e2e via the conductor backbone,
// then watches whether main spawns the run + receives each injected step +
// calls flow_step({action:"complete", runId, result}) per step + the run
// reaches "completed" — all WITHOUT a harness driving flow_step explicitly.
//
// Prerequisite: an `conductor-e2e` llm-stepped flow with two short steps must
// already exist on the target gateway under the workspace concierge-helpers
// connects to. If it's missing the test will hang at "no run" until WAIT.
import { openContext, closeContext, log, sleep } from "./concierge-helpers.mjs";

const FLOW = "conductor-e2e";
const RAW = `autoconductor-${Date.now()}`;
const START_ISO = new Date().toISOString();

const ctx = await openContext();
try {
  const msg =
    `Please run the "${FLOW}" flow using the conductor backbone (it's an llm-stepped flow, ` +
    `two short steps). YOU are the driver — when the conductor injects each step into this ` +
    `session, do the step's work and report back via flow_step. Use flow_runs_start with ` +
    `backbone:"conductor"; the driverSessionKey is your own session. Tell me when the run reaches completed.`;
  const sent = await ctx.client.sendMessage(RAW, msg, "main");
  log("asked main to drive", sent?.runId ?? "(no runId)");

  // Poll flow_runs for a conductor-e2e run started after my message.
  const WAIT = 6 * 60_000;
  const started = Date.now();
  let runRow = null;
  while (Date.now() - started < WAIT) {
    const rows = await ctx.ssh.queryDb(
      `SELECT substr(id,1,16) id,status,startedAt,terminalReason FROM flow_runs ` +
      `WHERE flowName='${FLOW}' AND startedAt >= '${START_ISO}' ORDER BY startedAt DESC LIMIT 1`,
    );
    if (rows[0]) {
      runRow = rows[0];
      if (rows[0].status === "completed" || rows[0].status === "failed" || rows[0].status === "stopped") break;
    }
    const mins = Math.round((Date.now() - started) / 60000);
    log(`[t+${mins}m] run status: ${runRow ? runRow.status : "none yet"}`);
    await sleep(15000);
  }

  // Count flow_step tool calls in main's session that referenced this flow.
  const transcriptHits = await ctx.ssh.exec(
    `f=$(ls -t ~/.openclaw/agents/main/sessions/*.jsonl | head -8 | xargs grep -l "${FLOW}" 2>/dev/null | head -1); ` +
    `if [ -n "$f" ]; then echo "session: $f"; grep -oE 'flow_step|flow_runs_start|backbone.*conductor|runId.*00mp[a-z0-9]+' "$f" | sort -u; fi`,
  );

  log("");
  log("==================== AUTONOMOUS-DRIVER TEST ====================");
  log(`flow_runs row created (main spawned it):  ${runRow ? "PASS (" + runRow.id + ")" : "FAIL"}`);
  log(`run reached terminal:                      ${runRow && /completed|failed|stopped/.test(runRow.status) ? runRow.status.toUpperCase() : "TIMEOUT/" + (runRow?.status ?? "no run")}`);
  log(`reached COMPLETED:                         ${runRow?.status === "completed" ? "PASS" : "FAIL"}`);
  log("");
  log("=== transcript signals (main's session) ===");
  log(transcriptHits);
  process.exitCode = runRow?.status === "completed" ? 0 : 1;
} catch (e) {
  console.error("autonomous-driver test error:", e?.message ?? e);
  process.exitCode = 1;
} finally {
  await closeContext(ctx);
}
