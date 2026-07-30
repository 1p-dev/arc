// REFERENCE ARTIFACT (v5) — approval-request (expense reimbursement).
//
// The canonical example to COPY. It demonstrates the full v5 shape AND
// clean separation of concerns:
//
//   artifact.mjs        orchestration: wake-loop, dispatch, primitive wiring
//   business-logic.mjs  PURE domain rules (validate, escalate, format)
//   accounting-api.mjs  external API IO (the only place that fetches)
//   scenarios.test.mjs  behavioural contract (runs in flow_build gate)
//   business-logic.test.mjs  unit tests for the pure rules
//
// Patterns shown:
//   - normaliseInbound       read the trigger, address bits only
//   - AgentConversation      FIRST move: classify intent via the LLM
//   - HumanConversation      ask the operator; resume reads the reply
//   - useState               persist the request + idempotency ledger
//   - external API call      accounting-api, guarded for test mode
//   - webhook + wait         register a webhook, suspend, resume on POST
//   - 3-way wake dispatch    trigger / ask.completed / webhook.fired
//   - loadFlowConfig         every tunable in defaultConfig
//   - dense logging          every required log point
//   - skills: config.skills  threaded to every LLM call
//
// Imports are bare specifiers — the compile worker symlinks
// flowdown-runtime into the flow's node_modules. Local files use ./ paths.

import { FlowdownRuntime } from "flowdown-runtime";
import { loadFlowConfig, runArtifact } from "flowdown-runtime/helpers";
import { normaliseInbound } from "flowdown-runtime/inbound";
import { HumanConversation, AgentConversation } from "flowdown-runtime/conversation";
import { useState } from "flowdown-runtime/state";
import {
  validateExtractedRequest,
  requiresEscalation,
  buildReimbursementPayload,
  summariseDecision,
} from "./business-logic.mjs";
import { createReimbursement } from "./accounting-api.mjs";

// --- defaultConfig: every operator-tunable knob lives here ---------------

export const defaultConfig = {
  logLevel: "info",
  skills: [],
  reasoningAgentId: "",
  operatorUrgency: "normal",
  escalationThreshold: 1000,         // amounts above this need senior sign-off
  accountingBaseUrl: "https://accounting.example.com/api",
  accountingBinding: "accounting",
  paymentWebhookExpiryMs: 604800000, // 7 days for the accounting system to settle
  approvalPromptTemplate: "Approve this request from {requester}?\n\n{summary}\nAmount: {amount}{escalationNote}",
  noActionNote: 'A non-request message arrived from {requester}: "{text}". No action taken.',
  paidMessageTemplate: 'Your reimbursement for "{summary}" has been paid. Ref: {reimbursementId}.',
  // Email subject lines. Every outbound sets one — an empty subject is bad
  // practice (and trips spam filters). Operator-facing messages get a fresh,
  // descriptive subject; messages back to the requester reply on their
  // original thread with "Re: <their subject>" (see requesterConversation).
  approvalSubjectTemplate: "Approval needed: {summary} ({ref})",
  noActionSubjectTemplate: "No action needed: message from {requester}",
  invalidRequestSubjectTemplate: "Could not read your request, {requester}",
  requesterReplyFallbackSubject: "Your reimbursement request",
  agentTimeoutMs: 180000,
  operatorTimeoutMs: 7200000,
};

// --- schemas (structure stays in code) -----------------------------------

const ROUTE_SCHEMA = {
  type: "object", additionalProperties: false, required: ["kind"],
  properties: { kind: { enum: ["new_request", "question", "unclear"] } },
};
const EXTRACT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["summary", "amount"],
  properties: { summary: { type: "string" }, amount: { type: "number" } },
};
const APPROVAL_SCHEMA = {
  type: "object", additionalProperties: false, required: ["outcome"],
  properties: { outcome: { enum: ["approved", "rejected"] }, reason: { type: "string" } },
};

const fill = (tpl, vals) => String(tpl).replace(/\{(\w+)\}/g, (m, k) => (k in vals ? String(vals[k] ?? "") : m));

// Build a reply subject that threads on the requester's original email:
// "Re: <their subject>", but don't double-prefix one that's already "Re:".
// Falls back to a sensible subject when the original had none.
const reSubject = (original, fallback) => {
  const s = (original ?? "").trim();
  if (!s) return fallback;
  return /^re:/i.test(s) ? s : `Re: ${s}`;
};

// --- main: one entry point, dispatches on rt.reason + resume event kind ---

