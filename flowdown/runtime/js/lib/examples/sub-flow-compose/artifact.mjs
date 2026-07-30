// REFERENCE ARTIFACT (v5) — sub-flow-compose (parent / SUB-FLOW COMPOSITION).
//
// The canonical example of the SUB-FLOW COMPOSITION shape. A PARENT flow
// that, on a human-written trigger, routes via the LLM, then calls a CHILD
// flow (sub-flow-compose-child) via rt.askFlow with typed input, awaits the
// child's typed result, and acts on it (notifies the operator with the
// combined outcome).
//
// askFlow mirrors askHuman: rt.askFlow({flowName, input, schema}) returns
// {correlationId}; the child's result arrives on a RESUME invocation as an
// `ask.completed` event whose payload IS the child's rt.result. So the
// orchestration is the same ask -> suspend -> resume cycle as the reference
// approval-request flow's operator ask — only the callee is a flow, not a
// human.
//
// Separation of concerns (same split as the reference flow):
//   artifact.mjs        orchestration: trigger -> route -> askFlow child ->
//                       suspend; resume -> read child result -> notify -> done
//   business-logic.mjs  PURE domain rules (shape child input, interpret result)
//   business-logic.test.mjs  unit tests for the pure rules
//   scenarios.test.mjs  behavioural contract (the flow_build gate)
//
// Patterns shown:
//   - normaliseInbound       read the trigger, address bits only
//   - AgentConversation      FIRST move: classify intent via the LLM
//   - useState               persist the request across the askFlow suspend
//   - rt.askFlow             call a child flow with typed input + result schema
//   - awaitMatch(correlation) suspend until the child's terminal resumes us
//   - resume on ask.completed read the child's structured result payload
//   - 2-way wake dispatch    trigger / ask.completed
//   - loadFlowConfig         every tunable in defaultConfig
//   - dense logging          every required log point
//
// Imports are bare specifiers — resolved via the examples/node_modules
// junction to flowdown-runtime, same as the reference flow.

import { FlowdownRuntime } from "flowdown-runtime";
import { loadFlowConfig, runArtifact } from "flowdown-runtime/helpers";
import { normaliseInbound } from "flowdown-runtime/inbound";
import { HumanConversation, AgentConversation } from "flowdown-runtime/conversation";
import { useState } from "flowdown-runtime/state";
import {
  validateExtractedRequest,
  buildChildInput,
  interpretChildResult,
  summariseOutcome,
} from "./business-logic.mjs";

// --- defaultConfig: every operator-tunable knob lives here ---------------

export const defaultConfig = {
  logLevel: "info",
  skills: [],
  reasoningAgentId: "",
  operatorUrgency: "normal",
  childFlowName: "sub-flow-compose-child",
  childTimeoutMs: 300000,             // 5 min for the child run to finish
  agentTimeoutMs: 180000,
  outcomeNote: "{summary}",
  noActionNote: 'A non-quote message arrived from {requester}: "{text}". No action taken.',
  invalidNote: "Could not read a valid shipping request from {requester}: {errors}.",
  // Email subject lines for the operator notices. Every send sets one — an
  // empty subject is bad practice and trips spam filters.
  noActionSubjectTemplate: "No action needed: message from {requester}",
  invalidSubjectTemplate: "Could not read quote request from {requester}",
  outcomeSubjectTemplate: "Shipping quote {ref}",
};

// --- schemas (structure stays in code) -----------------------------------

const ROUTE_SCHEMA = {
  type: "object", additionalProperties: false, required: ["kind"],
  properties: { kind: { enum: ["quote_request", "question", "unclear"] } },
};
const EXTRACT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["weightKg", "distanceKm"],
  properties: {
    weightKg: { type: "number" },
    distanceKm: { type: "number" },
    priority: { enum: ["standard", "express"] },
  },
};
// The result schema we hand to askFlow — the shape we expect the child's
// rt.result to satisfy. The runtime validates the child's terminal against it.
const CHILD_RESULT_SCHEMA = {
  type: "object", required: ["ok"],
  properties: {
    ok: { type: "boolean" },
    quoteId: { type: "string" },
    costMinor: { type: "number" },
    currency: { type: "string" },
    etaDays: { type: "number" },
  },
};

const fill = (tpl, vals) => String(tpl).replace(/\{(\w+)\}/g, (m, k) => (k in vals ? String(vals[k] ?? "") : m));

// --- main: one entry point, dispatches on rt.reason + resume event kind ---

