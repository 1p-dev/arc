import { createHash } from "node:crypto";

const TRIAGE_KINDS = new Set(["urgent", "ordinary", "irrelevant"]);

export function isExpectedSender(senderId, expectedSenders = []) {
  const sender = String(senderId ?? "").trim().toLowerCase();
  if (!sender) return false;
  return expectedSenders.some((value) => String(value).trim().toLowerCase() === sender);
}

export function validateClassification(value) {
  if (!value || typeof value !== "object") {
    return { valid: false, reason: "classification is not an object" };
  }
  if (!TRIAGE_KINDS.has(value.kind)) {
    return { valid: false, reason: "classification kind is invalid" };
  }
  if (value.kind !== "irrelevant" && !String(value.summary ?? "").trim()) {
    return { valid: false, reason: "relevant classification has no summary" };
  }
  return { valid: true, reason: null };
}

export function messageDedupeKey(inbound) {
  const raw = inbound?.raw && typeof inbound.raw === "object" ? inbound.raw : {};
  const body = raw.payload && typeof raw.payload === "object" ? raw.payload : raw;
  const message = body.message && typeof body.message === "object" ? body.message : body;
  const messageId = String(message.messageId ?? message.id ?? "").trim();
  if (messageId) return `message:${messageId}`;
  const stable = [
    inbound?.channel,
    inbound?.accountId,
    inbound?.senderId,
    inbound?.subject,
    inbound?.text,
  ].map((value) => String(value ?? "")).join("\n");
  return `content:${createHash("sha256").update(stable).digest("hex").slice(0, 24)}`;
}

export function formatNotification({ classification, senderId, subject, urgentSubject, ordinarySubject }) {
  const sourceSubject = String(subject ?? "").trim();
  const prefix = classification.kind === "urgent" ? urgentSubject : ordinarySubject;
  return {
    urgency: classification.kind === "urgent" ? "high" : "normal",
    subject: sourceSubject ? `${prefix}: ${sourceSubject}` : prefix,
    message: [
      classification.kind === "urgent" ? "Urgent notification" : "Notification summary",
      `From: ${senderId}`,
      sourceSubject ? `Subject: ${sourceSubject}` : null,
      "",
      String(classification.summary).trim(),
    ].filter((line) => line !== null).join("\n"),
  };
}
