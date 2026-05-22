// Unit tests for the PURE parent business logic. No runtime, no IO — rules.
// Run: node business-logic.test.mjs   (or: node --test business-logic.test.mjs)
//
// These cover the two halves of the parent->child CONTRACT: shaping the
// child input, and interpreting the child result.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  validateExtractedRequest,
  buildChildInput,
  interpretChildResult,
  summariseOutcome,
  formatMoney,
} from "./business-logic.mjs";

test("validateExtractedRequest accepts a well-formed request", () => {
  const r = validateExtractedRequest({ weightKg: 5, distanceKm: 200, priority: "express" });
  assert.equal(r.valid, true);
  assert.deepEqual(r.errors, []);
});

test("validateExtractedRequest rejects non-positive weight / distance", () => {
  assert.equal(validateExtractedRequest({ weightKg: 0, distanceKm: 200 }).valid, false);
  assert.equal(validateExtractedRequest({ weightKg: 5, distanceKm: -3 }).valid, false);
  assert.equal(validateExtractedRequest({ weightKg: "5", distanceKm: 200 }).valid, false);
});

test("validateExtractedRequest rejects an unknown priority", () => {
  const r = validateExtractedRequest({ weightKg: 5, distanceKm: 200, priority: "overnight" });
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.includes("priority")));
});

test("buildChildInput maps the request to the child's typed input", () => {
  const input = buildChildInput({ weightKg: 5, distanceKm: 200, priority: "express" });
  assert.deepEqual(input, { weightKg: 5, distanceKm: 200, priority: "express" });
});

test("buildChildInput defaults an unknown/absent priority to standard", () => {
  assert.equal(buildChildInput({ weightKg: 5, distanceKm: 200 }).priority, "standard");
  assert.equal(buildChildInput({ weightKg: 5, distanceKm: 200, priority: "bogus" }).priority, "standard");
});

test("interpretChildResult: a valid quote is interpreted as quoted", () => {
  const r = interpretChildResult({ ok: true, quoteId: "QUOTE-X", costMinor: 1700, currency: "GBP", etaDays: 5 });
  assert.equal(r.ok, true);
  assert.equal(r.outcome, "quoted");
  assert.equal(r.quoteId, "QUOTE-X");
  assert.equal(r.costMinor, 1700);
  assert.equal(r.etaDays, 5);
});

test("interpretChildResult: a failed child result is interpreted as child_failed", () => {
  const r = interpretChildResult({ ok: false, code: "INVALID_INPUT", reason: "weightKg must be positive" });
  assert.equal(r.ok, false);
  assert.equal(r.outcome, "child_failed");
  assert.equal(r.reason, "weightKg must be positive");
});

test("interpretChildResult: null or shape-broken result is child_failed", () => {
  assert.equal(interpretChildResult(null).outcome, "child_failed");
  assert.equal(interpretChildResult({ ok: true }).outcome, "child_failed"); // missing quote fields
});

test("summariseOutcome: success combines request + child quote", () => {
  const request = { requesterId: "ops@example.com", weightKg: 5, distanceKm: 200, priority: "standard" };
  const interpreted = interpretChildResult({ ok: true, quoteId: "QUOTE-X", costMinor: 1700, currency: "GBP", etaDays: 5 });
  const s = summariseOutcome(request, interpreted);
  assert.match(s, /QUOTE-X/);
  assert.match(s, /£17\.00/);
  assert.match(s, /5kg over 200km/);
  assert.match(s, /ETA 5 working days/);
});

test("summariseOutcome: failure reports the child reason", () => {
  const request = { requesterId: "ops@example.com", weightKg: 5, distanceKm: 200, priority: "standard" };
  const interpreted = interpretChildResult({ ok: false, reason: "child reported failure" });
  const s = summariseOutcome(request, interpreted);
  assert.match(s, /FAILED/);
  assert.match(s, /child reported failure/);
});

test("formatMoney renders minor units with the currency symbol", () => {
  assert.equal(formatMoney(1700, "GBP"), "£17.00");
  assert.equal(formatMoney(3060, "GBP"), "£30.60");
  assert.equal(formatMoney(500, "USD"), "USD 5.00");
});
