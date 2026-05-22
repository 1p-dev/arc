// REFERENCE ARTIFACT (v5) — race-asks (incident auto-triage race).
//
// Demonstrates the RACE-ASKS shape: on a trigger, fire BOTH an operator ask
// (a human) AND an agent ask (auto-triage) in parallel, then suspend on a
// SINGLE any_of wait over both. Whichever racer answers first wakes the run;
// the artifact reads the resume event to learn which correlationId won and
// acts on that racer's answer. Operator wins ties.
//
// This is the sibling of examples/approval-request. Copy approval-request
// for the single-ask suspend shape; copy THIS for "fire two, take the first".
//
// Separation of concerns (same as approval-request):
//   artifact.mjs        orchestration: wake-loop, dispatch, primitive wiring
//   business-logic.mjs  PURE domain rules (validate, decide-winner, shape)
//   race.mjs            the ONE place that talks to raw rt.ask* + any_of wait
//                       (test-mode guarded, like approval-request's API client)
//   scenarios.test.mjs  behavioural contract (runs in flow_build gate)
//   business-logic.test.mjs  unit tests for the pure rules
//
// Patterns shown:
//   - normaliseInbound       read the trigger, address bits only
//   - AgentConversation      FIRST move: classify intent via the LLM
//   - fireRace + awaitRace    fire two asks, suspend on any_of(correlations)
//   - decideWinner           resume: read resume event's correlationId
//   - useState               persist the incident + both correlation ids
//   - 2-way wake dispatch    trigger / ask.completed (the winning racer)
//   - loadFlowConfig         every tunable in defaultConfig
//   - dense logging          every required log point
//
// Imports are bare specifiers — the compile worker symlinks
// flowdown-runtime into the flow's node_modules. Local files use ./ paths.

import { FlowdownRuntime } from "flowdown-runtime";
import { loadFlowConfig, runArtifact } from "flowdown-runtime/helpers";
import { normaliseInbound } from "flowdown-runtime/inbound";
import { AgentConversation, HumanConversation } from "flowdown-runtime/conversation";
import { useState } from "flowdown-runtime/state";
import {
  validateExtractedIncident,
  decideWinner,
  shapeOutcome,
  summariseTriage,
} from "./business-logic.mjs";
import { fireRace, awaitRace } from "./race.mjs";

// --- defaultConfig: every operator-tunable knob lives here ---------------

export const defaultConfig = {
  logLevel: "info",
  skills: [],
  reasoningAgentId: "main",      // classifies + extracts (needs tools)
  triageAgentId: "main",         // the auto-triage racer
  operatorTarget: { kind: "operator" },
  noActionNote: 'A non-incident message arrived from {reporter}: "{text}". No action taken.',
  triagePromptTemplate: "Triage this incident reported by {reporter}:\n\n{summary}\n\nReturn a severity and the first action to take.",
  triagedMessageTemplate: 'Your report "{summary}" was triaged ({decidedBy}): severity {severity}. Next: {action}.',
  // Email subject lines. Every outbound sets one. Operator messages get a
  // fresh descriptive subject; the reply to the reporter threads on their
  // original report ("Re: <their subject>", see reporterConversation).
  noActionSubjectTemplate: "No action needed: message from {reporter}",
  invalidIncidentSubjectTemplate: "Could not read your incident report, {reporter}",
  triageSubjectTemplate: "Incident triage needed: {summary} ({ref})",
  reporterReplyFallbackSubject: "Your incident report",
  agentTimeoutMs: 180000,        // 3 min for the auto-triage agent to answer
  operatorTimeoutMs: 1800000,    // 30 min for the on-call human to answer
};

// --- schemas (structure stays in code) -----------------------------------

const ROUTE_SCHEMA = {
  type: "object", additionalProperties: false, required: ["kind"],
  properties: { kind: { enum: ["new_incident", "question", "unclear"] } },
};
const EXTRACT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["summary"],
  properties: { summary: { type: "string" } },
};
// Both racers answer the SAME schema, so the outcome is uniform whoever wins.
const TRIAGE_SCHEMA = {
  type: "object", additionalProperties: false, required: ["severity", "action"],
  properties: { severity: { enum: ["low", "medium", "high", "critical"] }, action: { type: "string" } },
};

const fill = (tpl, vals) => String(tpl).replace(/\{(\w+)\}/g, (m, k) => (k in vals ? String(vals[k] ?? "") : m));

// Reply subject that threads on the reporter's original email ("Re: <subject>",
// no double-prefix), falling back when the original had no subject.
const reSubject = (original, fallback) => {
  const s = (original ?? "").trim();
  if (!s) return fallback;
  return /^re:/i.test(s) ? s : `Re: ${s}`;
};

