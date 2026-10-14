#!/usr/bin/env node
// Concierge RESTART-RECOVERY test: start a campaign (suspended with an open ask),
// restart the runtime mid-flight, THEN reply — and confirm the reply still
// correlates and resumes the run. Proves the run + ask + state survive a restart
// (DB pending_asks + flow_run_waits + on-disk campaign state) — the §15 durability
// requirement.
//
// Verification is by flow_events (artifact_resumed + session_inject +
// concierge_injected), which is authoritative — the operator session JSONL is an
// unreliable signal because the woken agent compacts it.
//
// Config from platform-tests/.env.test. Disable email triggers first (concierge-preflight.mjs).
// Run: node evals/drivers/concierge-restart.mjs
import {
  WS, EMAIL_ADDRESS, requireEnv, alias, log, sleep,
  openContext, closeContext, pollUntil, brevoSend, sessionFileFor,
} from "./concierge-helpers.mjs";

requireEnv();
const ts = Date.now();
const RAW = `concierge-restart-${ts}`;
const OP_KEY = `agent:main:${RAW}`;
const REF = `RESTART-${ts}`;
const SUBJECT = "Dinner next week";
const CONTACT = { id: "alice", email: alias("alice"), name: "Test Alice" };
const MESSAGE = "Hi! Frank is putting together a dinner next week. Which evening suits you, Monday to Friday? One line is perfect, thanks!";

const ctx = await openContext();
let runId;
try {
  log("warming operator session", OP_KEY);
  await ctx.client.sendMessage(RAW, "You're organising a dinner. Replies arrive as inbound messages; keep me posted.", "main");
  await pollUntil(40000, () => sessionFileFor(ctx, OP_KEY), "operator session");

  log("starting concierge", REF);
  const started = await ctx.client.request("flow.runs.start", { workspaceId: WS, flowName: "concierge", input: { action: "start", operatorSessionKey: OP_KEY, campaignRef: REF, subject: SUBJECT, message: MESSAGE, contacts: [CONTACT] } });
  runId = started?.run?.id;
  log("run", runId);
  await pollUntil(40000, async () => {
    const n = Number((await ctx.ssh.queryDb(`SELECT count(*) n FROM pending_asks WHERE ownerRunId='${runId}' AND status='open'`))?.[0]?.n ?? 0);
    return n >= 1 ? n : null;
  }, "open ask before restart");
  log("ask open + run suspended; campaign persisted");

  log("restarting gateway...");
  const restart = await ctx.ssh.exec(`systemctl --user restart player-one-gateway && sleep 5 && systemctl --user is-active player-one-gateway`);
  log("gateway after restart", restart.trim());
  const survived = await pollUntil(40000, async () => {
    const rows = await ctx.ssh.queryDb(`SELECT status FROM pending_asks WHERE ownerRunId='${runId}' AND status='open'`).catch(() => []);
    return rows.length >= 1 ? rows.length : null;
  }, "open ask to still exist post-restart");
  log(`post-restart: ${survived} open ask still in DB`);
  await sleep(12000); // let the dispatcher + IMAP poller fully come up

  // Reply AFTER restart. Derive the code the concierge tagged onto the invite subject.
  const code = String((await ctx.ssh.queryDb(`SELECT substr(metadata,1,160) m FROM pending_asks WHERE ownerRunId='${runId}' LIMIT 1`).catch(() => []))?.[0]?.m ?? "").match(/(FL\d{3,6})/)?.[1];
  const subj = code ? `Re: [${code}] ${SUBJECT}` : `Re: ${SUBJECT}`;
  log("replying after restart with subject", subj);
  log("reply sent", await brevoSend({ name: CONTACT.name, from: CONTACT.email, to: EMAIL_ADDRESS, subject: subj, text: "Thursday works for me, thanks." }));

  // Authoritative check: did the run resume + inject after the restart?
  let injected = false;
  await pollUntil(150000, async () => {
    const ev = await ctx.ssh.queryDb(`SELECT kind FROM flow_events WHERE runId='${runId}' AND kind IN ('artifact_resumed','session_inject','concierge_injected')`).catch(() => []);
    const kinds = new Set(ev.map((e) => e.kind));
    injected = kinds.has("session_inject") || kinds.has("concierge_injected");
    return injected ? true : null;
  }, "resume + inject after restart", 5000).catch((e) => log(e.message));
  log(`\nOUTCOME: reply after restart resumed + injected = ${injected ? "PASS" : "FAIL"}`);
} catch (e) {
  console.error("restart test error:", e.message);
} finally {
  await closeContext(ctx);
}
