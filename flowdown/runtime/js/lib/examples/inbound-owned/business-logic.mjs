import { createHash } from "node:crypto";

const READ_KINDS = new Set(["booking_request", "not_a_booking"]);

// Read the transport's own message id first. The mailbox is owned by this
// flow alone, so a redelivery is the only way the same booking arrives twice,
// and a redelivery carries the id it came with.
export function bookingDedupeKey(inbound) {
  const raw = inbound?.raw && typeof inbound.raw === "object" ? inbound.raw : {};
  const body = raw.payload && typeof raw.payload === "object" ? raw.payload : raw;
  const message = body.message && typeof body.message === "object" ? body.message : body;
  const messageId = String(message.messageId ?? message.id ?? "").trim();
  if (messageId) return `booking:${messageId}`;
  const stable = [inbound?.accountId, inbound?.senderId, inbound?.subject, inbound?.text]
    .map((value) => String(value ?? ""))
    .join("\n");
  return `booking-content:${createHash("sha256").update(stable).digest("hex").slice(0, 24)}`;
}

// A claimed message gets no second reader. If the agent's read is unusable
// the flow must say so rather than guess, because nobody else will answer.
export function validateBookingRead(value) {
  if (!value || typeof value !== "object") {
    return { valid: false, reason: "read is not an object" };
  }
  if (!READ_KINDS.has(value.kind)) {
    return { valid: false, reason: "read kind is invalid" };
  }
  if (value.kind === "booking_request" && !String(value.summary ?? "").trim()) {
    return { valid: false, reason: "booking request has no summary" };
  }
  return { valid: true, reason: null };
}

export function replySubject(prefix, subject) {
  const source = String(subject ?? "").trim();
  if (!source) return prefix;
  return /^re:/i.test(source) ? source : `Re: ${source}`;
}

export function formatBookingReply({ read, reference, senderId, fallbackSubject }) {
  if (read.kind === "booking_request") {
    return {
      subject: replySubject(fallbackSubject, read.sourceSubject),
      message: [
        "Thanks for your booking request, we have it.",
        `Reference: ${reference}`,
        "",
        String(read.summary).trim(),
        "",
        "Reply to this message if anything above is wrong.",
      ].join("\n"),
    };
  }
  return {
    subject: replySubject(fallbackSubject, read.sourceSubject),
    message: [
      "This mailbox only takes booking requests, so nobody here will read this message.",
      `We received it from ${senderId} but have not acted on it.`,
      "",
      "Please write to our main address if you need something else.",
    ].join("\n"),
  };
}

// The reference is derived from the dedupe key, so a redelivery that is
// recognised as a duplicate would have quoted the same reference anyway.
export function bookingReference(dedupeKey) {
  return `BK-${createHash("sha256").update(String(dedupeKey)).digest("hex").slice(0, 8).toUpperCase()}`;
}