export async function main(rtOverride) {
  const rt = rtOverride ?? FlowdownRuntime.fromEnv();
  const config = loadFlowConfig(defaultConfig);
  const debug = config.logLevel === "debug";
  const store = useState(rt, "requests");

  await rt.log("info", "approval_request_woke", { reason: rt.reason });
  if (debug) await rt.log("debug", "config_loaded", { agent: config.reasoningAgentId, threshold: config.escalationThreshold });

  try {
    if (rt.reason === "resume") {
      const eventKind = rt.resumeEvent?.event?.kind ?? rt.input?.event?.kind ?? null;
      await rt.log("info", "resume_dispatch", { eventKind });
      if (eventKind === "webhook.fired") return await handlePaymentConfirmed(rt, config, store);
      return await handleOperatorReply(rt, config, store);
    }
    return await handleInbound(rt, config, store, debug);
  } catch (err) {
    await rt.log("error", "approval_request_failed", { caughtFrom: "main", message: err?.message, stack: err?.stack });
    return rt.result({ ok: false, code: "FLOW_ERROR", reason: err?.message ?? "unknown" });
  }
}

// --- trigger: a human-written inbound arrived ----------------------------

async function handleInbound(rt, config, store, debug) {
  const inbound = normaliseInbound(rt);
  if (!inbound.ok) {
    await rt.log("error", "malformed_trigger", { reason: inbound.reason });
    return rt.result({ ok: false, code: "MALFORMED_TRIGGER", reason: inbound.reason });
  }
  await rt.log("info", "inbound_received", { channel: inbound.channel, sender: inbound.senderId });

  // FIRST move is interpretation, NOT a regex / payload-shape branch.
  const router = new AgentConversation(rt, {
    id: "router",
    ...(config.reasoningAgentId ? { agentId: config.reasoningAgentId } : {}),
    skills: config.skills,
  });
  await rt.log("info", "routing_inbound", { agent: config.reasoningAgentId });
  const route = await router.ask(
    "route",
    `A message arrived from ${inbound.senderId}. What is the user doing?\n\n${inbound.text}`,
    ROUTE_SCHEMA, { timeoutMs: config.agentTimeoutMs },
  );
  if (debug) await rt.log("debug", "route_decided", { kind: route.kind });

  if (route.kind !== "new_request") {
    await rt.log("info", "branch_non_request", { kind: route.kind });
    const operator = new HumanConversation(rt, { id: "operator", target: { kind: "operator" }, skills: config.skills });
    await operator.send(
      fill(config.noActionNote, { requester: inbound.senderId, text: inbound.text }),
      { urgency: config.operatorUrgency, subject: fill(config.noActionSubjectTemplate, { requester: inbound.senderId }) },
    );
    return rt.result({ ok: true, routeKind: route.kind, note: "no request to process" });
  }

  await rt.log("info", "branch_new_request", {});
  const extracted = await router.ask(
    "extract", `Extract the approval request details from:\n\n${inbound.text}`,
    EXTRACT_SCHEMA, { timeoutMs: config.agentTimeoutMs },
  );

  // Business rule: validate before acting.
  const check = validateExtractedRequest(extracted);
  if (!check.valid) {
    await rt.log("warn", "extraction_invalid", { errors: check.errors });
    const operator = new HumanConversation(rt, { id: "operator", target: { kind: "operator" }, skills: config.skills });
    await operator.send(
      `Could not read a valid request from ${inbound.senderId}: ${check.errors.join(", ")}.`,
      { subject: fill(config.invalidRequestSubjectTemplate, { requester: inbound.senderId }) },
    );
    return rt.result({ ok: false, code: "INVALID_REQUEST", reason: check.errors.join(", ") });
  }

  const escalate = requiresEscalation(extracted.amount, config.escalationThreshold);
  const request = {
    ref: `REQ-${Date.now().toString(36)}`,
    requesterId: inbound.senderId, channel: inbound.channel,
    requesterSubject: inbound.subject, // remembered so decisions reply "Re: <their subject>"
    summary: extracted.summary, amount: extracted.amount,
    escalated: escalate, status: "awaiting_approval",
  };
  store.append(request, "request_opened", { amount: extracted.amount, escalated: escalate });
  await rt.log("info", "request_opened", { ref: request.ref, amount: request.amount, escalated: escalate });

  await rt.state.set({ key: "pending.requestRef", value: request.ref });
  const operator = new HumanConversation(rt, { id: "operator", target: { kind: "operator" }, skills: config.skills });
  await rt.log("info", "asking_operator", { schema: "approval", timeoutMs: config.operatorTimeoutMs, ref: request.ref });
  await operator.ask(
    "approve",
    fill(config.approvalPromptTemplate, {
      requester: request.requesterId, summary: request.summary, amount: request.amount,
      escalationNote: escalate ? "\n\n⚠ Above the escalation threshold — senior sign-off." : "",
    }),
    APPROVAL_SCHEMA,
    {
      hardTimeoutMs: config.operatorTimeoutMs,
      subject: fill(config.approvalSubjectTemplate, { summary: request.summary, ref: request.ref }),
    },
  );
  return { routeKind: "new_request" };
}

// --- resume (ask.completed): the operator replied ------------------------

