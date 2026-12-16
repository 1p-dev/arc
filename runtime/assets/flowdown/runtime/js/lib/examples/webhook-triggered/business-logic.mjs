// REFERENCE: business-logic.mjs — PURE domain logic (webhook-triggered).
//
// Separation of concerns: this module holds the flow's BUSINESS RULES as
// pure functions. No `rt`, no IO, no awaits, no env. Everything here is
// deterministic and trivially unit-testable (see business-logic.test.mjs).
//
// The orchestration (artifact.mjs) reads the inbound webhook with the
// runtime primitive `normaliseWebhook`, then leans on these rules to decide
// what the event is, whether it is one we act on, and how to describe it to
// the operator. Keeping the rules here means the part most likely to be
// wrong (which event types matter, what counts as well-formed) is tested in
// isolation while the artifact stays a thin trigger handler.

// --- the domain model ----------------------------------------------------
// A "FormSubmission" is the event this flow reacts to. An external form
// provider POSTs one of these every time someone submits the contact form.
// Documented here as the single source of truth for the flow's data model.
//
//   FormSubmission = {
//     eventId: string,        // provider's stable id for this delivery
//     eventType: string,      // "form.submitted" | "form.partial" | ...
//     formId: string,         // which form fired (e.g. "contact_alice")
//     listId: string | null,  // optional mailing list the submitter joined
//     submittedAt: string,    // ISO timestamp from the provider
//   }

// Event types this flow knows about. Only ACTIONABLE ones produce an
// operator notification; the rest are recorded and acknowledged so the
// provider stops retrying, but trigger no work.
export const ACTIONABLE_EVENT_TYPES = ["form.submitted"];
export const KNOWN_EVENT_TYPES = ["form.submitted", "form.partial", "form.viewed"];

// ---------------------------------------------------------------------------
// extractWebhookEnvelope — find the runtime's webhook envelope inside the
// trigger input. The wrapper shape varies between a real persistent-trigger
// delivery, a smoke replay, and the scenario runner's trigger sugar, so we
// scan a few candidate locations. The envelope is the object the ingress
// publishes: { name, headers, bodyRaw, bodyParsed, sourceIp, receivedAt }.
//
// Returns the envelope object, or null when none of the candidates carry
// one. PURE: takes the already-read rt.input, does no IO.
// ---------------------------------------------------------------------------

export function extractWebhookEnvelope(input) {
  const candidates = [
    input?.payload?.webhook,
    input?.payload?.message?.webhook, // scenario-runner trigger sugar nests under .message
    input?.event?.payload?.webhook,
    input?.webhook,
  ];
  for (const c of candidates) {
    if (!c || typeof c !== "object" || Array.isArray(c)) continue;
    const hasBody = c.bodyRaw !== undefined || c.bodyParsed !== undefined;
    if (hasBody && typeof c.headers === "object") return c;
  }
  return null;
}

// ---------------------------------------------------------------------------
// shapeSubmission — turn the normalised webhook (id + eventType + body) into
// the flow's domain object, validating as we go. Returns
// { ok, submission } on success or { ok:false, code, reason } on a malformed
// event so the artifact can reject with a structured code.
//
// `wh` is the result of normaliseWebhook(rt, ...): { ok, id, eventType, body }.
// ---------------------------------------------------------------------------

export function shapeSubmission(wh) {
  if (!wh || typeof wh !== "object" || wh.ok !== true) {
    return { ok: false, code: "MALFORMED_WEBHOOK", reason: wh?.reason ?? "webhook did not normalise" };
  }
  const eventType = typeof wh.eventType === "string" ? wh.eventType.trim() : "";
  if (!eventType) {
    return { ok: false, code: "MISSING_EVENT_TYPE", reason: "no event type on the webhook" };
  }
  const body = wh.body && typeof wh.body === "object" ? wh.body : {};
  const formId = firstString(body.form_id, body.formId, body.form?.id);
  if (!formId) {
    return { ok: false, code: "MISSING_FORM_ID", reason: "no form id in the webhook body" };
  }
  return {
    ok: true,
    submission: {
      eventId: String(wh.id),
      eventType,
      formId,
      listId: firstString(body.list_id, body.listId, body.list?.id) ?? null,
      submittedAt: firstString(body.submitted_at, body.submittedAt) ?? null,
    },
  };
}

/**
 * Decide whether an event type is one the flow acts on. Unknown and
 * known-but-inert types are both "ignore" — the difference is only how the
 * artifact logs it. Pure decision.
 */
export function isActionable(eventType) {
  return ACTIONABLE_EVENT_TYPES.includes(eventType);
}

/**
 * Classify an event type for logging / acknowledgement: "actionable",
 * "ignored" (known but inert), or "unknown".
 */
export function classifyEventType(eventType) {
  if (ACTIONABLE_EVENT_TYPES.includes(eventType)) return "actionable";
  if (KNOWN_EVENT_TYPES.includes(eventType)) return "ignored";
  return "unknown";
}

/**
 * Human-readable one-liner for notifying the operator that a form was
 * submitted. Pure formatting.
 */
export function summariseSubmission(submission) {
  const list = submission.listId ? ` (list: ${submission.listId})` : "";
  return `New submission on form "${submission.formId}"${list}. Event ${submission.eventId}.`;
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

function firstString(...vals) {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number") return String(v);
  }
  return null;
}
