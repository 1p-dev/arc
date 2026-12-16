import test from "node:test";
import assert from "node:assert/strict";
import {
  formatNotification,
  isExpectedSender,
  messageDedupeKey,
  validateClassification,
} from "./business-logic.mjs";

test("expected automated sender matching is case-insensitive and exact", () => {
  assert.equal(isExpectedSender("Notifications@Example.com", ["notifications@example.com"]), true);
  assert.equal(isExpectedSender("attacker@example.com", ["notifications@example.com"]), false);
});

test("classification requires a known kind and a summary for relevant messages", () => {
  assert.equal(validateClassification({ kind: "urgent", summary: "Build failed" }).valid, true);
  assert.equal(validateClassification({ kind: "irrelevant" }).valid, true);
  assert.equal(validateClassification({ kind: "ordinary", summary: "" }).valid, false);
  assert.equal(validateClassification({ kind: "unknown", summary: "x" }).valid, false);
});

test("dedupe prefers message id and falls back to stable content", () => {
  const withId = {
    raw: { payload: { message: { messageId: "<evt-1@example.com>" } } },
  };
  assert.equal(messageDedupeKey(withId), "message:<evt-1@example.com>");

  const input = {
    channel: "email",
    accountId: "default",
    senderId: "notifications@example.com",
    subject: "Build",
    text: "Passed",
  };
  assert.equal(messageDedupeKey(input), messageDedupeKey({ ...input }));
});

test("urgent and ordinary notifications have distinct urgency and subjects", () => {
  const urgent = formatNotification({
    classification: { kind: "urgent", summary: "Production failed" },
    senderId: "notifications@example.com",
    subject: "Deploy",
    urgentSubject: "Action needed",
    ordinarySubject: "Update",
  });
  const ordinary = formatNotification({
    classification: { kind: "ordinary", summary: "Build passed" },
    senderId: "notifications@example.com",
    subject: "Build",
    urgentSubject: "Action needed",
    ordinarySubject: "Update",
  });
  assert.equal(urgent.urgency, "high");
  assert.match(urgent.subject, /^Action needed:/);
  assert.equal(ordinary.urgency, "normal");
  assert.match(ordinary.subject, /^Update:/);
});
