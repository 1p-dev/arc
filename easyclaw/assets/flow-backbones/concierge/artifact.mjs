// Concierge backbone — the running artifact (pre-compiled flow).
//
// Conversation-driven: the operator's agent is the program; this flow is the
// durable partner I/O + state. It does three things and nothing clever:
//   - send a message to a partner on their channel and await their reply
//   - on a reply, inject it into the OPERATOR's session as an
//     [[e:inbound-flow-message]] turn (the agent decides what to do next)
//   - hold per-campaign state across calls + restarts
//
// The agent drives via direct calls (rt.reason === "direct"):
//   action "start"  {operatorSessionKey, campaignRef?, contacts:[{id,email,name?}], message}
//                   -> send `message` to each contact + await each; suspend.
//   action "send"   {campaignRef, contact:{id,email,name?}, message}
//                   -> send to one contact + await; suspend.
//   action "status" {campaignRef} -> return the state (read-only).
//   action "close"  {campaignRef} -> mark closed; return.
// Partner replies arrive as resume runs (rt.reason === "resume"): map the
// matched correlation -> contact, inject into the operator session, suspend
// (the other partners' awaits stay live).
//
// Imports are bare specifiers — the runtime symlinks flowdown-runtime in.
import { FlowdownRuntime } from "flowdown-runtime";
import { runArtifact } from "flowdown-runtime/helpers";
import { useState } from "flowdown-runtime/state";

// The sending account for email contacts, supplied by the flow's config
// (the charter binding) via env. When unset, the runtime resolves the
// workspace's default email account at send time. Never hardcode an
// operator's account here — this is a shared, committed backbone template.
const EMAIL_ACCOUNT = process.env.FLOWDOWN_EMAIL_ACCOUNT?.trim() || undefined;
// Permissive: the partner replies in free text; the operator's agent
// interprets it, so the flow does not validate a schema.
const FREEFORM = { type: "object", additionalProperties: true };

const main = async (rtOverride) => {
  const rt = rtOverride ?? FlowdownRuntime.fromEnv();
  try {
    // A partner reply resumes; anything else is an action call from the agent.
    // The action lives in rt.input.action regardless of whether the invocation
    // reason is labelled "direct" or "trigger".
    if (rt.reason === "resume") return handleReply(rt);
    return handleAction(rt);
  } catch (err) {
    await rt.error?.("concierge_failed", { error: String(err?.message ?? err), stack: err?.stack });
    return rt.result({ data: { ok: false, code: "flow_error", reason: String(err?.message ?? err) } });
  }
};

// --- direct actions -------------------------------------------------------

const handleAction = async (rt) => {
  const input = rt.input ?? {};
  const action = String(input.action ?? "");
  const store = useState(rt, "concierge");

  if (action === "start") {
    const operatorSessionKey = requireStr(input.operatorSessionKey, "operatorSessionKey");
    const contacts = normaliseContacts(input.contacts);
    if (!contacts.length) return rt.result({ data: { ok: false, code: "no_contacts" } });
    const ref = String(input.campaignRef || `CONC-${randomRef()}`);
    const message = requireStr(input.message, "message");
    const subject = baseSubject(input.subject);
    // A short, human-quotable code that scopes this campaign's email thread.
    // It rides in the subject as "[FL####] <subject>" so a reply ("Re: [FL####]
    // …") carries it back, letting correlation tell two campaigns apart even
    // when they share a contact AND a subject. Caller may pin one via input.code.
    const code = sanitiseCode(input.code) || makeCampaignCode(store);
    const campaign = { ref, operatorSessionKey, status: "active", subject, code, contacts, asks: {}, replies: {}, threads: {}, createdAt: nowIso() };
    saveCampaign(store, campaign);
    await rt.info?.("concierge_start", { ref, operatorSessionKey, subject, contacts: contacts.map((c) => c.id) });
    for (const c of contacts) await sendAndAwait(rt, campaign, c, message);
    saveCampaign(store, campaign);
    // Suspend: awaits are registered, partner replies will resume us. Return a
    // PLAIN object (never rt.result) so the run stays non-terminal.
    return { ok: true, suspended: true, campaignRef: ref, sent: contacts.length };
  }

  if (action === "send") {
    const ref = requireStr(input.campaignRef, "campaignRef");
    const campaign = loadCampaign(store, ref);
    if (!campaign) return rt.result({ data: { ok: false, code: "unknown_campaign", campaignRef: ref } });
    const c = normaliseContacts([input.contact])[0];
    if (!c) return rt.result({ data: { ok: false, code: "bad_contact" } });
    const message = requireStr(input.message, "message");
    const explicitSubject = typeof input.subject === "string" && input.subject.trim() ? input.subject.trim() : undefined;
    if (!campaign.contacts.some((x) => x.id === c.id)) campaign.contacts.push(c);
    await sendAndAwait(rt, campaign, c, message, explicitSubject);
    saveCampaign(store, campaign);
    return { ok: true, suspended: true, campaignRef: ref, sentTo: c.id };
  }

  if (action === "status") {
    const ref = requireStr(input.campaignRef, "campaignRef");
    const campaign = loadCampaign(store, ref);
    return rt.result({ data: campaign ? { ok: true, campaign } : { ok: false, code: "unknown_campaign", campaignRef: ref } });
  }

  if (action === "close") {
    const ref = requireStr(input.campaignRef, "campaignRef");
    const campaign = loadCampaign(store, ref);
    if (campaign) { campaign.status = "closed"; saveCampaign(store, campaign); }
    return rt.result({ data: { ok: true, campaignRef: ref, status: "closed" } });
  }

  return rt.result({ data: { ok: false, code: "unknown_action", action } });
};

