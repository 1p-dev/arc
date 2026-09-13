import { FlowdownRuntime } from "flowdown-runtime";
import { loadFlowConfig, runArtifact } from "flowdown-runtime/helpers";
import { normaliseInbound } from "flowdown-runtime/inbound";
import { AgentConversation, HumanConversation } from "flowdown-runtime/conversation";
import { useState } from "flowdown-runtime/state";
import {
  bookingDedupeKey,
  bookingReference,
  formatBookingReply,
  validateBookingRead,
} from "./business-logic.mjs";

export const defaultConfig = {
  logLevel: "info",
  skills: [],
  reasoningAgentId: "",
  readPromptTemplate: "This mailbox takes table bookings and nothing else. Decide whether this message is a booking request, and if it is, summarise the party size, date and time it asks for without inventing any of them.\n\nFrom: {sender}\nSubject: {subject}\n\n{text}",
  bookingSubject: "Your booking request",
  declineSubject: "This mailbox takes bookings only",
  agentTimeoutMs: 180000,
};

const READ_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["kind"],
  properties: {
    kind: { enum: ["booking_request", "not_a_booking"] },
    summary: { type: "string" },
  },
};

const fill = (template, values) => String(template).replace(
  /\{(\w+)\}/g,
  (match, key) => key in values ? String(values[key] ?? "") : match,
);

export async function main(rtOverride) {
  const rt = rtOverride ?? FlowdownRuntime.fromEnv();
  const config = loadFlowConfig(defaultConfig);
  const inbound = normaliseInbound(rt);
  await rt.log("info", "inbound_owned_woke", { reason: rt.reason });

  if (!inbound.ok) {
    await rt.log("error", "malformed_trigger", { reason: inbound.reason });
    return rt.result({ ok: false, code: "MALFORMED_TRIGGER", reason: inbound.reason });
  }

  // The claim is per message, not per run, so the ledger still matters: a
  // redelivered mail is claimed again and would otherwise be answered twice.
  const ledger = useState(rt, "inbound-owned").ledger("bookings");
  const dedupeKey = bookingDedupeKey(inbound);
  if (ledger.has(dedupeKey)) {
    await rt.log("info", "duplicate_ignored", { dedupeKey });
    return rt.result({ ok: true, code: "already_handled", routeKind: "duplicate", duplicate: true });
  }

  // There is no sender allowlist here on purpose. The mailbox belongs to this
  // flow, so every admitted mail is this flow's to answer, including the ones
  // that turn out not to be bookings. The account's inbound filters decide
  // what is admitted; see the README.
  const reader = new AgentConversation(rt, {
    id: "booking",
    ...(config.reasoningAgentId ? { agentId: config.reasoningAgentId } : {}),
    skills: config.skills,
  });
  const read = await reader.ask(
    "read",
    fill(config.readPromptTemplate, {
      sender: inbound.senderId,
      subject: inbound.subject ?? "",
      text: inbound.text,
    }),
    READ_SCHEMA,
    { timeoutMs: config.agentTimeoutMs },
  );
  const checked = validateBookingRead(read);
  if (!checked.valid) {
    await rt.log("error", "read_invalid", { reason: checked.reason });
    return rt.result({ ok: false, code: "READ_INVALID", reason: checked.reason });
  }

  const reference = bookingReference(dedupeKey);
  const reply = formatBookingReply({
    read: { ...read, sourceSubject: inbound.subject },
    reference,
    senderId: inbound.senderId,
    fallbackSubject: read.kind === "booking_request" ? config.bookingSubject : config.declineSubject,
  });
  // The reply goes back down the channel the mail arrived on. Nothing routes
  // it to an operator chat, because a claimed message never opens one.
  const sender = new HumanConversation(rt, {
    id: "sender",
    target: { kind: "channel", channel: inbound.channel, address: inbound.senderId },
    skills: config.skills,
  });
  await sender.send(reply.message, { subject: reply.subject });
  ledger.mark(dedupeKey, { routeKind: read.kind, reference });
  await rt.log("info", "sender_answered", { kind: read.kind, reference });
  return rt.result({
    ok: true,
    code: read.kind === "booking_request" ? "booking_acknowledged" : "declined_not_a_booking",
    routeKind: read.kind,
    reference,
    answered: true,
  });
}

if (import.meta.url === `file://${process.argv[1]}`) runArtifact(main);
