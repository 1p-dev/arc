// REFERENCE ARTIFACT (v5) — webhook-triggered (persistent inbound form events).
//
// THE PERSISTENT WEBHOOK-TRIGGERED SHAPE. Copy this when a FLOW.md `## Trigger`
// says "run when an HTTP POST arrives at this URL." Each POST starts a NEW run
// (rt.reason === "trigger"); there is no per-run rt.webhook.register and no
// suspend/resume. Contrast with approval-request, which mints a one-shot
// webhook FROM INSIDE a running flow and awaits a single callback.
//
//   artifact.mjs        orchestration: read the trigger, validate, classify, notify
//   business-logic.mjs  PURE domain rules (extract envelope, shape, classify)
//   business-logic.test.mjs  unit tests for the pure rules
//   scenarios.test.mjs  behavioural contract (runs in flow_build gate)
//   manifest.json       triggerSubscriptions: a PERSISTENT webhook.fired trigger
//
// Patterns shown:
//   - normaliseWebhook      read the inbound webhook body, extract an id
//   - persistent trigger    every POST is a fresh rt.reason === "trigger" run
//   - useState              record each delivery + an idempotency ledger so a
//                           provider retry of the same eventId is a no-op
//   - AgentConversation     classify actionable events (priority) via the LLM
//   - HumanConversation     notify the operator (fire-and-forget send)
//   - loadFlowConfig        every tunable in defaultConfig
//   - dense logging         every wake, branch, decision, side effect
//
// Imports are bare specifiers — the compile worker symlinks flowdown-runtime
// into the flow's node_modules. Local files use ./ paths.

import { FlowdownRuntime } from "flowdown-runtime";
import { loadFlowConfig, runArtifact } from "flowdown-runtime/helpers";
import { normaliseWebhook } from "flowdown-runtime/inbound";
import { HumanConversation, AgentConversation } from "flowdown-runtime/conversation";
import { useState } from "flowdown-runtime/state";
import {
  extractWebhookEnvelope,
  shapeSubmission,
  classifyEventType,
  isActionable,
  summariseSubmission,
} from "./business-logic.mjs";

// --- defaultConfig: every operator-tunable knob lives here ---------------

export const defaultConfig = {
  logLevel: "info",
  skills: [],
  reasoningAgentId: "",
  operatorUrgency: "normal",
  // The path segment after /webhooks/ this flow listens on. Mirrors the
  // manifest's triggerSubscriptions filter.name; the runtime routes by that,
  // the artifact only uses this to sanity-check the delivery it received.
  webhookName: "form-events",
  // Dotted paths normaliseWebhook tries (in order) to pull a stable event id.
  eventIdPaths: ["event_id", "id", "data.id"],
  eventTypePath: "event_type",
  operatorNoticeTemplate: "[{priority}] {summary}",
  // Email subject for the operator notice. Always set — never an empty subject.
  operatorNoticeSubjectTemplate: "Form submission [{priority}]: {formId}",
  agentTimeoutMs: 180000,
};

// --- schemas (structure stays in code) -----------------------------------

const PRIORITY_SCHEMA = {
  type: "object", additionalProperties: false, required: ["priority"],
  properties: { priority: { enum: ["low", "normal", "high"] }, reason: { type: "string" } },
};

const fill = (tpl, vals) => String(tpl).replace(/\{(\w+)\}/g, (m, k) => (k in vals ? String(vals[k] ?? "") : m));

// --- main: one entry point. Every webhook POST is a fresh trigger run -----

export async function main(rtOverride) {
  const rt = rtOverride ?? FlowdownRuntime.fromEnv();
  const config = loadFlowConfig(defaultConfig);
  const debug = config.logLevel === "debug";
  const store = useState(rt, "submissions");

  await rt.log("info", "webhook_flow_woke", { reason: rt.reason });
  if (debug) await rt.log("debug", "config_loaded", { agent: config.reasoningAgentId, webhookName: config.webhookName });

  // This flow is PERSISTENT-TRIGGER only: there is no suspend/resume in its
  // lifecycle, so a resume invocation is a misconfiguration. Fail fast and
  // loud rather than silently mis-handling it.
  if (rt.reason !== "trigger") {
    await rt.log("warn", "unexpected_resume", { reason: rt.reason });
    return rt.result({ ok: false, code: "UNEXPECTED_RESUME", reason: rt.reason });
  }

  try {
    return await handleWebhook(rt, config, store, debug);
  } catch (err) {
    await rt.log("error", "webhook_flow_failed", { caughtFrom: "main", message: err?.message, stack: err?.stack });
    return rt.result({ ok: false, code: "FLOW_ERROR", reason: err?.message ?? "unknown" });
  }
}

// --- trigger: an HTTP POST arrived at the persistent webhook URL ----------

