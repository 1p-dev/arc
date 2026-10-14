// Shared, env-driven helpers for the Concierge E2E harnesses.
//
// No secrets or operator details are baked in: everything instance-specific
// (Brevo key, workspace id, the email account + inbox address, the IMAP password
// file + sessions.json paths on the runtime host) comes from platform-tests/.env.test.
// See platform-tests/.env.test.example for the keys. Run a harness with, e.g.:
//   node evals/drivers/concierge-e2e.mjs
//
// Pattern mirrors evals/drivers/e2e-helpers.mjs (player-one-test context + SSH).

import { config as dotenvConfig } from "dotenv";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenvConfig({ path: resolve(__dirname, ".env.test") });

// --- instance config (from env; anonymous fallbacks keep the code readable) ---
export const BREVO_KEY = process.env.BREVO_KEY ?? "";
export const WS = process.env.TEST_WORKSPACE_ID ?? "main";
export const EMAIL_ACCOUNT = process.env.TEST_EMAIL_ACCOUNT ?? "default"; // account id flows send on
export const EMAIL_ADDRESS = process.env.TEST_EMAIL_ADDRESS ?? "you@example.com"; // the inbox address — REAL value comes from TEST_EMAIL_ADDRESS in .env.test (gitignored)
export const IMAP_HOST = process.env.TEST_IMAP_HOST ?? "imap.gmail.com";
export const IMAP_PW_FILE = process.env.TEST_IMAP_PW_FILE ?? ""; // path ON THE RUNTIME HOST
export const SESSIONS_JSON = process.env.TEST_SESSIONS_JSON ?? ""; // agent sessions.json ON THE HOST

export const log = (m, d) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`, d ?? "");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Resolve one of the test users by name from .env.test. The base config supplies
 * FIVE addresses — op + four users (alice, bob, lena, tom) — and every test simply
 * uses a combination of them. Each maps to `TEST_EMAIL_<NAME>` (e.g. alias("op") ->
 * TEST_EMAIL_OP). Required: throws if the slot is unset, so nobody runs the suite
 * with missing identities. See .env.test.example. Each must be a verified sender
 * and on the email account's allowFrom.
 */
export function alias(name) {
  const key = `TEST_EMAIL_${String(name).toUpperCase()}`;
  const v = process.env[key];
  if (!v || !v.trim()) {
    throw new Error(`Missing ${key} in platform-tests/.env.test — the test users are op, alice, bob, lena, tom (see .env.test.example).`);
  }
  return v.trim();
}

/** Fail fast with a clear message if a required env var is missing. */
export function requireEnv(keys = ["BREVO_KEY", "TEST_WORKSPACE_ID", "TEST_IMAP_PW_FILE", "TEST_SESSIONS_JSON", "TEST_EMAIL_ADDRESS"]) {
  const missing = keys.filter((k) => !process.env[k]);
  if (missing.length) {
    throw new Error(`concierge tests need env in platform-tests/.env.test (see .env.test.example): ${missing.join(", ")}`);
  }
}

export async function openContext() {
  const { createTestContext } = await import("player-one-test");
  return createTestContext({ connectSsh: true });
}
export async function closeContext(ctx) {
  const { teardownTestContext } = await import("player-one-test");
  try { await teardownTestContext(ctx); } catch { /* ws may have dropped (e.g. after a restart test) */ }
}

export async function pollUntil(ms, fn, label, interval = 3000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < ms) {
    try { last = await fn(); if (last != null) return last; } catch (e) { last = e; }
    await sleep(interval);
  }
  throw new Error(`timed out waiting for ${label}${last instanceof Error ? ` (${last.message})` : ""}`);
}

/** Send an email AS a tester via Brevo. Returns "sent" | "FAILED". */
export async function brevoSend({ name, from, to = EMAIL_ADDRESS, subject, text }) {
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "content-type": "application/json", "api-key": BREVO_KEY },
    body: JSON.stringify({ sender: { name, email: from }, to: [{ email: to }], subject, textContent: text }),
  });
  return (await res.json()).messageId ? "sent" : "FAILED";
}

// --- IMAP probe (runs on the runtime host, which holds the password + reach) ---
// Single-pass, read-only (BODY.PEEK) so the runtime's own poll still processes
// the same mail. mode "baseline" -> {uidnext}; mode "scan" + baseline ->
// {messages:[{from,subject,snippet,cat}]} where cat = invite|reply|other.
function buildImapPy() {
  const [local, domain] = EMAIL_ADDRESS.split("@");
  const bareRe = `(^|<)\\s*${local}@${domain}`.replace(/\./g, "\\.");
  const testerRe = `${local}\\+(\\w+)@${domain}`.replace(/\./g, "\\.");
  return `
