// REFERENCE: business-logic.mjs — PURE domain logic.
//
// Separation of concerns: this module holds the flow's BUSINESS RULES as
// pure functions. No `rt`, no IO, no awaits, no env. Everything here is
// deterministic and trivially unit-testable (see business-logic.test.mjs).
//
// Why separate: the artifact (orchestration) is hard to unit-test because
// it drives the runtime. The rules (what counts as valid, when to escalate,
// how to format a decision) are the part most likely to be wrong AND the
// easiest to test in isolation. Keep them here, test them directly, and the
// artifact stays a thin wake-loop that wires primitives to these rules.

// --- the domain model ----------------------------------------------------
// A "Request" is the shape the rest of the flow passes around. Documented
// here as the single source of truth for the flow's data model.
//
//   Request = {
//     ref: string,            // "REQ-..." stable id
//     requesterId: string,    // who asked (channel address)
//     channel: string,        // where they asked from
//     summary: string,        // what they want, one line
//     amount: number,         // the figure to approve
//     status: "awaiting_approval" | "approved" | "rejected" | "paid",
//   }

/**
 * Validate the LLM-extracted request before we act on it. Returns
 * { valid, errors } — the artifact logs errors and bails if invalid.
 */
export function validateExtractedRequest(extracted) {
  const errors = [];
  if (!extracted || typeof extracted !== "object") {
    return { valid: false, errors: ["extraction is not an object"] };
  }
  if (typeof extracted.summary !== "string" || !extracted.summary.trim()) {
    errors.push("summary is empty");
  }
  if (typeof extracted.amount !== "number" || !Number.isFinite(extracted.amount)) {
    errors.push("amount is not a finite number");
  } else if (extracted.amount <= 0) {
    errors.push("amount must be positive");
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Basic business rule: a request above the threshold needs senior sign-off
 * (the artifact would route it to a different approver). Pure decision.
 */
export function requiresEscalation(amount, threshold) {
  return typeof amount === "number" && typeof threshold === "number" && amount > threshold;
}

/**
 * Build the request body for the external accounting API. Pure shaping —
 * the actual HTTP call lives in accounting-api.mjs.
 */
export function buildReimbursementPayload(request) {
  return {
    reference: request.ref,
    payee: request.requesterId,
    description: request.summary,
    amountMinor: Math.round(request.amount * 100), // money in minor units
    currency: "GBP",
  };
}

/**
 * Human-readable one-liner for notifying the requester of a decision.
 */
export function summariseDecision(request, outcome, reason) {
  const verb = outcome === "approved" ? "approved" : "rejected";
  const suffix = reason ? ` (${reason})` : "";
  return `Your request "${request.summary}" was ${verb}.${suffix}`;
}
