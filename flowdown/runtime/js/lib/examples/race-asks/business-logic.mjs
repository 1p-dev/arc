// REFERENCE: business-logic.mjs — PURE domain logic for the RACE-ASKS shape.
//
// Separation of concerns: this module holds the flow's BUSINESS RULES as
// pure functions. No `rt`, no IO, no awaits, no env. Everything here is
// deterministic and trivially unit-testable (see business-logic.test.mjs).
//
// The race shape's hard part — and the part most likely to be wrong — is
// deciding WHICH ask won on resume, and applying the tie-break rule. That
// decision is pulled out here as a pure function so it can be tested with
// no runtime at all.

// --- the domain model ----------------------------------------------------
// An "Incident" is the shape the rest of the flow passes around. Documented
// here as the single source of truth for the flow's data model.
//
//   Incident = {
//     ref: string,                  // "INC-..." stable id
//     reporterId: string,           // who reported it (channel address)
//     channel: string,              // where they reported from
//     summary: string,              // one-line description of the problem
//     status: "racing" | "triaged",
//     operatorCorrelationId: string,// the on-call human ask
//     agentCorrelationId: string,   // the auto-triage agent ask
//     winner: "operator" | "agent" | null,
//   }

/**
 * Validate the LLM-extracted incident before we fire the race. Returns
 * { valid, errors } — the artifact logs errors and bails if invalid.
 */
export function validateExtractedIncident(extracted) {
  const errors = [];
  if (!extracted || typeof extracted !== "object") {
    return { valid: false, errors: ["extraction is not an object"] };
  }
  if (typeof extracted.summary !== "string" || !extracted.summary.trim()) {
    errors.push("summary is empty");
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Decide which racer won, given the resume event and the two correlation
 * ids the artifact stored before suspending. This is the core of the race
 * shape: the runtime woke us because the any_of matcher fired; the resume
 * event's correlationId tells us which child matcher hit.
 *
 * @param resumeEvent  the FlowEvent the runtime delivered on resume
 *                     (has .correlationId + .payload).
 * @param ids          { operatorCorrelationId, agentCorrelationId }
 * @returns { ok, winner, correlationId, payload } | { ok:false, reason }
 *
 * Tie-break note: a tie cannot actually arrive in one resume event — the
 * runtime delivers ONE winning event. "Operator wins ties" is enforced at
 * RACE-FIRE time, not here: see preferredOnSimultaneous() for the rule the
 * artifact applies if both correlation ids somehow resolve to the same
 * event id (defensive — see the both-arrive scenario).
 */
export function decideWinner(resumeEvent, ids) {
  if (!resumeEvent || typeof resumeEvent !== "object") {
    return { ok: false, reason: "no resume event" };
  }
  const cid = resumeEvent.correlationId ?? null;
  if (!cid) {
    return { ok: false, reason: "resume event carries no correlationId" };
  }
  const { operatorCorrelationId, agentCorrelationId } = ids ?? {};
  if (cid === operatorCorrelationId) {
    return { ok: true, winner: "operator", correlationId: cid, payload: resumeEvent.payload ?? null };
  }
  if (cid === agentCorrelationId) {
    return { ok: true, winner: "agent", correlationId: cid, payload: resumeEvent.payload ?? null };
  }
  return { ok: false, reason: `correlationId ${cid} matches neither racer` };
}

/**
 * The tie-break rule, made explicit and pure. If the artifact is ever
 * handed BOTH a fresh operator and a fresh agent answer in the same wake
 * (e.g. a buffered double-delivery), the operator's answer is authoritative.
 * Operator wins ties.
 */
export function preferredOnSimultaneous(winners) {
  const set = new Set(Array.isArray(winners) ? winners : []);
  if (set.has("operator")) return "operator";
  if (set.has("agent")) return "agent";
  return null;
}

/**
 * Shape the triage outcome the rest of the flow acts on. Pure: takes the
 * winner + that racer's payload + the incident, returns a normalised
 * decision the artifact records and reports back to the reporter.
 *
 * The two racers answer the SAME schema ({ severity, action }), so the
 * outcome is uniform regardless of who won — only `decidedBy` differs.
 */
export function shapeOutcome(winner, payload, incident) {
  const severity = typeof payload?.severity === "string" ? payload.severity : "unknown";
  const action = typeof payload?.action === "string" ? payload.action : "no action specified";
  return {
    ref: incident?.ref ?? null,
    decidedBy: winner,                 // "operator" | "agent"
    severity,
    action,
    summary: incident?.summary ?? "",
  };
}

/**
 * Human-readable one-liner telling the reporter how their incident was
 * triaged and by whom.
 */
export function summariseTriage(outcome) {
  const who = outcome.decidedBy === "operator" ? "the on-call engineer" : "an automated triage agent";
  return `Your report "${outcome.summary}" was triaged by ${who}: severity ${outcome.severity}, action — ${outcome.action}.`;
}