const isTestMode = () =>
  process.env.FLOWDOWN_TEST_MODE === "1"
  || process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1"
  || process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";

// Stable incident ref. In test/smoke it is DETERMINISTIC (derived from the
// reporter) so a scenario can predict the racers' correlation ids and drive
// the resume against the winner — exactly like accounting-api's SMOKE-<ref>
// deterministic stub in approval-request. Production uses a timestamp.
function nextIncidentRef(reporterId) {
  if (isTestMode()) return `INC-${String(reporterId).replace(/[^A-Za-z0-9]/g, "_")}`;
  return `INC-${Date.now().toString(36)}`;
}

// --- main: one entry point, dispatches on rt.reason ----------------------

export async function main(rtOverride) {
  const rt = rtOverride ?? FlowdownRuntime.fromEnv();
  const config = loadFlowConfig(defaultConfig);
  const debug = config.logLevel === "debug";
  const store = useState(rt, "incidents");

  await rt.log("info", "race_asks_woke", { reason: rt.reason });
  if (debug) await rt.log("debug", "config_loaded", { reasoningAgent: config.reasoningAgentId, triageAgent: config.triageAgentId });

  try {
    if (rt.reason === "resume") {
      const eventKind = rt.resumeEvent?.event?.kind ?? rt.input?.event?.kind ?? null;
      await rt.log("info", "resume_dispatch", { eventKind });
      return await handleRaceResolved(rt, config, store);
    }
    return await handleInbound(rt, config, store, debug);
  } catch (err) {
    await rt.log("error", "race_asks_failed", { caughtFrom: "main", message: err?.message, stack: err?.stack });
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
  const router = new AgentConversation(rt, { id: "router", agentId: config.reasoningAgentId, skills: config.skills });
  await rt.log("info", "routing_inbound", { agent: config.reasoningAgentId });
  const route = await router.ask(
    "route",
    `A message arrived from ${inbound.senderId}. What is the user doing?\n\n${inbound.text}`,
    ROUTE_SCHEMA, { timeoutMs: config.agentTimeoutMs },
  );
  if (debug) await rt.log("debug", "route_decided", { kind: route.kind });

  if (route.kind !== "new_incident") {
    await rt.log("info", "branch_non_incident", { kind: route.kind });
    const operator = new HumanConversation(rt, { id: "operator", target: config.operatorTarget, skills: config.skills });
    await operator.send(
      fill(config.noActionNote, { reporter: inbound.senderId, text: inbound.text }),
      { subject: fill(config.noActionSubjectTemplate, { reporter: inbound.senderId }) },
    );
    return rt.result({ ok: true, routeKind: route.kind, note: "no incident to triage" });
  }

  await rt.log("info", "branch_new_incident", {});
  const extracted = await router.ask(
    "extract", `Extract the incident details from:\n\n${inbound.text}`,
    EXTRACT_SCHEMA, { timeoutMs: config.agentTimeoutMs },
  );

  // Business rule: validate before firing the race.
  const check = validateExtractedIncident(extracted);
  if (!check.valid) {
    await rt.log("warn", "extraction_invalid", { errors: check.errors });
    const operator = new HumanConversation(rt, { id: "operator", target: config.operatorTarget, skills: config.skills });
    await operator.send(
      `Could not read a valid incident from ${inbound.senderId}: ${check.errors.join(", ")}.`,
      { subject: fill(config.invalidIncidentSubjectTemplate, { reporter: inbound.senderId }) },
    );
    return rt.result({ ok: false, code: "INVALID_INCIDENT", reason: check.errors.join(", ") });
  }

  const incident = {
    ref: nextIncidentRef(inbound.senderId),
    reporterId: inbound.senderId, channel: inbound.channel,
    reporterSubject: inbound.subject, // remembered so the triage reply threads "Re: <their subject>"
    summary: extracted.summary, status: "racing", winner: null,
  };

  // RACE: fire both asks, then store both correlation ids BEFORE suspending
  // so the resume can identify the winner. The operator (human) and the
  // triage agent answer the same schema.
  const triageGoal = fill(config.triagePromptTemplate, { reporter: incident.reporterId, summary: incident.summary });
  await rt.log("info", "firing_race", { ref: incident.ref, agent: config.triageAgentId });
  const { operatorCorrelationId, agentCorrelationId } = await fireRace(rt, {
    incidentRef: incident.ref,
    operatorTarget: config.operatorTarget,
    operatorGoal: triageGoal,
    operatorSubject: fill(config.triageSubjectTemplate, { summary: incident.summary, ref: incident.ref }),
    agentId: config.triageAgentId,
    agentGoal: triageGoal,
    schema: TRIAGE_SCHEMA,
    skills: config.skills,
    operatorTimeoutMs: config.operatorTimeoutMs,
    agentTimeoutMs: config.agentTimeoutMs,
  });

  incident.operatorCorrelationId = operatorCorrelationId;
  incident.agentCorrelationId = agentCorrelationId;
  store.append(incident, "race_fired", { operatorCorrelationId, agentCorrelationId });
  // Persist the pointer + both correlation ids so the resume can find them.
  await rt.state.set({ key: "pending.incidentRef", value: incident.ref });
  await rt.log("info", "race_fired", { ref: incident.ref, operatorCorrelationId, agentCorrelationId });

  // Log BEFORE suspending — awaitRace's awaitMatch suspends the process in
  // production (exit 0), so anything after it is dead code on the live path.
  await rt.log("info", "awaiting_race", { ref: incident.ref, operatorCorrelationId, agentCorrelationId });
  // Suspend on a SINGLE any_of wait over both correlations.
  await awaitRace(rt, { operatorCorrelationId, agentCorrelationId });
  return { routeKind: "racing" };
}

// --- resume (ask.completed): one racer answered first --------------------

async function handleRaceResolved(rt, config, store) {
  const ref = (await rt.state.get({ key: "pending.incidentRef" }))?.value;
  const incident = ref ? store.load(ref) : null;
  if (!incident) {
    await rt.log("error", "incident_not_found", { ref });
    return rt.result({ ok: false, code: "INCIDENT_NOT_FOUND", reason: `no incident for ref ${ref}` });
  }

  // The core of the race shape: the resume event carries the WINNING
  // correlationId. decideWinner (pure) maps it back to operator vs agent.
  const event = rt.resumeEvent?.event ?? rt.input?.event ?? null;
  const decision = decideWinner(event, {
    operatorCorrelationId: incident.operatorCorrelationId,
    agentCorrelationId: incident.agentCorrelationId,
  });
  if (!decision.ok) {
    await rt.log("warn", "winner_undecidable", { ref: incident.ref, reason: decision.reason });
    return rt.result({ ok: false, code: "WINNER_UNDECIDABLE", reason: decision.reason });
  }

  await rt.log("info", "race_won", { ref: incident.ref, winner: decision.winner, correlationId: decision.correlationId });

  // Idempotency: a duplicate resume (e.g. the slower racer also completing
  // and being delivered later) must not re-act. First winner wins; operator
  // would win a tie because it is fired first, but only one event wakes us.
  const led = store.ledger(incident.ref);
  if (led.has("triaged")) {
    await rt.log("info", "duplicate_resume_ignored", { ref: incident.ref, alreadyWonBy: led.get("triaged")?.winner });
    return rt.result({ ok: true, routeKind: "already_triaged", ref: incident.ref, winner: led.get("triaged")?.winner });
  }

  const outcome = shapeOutcome(decision.winner, decision.payload, incident);
  incident.status = "triaged";
  incident.winner = decision.winner;
  store.append(incident, "triaged", { winner: decision.winner, severity: outcome.severity });
  led.mark("triaged", { winner: decision.winner, at: Date.now() });
  await rt.log("info", "triaged", { ref: incident.ref, winner: decision.winner, severity: outcome.severity });

  // Tell the reporter how it was triaged and by whom.
  const reporter = reporterConversation(rt, config, incident);
  await reporter.send(fill(config.triagedMessageTemplate, {
    summary: outcome.summary, decidedBy: outcome.decidedBy, severity: outcome.severity, action: outcome.action,
  }));
  await rt.log("info", "reporter_notified", { ref: incident.ref });

  return rt.result({
    ok: true, routeKind: "triaged", ref: incident.ref,
    winner: decision.winner, severity: outcome.severity,
    note: summariseTriage(outcome),
  });
}

function reporterConversation(rt, config, incident) {
  return new HumanConversation(rt, {
    id: "reporter",
    target: { kind: "channel", channel: incident.channel, to: incident.reporterId },
    skills: config.skills,
    // The triage reply threads on the reporter's original email subject.
    subject: reSubject(incident.reporterSubject, `${config.reporterReplyFallbackSubject}: ${incident.summary}`),
  });
}

// Run only when executed directly (node artifact.mjs / smoke / production).
// The scenario runner imports { main } — this guard prevents auto-run so the
// runner can drive main(mockRt) itself.
if (import.meta.url === `file://${process.argv[1]}`) runArtifact(main);
