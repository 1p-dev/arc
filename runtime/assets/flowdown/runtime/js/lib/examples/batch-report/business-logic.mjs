// REFERENCE: business-logic.mjs — PURE domain logic for batch-report.
//
// Separation of concerns: this module holds the flow's BUSINESS RULES as
// pure functions. No `rt`, no IO, no awaits, no env. Everything here is
// deterministic and trivially unit-testable (see business-logic.test.mjs).
//
// Why separate: the artifact (orchestration) drives the runtime and is hard
// to unit-test. The rules — what counts as a processable ticket, how a
// classification rolls up into a tally, how the digest reads — are the part
// most likely to be wrong AND the easiest to test in isolation. Keep them
// here, test them directly, and the artifact stays a thin trigger handler
// that wires the Pipeline to these rules.

// --- the domain model ----------------------------------------------------
// A "Ticket" is the raw item fetched at the start of the batch. A
// "ClassifiedTicket" is what falls out of the Pipeline once the LLM has
// labelled it. Documented here as the single source of truth.
//
//   Ticket = {
//     id: string,            // "TCK-..." stable id
//     subject: string,       // one-line summary of the request
//     body: string,          // the customer's message text
//   }
//
//   ClassifiedTicket = Ticket & {
//     category: "billing" | "bug" | "howto" | "other",
//     priority: "low" | "normal" | "high",
//   }

// The categories the digest tallies. Kept here so the rules and the artifact
// agree on one list (the artifact threads it into the LLM schema).
export const CATEGORIES = ["billing", "bug", "howto", "other"];

/**
 * Validate a raw ticket fetched at the start of the batch. Returns
 * { valid, errors }. The Pipeline's first step throws on an invalid item so
 * it lands in the batch's `errors` array and the batch continues.
 */
export function validateTicket(ticket) {
  const errors = [];
  if (!ticket || typeof ticket !== "object") {
    return { valid: false, errors: ["ticket is not an object"] };
  }
  if (typeof ticket.id !== "string" || !ticket.id.trim()) {
    errors.push("id is empty");
  }
  if (typeof ticket.subject !== "string" || !ticket.subject.trim()) {
    errors.push("subject is empty");
  }
  if (typeof ticket.body !== "string" || !ticket.body.trim()) {
    errors.push("body is empty");
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Normalise the LLM's classification to the known category/priority sets.
 * Unknown values fall back to safe defaults so one odd LLM answer never
 * breaks the tally. Pure shaping.
 */
export function normaliseClassification(raw) {
  const category = CATEGORIES.includes(raw?.category) ? raw.category : "other";
  const priority = ["low", "normal", "high"].includes(raw?.priority) ? raw.priority : "normal";
  return { category, priority };
}

/**
 * Tally a list of classified tickets into per-category and per-priority
 * counts. Pure reduce — the digest text is derived from this.
 */
export function tallyCategories(classified) {
  const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
  const byPriority = { low: 0, normal: 0, high: 0 };
  for (const t of classified ?? []) {
    if (t?.category in byCategory) byCategory[t.category] += 1;
    if (t?.priority in byPriority) byPriority[t.priority] += 1;
  }
  return { byCategory, byPriority };
}

/**
 * Build the operator digest from the batch summary the Pipeline returned.
 * `summary` is { total, ok, failed, results, errors } (Pipeline shape);
 * `dateLabel` is the run's date for the heading. Pure string assembly so it
 * is unit-tested without touching the runtime.
 */
export function buildDigest(summary, dateLabel) {
  const tally = tallyCategories(summary.results);
  const lines = [];
  lines.push(`Support ticket digest — ${dateLabel}`);
  lines.push("");
  lines.push(`Processed ${summary.ok}/${summary.total} tickets (${summary.failed} failed).`);
  lines.push("");
  lines.push("By category:");
  for (const c of CATEGORIES) {
    lines.push(`  ${c}: ${tally.byCategory[c]}`);
  }
  lines.push("");
  lines.push(`High priority: ${tally.byPriority.high}`);
  if (summary.failed > 0) {
    lines.push("");
    lines.push("Failures:");
    for (const e of summary.errors) {
      lines.push(`  item ${e.index} (step ${e.step}): ${e.error}`);
    }
  }
  return lines.join("\n");
}