export async function main(rtOverride) {
  const rt = rtOverride ?? FlowdownRuntime.fromEnv();
  const config = loadFlowConfig(defaultConfig);
  const debug = config.logLevel === "debug";
  const store = useState(rt, "quote_requests");

  await rt.log("info", "sub_flow_compose_woke", { reason: rt.reason });
  if (debug) await rt.log("debug", "config_loaded", { agent: config.reasoningAgentId, child: config.childFlowName });

  try {
    if (rt.reason === "resume") {
      const eventKind = rt.resumeEvent?.event?.kind ?? rt.input?.event?.kind ?? null;
      await rt.log("info", "resume_dispatch", { eventKind });
      // The only thing we suspend on is the child flow's ask.completed.
      return await handleChildResult(rt, config, store);
    }
    return await handleInbound(rt, config, store, debug);
  } catch (err) {
    await rt.log("error", "sub_flow_compose_failed", { caughtFrom: "main", message: err?.message, stack: err?.stack });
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

  // Non-child branch: anything that isn't a quote request just gets an FYI.
  if (route.kind !== "quote_request") {
    await rt.log("info", "branch_non_request", { kind: route.kind });
    const operator = new HumanConversation(rt, { id: "operator", target: { kind: "operator" }, skills: config.skills });
    await operator.send(
      fill(config.noActionNote, { requester: inbound.senderId, text: inbound.text }),
      { urgency: config.operatorUrgency, subject: fill(config.noActionSubjectTemplate, { requester: inbound.senderId }) },
    );
    return rt.result({ ok: true, routeKind: route.kind, note: "no quote to process" });
  }

  await rt.log("info", "branch_quote_request", {});
  const extracted = await router.ask(
    "extract", `Extract the shipping quote parameters (weightKg, distanceKm, priority) from:\n\n${inbound.text}`,
    EXTRACT_SCHEMA, { timeoutMs: config.agentTimeoutMs },
  );

  // Business rule: validate before spawning a child run.
  const check = validateExtractedRequest(extracted);
  if (!check.valid) {
    await rt.log("warn", "extraction_invalid", { errors: check.errors });
    const operator = new HumanConversation(rt, { id: "operator", target: { kind: "operator" }, skills: config.skills });
    await operator.send(
      fill(config.invalidNote, { requester: inbound.senderId, errors: check.errors.join(", ") }),
      { subject: fill(config.invalidSubjectTemplate, { requester: inbound.senderId }) },
    );
    return rt.result({ ok: false, code: "INVALID_REQUEST", reason: check.errors.join(", ") });
  }

  const request = {
    ref: `SFC-${Date.now().toString(36)}`,
    requesterId: inbound.senderId, channel: inbound.channel,
    weightKg: extracted.weightKg, distanceKm: extracted.distanceKm,
    priority: extracted.priority ?? "standard",
    status: "awaiting_child",
  };
  store.append(request, "request_opened", { weightKg: request.weightKg, distanceKm: request.distanceKm });
  await rt.state.set({ key: "pending.requestRef", value: request.ref });
  await rt.log("info", "request_opened", { ref: request.ref });

  // Call the CHILD flow with typed input. askFlow returns {correlationId};
  // the child's result arrives as an ask.completed event on resume. We then
  // suspend on that correlation, exactly as the reference flow suspends on
  // an operator ask.
  const childInput = buildChildInput(request);
  await rt.log("info", "calling_child_flow", { ref: request.ref, child: config.childFlowName, input: childInput });
  const { correlationId } = await rt.askFlow({
    flowName: config.childFlowName,
    input: childInput,
    schema: CHILD_RESULT_SCHEMA,
    hardTimeoutMs: config.childTimeoutMs,
    callerStep: "quote_child",
    metadata: { conversationId: "child", step: "quote_child", ref: request.ref },
  });
  await rt.state.set({ key: "pending.childCorrelationId", value: correlationId });
  await rt.log("info", "child_flow_called", { ref: request.ref, correlationId });

  await rt.awaitMatch({ match: { kind: "correlation", id: correlationId } });
  // Production: control exits via process.exit(0) here; the child's terminal
  // wakes us with an ask.completed event handled by handleChildResult.
  return { routeKind: "awaiting_child" };
}

// --- resume (ask.completed): the child flow returned its result ----------

async function handleChildResult(rt, config, store) {
  const ref = (await rt.state.get({ key: "pending.requestRef" }))?.value;
  const request = ref ? store.load(ref) : null;
  if (!request) {
    await rt.log("error", "request_not_found", { ref });
    return rt.result({ ok: false, code: "REQUEST_NOT_FOUND", reason: `no request for ref ${ref}` });
  }

  // Read the child's structured result from the ask.completed payload — the
  // same place HumanConversation.replyTo reads an operator reply from.
  const event = rt.resumeEvent?.event ?? rt.input?.event;
  if (!event || event.kind !== "ask.completed") {
    await rt.log("warn", "resume_without_child_result", { eventKind: event?.kind ?? null });
    return rt.result({ ok: false, code: "NO_CHILD_RESULT", reason: `resume kind ${event?.kind ?? "none"}` });
  }
  const childResult = event.payload ?? event.value ?? null;

  // Interpret the child's result (pure) and decide what to act on.
  const interpreted = interpretChildResult(childResult);
  request.status = interpreted.ok ? "quoted" : "child_failed";
  if (interpreted.ok) {
    request.quoteId = interpreted.quoteId;
    request.costMinor = interpreted.costMinor;
  }
  store.append(request, "child_result_recorded", { outcome: interpreted.outcome, ok: interpreted.ok });
  await rt.log("info", "child_result_recorded", { ref: request.ref, outcome: interpreted.outcome, ok: interpreted.ok });

  // Act on the COMBINED outcome: notify the operator (idempotent — a
  // duplicate resume can't double-notify).
  const led = store.ledger(request.ref);
  if (!led.has("operator_notified")) {
    const operator = new HumanConversation(rt, { id: "operator", target: { kind: "operator" }, skills: config.skills });
    const summary = summariseOutcome(request, interpreted);
    await operator.send(
      fill(config.outcomeNote, { summary }),
      { urgency: config.operatorUrgency, subject: fill(config.outcomeSubjectTemplate, { ref: request.ref }) },
    );
    led.mark("operator_notified", { at: Date.now() });
    await rt.log("info", "operator_notified", { ref: request.ref, outcome: interpreted.outcome });
  }

  if (!interpreted.ok) {
    return rt.result({ ok: true, routeKind: "child_failed", outcome: "child_failed", ref: request.ref, reason: interpreted.reason });
  }
  return rt.result({
    ok: true, routeKind: "quoted", outcome: "quoted", ref: request.ref,
    quoteId: interpreted.quoteId, costMinor: interpreted.costMinor, etaDays: interpreted.etaDays,
  });
}

// Run only when executed directly (node artifact.mjs / smoke / production).
// The guard prevents auto-run on import so the scenario runner can drive
// main(mockRt) itself.
if (import.meta.url === `file://${process.argv[1]}`) runArtifact(main);
