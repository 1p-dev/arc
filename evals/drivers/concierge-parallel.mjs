#!/usr/bin/env node
// Concierge PARALLEL isolation test: two campaigns at once, SAME contacts + SAME
// human subject, must NOT collide. Each campaign mints a distinct [FL####] code;
// a reply carries the code in its (preserved) subject, and the matcher routes it
// to the right campaign + operator session.
//
// Discriminating case: campaign A starts BEFORE B (A's ask is older), then alice
// replies tagged with B's code while BOTH alice-asks are open. Code routing puts
// it in opB; plain "oldest address-match wins" would wrongly put it in opA.
//
// Config from platform-tests/.env.test. Disable email triggers first (concierge-preflight.mjs).
// Run: node evals/drivers/concierge-parallel.mjs
import {
  WS, EMAIL_ADDRESS, requireEnv, alias, log, sleep,
  openContext, closeContext, pollUntil, brevoSend, imapBaseline, watchInbox, sessionFileFor, injectsIn,
} from "./concierge-helpers.mjs";

requireEnv();
const ts = Date.now();
const SUBJECT = "Dinner next week";
const MESSAGE = "Hi! Frank is putting together a dinner next week and would love you to come. Which evening suits you best, Monday to Friday? A one-line reply is perfect, thanks!";
const A = { ref: `PAR-A-${ts}`, code: `FL${(ts % 9000) + 1000}`, opRaw: `concierge-par-a-${ts}` };
const B = { ref: `PAR-B-${ts}`, code: `FL${((ts + 4321) % 9000) + 1000}`, opRaw: `concierge-par-b-${ts}` };
A.opKey = `agent:main:${A.opRaw}`;
B.opKey = `agent:main:${B.opRaw}`;
const CONTACTS = [
  { id: "alice", email: alias("alice"), name: "Test Alice" },
  { id: "bob", email: alias("bob"), name: "Test Bob" },
];

async function warm(ctx, raw, key) {
  await ctx.client.sendMessage(raw, "You are running a dinner invite. Partner replies arrive as inbound messages; keep me posted.", "main");
  return pollUntil(40000, () => sessionFileFor(ctx, key), `session ${key}`);
}
async function startCampaign(ctx, c) {
  const r = await ctx.client.request("flow.runs.start", { workspaceId: WS, flowName: "concierge", input: {
    action: "start", operatorSessionKey: c.opKey, campaignRef: c.ref, code: c.code, subject: SUBJECT, message: MESSAGE,
    contacts: CONTACTS.map((x) => ({ id: x.id, email: x.email, name: x.name })),
  } });
  return r?.run?.id;
}

const ctx = await openContext();
try {
  const baseline = await imapBaseline(ctx);
  log("baseline", baseline);
  log("codes", `A=${A.code} B=${B.code}`);
  A.sf = await warm(ctx, A.opRaw, A.opKey); log("opA session", A.sf);
  B.sf = await warm(ctx, B.opRaw, B.opKey); log("opB session", B.sf);

  A.runId = await startCampaign(ctx, A); log("campaign A run", A.runId);
  B.runId = await startCampaign(ctx, B); log("campaign B run", B.runId);
  await pollUntil(40000, async () => {
    const n = Number((await ctx.ssh.queryDb(`SELECT count(*) n FROM pending_asks WHERE ownerRunId IN ('${A.runId}','${B.runId}') AND status NOT IN ('completed','timed_out','cancelled','failed')`))?.[0]?.n ?? 0);
    return n >= 4 ? n : null;
  }, "4 open asks");
  log("4 asks open across both campaigns");

  // alice -> B's code (newer), bob -> A's code (older). Code in the subject.
  log("reply alice with B code", await brevoSend({ name: CONTACTS[0].name, from: CONTACTS[0].email, to: EMAIL_ADDRESS, subject: `Re: [${B.code}] ${SUBJECT}`, text: "Wednesday works for me." }));
  log("reply bob with A code", await brevoSend({ name: CONTACTS[1].name, from: CONTACTS[1].email, to: EMAIL_ADDRESS, subject: `Re: [${A.code}] ${SUBJECT}`, text: "Wednesday works for me." }));

  await pollUntil(150000, async () => {
    const r = (await watchInbox(ctx, baseline, "reply", 2, 0)).matched;
    return r.length >= 2 ? r : null;
  }, "2 replies in inbox", 5000).catch(() => log("(reply IMAP wait timed out; continuing)"));
  log("both replies delivered (or timed out)");

  let injA = [], injB = [];
  await pollUntil(120000, async () => {
    injA = await injectsIn(ctx, A.sf); injB = await injectsIn(ctx, B.sf);
    return injA.length >= 1 && injB.length >= 1 ? true : null;
  }, "injects in both sessions", 4000).catch((e) => log(e.message));

  console.log("\n--- opA injects ---", JSON.stringify(injA.map((i) => ({ contact: i.contact, code: i.code }))));
  console.log("--- opB injects ---", JSON.stringify(injB.map((i) => ({ contact: i.contact, code: i.code }))));
  const aOk = injA.some((i) => i.contact === "bob" && i.code === A.code) && !injA.some((i) => i.contact === "alice");
  const bOk = injB.some((i) => i.contact === "alice" && i.code === B.code) && !injB.some((i) => i.contact === "bob");
  console.log(`\nRESULT: opA got bob/${A.code} only: ${aOk ? "PASS" : "FAIL"}`);
  console.log(`RESULT: opB got alice/${B.code} only: ${bOk ? "PASS" : "FAIL"}`);
  console.log(`\nOVERALL: ${aOk && bOk ? "PASS — no collision, code routed correctly" : "FAIL — campaigns collided"}`);
} catch (e) {
  console.error("parallel test error:", e.message);
} finally {
  await closeContext(ctx);
}
