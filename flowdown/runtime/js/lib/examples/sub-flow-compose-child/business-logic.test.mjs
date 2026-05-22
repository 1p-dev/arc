// Unit tests for the PURE child business logic. No runtime, no IO — rules.
// Run: node business-logic.test.mjs   (or: node --test business-logic.test.mjs)
//
// The separation payoff: the quote maths most likely to be wrong is tested
// directly, fast, with no mocks.

import { test } from "node:test";
import assert from "node:assert/strict";

import { validateQuoteInput, computeQuote, buildQuoteId } from "./business-logic.mjs";

test("validateQuoteInput accepts a well-formed input", () => {
  const r = validateQuoteInput({ weightKg: 5, distanceKm: 200, priority: "standard" });
  assert.equal(r.valid, true);
  assert.deepEqual(r.errors, []);
});

test("validateQuoteInput allows omitted priority (default applied later)", () => {
  const r = validateQuoteInput({ weightKg: 5, distanceKm: 200 });
  assert.equal(r.valid, true);
});

test("validateQuoteInput rejects non-positive / non-finite weight + distance", () => {
  assert.equal(validateQuoteInput({ weightKg: 0, distanceKm: 200 }).valid, false);
  assert.equal(validateQuoteInput({ weightKg: -1, distanceKm: 200 }).valid, false);
  assert.equal(validateQuoteInput({ weightKg: 5, distanceKm: NaN }).valid, false);
  assert.equal(validateQuoteInput({ weightKg: "5", distanceKm: 200 }).valid, false);
});

test("validateQuoteInput rejects an unknown priority", () => {
  const r = validateQuoteInput({ weightKg: 5, distanceKm: 200, priority: "overnight" });
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.includes("priority")));
});

test("computeQuote: standard tier maths is correct", () => {
  // base 500 + 5kg*120 + 200km*3 = 500 + 600 + 600 = 1700; multiplier 1.0
  const q = computeQuote({ weightKg: 5, distanceKm: 200, priority: "standard" });
  assert.equal(q.ok, true);
  assert.equal(q.costMinor, 1700);
  assert.equal(q.currency, "GBP");
  assert.equal(q.etaDays, 5);
  assert.equal(q.breakdown.weightMinor, 600);
  assert.equal(q.breakdown.distanceMinor, 600);
});

test("computeQuote: express tier applies the multiplier and faster ETA", () => {
  // subtotal 1700 * 1.8 = 3060; eta 2 days
  const q = computeQuote({ weightKg: 5, distanceKm: 200, priority: "express" });
  assert.equal(q.costMinor, 3060);
  assert.equal(q.etaDays, 2);
  assert.equal(q.breakdown.priorityMultiplier, 1.8);
});

test("computeQuote: defaults priority to standard when omitted", () => {
  const q = computeQuote({ weightKg: 5, distanceKm: 200 });
  assert.equal(q.etaDays, 5);
  assert.equal(q.breakdown.priorityMultiplier, 1.0);
});

test("buildQuoteId is deterministic for the same inputs", () => {
  const a = buildQuoteId({ weightKg: 5, distanceKm: 200 }, "standard");
  const b = buildQuoteId({ weightKg: 5, distanceKm: 200 }, "standard");
  const c = buildQuoteId({ weightKg: 6, distanceKm: 200 }, "standard");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^QUOTE-/);
});