import imaplib, sys, json, re, email
from email.header import decode_header
mode = sys.argv[1]
acct = "${EMAIL_ADDRESS}"
pw = open("${IMAP_PW_FILE}").read().strip()
TESTER = re.compile(r"${testerRe}", re.I)
BARE = re.compile(r"${bareRe}", re.I)
def hdr(raw):
    out = ""
    for s, enc in decode_header(raw or ""): out += s.decode(enc or "utf-8","replace") if isinstance(s,bytes) else s
    return out
def body(msg):
    if msg.is_multipart():
        for p in msg.walk():
            if p.get_content_type() == "text/plain":
                try: return p.get_payload(decode=True).decode(p.get_content_charset() or "utf-8","replace")
                except Exception: pass
        return ""
    try: return msg.get_payload(decode=True).decode(msg.get_content_charset() or "utf-8","replace")
    except Exception: return ""
M = imaplib.IMAP4_SSL("${IMAP_HOST}", 993); M.login(acct, pw); M.select("INBOX", readonly=True)
if mode == "baseline":
    typ, d = M.status("INBOX", "(UIDNEXT)"); print(json.dumps({"uidnext": int(re.search(rb"UIDNEXT (\\d+)", d[0]).group(1))})); M.logout(); sys.exit(0)
baseline = int(sys.argv[2]); typ, d = M.uid("search", None, "UID %d:*" % baseline); out = []
for u in (d[0].split() if d and d[0] else []):
    if int(u) < baseline: continue
    typ, md = M.uid("fetch", u, "(BODY.PEEK[])")
    if not md or not md[0]: continue
    msg = email.message_from_bytes(md[0][1])
    frm = hdr(msg.get("From")); subj = hdr(msg.get("Subject"))
    snip = " ".join(body(msg).split())[:400]
    cat = "reply" if TESTER.search(frm) else ("invite" if BARE.search(frm) else "other")
    out.append({"from": frm, "subject": subj, "snippet": snip, "cat": cat})
print(json.dumps({"messages": out})); M.logout()
`.trim();
}

const B64 = () => Buffer.from(buildImapPy(), "utf8").toString("base64");

export async function imapBaseline(ctx) {
  const out = await ctx.ssh.exec(`echo ${B64()} | base64 -d | python3 - baseline`);
  try { return JSON.parse(out.trim().split("\n").filter(Boolean).pop()).uidnext; } catch { return 1; }
}
export async function imapScan(ctx, baseline) {
  const out = await ctx.ssh.exec(`echo ${B64()} | base64 -d | python3 - scan ${baseline}`);
  try { return JSON.parse(out.trim().split("\n").filter(Boolean).pop()).messages ?? []; } catch { return []; }
}
/** Poll an IMAP scan until `expected` messages of category `cat` appear (best-effort). */
export async function watchInbox(ctx, baseline, cat, expected, ms, interval = 5000) {
  const start = Date.now();
  let matched = [];
  while (Date.now() - start < ms) {
    matched = (await imapScan(ctx, baseline)).filter((m) => m.cat === cat);
    if (matched.length >= expected) return { ok: true, matched };
    await sleep(interval);
  }
  return { ok: false, matched };
}

/** Resolve the on-disk session file for an agent session key (via the host). */
export async function sessionFileFor(ctx, opKey) {
  const r = await ctx.ssh.exec(`python3 -c "import json;d=json.load(open('${SESSIONS_JSON}'));e=d.get('${opKey}');print(e.get('sessionFile') if e else '')" 2>/dev/null || true`);
  const p = r.trim();
  return p && p !== "None" ? p : null;
}

/** Extract injected [[e:inbound-flow-message]] turns from a session JSONL on the host. */
export async function injectsIn(ctx, sf) {
  const raw = await ctx.ssh.exec(`cat '${sf}' 2>/dev/null || true`);
  const out = [];
  for (const line of raw.trim().split("\n")) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== "message") continue;
    const role = e.role || e.message?.role;
    const cc = e.message?.content;
    const text = typeof cc === "string" ? cc : Array.isArray(cc) ? cc.filter((x) => x?.type === "text").map((x) => x.text).join("\n") : "";
    if (role !== "user") continue;
    const cm = text.match(/e:inbound-flow-message[^\]]*?contact=(\w+)/);
    if (!cm) continue;
    out.push({ contact: cm[1], code: text.match(/code=(FL\d+)/)?.[1], text: text.replace(/\n/g, " ").slice(0, 400) });
  }
  return out;
}