async function handleOperatorReply(rt, config, store) {
  const operator = new HumanConversation(rt, { id: "operator", target: { kind: "operator" }, skills: config.skills });
  const decision = operator.replyTo("approve");
  if (!decision) {
    await rt.log("warn", "resume_without_decision", {});
    return rt.result({ ok: false, code: "NO_DECISION", reason: "resume without a decision payload" });
  }

  const ref = (await rt.state.get({ key: "pending.requestRef" }))?.value;
  const request = ref ? store.load(ref) : null;
  if (!request) {
    await rt.log("error", "request_not_found", { ref });
    return rt.result({ ok: false, code: "REQUEST_NOT_FOUND", reason: `no request for ref ${ref}` });
  }

  request.status = decision.outcome;
  store.append(request, "decision_recorded", { outcome: decision.outcome });
  await rt.log("info", "decision_recorded", { ref: request.ref, outcome: decision.outcome });

  if (decision.outcome !== "approved") {
    const requester = requesterConversation(rt, config, request);
    await rt.log("info", "notifying_requester_rejected", { ref: request.ref });
    await requester.send(summariseDecision(request, decision.outcome, decision.reason));
    return rt.result({ ok: true, routeKind: "decision_recorded", outcome: "rejected", ref: request.ref });
  }

  // Approved: register a webhook for the payment confirmation FIRST (so we
  // have the URL to hand to the accounting system), then call the API,
  // then suspend on the webhook.
  await rt.log("info", "registering_payment_webhook", { ref: request.ref });
  const hook = await rt.webhook.register({ correlationId: `pay_${request.ref}`, expiryMs: config.paymentWebhookExpiryMs });
  if (!hook?.ok) {
    await rt.log("error", "webhook_register_failed", { reason: hook?.reason });
    return rt.result({ ok: false, code: "WEBHOOK_UNAVAILABLE", reason: hook?.reason ?? "register failed" });
  }

  // Idempotent external API call: don't create a second reimbursement on
  // a duplicate resume.
  const led = store.ledger(request.ref);
  if (!led.has("reimbursement_created")) {
    await rt.log("info", "creating_reimbursement", { ref: request.ref, amount: request.amount });
    const apiResult = await createReimbursement(buildReimbursementPayload(request), {
      baseUrl: config.accountingBaseUrl,
      credentials: rt.credentials,
      binding: config.accountingBinding,
      testMode: rt.testMode,
      webhookUrl: hook.url,
    });
    if (!apiResult.ok) {
      await rt.log("error", "reimbursement_failed", { ref: request.ref, error: apiResult.error });
      return rt.result({ ok: false, code: "ACCOUNTING_API_FAILED", reason: apiResult.error });
    }
    request.reimbursementId = apiResult.reimbursementId;
    led.mark("reimbursement_created", { id: apiResult.reimbursementId });
    store.append(request, "reimbursement_created", { reimbursementId: apiResult.reimbursementId });
    await rt.log("info", "reimbursement_created", { ref: request.ref, reimbursementId: apiResult.reimbursementId });
  }

  // Suspend until the accounting system POSTs the payment confirmation.
  await rt.log("info", "awaiting_payment_webhook", { ref: request.ref, correlationId: `pay_${request.ref}` });
  await rt.awaitMatch({ match: { kind: "webhook", correlationId: `pay_${request.ref}` } });
  return { routeKind: "awaiting_payment" };
}

// --- resume (webhook.fired): the accounting system confirmed payment -----

async function handlePaymentConfirmed(rt, config, store) {
  const ref = (await rt.state.get({ key: "pending.requestRef" }))?.value;
  const request = ref ? store.load(ref) : null;
  if (!request) {
    await rt.log("error", "request_not_found_on_payment", { ref });
    return rt.result({ ok: false, code: "REQUEST_NOT_FOUND", reason: `no request for ref ${ref}` });
  }

  request.status = "paid";
  store.append(request, "payment_confirmed", {});
  await rt.log("info", "payment_confirmed", { ref: request.ref, reimbursementId: request.reimbursementId });

  const led = store.ledger(request.ref);
  if (!led.has("paid_notice_sent")) {
    const requester = requesterConversation(rt, config, request);
    await requester.send(fill(config.paidMessageTemplate, { summary: request.summary, reimbursementId: request.reimbursementId ?? "n/a" }));
    led.mark("paid_notice_sent", { at: Date.now() });
    await rt.log("info", "paid_notice_sent", { ref: request.ref });
  }

  return rt.result({ ok: true, routeKind: "paid", ref: request.ref, reimbursementId: request.reimbursementId });
}

function requesterConversation(rt, config, request) {
  return new HumanConversation(rt, {
    id: "requester",
    target: { kind: "channel", channel: request.channel, to: request.requesterId },
    skills: config.skills,
    // All replies to the requester thread on their original email subject
    // ("Re: <subject>"). Set once here so both the decision notice and the
    // paid notice inherit it — no per-send subject needed.
    subject: reSubject(request.requesterSubject, `${config.requesterReplyFallbackSubject}: ${request.summary}`),
  });
}

// Run only when executed directly (node artifact.mjs / smoke / production).
// The scenario runner imports { main } — this guard prevents auto-run so the
// runner can drive main(mockRt) itself.
if (import.meta.url === `file://${process.argv[1]}`) runArtifact(main);
