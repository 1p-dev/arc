import { FlowdownRuntime } from "flowdown-runtime";
import { loadFlowConfig, runArtifact } from "flowdown-runtime/helpers";
import { normaliseInbound } from "flowdown-runtime/inbound";
import { AgentConversation, HumanConversation } from "flowdown-runtime/conversation";
import { useState } from "flowdown-runtime/state";
import {
  formatNotification,
  isExpectedSender,
  messageDedupeKey,
  validateClassification,
} from "./business-logic.mjs";

export const defaultConfig = {
  logLevel: "info",
  skills: [],
  reasoningAgentId: "",
  operatorTarget: { kind: "operator" },
  expectedSenders: ["notifications@example.com"],
  classifyPromptTemplate: "Classify this admitted notification as urgent, ordinary, or irrelevant. Summarise relevant messages without inventing facts.\n\nSender: {sender}\nSubject: {subject}\n\n{text}",
  urgentSubject: "Action needed",
  ordinarySubject: "Notification update",
  agentTimeoutMs: 180000,
};

const CLASSIFICATION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["kind"],
  properties: {
    kind: { enum: ["urgent", "ordinary", "irrelevant"] },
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
  await rt.log("info", "message_triage_woke", { reason: rt.reason });

  if (!inbound.ok) {
    await rt.log("error", "malformed_trigger", { reason: inbound.reason });
    return rt.result({ ok: false, code: "MALFORMED_TRIGGER", reason: inbound.reason });
  }

  const ledger = useState(rt, "message-triage").ledger("messages");
  const dedupeKey = messageDedupeKey(inbound);
  if (ledger.has(dedupeKey)) {
    await rt.log("info", "duplicate_ignored", { dedupeKey });
    return rt.result({
      ok: true,
      code: "already_handled",
      routeKind: "duplicate",
      duplicate: true,
    });
  }

  if (!isExpectedSender(inbound.senderId, config.expectedSenders)) {
    ledger.mark(dedupeKey, { routeKind: "source_not_selected" });
    await rt.log("info", "source_not_selected", { senderId: inbound.senderId });
    return rt.result({
      ok: true,
      code: "ignored_source",
      routeKind: "source_not_selected",
      ignored: true,
    });
  }

  const classifier = new AgentConversation(rt, {
    id: "triage",
    ...(config.reasoningAgentId ? { agentId: config.reasoningAgentId } : {}),
    skills: config.skills,
  });
  const classification = await classifier.ask(
    "classify",
    fill(config.classifyPromptTemplate, {
      sender: inbound.senderId,
      subject: inbound.subject ?? "",
      text: inbound.text,
    }),
    CLASSIFICATION_SCHEMA,
    { timeoutMs: config.agentTimeoutMs },
  );
  const checked = validateClassification(classification);
  if (!checked.valid) {
    await rt.log("error", "classification_invalid", { reason: checked.reason });
    return rt.result({ ok: false, code: "CLASSIFICATION_INVALID", reason: checked.reason });
  }

  if (classification.kind === "irrelevant") {
    ledger.mark(dedupeKey, { routeKind: "irrelevant" });
    await rt.log("info", "irrelevant_ignored", { senderId: inbound.senderId });
    return rt.result({
      ok: true,
      code: "ignored_irrelevant",
      routeKind: "irrelevant",
      ignored: true,
    });
  }

  const notification = formatNotification({
    classification,
    senderId: inbound.senderId,
    subject: inbound.subject,
    urgentSubject: config.urgentSubject,
    ordinarySubject: config.ordinarySubject,
  });
  const operator = new HumanConversation(rt, {
    id: "operator",
    target: config.operatorTarget,
    skills: config.skills,
  });
  await operator.send(notification.message, {
    subject: notification.subject,
    urgency: notification.urgency,
  });
  ledger.mark(dedupeKey, { routeKind: classification.kind, summary: classification.summary });
  await rt.log("info", "notification_delivered", {
    kind: classification.kind,
    senderId: inbound.senderId,
  });
  return rt.result({
    ok: true,
    code: `notified_${classification.kind}`,
    routeKind: classification.kind,
    summary: classification.summary,
    notified: true,
  });
}

if (import.meta.url === `file://${process.argv[1]}`) runArtifact(main);
