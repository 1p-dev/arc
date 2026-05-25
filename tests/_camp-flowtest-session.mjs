// Wave C / Piece 5: drive a REAL flow-test session via the `main` agent on a
// throwaway built flow, then inspect whether the flow-test skill drove the loop:
// ran the case, showed a plain-language decision + side effect, captured the
// correction to REVIEW.md + a scenario, applied the fix, left a TESTING.md.
// Throwaway copy of webform-lead-intake; never touches a catalogue artifact.
import { openContext, closeContext, log, sleep } from "./concierge-helpers.mjs";

const SRC = "webform-lead-intake", PROBE = "ga-flowtest-webform";
const ROOT = "/home/operator/.openclaw/workspaces/main/flows";
const DIR = `${ROOT}/${PROBE}`;
const RAW = `ga-flowtest-${Date.now()}`;

const ctx = await openContext();
try {
  await ctx.ssh.exec(`rm -rf ${DIR}; cp -r ${ROOT}/${SRC} ${DIR}`);
  await ctx.ssh.queryDb(`DELETE FROM flow_builds WHERE flowName='${PROBE}'`).catch(() => {});
  await ctx.ssh.exec(`rm -f ${DIR}/TESTING.md`);
  // Build the throwaway so it has an accepted build to test against.
  await ctx.client.request("flow.build", {
    workspaceId: "main", flowName: PROBE, flowPath: `${DIR}/FLOW.md`, shape: "state-machine",
    artifact: { command: "node", args: ["artifact.mjs"], cwd: DIR },
    smokeTape: [{ reply: "done" }],
  }).catch((e) => log("pre-build note", e?.message));

  const msg =
    `I want to test my "${PROBE}" flow before I switch it on - walk me through it the way we test flows ` +
    `(the testing phase, with me). Here's a real example to try: a website enquiry from "Jane Okafor" at Acme Ltd, ` +
    `email jane@acme.example, message: "We have budget approved and want a demo of the enterprise plan this week." ` +
    `Show me in plain English what the flow would decide and what it would actually do (who gets notified and what ` +
    `they'd see). Then make this change: also treat the word "enterprise" as a buying signal so leads like this are ` +
    `always treated as hot. Record the change so it sticks, and re-test the same example so I can see it works. Tell ` +
    `me when it's ready.`;
  const sent = await ctx.client.sendMessage(RAW, msg, "main");
  log("asked main to run a flow-test session", sent?.runId ?? "(no runId)");

  const WAIT = 14 * 60_000;
  const started = Date.now();
  while (Date.now() - started < WAIT) {
    const review = (await ctx.ssh.exec(`grep -ci "enterprise" ${DIR}/REVIEW.md 2>/dev/null || echo 0`)).trim();
    const testing = (await ctx.ssh.exec(`test -f ${DIR}/TESTING.md && echo yes || echo no`)).trim();
    const binding = (await ctx.ssh.exec(`grep -ci "enterprise" ${DIR}/bindings.json 2>/dev/null || echo 0`)).trim();
    if (Number(review) > 0 && (Number(binding) > 0 || testing === "yes")) { log("correction signals present; allowing time for re-test"); await sleep(60000); break; }
    log(`[t+${Math.round((Date.now() - started) / 60000)}m] REVIEW.enterprise=${review} bindings.enterprise=${binding} TESTING.md=${testing}`);
    await sleep(25000);
  }

  log("");
  log("=== REVIEW.md (tail) ==="); log(await ctx.ssh.exec(`tail -18 ${DIR}/REVIEW.md 2>/dev/null || echo "(none)"`));
  log("=== TESTING.md (tail) ==="); log(await ctx.ssh.exec(`tail -20 ${DIR}/TESTING.md 2>/dev/null || echo "(none)"`));
  log("=== hotLeadSignals binding ==="); log(await ctx.ssh.exec(`grep -i "hotLeadSignals\\|enterprise" ${DIR}/bindings.json 2>/dev/null || echo "(unchanged)"`));
  log("=== scenarios mention enterprise/Jane? ==="); log(await ctx.ssh.exec(`grep -ci "enterprise\\|jane\\|acme" ${DIR}/scenarios.test.mjs 2>/dev/null || echo 0`));
  log("=== latest build ==="); const b = await ctx.ssh.queryDb(`SELECT substr(id,1,16),status,acceptedAt FROM flow_builds WHERE flowName='${PROBE}' ORDER BY createdAt DESC LIMIT 1`); log(JSON.stringify(b[0] ?? {}));
  log("=== plain-language decision (main transcript tail) ===");
  log(await ctx.ssh.exec(`f=$(ls -t ~/.openclaw/agents/main/sessions/*.jsonl | head -8 | xargs grep -l "${PROBE}" 2>/dev/null | head -1); tail -60 "$f" 2>/dev/null | python3 -c "
import sys,json
for line in sys.stdin:
    try: e=json.loads(line)
    except: continue
    m=e.get('message') or {}
    if (m.get('role') if isinstance(m,dict) else None)=='assistant':
        c=m.get('content')
        if isinstance(c,list):
            for b in c:
                if b.get('type')=='text' and b.get('text','').strip(): print('A:',b['text'][:400])
" 2>/dev/null | tail -12`));
  process.exitCode = 0;
} catch (e) {
  console.error("flowtest-session error:", e?.message ?? e);
  process.exitCode = 1;
} finally {
  log(`(left ${PROBE} in place for inspection)`);
  await closeContext(ctx);
}
