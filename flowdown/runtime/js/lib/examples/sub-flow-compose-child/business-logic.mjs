// REFERENCE: business-logic.mjs (child) — PURE domain logic.
//
// The child flow's job is one pure computation: turn a shipping request
// into a quote. All the rules live here as pure functions — no `rt`, no IO,
// no awaits, no env — so they are trivially unit-testable (see
// business-logic.test.mjs). The artifact stays a thin direct-callable shell
// that validates input, calls these, and returns the result.

// --- the domain model ----------------------------------------------------
// A "QuoteInput" is what the caller (parent flow OR a direct invocation)
// hands in. A "Quote" is the structured result the child returns via
// rt.result. Documented here as the single source of truth.
//
//   QuoteInput = {
//     weightKg: number,    // parcel weight, > 0
//     distanceKm: number,  // shipping distance, > 0
//     priority: "standard" | "express",  // service level (default "standard")
//   }
//
//   Quote = {
//     ok: true,
//     quoteId: string,     // "QUOTE-..." stable id
//     costMinor: number,   // total cost in minor units (pence)
//     currency: "GBP",
//     etaDays: number,     // estimated delivery in working days
//     breakdown: { baseMinor, weightMinor, distanceMinor, priorityMultiplier },
//   }

// Tariff constants — kept here (not config) because they ARE the domain
// rules this flow encodes. A real flow would lift these to bindings.json.
const BASE_MINOR = 500;          // £5.00 flat handling
const PER_KG_MINOR = 120;        // £1.20 per kg
const PER_KM_MINOR = 3;          // £0.03 per km
const PRIORITY = {
  standard: { multiplier: 1.0, etaDays: 5 },
  express:  { multiplier: 1.8, etaDays: 2 },
};

/**
 * Validate the quote input before computing. Returns { valid, errors }.
 * Mirrors validateExtractedRequest in the reference flow: the artifact
 * logs errors and bails if invalid.
 */
export function validateQuoteInput(input) {
  const errors = [];
  if (!input || typeof input !== "object") {
    return { valid: false, errors: ["input is not an object"] };
  }
  if (typeof input.weightKg !== "number" || !Number.isFinite(input.weightKg)) {
    errors.push("weightKg is not a finite number");
  } else if (input.weightKg <= 0) {
    errors.push("weightKg must be positive");
  }
  if (typeof input.distanceKm !== "number" || !Number.isFinite(input.distanceKm)) {
    errors.push("distanceKm is not a finite number");
  } else if (input.distanceKm <= 0) {
    errors.push("distanceKm must be positive");
  }
  if (input.priority != null && !(input.priority in PRIORITY)) {
    errors.push(`priority must be one of ${Object.keys(PRIORITY).join(", ")}`);
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Compute a shipping quote from validated input. Pure: same input always
 * yields the same quote (the quoteId is derived from the inputs, NOT from
 * Date.now(), so the computation is deterministic and unit-testable).
 */
export function computeQuote(input) {
  const priority = input.priority ?? "standard";
  const tier = PRIORITY[priority];
  const weightMinor = Math.round(input.weightKg * PER_KG_MINOR);
  const distanceMinor = Math.round(input.distanceKm * PER_KM_MINOR);
  const subtotal = BASE_MINOR + weightMinor + distanceMinor;
  const costMinor = Math.round(subtotal * tier.multiplier);
  return {
    ok: true,
    quoteId: buildQuoteId(input, priority),
    costMinor,
    currency: "GBP",
    etaDays: tier.etaDays,
    breakdown: {
      baseMinor: BASE_MINOR,
      weightMinor,
      distanceMinor,
      priorityMultiplier: tier.multiplier,
    },
  };
}

/**
 * Deterministic id from the inputs — keeps computeQuote pure (no clock).
 * A real flow could fold in a request id from the caller's metadata.
 */
export function buildQuoteId(input, priority) {
  const seed = `${input.weightKg}:${input.distanceKm}:${priority}`;
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return `QUOTE-${hash.toString(36).toUpperCase()}`;
}
