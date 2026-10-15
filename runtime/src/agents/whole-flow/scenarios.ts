/**
 * The seed scenarios named in PLAN.md 3.5.
 *
 * Each one is written against the flow as a whole rather than against a unit,
 * which is the point of W6: the bugs this suite exists to catch live in the
 * seams between routing, selection, classification and fallback, and no unit
 * pin can see them.
 *
 * Scenarios that need state-level arrangement carry `inject` and are refused by
 * the runner until W5 lands. They are written now deliberately. A scenario that
 * cannot run yet still earns its place: it states the expected behaviour while
 * the memory of why is fresh, and it turns W5 from "build an injector" into
 * "make these run", which is a much better specification.
 */

import type { WholeFlowScenario } from "./scenario.js";

/** A wire failure with a provider-shaped status, classified by the real classifier. */
function fails(status: number, message: string, mode?: string) {
  return [{ type: "fail" as const, status, message, ...(mode ? { mode } : {}) }];
}

export const WHOLE_FLOW_SCENARIOS: WholeFlowScenario[] = [
  {
    name: "whole group dead walks the written chain in order",
    intent:
      "PLAN.md 3.5: 'whole group dead walks the written chain in order with truthful attribution'. " +
      "The canary night's failure mode was a chain that reported the wrong candidate as the cause, " +
      "so order and attribution are both part of the claim.",
    status: "pins-current",
    route: ["player-one-test-harness/alpha", "player-one-test-harness/beta", "player-one-test-harness/gamma"],
    wire: {
      "player-one-test-harness/alpha": fails(503, "alpha overloaded"),
      "player-one-test-harness/beta": fails(503, "beta overloaded"),
      "player-one-test-harness/gamma": fails(503, "gamma overloaded"),
    },
    servedBy: null,
    decisions: [
      {
        decision: "candidate_failed",
        candidate: "player-one-test-harness/alpha",
        next: "player-one-test-harness/beta",
      },
      {
        decision: "candidate_failed",
        candidate: "player-one-test-harness/beta",
        next: "player-one-test-harness/gamma",
      },
      { decision: "candidate_failed", candidate: "player-one-test-harness/gamma", next: "none" },
    ],
  },

  {
    name: "a failing primary falls over to a healthy sibling",
    intent:
      "PLAN.md 3.5 seed: the canary's own shape, where one candidate is dead and a sibling serves. " +
      "Pins that the walk stops at the first success rather than continuing.",
    status: "pins-current",
    route: ["player-one-test-harness/alpha", "player-one-test-harness/beta"],
    wire: {
      "player-one-test-harness/alpha": fails(503, "alpha overloaded"),
    },
    servedBy: "player-one-test-harness/beta",
    decisions: [
      {
        decision: "candidate_failed",
        candidate: "player-one-test-harness/alpha",
        next: "player-one-test-harness/beta",
      },
      // #497: on a success record, `reason` is the REQUESTED model's
      // DISPLACEMENT reason -- why the model the caller asked for is not the
      // one that served -- not the winner's own state. Here that is alpha's
      // failure, carried onto beta's success so the transition card can say
      // why the switch happened instead of reporting `unknown`.
      {
        decision: "candidate_succeeded",
        candidate: "player-one-test-harness/beta",
        reason: "overloaded",
        next: "none",
      },
    ],
  },

  {
    name: "single-candidate contract fails structured with next=none",
    intent:
      "PLAN.md 3.5 names this explicitly. It is also F5 from the canary shakedown: a chain with one " +
      "candidate cannot fail over, so a transient provider fault becomes a hard failure with no second " +
      "try. The contract is that this fails STRUCTURED rather than collapsing into an opaque error.",
    status: "pins-current",
    route: ["player-one-test-harness/alpha"],
    wire: {
      "player-one-test-harness/alpha": fails(503, "alpha overloaded"),
    },
    servedBy: null,
    decisions: [{ decision: "candidate_failed", candidate: "player-one-test-harness/alpha", next: "none" }],
    failsStructured: { next: "none" },
  },

  // RETIRED 2026-08-21: "a terminal auth code retires the profile and rotates
  // to a sibling".
  //
  // It sat expected-fail for a day naming W3 fact 1 and the W4 classifiers as
  // its blockers. Both landed on 2026-08-20 and it did not flip, because the
  // blocker was never either of them: the behaviour lives in the embedded
  // runner's own account selection, which THIS runner does not drive. It then
  // described ruling 27's live failure before that failure happened, and
  // nobody re-read it -- the rot this suite's audit is named for.
  //
  // It is not blocked now; it is COVERED, at the layer that can see it:
  // `selection-stage.test.ts`, "a terminal-dead first account does not abandon
  // the provider -- a sibling serves", revert-proven against pre-fix code.
  // Keeping a parked duplicate here would report a gap that no longer exists,
  // which is the same lie as reporting coverage that does not.

  {
    name: "an injected model outcome fails that candidate and the walk moves on",
    intent:
      "PLAN.md 3.4/3.5: the injector's first live use on the runner path (W4 wiring 2b). FLIPPED " +
      "with two corrections, both earned. First, the original asserted skip_candidate -- a class " +
      "confusion: skipping before dispatch is class P; class O is an OUTCOME, so the candidate is " +
      "attempted, fails through the real classification path, and the walk moves on. Second, the " +
      "fault was provider-entity, and a provider fault fails EVERY candidate of that provider -- " +
      "both route entries here share one. The first flip run showed the whole chain dying, which is " +
      "its own scenario below; 'the walk moves on' needs the MODEL entity.",
    status: "pins-current",
    route: ["player-one-test-harness/alpha", "player-one-test-harness/beta"],
    inject: [{ entity: { kind: "model", modelId: "alpha" }, class: "outcome", reason: "overloaded" }],
    servedBy: "player-one-test-harness/beta",
    decisions: [
      {
        decision: "candidate_failed",
        candidate: "player-one-test-harness/alpha",
        reason: "overloaded",
        next: "player-one-test-harness/beta",
      },
      { decision: "candidate_succeeded", candidate: "player-one-test-harness/beta", next: "none" },
    ],
  },

  {
    name: "an injected provider outcome takes the whole group down, structured",
    intent:
      "fault-injection-spec section 9, S-C as injection: a provider-entity fault fails every " +
      "candidate of that provider, the walk follows the written chain in order with truthful " +
      "attribution, and the end is structured. Discovered rather than designed: the first flip run " +
      "of the scenario above produced exactly this walk, because both candidates share the provider.",
    status: "pins-current",
    route: ["player-one-test-harness/alpha", "player-one-test-harness/beta"],
    inject: [
      { entity: { kind: "provider", provider: "player-one-test-harness" }, class: "outcome", reason: "overloaded" },
    ],
    servedBy: null,
    decisions: [
      {
        decision: "candidate_failed",
        candidate: "player-one-test-harness/alpha",
        reason: "overloaded",
        next: "player-one-test-harness/beta",
      },
      { decision: "candidate_failed", candidate: "player-one-test-harness/beta", reason: "overloaded", next: "none" },
    ],
    failsStructured: { next: "none" },
  },

  {
    name: "a signed-out profile is not selected while a sibling is usable",
    intent:
      "PLAN.md 3.5 reconnect matrix, and the 'signed-out / health verdict' fact from the registry, " +
      "which today has four independent computations and a magic string. The scenario asserts the " +
      "behaviour rather than any one of those computations.",
    status: "expected-fail",
    // NARROWED 2026-08-21. This scenario had two halves and only one is still
    // open. The REAL shape -- terminal evidence becomes a standing disable, so
    // selection excludes the account and a sibling serves -- is now covered by
    // `selection-stage.test.ts` case 1. What remains unreached is the DRILLED
    // shape: a class P `signed_out` fault injected at the seam, which needs the
    // injector wired into the runner path rather than the rotation path.
    flipsWhen:
      "Class P injection reaches the embedded runner's selection path. The real (non-drilled) " +
      "shape is already covered by selection-stage.test.ts case 1 -- this entry now tracks only " +
      "the injected-fault half.",
    route: ["player-one-test-harness/alpha"],
    profiles: [
      { id: "player-one-test-harness:out", provider: "player-one-test-harness", type: "oauth" },
      { id: "player-one-test-harness:ok", provider: "player-one-test-harness", type: "oauth" },
    ],
    // Class P: signed_out is a predicate about the account, refused at
    // selection before any dispatch. And the injector says "account", not
    // "profile" -- consuming its entity type is what keeps this suite from
    // quietly maintaining a second name for the same thing.
    inject: [
      {
        entity: { kind: "account", profileId: "player-one-test-harness:out", provider: "player-one-test-harness" },
        class: "predicate",
        state: "signed_out",
      },
    ],
    servedBy: "player-one-test-harness/alpha",
  },
  {
    name: "an expired cooldown is swept, and the breaker goes half-open, with no explicit trigger",
    intent:
      "Requested by {9a2} as seam owner, from {0c7}'s seam review. Today clearExpiredCooldowns runs " +
      "as a side effect of EVERY order resolution (order.ts:81, its sole production caller). It clears " +
      "expired windows AND resets errorCount/failureCounts, which is the circuit breaker going " +
      "half-open. The canon read seam will be pure, with that maintenance moved to an explicit " +
      "trigger, which changes real behaviour if the trigger cadence is wrong. This pins current " +
      "behaviour so the migration has a green bar to keep.",
    status: "pins-current",
    route: ["player-one-test-harness/alpha"],
    profiles: [
      {
        id: "player-one-test-harness:recovering",
        provider: "player-one-test-harness",
        type: "oauth",
        usage: {
          // The window has already expired: an hour in the past.
          cooldownUntilMs: Date.now() - 60 * 60 * 1000,
          // And the profile carries a climbed ladder from the failures that put
          // it into cooldown in the first place.
          errorCount: 3,
          failureCounts: { overloaded: 3 },
          lastFailureAtMs: Date.now() - 60 * 60 * 1000,
        },
      },
    ],
    // (a) the next dispatch serves on that profile. This part pins today.
    servedBy: "player-one-test-harness/alpha",
    // The disk half of the non-durability ruling, pinned: a successful dispatch
    // persists nothing. The sweep's reset is in-memory recompute; the store on
    // disk does not move. (Also doubles as the clean-flow control for the
    // byte-identity guard.)
    expectStoreUnchanged: true,

    // (b) "a subsequent failure starts the ladder at rung one" and (c) "the
    // maintenance happened at all" are asserted in cooldown-derivation.test.ts,
    // NOT here -- and the reason is the story of this scenario. Asserting them
    // against the store on disk failed, because the dispatch path never
    // persists the sweep's reset; that finding went to the seam owner and came
    // back as the PLAN 3.6 ruling: the half-open reset is deliberately not
    // durable, and the availability verdict is a pure derivation from durable
    // timestamps at read time. So (c) asserts the derivation directly -- an
    // un-swept store with expired windows derives `available`, no trigger
    // needed -- and (b) asserts the next-persisted-failure correction in
    // markAuthProfileFailure: stale counters from an expired cooldown reset to
    // rung one instead of escalating. Both with contrast cases, so the tests
    // can tell a conditional reset from an unconditional one.
  },
  {
    name: "shadow-write rail: an injected failure persists nothing",
    intent:
      "fault-injection-spec section 9: after an injected failure has run the full classification " +
      "and rotation path, the on-disk store is byte-identical. This is the rail that lets a drill " +
      "run on a live tenant without leaving marks; a stray persisted cooldown would outlive the " +
      "drill and penalise a healthy profile for a failure that never happened.",
    status: "expected-fail",
    // The rail itself is PROVEN end to end on the rotation path
    // (injector-rotation.test.ts). THIS scenario stays expected-fail because
    // an account-entity fault cannot fire on the stubbed runner path -- the
    // stub has no profile binding -- and the runner REFUSES it rather than
    // letting it pass vacuously, which is exactly what happened on the first
    // flip attempt: fault set, nothing consulted it, green on default
    // behaviour.
    flipsWhen: "The whole-flow runner gains real profile bindings (or drives the real runner).",
    route: ["player-one-test-harness/alpha", "player-one-test-harness/beta"],
    profiles: [
      { id: "player-one-test-harness:a", provider: "player-one-test-harness", type: "oauth" },
      { id: "player-one-test-harness:b", provider: "player-one-test-harness", type: "oauth" },
    ],
    inject: [
      {
        entity: { kind: "account", profileId: "player-one-test-harness:a", provider: "player-one-test-harness" },
        class: "outcome",
        reason: "overloaded",
      },
    ],
    servedBy: "player-one-test-harness/alpha",
    // The disk half of the non-durability ruling, pinned: a successful dispatch
    // persists nothing. The sweep's reset is in-memory recompute; the store on
    // disk does not move. (Also doubles as the clean-flow control for the
    // byte-identity guard.)
    expectStoreUnchanged: true,
  },

  {
    name: "a fault's TTL expires and the entity recovers without anyone clearing it",
    intent:
      "fault-injection-spec section 9, TTL expiry mid-flow. The overlay is TTL-bound precisely so " +
      "a forgotten fault cannot quietly poison a tenant; this asserts the recovery half -- after " +
      "expiry the entity serves again with no clear call. NOTE for the seam work: this needs the " +
      "runner to drive TWO dispatches with controlled time between them, which the single-flow " +
      "runner does not do yet. The scenario states the intent so the runner grows toward it " +
      "rather than the requirement living in a message thread.",
    status: "expected-fail",
    flipsWhen:
      "Class P wiring (the fault is a predicate) AND the runner supports a second dispatch after " +
      "injected-clock expiry -- two conditions, both named.",
    route: ["player-one-test-harness/alpha"],
    inject: [
      { entity: { kind: "provider", provider: "player-one-test-harness" }, class: "predicate", state: "unavailable" },
    ],
    servedBy: "player-one-test-harness/alpha",
  },

  {
    name: "an injected auth reason walks the real classification to a structured end",
    intent:
      "The checkable half of the per-reason system-row contract (PLAN.md 3.3, spec section 9 last " +
      "item), flipped once class-O injection went live. Pins that an injected `auth` carries its " +
      "reason through the real classification -- candidate_failed reason=auth, structured end. The " +
      "system-ROW half (each reason producing its correct transcript row, meaningful because of " +
      "ruling 15's no-drill-row) is recorded intent, NOT asserted: SystemRowAssertion is guarded as " +
      "unenforceable until row capture lands, and a pins-current scenario may not carry one. When " +
      'capture exists, add `systemRows: [{ reason: "auth" }]` back and expand per reason.',
    status: "pins-current",
    route: ["player-one-test-harness/alpha"],
    inject: [{ entity: { kind: "provider", provider: "player-one-test-harness" }, class: "outcome", reason: "auth" }],
    servedBy: null,
    decisions: [
      { decision: "candidate_failed", candidate: "player-one-test-harness/alpha", reason: "auth", next: "none" },
    ],
    failsStructured: { next: "none" },
  },
];
