// REFERENCE scenarios.test.mjs (v5) — for race-asks.
//
// Copy this shape. flow_build runs `node scenarios.test.mjs` before smoke
// and rejects the build if it exits non-zero. Each scenario drives the real
// artifact in test mode and asserts on what the primitives + the race helper
// recorded.
//
// The race shape under test: wake 1 fires BOTH asks and suspends on an
// any_of wait; wake 2 delivers a synthetic ask.completed carrying the
// WINNER'S correlationId. In test mode the asks aren't fired externally —
// the incident ref (and therefore both correlation ids) is deterministic
// (INC-<reporter>), so the scenario can name the winner's correlationId
// directly. The artifact reads it on resume and branches on the winner.

import { ScenarioRunner } from "flowdown-runtime/scenario-runner";
import { main } from "./artifact.mjs";
import { __test as raceTest } from "flowdown-runtime/race";

const runner = new ScenarioRunner({ main });

// Deterministic correlation ids the artifact mints in test mode, per reporter.
const opCid = (reporter) => `INC-${reporter.replace(/[^A-Za-z0-9]/g, "_")}:human`;
const agCid = (reporter) => `INC-${reporter.replace(/[^A-Za-z0-9]/g, "_")}:agent`;

// A completed ask event for a given correlationId + payload.
const won = (correlationId, payload) => ({
  reason: "resume",
  resumeEvent: { event: { kind: "ask.completed", correlationId, payload } },
});

runner.scenario("operator wins: human triages first, reporter told operator decided", (t) => {
  raceTest.reset();
  const reporter = "alice@example.com";
  t.feedAgent("router", "route", { kind: "new_incident" });
  t.feedAgent("router", "extract", { summary: "checkout API returning 500s" });
  return {
    wakes: [
      // wake 1: report arrives -> route, extract, fire BOTH asks, suspend on any_of
      { channel: "email", senderId: reporter, text: "checkout is throwing 500s for everyone" },
      // wake 2: the on-call human answered first
      won(opCid(reporter), { severity: "critical", action: "roll back the last deploy" }),
    ],
    expect: (x) => {
      x.usedLlmRouter("router");
      x.routedVia("triaged");
      x.resultContains({ ok: true, winner: "operator", severity: "critical" });
      x.sent("reporter", /operator/i);            // reporter told who decided
      x.notSent(/checkout is throwing 500s/);     // never echoes raw inbound
    },
  };
});

runner.scenario("agent wins: auto-triage answers first, reporter told agent decided", (t) => {
  raceTest.reset();
  const reporter = "bob@example.com";
  t.feedAgent("router", "route", { kind: "new_incident" });
  t.feedAgent("router", "extract", { summary: "dashboard latency spike" });
  return {
    wakes: [
      { channel: "email", senderId: reporter, text: "the dashboard is really slow right now" },
      // wake 2: the auto-triage agent answered first
      won(agCid(reporter), { severity: "medium", action: "scale out the web tier" }),
    ],
    expect: (x) => {
      x.routedVia("triaged");
      x.resultContains({ ok: true, winner: "agent", severity: "medium" });
      x.sent("reporter", /agent/i);
    },
  };
});

runner.scenario("both arrive: only the FIRST winner acts; the slower duplicate is ignored", (t) => {
  // Operator is fired first, so on a tie the operator's answer is the one
  // the runtime delivers first. Here we model the operator winning, then the
  // agent's late completion arriving as a SECOND resume — it must be ignored
  // (idempotency ledger), and the recorded winner stays the operator.
  raceTest.reset();
  const reporter = "carol@example.com";
  t.feedAgent("router", "route", { kind: "new_incident" });
  t.feedAgent("router", "extract", { summary: "payments webhook backlog" });
  return {
    wakes: [
      { channel: "email", senderId: reporter, text: "payments webhooks are backing up" },
      won(opCid(reporter), { severity: "high", action: "drain the queue manually" }),   // operator wins
      won(agCid(reporter), { severity: "low", action: "wait it out" }),                  // late agent — ignored
    ],
    expect: (x) => {
      x.routedVia("already_triaged");                          // final wake short-circuits
      x.resultContains({ ok: true, winner: "operator" });      // operator stays the winner
    },
  };
});

runner.scenario("non-incident message: operator gets an FYI, no race fired", (t) => {
  raceTest.reset();
  t.feedAgent("router", "route", { kind: "question" });
  return {
    trigger: { channel: "email", senderId: "dave@example.com", text: "what's our incident SLA again?" },
    expect: (x) => {
      x.usedLlmRouter("router");
      x.routedVia("question");
      x.observed(
        () => raceTest.observe({ kind: "fire" }).length === 0,
        "no race fired for a non-incident",
      );
    },
  };
});

runner.scenario("race actually fires two asks on a real incident (helper observation)", (t) => {
  raceTest.reset();
  const reporter = "erin@example.com";
  t.feedAgent("router", "route", { kind: "new_incident" });
  t.feedAgent("router", "extract", { summary: "login service flapping" });
  return {
    wakes: [
      { channel: "email", senderId: reporter, text: "login keeps failing intermittently" },
    ],
    expect: (x) => {
      x.routedVia("racing");
      x.observed(
        () => {
          const fires = raceTest.observe({ kind: "fire" });
          return fires.length === 2
            && fires.some((f) => f.racer === "human")
            && fires.some((f) => f.racer === "agent");
        },
        "exactly two asks fired (operator + agent)",
      );
      x.observed(
        () => raceTest.observe({ kind: "await" }).length === 1,
        "a single any_of await registered over both correlations",
      );
    },
  };
});

await runner.run();
