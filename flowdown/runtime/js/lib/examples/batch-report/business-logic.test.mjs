// Unit tests for the PURE business logic. No runtime, no IO — just rules.
// Run: node --test flowdown/runtime/js/lib/examples/batch-report/business-logic.test.mjs
//
// This is the separation payoff: the rules most likely to be wrong (what is
// a processable ticket, how a batch rolls up into a digest) are tested
// directly, fast, with no mocks.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CATEGORIES,
  validateTicket,
  normaliseClassification,
  tallyCategories,
  buildDigest,
} from "./business-logic.mjs";

test("validateTicket accepts a well-formed ticket", () => {
  const r = validateTicket({ id: "TCK-1", subject: "Cannot log in", body: "Login page errors out." });
  assert.equal(r.valid, true);
  assert.deepEqual(r.errors, []);
});

test("validateTicket rejects empty id / subject / body", () => {
  assert.equal(validateTicket({ id: "  ", subject: "x", body: "y" }).valid, false);
  assert.equal(validateTicket({ id: "TCK-1", subject: "", body: "y" }).valid, false);
  assert.equal(validateTicket({ id: "TCK-1", subject: "x", body: "  " }).valid, false);
  assert.equal(validateTicket(null).valid, false);
});

test("normaliseClassification keeps known values, defaults unknown ones", () => {
  assert.deepEqual(
    normaliseClassification({ category: "billing", priority: "high" }),
    { category: "billing", priority: "high" },
  );
  assert.deepEqual(
    normaliseClassification({ category: "spaceship", priority: "urgent" }),
    { category: "other", priority: "normal" },
  );
  assert.deepEqual(normaliseClassification(null), { category: "other", priority: "normal" });
});

test("tallyCategories counts per category and per priority", () => {
  const classified = [
    { category: "billing", priority: "high" },
    { category: "billing", priority: "low" },
    { category: "bug", priority: "normal" },
    { category: "other", priority: "high" },
  ];
  const t = tallyCategories(classified);
  assert.equal(t.byCategory.billing, 2);
  assert.equal(t.byCategory.bug, 1);
  assert.equal(t.byCategory.howto, 0);
  assert.equal(t.byCategory.other, 1);
  assert.equal(t.byPriority.high, 2);
  assert.equal(t.byPriority.low, 1);
  assert.equal(t.byPriority.normal, 1);
});

test("tallyCategories tolerates an empty / missing list", () => {
  const t = tallyCategories([]);
  for (const c of CATEGORIES) assert.equal(t.byCategory[c], 0);
  assert.deepEqual(tallyCategories(undefined).byPriority, { low: 0, normal: 0, high: 0 });
});

test("buildDigest reports counts and lists failures", () => {
  const summary = {
    total: 3, ok: 2, failed: 1,
    results: [
      { category: "billing", priority: "high" },
      { category: "howto", priority: "low" },
    ],
    errors: [{ index: 2, step: "validate", error: "invalid ticket: body is empty" }],
  };
  const digest = buildDigest(summary, "2026-05-22");
  assert.match(digest, /Support ticket digest — 2026-05-22/);
  assert.match(digest, /Processed 2\/3 tickets \(1 failed\)/);
  assert.match(digest, /billing: 1/);
  assert.match(digest, /howto: 1/);
  assert.match(digest, /High priority: 1/);
  assert.match(digest, /item 2 \(step validate\): invalid ticket: body is empty/);
});

test("buildDigest omits the failures section when nothing failed", () => {
  const summary = {
    total: 1, ok: 1, failed: 0,
    results: [{ category: "bug", priority: "normal" }],
    errors: [],
  };
  const digest = buildDigest(summary, "2026-05-22");
  assert.match(digest, /Processed 1\/1 tickets \(0 failed\)/);
  assert.doesNotMatch(digest, /Failures:/);
});