async function handleWebhook(rt, config, store, debug) {
  // 1. Pull the runtime's webhook envelope out of the trigger input. The
  //    persistent ingress publishes { name, headers, bodyRaw, bodyParsed,
  //    sourceIp, receivedAt }; the parsed event JSON is bodyParsed.
  const envelope = extractWebhookEnvelope(rt.input);
  if (!envelope) {
    await rt.log("error", "no_webhook_envelope", {});
    return rt.result({ ok: false, code: "NO_WEBHOOK_PAYLOAD", reason: "trigger had no webhook envelope" });
  }
  await rt.log("info", "webhook_received", { name: envelope.name ?? null, sourceIp: envelope.sourceIp ?? null });

  const eventBody = envelope.bodyParsed ?? safeJsonParse(envelope.bodyRaw);
  if (!eventBody || typeof eventBody !== "object") {
    await rt.log("warn", "unparseable_body", { contentType: envelope.headers?.["content-type"] ?? null });
    return rt.result({ ok: false, code: "UNPARSEABLE_BODY", reason: "webhook body was not parseable JSON" });
  }

  // 2. Normalise via the runtime primitive. We hand normaliseWebhook a
  //    synthetic rt whose trigger payload IS the parsed event body, so its
  //    idPaths / eventTypePath read shallow fields off the event itself
  //    (not the wrapping envelope). This is the ONE place we read the body.
  const wh = normaliseWebhook(bodyAsTrigger(eventBody), {
    idPaths: config.eventIdPaths,
    eventTypePath: config.eventTypePath,
  });
  if (!wh.ok) {
    await rt.log("warn", "webhook_normalise_failed", { reason: wh.reason, eventType: wh.eventType ?? null });
    return rt.result({ ok: false, code: "MALFORMED_WEBHOOK", reason: wh.reason, eventType: wh.eventType ?? null });
  }
  if (debug) await rt.log("debug", "webhook_normalised", { id: wh.id, eventType: wh.eventType });

  // 3. Business rule: shape + validate the event into the domain object.
  const shaped = shapeSubmission(wh);
  if (!shaped.ok) {
    await rt.log("warn", "submission_invalid", { code: shaped.code, reason: shaped.reason });
    return rt.result({ ok: false, code: shaped.code, reason: shaped.reason });
  }
  const submission = shaped.submission;

  // 4. Idempotency: a provider that retries a delivery re-fires this flow
  //    with the SAME eventId. Record-and-skip so we never double-notify.
  const led = store.ledger(submission.eventId);
  if (led.has("processed")) {
    await rt.log("info", "duplicate_delivery_skipped", { eventId: submission.eventId });
    return rt.result({ ok: true, outcome: "duplicate", eventId: submission.eventId });
  }

  // 5. Branch on event type. Only actionable types do work; known-inert and
  //    unknown types are recorded + acknowledged so the provider stops
  //    retrying, but trigger no operator notification.
  const klass = classifyEventType(submission.eventType);
  if (!isActionable(submission.eventType)) {
    store.append(record(submission, klass), "event_ignored", { eventType: submission.eventType, klass });
    led.mark("processed", { outcome: "ignored", klass });
    await rt.log("info", "event_ignored", { eventType: submission.eventType, klass, eventId: submission.eventId });
    return rt.result({ ok: true, outcome: "ignored", klass, eventType: submission.eventType, eventId: submission.eventId });
  }

  await rt.log("info", "branch_actionable", { eventType: submission.eventType, formId: submission.formId });

  // 6. Classify priority with the LLM (the routing primitive). Pure logic
  //    would do for a fixed rule, but real flows lean on the agent to read
  //    nuance off the event — this is the AgentConversation classify shape.
  const classifier = new AgentConversation(rt, {
    id: "classifier",
    ...(config.reasoningAgentId ? { agentId: config.reasoningAgentId } : {}),
    skills: config.skills,
  });
  const priority = await classifier.ask(
    "priority",
    `A form submission arrived. How urgent is it for the operator?\n\nform: ${submission.formId}\nlist: ${submission.listId ?? "none"}\nsubmittedAt: ${submission.submittedAt ?? "unknown"}`,
    PRIORITY_SCHEMA, { timeoutMs: config.agentTimeoutMs },
  );
  if (debug) await rt.log("debug", "priority_decided", { priority: priority.priority });

  const stored = record(submission, klass, priority.priority);
  store.append(stored, "submission_recorded", { priority: priority.priority });
  await rt.log("info", "submission_recorded", { eventId: submission.eventId, priority: priority.priority });

  // 7. Notify the operator. Fire-and-forget — no suspend; the run ends after.
  const operator = new HumanConversation(rt, { id: "operator", target: { kind: "operator" }, skills: config.skills });
  const notice = fill(config.operatorNoticeTemplate, { priority: priority.priority, summary: summariseSubmission(submission) });
  await operator.send(notice, {
    urgency: config.operatorUrgency,
    subject: fill(config.operatorNoticeSubjectTemplate, { priority: priority.priority, formId: submission.formId }),
  });
  led.mark("processed", { outcome: "notified", priority: priority.priority });
  await rt.log("info", "operator_notified", { eventId: submission.eventId, priority: priority.priority });

  return rt.result({
    ok: true, outcome: "notified", eventType: submission.eventType,
    eventId: submission.eventId, formId: submission.formId, priority: priority.priority,
  });
}

// --- helpers --------------------------------------------------------------

// Build a minimal trigger-shaped rt so normaliseWebhook reads the event body
// directly: its _triggerPayload returns rt.input.payload, and it then reads
// raw.body — so we nest the event under { body }. Shallow idPaths (e.g.
// "event_id") then resolve against the event itself.
function bodyAsTrigger(eventBody) {
  return { reason: "trigger", input: { payload: { body: eventBody } } };
}

function record(submission, klass, priority = null) {
  return {
    ref: submission.eventId, // useState keys history by .ref
    ...submission,
    klass,
    priority,
    status: priority ? "notified" : "recorded",
  };
}

function safeJsonParse(s) {
  if (typeof s !== "string") return null;
  try { return JSON.parse(s); } catch { return null; }
}

// Run only when executed directly (node artifact.mjs / smoke / production).
// The scenario runner imports { main } — this guard prevents auto-run so the
// runner can drive main(mockRt) itself.
if (import.meta.url === `file://${process.argv[1]}`) runArtifact(main);
