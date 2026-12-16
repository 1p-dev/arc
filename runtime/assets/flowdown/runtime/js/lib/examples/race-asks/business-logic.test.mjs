// Unit tests for the PURE business logic. No runtime, no IO — just rules.
// Run: node --test flowdown/runtime/js/lib/examples/race-asks/business-logic.test.mjs
//
// The separation payoff: the decide-winner logic — the part of the race
// shape most likely to be wrong — is tested directly, fast, with no mocks.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  validateExtractedIncident,
  decideWinner,
  preferredOnSimultaneous,
  shapeOutcome,
  summariseTriage,
} from "./business-logic.mjs";

test("validateExtractedIncident accepts a well-formed incident", () => {
  const r = validateExtractedIncident({ summary: "API returning 500s" });
  assert.equal(r.valid, true);
  assert.deepEqual(r.errors, []);
});

test("validateExtractedIncident rejects empty / missing summary", () => {
  assert.equal(validateExtractedIncident({ summary: "  " }).valid, false);
  assert.equal(validateExtractedIncident({}).valid, false);
  assert.equal(validateExtractedIncident(null).valid, false);
});

const IDS = { operatorCorrelationId: "INC-1:operator", agentCorrelationId: "INC-1:agent" };

test("decideWinner picks the operator when its correlationId resolves", () => {
  const r = decideWinner({ correlationId: "INC-1:operator", payload: { severity: "high", action: "page DB team" } }, IDS);
  assert.equal(r.ok, true);
  assert.equal(r.winner, "operator");
  assert.equal(r.correlationId, "INC-1:operator");
  assert.deepEqual(r.payload, { severity: "high", action: "page DB team" });
});

test("decideWinner picks the agent when its correlationId resolves", () => {
  const r = decideWinner({ correlationId: "INC-1:agent", payload: { severity: "low", action: "monitor" } }, IDS);
  assert.equal(r.ok, true);
  assert.equal(r.winner, "agent");
});

test("decideWinner fails cleanly on a missing / unknown correlationId", () => {
  assert.equal(decideWinner({ payload: {} }, IDS).ok, false);              // no correlationId
  assert.equal(decideWinner(null, IDS).ok, false);                        // no event
  assert.equal(decideWinner({ correlationId: "INC-9:other" }, IDS).ok, false); // unknown id
});

test("preferredOnSimultaneous: operator wins ties", () => {
  assert.equal(preferredOnSimultaneous(["agent", "operator"]), "operator");
  assert.equal(preferredOnSimultaneous(["operator"]), "operator");
  assert.equal(preferredOnSimultaneous(["agent"]), "agent");
  assert.equal(preferredOnSimultaneous([]), null);
});

test("shapeOutcome produces a uniform outcome regardless of winner", () => {
  const incident = { ref: "INC-1", summary: "API down" };
  const opOutcome = shapeOutcome("operator", { severity: "critical", action: "failover" }, incident);
  const agOutcome = shapeOutcome("agent", { severity: "critical", action: "failover" }, incident);
  assert.deepEqual(
    { ...opOutcome, decidedBy: undefined },
    { ...agOutcome, decidedBy: undefined },
  );
  assert.equal(opOutcome.decidedBy, "operator");
  assert.equal(agOutcome.decidedBy, "agent");
  assert.equal(opOutcome.ref, "INC-1");
});

test("shapeOutcome tolerates a malformed racer payload", () => {
  const o = shapeOutcome("agent", null, { ref: "INC-2", summary: "x" });
  assert.equal(o.severity, "unknown");
  assert.equal(o.action, "no action specified");
});

test("summariseTriage names the right party", () => {
  assert.match(summariseTriage(shapeOutcome("operator", { severity: "high", action: "fix" }, { summary: "DB" })), /on-call engineer/);
  assert.match(summariseTriage(shapeOutcome("agent", { severity: "low", action: "watch" }, { summary: "DB" })), /automated triage agent/);
});
