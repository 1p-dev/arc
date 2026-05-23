// REFERENCE: business-logic.mjs (parent) — PURE domain logic.
//
// Separation of concerns: this module holds the PARENT flow's business
// rules as pure functions. No `rt`, no IO, no awaits, no env. The two jobs
// that frame the sub-flow call live here:
//
//   buildChildInput     shape the LLM-extracted request into the typed
//                       input the child flow's entry-point schema expects
//   interpretChildResult  read the child's structured result and decide
//                       what the parent does next (notify success / failure)
//
// Keeping these pure means the parent->child handoff CONTRACT (what we send,
// what we make of what comes back) is unit-tested directly, while the
// artifact stays a thin orchestrator that wires askFlow to these rules.

// --- the domain model ----------------------------------------------------
//
//   QuoteRequest = {              // what the parent tracks per inbound
//     ref: string,                // "SFC-..." stable id
//     requesterId: string,        // who asked (channel address)
//     channel: string,            // where they asked from
//     weightKg: number,
//     distanceKm: number,
//     priority: "standard" | "express",
//     status: "awaiting_child" | "quoted" | "child_failed",
//   }
//
//   ChildInput  = { weightKg, distanceKm, priority }   // child entry point
//   ChildResult = { ok, quoteId, costMinor, currency, etaDays }  | { ok:false, code, reason }

const PRIORITIES = ["standard", "express"];

/**
 * Validate the LLM-extracted shipping request before we call the child.
 * Returns { valid, errors } — the artifact logs errors and bails if invalid
 * (so we never spawn a child run on garbage input).
 */
export function validateExtractedRequest(extracted) {
  const errors = [];
  if (!extracted || typeof extracted !== "object") {
    return { valid: false, errors: ["extraction is not an object"] };
  }
  if (typeof extracted.weightKg !== "number" || !Number.isFinite(extracted.weightKg) || extracted.weightKg <= 0) {
    errors.push("weightKg must be a positive number");
  }
  if (typeof extracted.distanceKm !== "number" || !Number.isFinite(extracted.distanceKm) || extracted.distanceKm <= 0) {
    errors.push("distanceKm must be a positive number");
  }
  if (extracted.priority != null && !PRIORITIES.includes(extracted.priority)) {
    errors.push(`priority must be one of ${PRIORITIES.join(", ")}`);
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Shape the validated request into the typed input the CHILD flow expects.
 * Pure mapping — this is the parent's half of the input contract. Defaults
 * priority to "standard" so the child always gets a known service level.
 */
export function buildChildInput(request) {
  return {
    weightKg: request.weightKg,
    distanceKm: request.distanceKm,
    priority: PRIORITIES.includes(request.priority) ? request.priority : "standard",
  };
}

/**
 * Interpret the CHILD flow's structured result. Pure decision: did the
 * child succeed, and if so what's the headline the parent acts on. Returns
 * { ok, outcome, ... } the artifact branches on without re-parsing.
 */
export function interpretChildResult(result) {
  if (!result || typeof result !== "object") {
    return { ok: false, outcome: "child_failed", reason: "child returned no result" };
  }
  if (result.ok !== true) {
    return { ok: false, outcome: "child_failed", reason: result.reason ?? result.code ?? "child reported failure" };
  }
  const hasQuote = typeof result.quoteId === "string"
    && typeof result.costMinor === "number"
    && Number.isFinite(result.costMinor);
  if (!hasQuote) {
    return { ok: false, outcome: "child_failed", reason: "child result missing quote fields" };
  }
  return {
    ok: true,
    outcome: "quoted",
    quoteId: result.quoteId,
    costMinor: result.costMinor,
    currency: result.currency ?? "GBP",
    etaDays: typeof result.etaDays === "number" ? result.etaDays : null,
  };
}

/**
 * Human-readable one-liner combining the parent's request with the child's
 * outcome — what the operator gets notified with. The COMBINED OUTCOME the
 * task asks the parent to act on.
 */
export function summariseOutcome(request, interpreted) {
  const parcel = `${request.weightKg}kg over ${request.distanceKm}km (${buildChildInput(request).priority})`;
  if (!interpreted.ok) {
    return `Shipping quote for ${request.requesterId} (${parcel}) FAILED: ${interpreted.reason}.`;
  }
  const cost = formatMoney(interpreted.costMinor, interpreted.currency);
  const eta = interpreted.etaDays != null ? `, ETA ${interpreted.etaDays} working days` : "";
  return `Shipping quote ${interpreted.quoteId} for ${request.requesterId} (${parcel}): ${cost}${eta}.`;
}

/** Minor units -> a display string. Pure. */
export function formatMoney(minor, currency = "GBP") {
  const symbol = currency === "GBP" ? "£" : `${currency} `;
  return `${symbol}${(minor / 100).toFixed(2)}`;
}