// Pick the subject for an outbound to one contact, keeping their inbox thread
// coherent: the FIRST email to a contact sets the base subject; every later
// email to that same contact reuses "Re: <base>" (no doubling). The base is
// recorded per contact (campaign.threads) so follow-ups across separate calls
// and across restarts stay in the one thread the recipient already sees.
const subjectForSend = (campaign, contact, explicitSubject) => {
  campaign.threads = campaign.threads || {};
  const existing = campaign.threads[contact.id];
  // The campaign code rides in the SUBJECT ("[FL####] <base>"), the one part of
  // an email a reply always preserves ("Re: [FL####] <base>"). It makes each
  // campaign a distinct thread so two same-subject campaigns to one contact stay
  // apart. The stored base is CLEAN (no "Re:", no code); first contact sends the
  // tagged base, every follow-up "Re: <tagged base>".
  const base = existing?.subject ? existing.subject : baseSubject(explicitSubject || campaign.subject);
  const tagged = campaign.code ? `[${campaign.code}] ${base}` : base;
  if (existing) { existing.lastSentAt = nowIso(); return `Re: ${tagged}`; }
  campaign.threads[contact.id] = { subject: base, lastSentAt: nowIso() };
  return tagged;
};

// Default sending account per channel. Email uses the workspace email account;
// other channels fall back to the contact's pinned account or the runtime's
// default for that channel (resolved server-side when no account is given).
const accountFor = (contact) => contact.account || (contact.channel === "email" ? EMAIL_ACCOUNT : undefined);

// Send a message to one partner on THEIR channel and register a correlated
// await. Email carries the campaign code in the subject (the email channel
// prepends the subject to the agent-visible body, so the matcher sees the code);
// other channels (e.g. telegram) send the plain message and correlate by the
// sender's address. Non-email channels also opt into the conversation lock so the
// main agent stays silent on that chat while we await the reply (email needs no
// lock — its inbound runs through a NOOP dispatcher).
const sendAndAwait = async (rt, campaign, contact, message, explicitSubject) => {
  const isEmail = contact.channel === "email";
  const subject = isEmail ? subjectForSend(campaign, contact, explicitSubject) : undefined;
  const target = { kind: "channel", channel: contact.channel, to: contact.address };
  const account = accountFor(contact);
  if (account) target.account = account;
  const { correlationId } = await rt.askHuman({
    target,
    goal: message,
    schema: FREEFORM,
    // People reply to a dinner invite in hours or days, not minutes. askHuman's
    // idle timeout defaults to 5 MINUTES, which would time the ask out almost
    // immediately, so set BOTH idle and hard to a week. (The agent can chase or
    // close sooner; this is just the ceiling before the runtime gives up.)
    idleTimeoutMs: 7 * 24 * 60 * 60 * 1000,
    hardTimeoutMs: 7 * 24 * 60 * 60 * 1000,
    metadata: { ...(subject ? { subject } : {}), code: campaign.code, concierge: { ref: campaign.ref, contact: contact.id } },
    ...(isEmail ? {} : { lock: true, awaitReply: true }),
  });
  campaign.asks[correlationId] = { contact: contact.id, channel: contact.channel, address: contact.address, subject, at: nowIso() };
  await rt.awaitMatch({ match: { kind: "correlation", id: correlationId } });
  await rt.info?.("concierge_sent", { ref: campaign.ref, contact: contact.id, channel: contact.channel, correlationId, subject });
};

// --- resume: a partner replied ------------------------------------------

