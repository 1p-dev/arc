import { createHash } from "node:crypto";

// The normalised message keeps the whole trigger envelope on `raw`, and the
// transport's own fields live under it. Read them from one place so the dedupe
// key and the filed record cannot disagree about which mail this is.
function transportMessage(inbound) {
  const raw = inbound?.raw && typeof inbound.raw === "object" ? inbound.raw : {};
  const body = raw.payload && typeof raw.payload === "object" ? raw.payload : raw;
  return body.message && typeof body.message === "object" ? body.message : body;
}

// Read the transport's own message id first. The mailbox is owned by this
// flow, so a redelivery is the only way the same mail arrives twice, and a
// redelivery carries the id it came with.
export function inboundDedupeKey(inbound) {
  const message = transportMessage(inbound);
  const messageId = String(message.messageId ?? message.id ?? "").trim();
  if (messageId) return `receipt:${messageId}`;
  const stable = [inbound?.accountId, inbound?.senderId, inbound?.subject, inbound?.text]
    .map((value) => String(value ?? ""))
    .join("\n");
  return `receipt-content:${createHash("sha256").update(stable).digest("hex").slice(0, 24)}`;
}

// The whole record comes off the normalised message, and nothing here reads
// the clock: the arrival time is the transport's, so filing the same mail
// twice writes the same row. A record that depended on when the flow happened
// to wake would not be reproducible, and reproducing it is the only way anyone
// checks the ledger later.
export function filedRecord(inbound, { reference }) {
  const message = transportMessage(inbound);
  const timestamp = Number(message.timestamp ?? message.date ?? Number.NaN);
  return {
    reference,
    channel: inbound.channel,
    accountId: inbound.accountId ?? null,
    senderId: inbound.senderId,
    contactId: inbound.contactId ?? null,
    subject: inbound.subject ?? null,
    messageId: String(message.messageId ?? message.id ?? "").trim() || null,
    receivedAt: Number.isFinite(timestamp) ? timestamp : null,
    // An HTML-only mail normalises to an empty body. That is a receipt whose
    // content is an attachment, not a broken message, so it is filed and the
    // fact is recorded rather than refused.
    hasText: String(inbound.text ?? "").trim().length > 0,
  };
}

// The reference is derived from the dedupe key, so a redelivery recognised as
// a duplicate would have carried the same reference anyway.
export function fileReference(dedupeKey) {
  return `RCP-${createHash("sha256").update(String(dedupeKey)).digest("hex").slice(0, 8).toUpperCase()}`;
}
