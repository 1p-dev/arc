// Unit tests for the PURE business logic. No runtime, no IO — just rules.
// Run: node --test flowdown/runtime/js/lib/examples/approval-request/business-logic.test.mjs
//
// This is the separation payoff: the rules most likely to be wrong are
// tested directly, fast, with no mocks.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  validateExtractedRequest,
  requiresEscalation,
  buildReimbursementPayload,
  summariseDecision,
} from "./business-logic.mjs";

test("validateExtractedRequest accepts a well-formed request", () => {
  const r = validateExtractedRequest({ summary: "New monitor", amount: 200 });
  assert.equal(r.valid, true);
  assert.deepEqual(r.errors, []);
});

test("validateExtractedRequest rejects empty summary", () => {
  const r = validateExtractedRequest({ summary: "  ", amount: 200 });
  assert.equal(r.valid, false);
  assert.ok(r.errors.includes("summary is empty"));
});

test("validateExtractedRequest rejects non-positive / non-finite amount", () => {
  assert.equal(validateExtractedRequest({ summary: "x", amount: 0 }).valid, false);
  assert.equal(validateExtractedRequest({ summary: "x", amount: -5 }).valid, false);
  assert.equal(validateExtractedRequest({ summary: "x", amount: NaN }).valid, false);
  assert.equal(validateExtractedRequest({ summary: "x", amount: "10" }).valid, false);
});

test("requiresEscalation compares against the threshold", () => {
  assert.equal(requiresEscalation(1500, 1000), true);
  assert.equal(requiresEscalation(500, 1000), false);
  assert.equal(requiresEscalation(1000, 1000), false); // strictly greater
});

test("buildReimbursementPayload converts money to minor units", () => {
  const p = buildReimbursementPayload({ ref: "REQ-1", requesterId: "alice@example.com", summary: "Monitor", amount: 200.5 });
  assert.equal(p.reference, "REQ-1");
  assert.equal(p.payee, "alice@example.com");
  assert.equal(p.amountMinor, 20050);
  assert.equal(p.currency, "GBP");
});

test("summariseDecision formats approved + rejected with optional reason", () => {
  const req = { summary: "Monitor" };
  assert.equal(summariseDecision(req, "approved"), 'Your request "Monitor" was approved.');
  assert.equal(summariseDecision(req, "rejected", "over budget"), 'Your request "Monitor" was rejected. (over budget)');
});