const handleReply = async (rt) => {
  const store = useState(rt, "concierge");
  const ev = rt.resumeEvent ?? {};
  const correlationId = ev.matchedAwait?.id ?? ev.matchedAwait?.correlationId ?? ev.correlationId ?? null;
  const body = extractBody(ev);

  const campaign = findCampaignByCorrelation(store, correlationId);
  if (!campaign) {
    await rt.error?.("concierge_resume_unmatched", { correlationId });
    return rt.result({ data: { ok: false, code: "resume_unmatched", correlationId } });
  }
  const ask = campaign.asks[correlationId] ?? {};
  const contact = campaign.contacts.find((c) => c.id === ask.contact)
    ?? { id: ask.contact ?? "unknown", channel: ask.channel ?? "email", address: ask.address };

  // A correlation await also fires on ask.timeout (same correlationId), so a
  // resume is not always a reply. On a timeout, don't fabricate an inbound card:
  // record the no-reply and drop a plain operator note so the agent can decide
  // to chase, drop, or proceed. Stay alive — other contacts' awaits remain.
  const evType = String((ev.event ?? ev)?.type ?? "");
  if (/timeout|timed_out/i.test(evType)) {
    campaign.noReply = campaign.noReply || {};
    campaign.noReply[contact.id] = nowIso();
    delete campaign.asks[correlationId];
    saveCampaign(store, campaign);
    await rt.injectIntoSession({
      sessionKey: campaign.operatorSessionKey,
      message: `[concierge] No reply from ${contact.name || contact.id} on ${contact.channel || "their channel"} — the request timed out. Decide whether to chase, drop them, or proceed without them.`,
      idempotencyKey: `conc_${campaign.ref}_timeout_${correlationId}`,
    });
    await rt.info?.("concierge_timeout", { ref: campaign.ref, contact: contact.id });
    return { ok: true, suspended: true, campaignRef: campaign.ref, timedOut: contact.id };
  }

  const channel = contact.channel ?? ask.channel ?? "email";
  const isEmail = channel === "email";
  // Email bodies arrive with a header block + tracking pixels to strip; other
  // channels (telegram) deliver the plain message, so just trim. Email auth
  // badges only exist for email.
  const cleanBody = isEmail ? cleanEmailBody(body) : (String(body ?? "").trim() || "(no reply text)");
  const auth = isEmail ? extractAuth(body) : "";

  // Record the reply + assign a per-campaign sequence id (UI shows it as #id).
  campaign.replyCount = (campaign.replyCount ?? 0) + 1;
  const seq = campaign.replyCount;
  (campaign.replies[contact.id] = campaign.replies[contact.id] ?? []).push({ at: nowIso(), seq, body: cleanBody });
  delete campaign.asks[correlationId];
  saveCampaign(store, campaign);

  // Inject into the operator's session as a clearly-sourced, run-tagged turn.
  // Marker shape MUST match the UI parser (parseInboundFlowMessageMarker):
  //   [[e:inbound-flow-message flow=<id> id=<n> from="Name <addr>" contact=<slug> channel=email subject="..."]]
  // marker at the START of the message, the CLEAN reply body after the closing
  // ]]. Structured fields (subject, channel, from) ride the marker so the UI
  // renders a proper email card; the body stays just the human's words (the
  // email header block + tracking pixels are stripped, not dumped on the agent).
  const addr = contact.address ?? contact.email ?? "";
  const from = contact.name ? (isEmail && addr ? `${contact.name} <${addr}>` : contact.name) : addr;
  const subject = isEmail
    ? (extractSubject(ev) || ensureRe(ask.subject || campaign.threads?.[contact.id]?.subject || campaign.subject))
    : undefined;
  const marker = `[[e:inbound-flow-message ${markerAttrs({
    flow: campaign.ref, id: seq, from, contact: contact.id, channel, subject, code: campaign.code, auth,
  })}]]`;
  await rt.injectIntoSession({
    sessionKey: campaign.operatorSessionKey,
    message: `${marker}\n${cleanBody}`,
    idempotencyKey: `conc_${campaign.ref}_${correlationId}`,
  });
  await rt.info?.("concierge_injected", { ref: campaign.ref, contact: contact.id, subject, sessionKey: campaign.operatorSessionKey });

  // Stay alive: other partners' awaits remain. Plain return (not rt.result).
  return { ok: true, suspended: true, campaignRef: campaign.ref, injectedFrom: contact.id };
};

// --- helpers --------------------------------------------------------------

