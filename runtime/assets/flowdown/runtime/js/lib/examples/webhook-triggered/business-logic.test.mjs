// Unit tests for the PURE business logic. No runtime, no IO — just rules.
// Run: node --test business-logic.test.mjs   (or: node business-logic.test.mjs)
//
// This is the separation payoff: the rules most likely to be wrong (which
// event types matter, what counts as a well-formed submission, where the
// webhook envelope hides) are tested directly, fast, with no mocks.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  extractWebhookEnvelope,
  shapeSubmission,
  isActionable,
  classifyEventType,
  summariseSubmission,
  ACTIONABLE_EVENT_TYPES,
  KNOWN_EVENT_TYPES,
} from "./business-logic.mjs";

const envelope = (bodyParsed, extra = {}) => ({
  name: "form-events",
  headers: { "content-type": "application/json" },
  bodyRaw: JSON.stringify(bodyParsed),
  bodyParsed,
  sourceIp: "203.0.113.5",
  receivedAt: "2026-05-22T10:00:00.000Z",
  ...extra,
});

test("extractWebhookEnvelope finds the envelope in the production shape", () => {
  const env = envelope({ event_type: "form.submitted", form_id: "contact_alice" });
  const input = { payload: { webhook: env } };
  assert.equal(extractWebhookEnvelope(input), env);
});

test("extractWebhookEnvelope finds the envelope under scenario-runner trigger sugar", () => {
  const env = envelope({ event_type: "form.submitted", form_id: "contact_alice" });
  const input = { payload: { message: { webhook: env } } };
  assert.equal(extractWebhookEnvelope(input), env);
});

test("extractWebhookEnvelope returns null when nothing carries a body+headers", () => {
  assert.equal(extractWebhookEnvelope({}), null);
  assert.equal(extractWebhookEnvelope({ payload: { webhook: { name: "x" } } }), null); // no body
  assert.equal(extractWebhookEnvelope({ payload: { webhook: { bodyParsed: {} } } }), null); // no headers
  assert.equal(extractWebhookEnvelope(null), null);
});

test("shapeSubmission builds the domain object from a normalised webhook", () => {
  const wh = {
    ok: true, kind: "webhook", id: "evt_123", eventType: "form.submitted",
    body: { event_id: "evt_123", event_type: "form.submitted", form_id: "contact_alice", list_id: "list_main", submitted_at: "2026-05-22T10:00:00.000Z" },
  };
  const r = shapeSubmission(wh);
  assert.equal(r.ok, true);
  assert.deepEqual(r.submission, {
    eventId: "evt_123", eventType: "form.submitted", formId: "contact_alice",
    listId: "list_main", submittedAt: "2026-05-22T10:00:00.000Z",
  });
});

test("shapeSubmission tolerates camelCase + nested form/list ids and a missing list", () => {
  const wh = { ok: true, id: "evt_9", eventType: "form.submitted", body: { formId: "contact_bob", form: { id: "ignored_because_formId_wins" } } };
  const r = shapeSubmission(wh);
  assert.equal(r.ok, true);
  assert.equal(r.submission.formId, "contact_bob");
  assert.equal(r.submission.listId, null);
  assert.equal(r.submission.submittedAt, null);
});

test("shapeSubmission rejects a webhook that did not normalise", () => {
  const r = shapeSubmission({ ok: false, reason: "no id extracted" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "MALFORMED_WEBHOOK");
  assert.equal(r.reason, "no id extracted");
});

test("shapeSubmission rejects a missing event type and a missing form id", () => {
  assert.equal(shapeSubmission({ ok: true, id: "e", eventType: "", body: { form_id: "f" } }).code, "MISSING_EVENT_TYPE");
  assert.equal(shapeSubmission({ ok: true, id: "e", eventType: "form.submitted", body: {} }).code, "MISSING_FORM_ID");
});

test("isActionable / classifyEventType separate actionable, ignored, unknown", () => {
  assert.equal(isActionable("form.submitted"), true);
  assert.equal(isActionable("form.viewed"), false);
  assert.equal(isActionable("totally.unknown"), false);

  assert.equal(classifyEventType("form.submitted"), "actionable");
  assert.equal(classifyEventType("form.viewed"), "ignored");
  assert.equal(classifyEventType("form.partial"), "ignored");
  assert.equal(classifyEventType("totally.unknown"), "unknown");

  // sanity: actionable types are a subset of known types
  for (const t of ACTIONABLE_EVENT_TYPES) assert.ok(KNOWN_EVENT_TYPES.includes(t));
});

test("summariseSubmission formats with and without a list", () => {
  assert.equal(
    summariseSubmission({ eventId: "evt_1", formId: "contact_alice", listId: "list_main" }),
    'New submission on form "contact_alice" (list: list_main). Event evt_1.',
  );
  assert.equal(
    summariseSubmission({ eventId: "evt_2", formId: "contact_bob", listId: null }),
    'New submission on form "contact_bob". Event evt_2.',
  );
});
