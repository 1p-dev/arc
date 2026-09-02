#!/usr/bin/env node
// Concierge live E2E (full loop) with ACTIVE IMAP detection (no blind sleeps):
//   1. snapshot the inbox UID baseline
//   2. warm an operator session (poll until registered)
//   3. start the concierge with real testers (poll pending_asks until both asks land)
//   4. WATCH IMAP until both invites are delivered (print them — eyeball readability)
//   5. reply AS each tester via Brevo
//   6. WATCH IMAP until both replies arrive
//   7. poll the operator session until both replies are injected as
//      [[e:inbound-flow-message]] turns
//
// Config comes from platform-tests/.env.test (see .env.test.example). Email triggers must
// be disabled first (run concierge-preflight.mjs) so replies only reach the
// concierge's pending asks. Run: node evals/drivers/concierge-e2e.mjs
import {
  WS, EMAIL_ADDRESS, SESSIONS_JSON, requireEnv, alias, log, sleep,
  openContext, closeContext, pollUntil, brevoSend, imapBaseline, watchInbox, sessionFileFor, injectsIn,
} from "./concierge-helpers.mjs";

requireEnv();
const ts = Date.now();
const RAW = `concierge-e2e-${ts}`;
const OP_KEY = `agent:main:${RAW}`;
const REF = `DINNER-${ts}`;
const CONTACTS = [
  { id: "alice", email: alias("alice"), name: "Test Alice", reply: "Tuesday evening works great for me, thanks!" },
  { id: "bob", email: alias("bob"), name: "Test Bob", reply: "I can do Wednesday or Thursday." },
];
const SUBJECT = "Dinner next week";
const MESSAGE = "Hi! I'm helping Frank put together a casual dinner next week and he'd love you to come. Which evening works best for you, Monday to Friday? A quick one-line reply is perfect. Thanks!";

const ctx = await openContext();
try {
  const baseline = await imapBaseline(ctx);
  log("inbox UID baseline", baseline);

  log("warming operator session", OP_KEY);
  await ctx.client.sendMessage(RAW, "You're helping me organise a dinner. Partner replies will arrive as inbound messages; keep me posted.", "main");
  const sf = await pollUntil(40000, () => sessionFileFor(ctx, OP_KEY), "operator session to register");
  log("operator session file", sf);

  log("starting concierge", REF);
  const started = await ctx.client.request("flow.runs.start", { workspaceId: WS, flowName: "concierge", input: { action: "start", operatorSessionKey: OP_KEY, campaignRef: REF, subject: SUBJECT, message: MESSAGE, contacts: CONTACTS.map((c) => ({ id: c.id, email: c.email, name: c.name })) } });
  const runId = started?.run?.id;
  log("concierge run", runId);
  const askCount = await pollUntil(40000, async () => {
    const n = Number((await ctx.ssh.queryDb(`SELECT count(*) n FROM pending_asks WHERE ownerRunId='${runId}'`).catch(() => []))?.[0]?.n ?? 0);
    return n >= CONTACTS.length ? n : null;
  }, "both asks to be registered");
  log(`pending asks registered: ${askCount}`);

  log("watching inbox for the invites");
  const inv = await watchInbox(ctx, baseline, "invite", CONTACTS.length, 75000);
  console.log("\n--- invites delivered to the inbox ---");
  for (const m of inv.matched) console.log(`  [${m.subject}]  ${m.snippet}`);
  log(`invites seen: ${inv.matched.length}/${CONTACTS.length}${inv.ok ? "" : " (TIMEOUT)"}`);

  const inviteSubject = inv.matched[0]?.subject || SUBJECT;
  const replySubject = /^re:/i.test(inviteSubject) ? inviteSubject : `Re: ${inviteSubject}`;
  log("replying with subject", replySubject);
  for (const c of CONTACTS) {
    log(`reply from ${c.id}: ${await brevoSend({ name: c.name, from: c.email, to: EMAIL_ADDRESS, subject: replySubject, text: c.reply })}`);
  }

  log("watching inbox for the replies");
  const rep = await watchInbox(ctx, baseline, "reply", CONTACTS.length, 150000);
  console.log("\n--- replies delivered to the inbox ---");
  for (const m of rep.matched) console.log(`  ${m.from} [${m.subject}]: ${m.snippet}`);
  log(`replies seen: ${rep.matched.length}/${CONTACTS.length}${rep.ok ? "" : " (TIMEOUT)"}`);

  log("watching the operator session for injects");
  let injected = [];
  await pollUntil(120000, async () => {
    injected = await injectsIn(ctx, sf);
    return injected.length >= CONTACTS.length ? injected : null;
  }, "both replies to be injected", 4000).catch((e) => log(e.message));
  console.log("\n--- injected [[e:inbound-flow-message]] turns in operator session ---");
  for (const i of injected) console.log(`  ${i.contact}: ${i.text}`);
  log(`\nOUTCOME: ${injected.length}/${CONTACTS.length} replies injected into the operator session`);
  void SESSIONS_JSON;
} catch (e) {
  console.error("e2e error:", e.message);
} finally {
  await closeContext(ctx);
}