const saveCampaign = (store, c) => {
  store.save(c.ref, c);
  const idx = store.load("__index") ?? { refs: [] };
  if (!idx.refs.includes(c.ref)) { idx.refs.push(c.ref); store.save("__index", idx); }
};
const loadCampaign = (store, ref) => store.load(ref) ?? null;
const findCampaignByCorrelation = (store, correlationId) => {
  if (!correlationId) return null;
  const idx = store.load("__index") ?? { refs: [] };
  for (const ref of idx.refs) {
    const c = store.load(ref);
    if (c?.asks?.[correlationId]) return c;
  }
  return null;
};
// A contact carries a channel + the address to reach them on it. Back-compat:
// a bare `{id, email}` is an email contact. `channel` defaults to email; the
// address falls back across email/telegram/to so callers can pass whichever.
// `account` lets a caller pin the sending account (e.g. a telegram bot account);
// otherwise email uses the workspace email account and other channels resolve a
// default at send time.
const normaliseContacts = (raw) => (Array.isArray(raw) ? raw : [])
  .map((c) => {
    if (!c || typeof c !== "object") return null;
    const channel = (String(c.channel ?? "email").trim().toLowerCase()) || "email";
    const address = String(c.address ?? c.email ?? c.telegram ?? c.to ?? "").trim();
    const id = String(c.id ?? address).trim();
    if (!id || !address) return null;
    return {
      id, channel, address,
      email: c.email ? String(c.email).trim() : (channel === "email" ? address : undefined),
      name: c.name ? String(c.name) : undefined,
      account: c.account ? String(c.account).trim() : undefined,
    };
  })
  .filter(Boolean);
// Normalise a subject to its base form (strip any leading "Re:" so threads
// don't accumulate "Re: Re: Re:"); "Quick question" is the fallback.
const baseSubject = (s) => (typeof s === "string" ? s : "").replace(/^(\s*re:\s*)+/i, "").trim() || "Quick question";
const ensureRe = (s) => `Re: ${baseSubject(s)}`;
// Campaign code: "FL" + 4 digits. The variable part is DIGITS ONLY so the code
// can never spell a word -- no risk of accidental profanity (no "FUK123"). The
// "FL" prefix is inert. Collisions are avoided against the live campaigns.
const sanitiseCode = (s) => {
  const v = String(s ?? "").trim().toUpperCase();
  return /^FL\d{3,6}$/.test(v) ? v : null;
};
const makeCampaignCode = (store) => {
  const idx = store.load("__index") ?? { refs: [] };
  const used = new Set();
  for (const ref of idx.refs) { const c = store.load(ref); if (c?.code) used.add(c.code); }
  for (let i = 0; i < 50; i++) {
    const code = `FL${Math.floor(1000 + Math.random() * 9000)}`;
    if (!used.has(code)) return code;
  }
  return `FL${String(Date.now() % 10000).padStart(4, "0")}`;
};
const extractBody = (ev) => {
  const e = ev?.event ?? ev;
  return (
    e?.payload?.text ?? e?.text ?? e?.payload?.body ?? e?.body ??
    (typeof e?.payload === "string" ? e.payload : null) ?? e?.message?.text ?? "(no body)"
  );
};
const extractSubject = (ev) => {
  const e = ev?.event ?? ev;
  const s = e?.payload?.subject ?? e?.subject ?? null;
  return typeof s === "string" && s.trim() ? s.trim() : null;
};
// The channel's "for the agent" rendering includes an `Auth: dmarc=… spf=… dkim=…`
// line; lift it (before cleaning strips it) so the UI can show pass/fail badges.
const extractAuth = (raw) => {
  const m = String(raw ?? "").match(/^\s*Auth:\s*([^\n]+)/im);
  return m ? m[1].trim() : "";
};
// The channel hands us a "for the agent" rendering that prepends an email
// header summary (Subject:/From:/Auth: ... blank line) and can inline a sender's
// tracking pixel as a bracketed URL. For the operator's card + the agent's
// clarity we want only the human's words, so peel both off.
const cleanEmailBody = (raw) => {
  let s = String(raw ?? "");
  s = s.replace(/^(?:\s*(?:subject|from|to|cc|date|auth|reply-to|sender)\s*:[^\n]*\n)+\s*\n?/i, "");
  s = s.replace(/\[\s*https?:\/\/[^\]]+\]/gi, "");
  return s.trim() || "(no reply text)";
};
// Render HTML-style marker attributes; values with spaces/quotes get quoted
// with internal double-quotes downgraded to single so the UI parser's
// /(\w+)=(?:"([^"]*)"|(\S+))/ stays unambiguous.
const markerAttrs = (obj) => Object.entries(obj)
  .filter(([, v]) => v !== undefined && v !== null && String(v) !== "")
  .map(([k, v]) => {
    const val = String(v);
    return /[\s"]/.test(val) ? `${k}="${val.replace(/"/g, "'")}"` : `${k}=${val}`;
  })
  .join(" ");
const requireStr = (v, name) => {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${name} is required`);
  return v.trim();
};
const nowIso = () => new Date().toISOString();
const randomRef = () => Math.random().toString(36).slice(2, 8).toUpperCase();

if (typeof process !== "undefined" && process.argv[1] && import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}`) {
  runArtifact(() => main());
}

export { main, handleAction, handleReply, sendAndAwait, normaliseContacts };
