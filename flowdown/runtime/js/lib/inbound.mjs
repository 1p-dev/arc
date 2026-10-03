// Inbound normalisation -- the single source of truth for "what message
// arrived and who sent it." Replaces the hand-rolled
// validateChannelMessagePayload / normaliseInboundEvent / extractTicketId
// that every artifact reinvented (and got subtly wrong).
//
// Two normalisers:
//   normaliseInbound(rt)            -> channel.message events
//   normaliseWebhook(rt, opts)      -> webhook.fired events
// Plus matchToConversation(inbound, conversations) for multi-party flows.
//
// The big win: routing decisions stop being regex-on-text. The artifact
// calls normaliseInbound to get the address bits, then asks an
// AgentConversation "what kind of message is this?" -- it never branches
// on payload shape to decide intent.

// ---------------------------------------------------------------------------
// normaliseInbound -- channel.message trigger / resume payload.
//
// Walks the candidate payload locations real triggers use and returns a
// flat, predictable shape. Never throws; returns { ok:false, reason } for
// malformed input so the artifact can fail fast with a clear code.
// ---------------------------------------------------------------------------

export function normaliseInbound(rt) {
  const raw = _triggerPayload(rt);
  if (!raw || typeof raw !== "object") {
    return { ok: false, kind: "channel", reason: "no payload" };
  }
  // Real triggers nest the message under a few shapes; check in order.
  const body = raw.payload && typeof raw.payload === "object" ? raw.payload : raw;
  const msg = body.message && typeof body.message === "object" ? body.message : body;

  const channel = _firstString(msg.channel, body.channel, msg.provider, msg.kind);
  const accountId = _firstString(msg.accountId, body.accountId, msg.account, msg.botId);
  const messageType = _firstString(msg.messageType, body.messageType, msg.type);
  const contactId = _firstString(body.contactId, msg.contactId);
  const fromAddress = msg.from && typeof msg.from === "object" ? msg.from.address : msg.from;
  const senderId = _firstString(
    msg.senderId,
    body.senderId,
    fromAddress,
    msg.fromId,
    msg.chatId,
    contactId,
  );
  const subject = _firstString(msg.subject, body.subject);
  const text = typeof msg.text === "string"
    ? msg.text
    : (typeof msg.rawText === "string" ? msg.rawText : (typeof body.text === "string" ? body.text : ""));

  // The channel could not confirm the sender is who it claims (an email whose
  // From failed the receiving server's sender check). The event carries the
  // flag only when true; here it is always a boolean, so a flow can branch on
  // it: skip the mail, route it for review, or answer without taking the
  // claimed sender's word for anything.
  const senderIdentityUnverified = msg.senderIdentityUnverified === true || body.senderIdentityUnverified === true;

  if (!channel) {
    return { ok: false, kind: "channel", reason: "no channel", raw };
  }
  if (!senderId) {
    return { ok: false, kind: "channel", reason: "no sender", channel, raw };
  }

  return {
    ok: true,
    kind: "channel",
    channel,
    accountId: accountId ?? null,
    senderId: String(senderId),
    contactId: contactId ?? null,
    messageType: messageType ?? null,
    subject: subject ?? null,
    text: text.trim(),
    senderIdentityUnverified,
    raw,
  };
}

// ---------------------------------------------------------------------------
// normaliseWebhook -- webhook.fired trigger payload.
//
// Webhooks have wildly varying shapes; the caller supplies `idPaths`
// (dotted paths to try in order) and the extractor walks them. Falls back
// to a regex over the stringified body if `idRegex` is given.
//
// Usage:
//   const wh = normaliseWebhook(rt, {
//     idPaths: ["ticket.id", "data.ticket_id", "payload.id"],
//     idRegex: /ticket[_-]?id["':\s]+(\d+)/i,
//     eventTypePath: "event_type",
//   });
//   if (!wh.ok) return rt.result({ ok:false, code:"MALFORMED_WEBHOOK", reason: wh.reason });
// ---------------------------------------------------------------------------

export function normaliseWebhook(rt, opts = {}) {
  const raw = _triggerPayload(rt);
  if (!raw || typeof raw !== "object") {
    return { ok: false, kind: "webhook", reason: "no payload" };
  }
  const body = raw.body && typeof raw.body === "object" ? raw.body
    : (raw.payload && typeof raw.payload === "object" ? raw.payload : raw);

  let id = null;
  for (const path of opts.idPaths ?? []) {
    const v = _getPath(body, path) ?? _getPath(raw, path);
    if (v != null && v !== "") { id = String(v); break; }
  }
  if (id == null && opts.idRegex instanceof RegExp) {
    const m = JSON.stringify(raw).match(opts.idRegex);
    if (m && m[1]) id = m[1];
  }

  const eventType = opts.eventTypePath
    ? _firstString(_getPath(body, opts.eventTypePath), _getPath(raw, opts.eventTypePath))
    : _firstString(body.eventType, body.event_type, raw.eventType);

  if (id == null) {
    return { ok: false, kind: "webhook", reason: "no id extracted", eventType: eventType ?? null, raw };
  }

  return {
    ok: true,
    kind: "webhook",
    id,
    eventType: eventType ?? null,
    body,
    raw,
  };
}

// ---------------------------------------------------------------------------
// matchToConversation -- for multi-party flows: given an inbound and a list
// of open conversations, find which one this inbound belongs to.
//
// Each conversation entry is { id, senderId?, contactId?, channel? }. Matches
// like-for-like identities (and channel if both present), without treating a
// directory contact id as a transport sender id. Returns the matching id or null.
// This replaces the campaignRef-regex-on-text bug: the artifact doesn't
// parse the text to find the conversation -- it matches by who sent it.
// ---------------------------------------------------------------------------

export function matchToConversation(inbound, conversations) {
  if (!inbound?.ok || !Array.isArray(conversations)) return null;
  for (const conv of conversations) {
    if (!conv) continue;
    const senderMatches = conv.senderId != null && String(conv.senderId) === inbound.senderId;
    const contactMatches = conv.contactId != null
      && inbound.contactId != null
      && String(conv.contactId) === inbound.contactId;
    if (!senderMatches && !contactMatches) continue;
    if (conv.channel && inbound.channel && conv.channel !== inbound.channel) continue;
    return conv.id;
  }
  return null;
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

function _triggerPayload(rt) {
  // On trigger: rt.trigger?.payload or rt.input.
  // On resume: rt.resumeEvent?.event?.payload.
  if (rt?.reason === "resume") {
    const ev = rt.resumeEvent?.event ?? rt.input?.event;
    if (ev?.payload) return ev.payload;
  }
  return rt?.trigger?.payload ?? rt?.input?.payload ?? rt?.input ?? null;
}

function _firstString(...vals) {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number") return String(v);
  }
  return null;
}

function _getPath(obj, path) {
  if (!obj || typeof obj !== "object" || typeof path !== "string") return undefined;
  let cur = obj;
  for (const part of path.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}
