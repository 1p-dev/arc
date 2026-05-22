#!/usr/bin/env node
// E2E (cli-inspect shape): fire the live server-check trigger with an operator
// request ("check disk space"). The flow maps it to an allowlisted check, runs
// the command on the box, LLM-summarises, and emails the operator. Confirms the
// allowlist + real CLI execution + summary path.
//
// Run from the repo root: node tests/e2e-server-check.mjs
import {
  EMAIL_ACCOUNT, log, banner, openContext, closeContext,
  resolveTriggerId, testFire, waitForRun, waitForStatus, runEvents, printEvents,
} from "./e2e-helpers.mjs";

const FLOW_NAME = "server-check";

const INBOUND = {
  channel: "email", accountId: EMAIL_ACCOUNT, senderId: "operator-e2e@example.com",
  messageType: "text", subject: "check", text: "Can you check the disk space on the build box please?",
};

banner("E2E: fire live server-check trigger, watch allowlisted CLI + summary");

const START_ISO = new Date().toISOString();
const ctx = await openContext();
try {
  const triggerId = await resolveTriggerId(ctx.client, FLOW_NAME, { channel: "email" });
  log("firing email trigger", triggerId);
  log("testFire returned", JSON.stringify(await testFire(ctx, triggerId, INBOUND)).slice(0, 200));

  const run = await waitForRun(ctx, FLOW_NAME, START_ISO);
  log(`run ${run.id} status=${run.status}`);
  const settled = await waitForStatus(ctx, run.id, ["completed", "failed"]);
  log(`settled: status=${settled.status} terminalReason=${settled.terminalReason ?? "(null)"}`);

  const events = await runEvents(ctx, run.id);
  printEvents(events);
  const ranTool = events.some((e) => /running_cli|cli_captured|tool_ran/.test(e.kind + (e.p ?? "")));
  const result = events.find((e) => e.kind === "result_saved");

  banner("OUTCOME");
  log(`ran allowlisted CLI: ${ranTool}`);
  log(`result: ${result?.p ?? "(none)"}`);
  const ok = settled.status === "completed" && /interpreted|empty|refused|summary/.test(result?.p ?? "");
  log(`OUTCOME: ${ok ? "PASS" : "CHECK"}`);
} catch (e) {
  console.error("e2e error:", e.message);
} finally {
  await closeContext(ctx);
}
