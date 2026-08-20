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
    route: ["easy-test-harness/alpha", "easy-test-harness/beta", "easy-test-harness/gamma"],
    wire: {
      "easy-test-harness/alpha": fails(503, "alpha overloaded"),
      "easy-test-harness/beta": fails(503, "beta overloaded"),
      "easy-test-harness/gamma": fails(503, "gamma overloaded"),
    },
    servedBy: null,
    decisions: [
      { decision: "candidate_failed", candidate: "easy-test-harness/alpha", next: "easy-test-harness/beta" },
      { decision: "candidate_failed", candidate: "easy-test-harness/beta", next: "easy-test-harness/gamma" },
      { decision: "candidate_failed", candidate: "easy-test-harness/gamma", next: "none" },
    ],
  },

  {
    name: "a failing primary falls over to a healthy sibling",
    intent:
      "PLAN.md 3.5 seed: the canary's own shape, where one candidate is dead and a sibling serves. " +
      "Pins that the walk stops at the first success rather than continuing.",
    status: "pins-current",
    route: ["easy-test-harness/alpha", "easy-test-harness/beta"],
    wire: {
      "easy-test-harness/alpha": fails(503, "alpha overloaded"),
    },
    servedBy: "easy-test-harness/beta",
    decisions: [
      { decision: "candidate_failed", candidate: "easy-test-harness/alpha", next: "easy-test-harness/beta" },
      { decision: "candidate_succeeded", candidate: "easy-test-harness/beta", next: "none" },
    ],
  },

  {
    name: "single-candidate contract fails structured with next=none",
    intent:
      "PLAN.md 3.5 names this explicitly. It is also F5 from the canary shakedown: a chain with one " +
      "candidate cannot fail over, so a transient provider fault becomes a hard failure with no second " +
      "try. The contract is that this fails STRUCTURED rather than collapsing into an opaque error.",
    status: "pins-current",
    route: ["easy-test-harness/alpha"],
    wire: {
      "easy-test-harness/alpha": fails(503, "alpha overloaded"),
    },
    servedBy: null,
    decisions: [{ decision: "candidate_failed", candidate: "easy-test-harness/alpha", next: "none" }],
    failsStructured: { next: "none" },
  },

  {
    name: "a terminal auth code retires the profile and rotates to a sibling",
    intent:
      "PLAN.md 3.5 seed: 'terminal code retires and rotates'. This is the #480 class directly, and the " +
      "canary night showed the live shape: one profile terminally dead (auth_permanent) while two " +
      "siblings on the same provider were healthy and never reached.",
    status: "expected-fail",
    flipsWhen:
      "W3 fact 1 (OAuth-refresh code vocabularies, all five copies pinned or generated) plus W4's " +
      "per-provider classifiers land, so a terminal code is recognised identically everywhere rather " +
      "than by three divergent definitions.",
    route: ["easy-test-harness/alpha"],
    profiles: [
      { id: "easy-test-harness:dead", provider: "easy-test-harness", type: "oauth", usage: { errorCount: 1, failureCounts: { auth_permanent: 1 } } },
      { id: "easy-test-harness:healthy", provider: "easy-test-harness", type: "oauth", usage: { errorCount: 0 } },
    ],
    wire: {
      "easy-test-harness/alpha": fails(401, "invalid_refresh_token", "invalid_refresh_token"),
    },
    servedBy: "easy-test-harness/alpha",
  },

  {
    name: "an overloaded provider is skipped rather than attempted",
    intent:
      "PLAN.md 3.4/3.5: the injector's first real use. State-level arrangement cannot be expressed on " +
      "the wire, because 'this provider is overloaded' is a fact about the world rather than about a " +
      "single response.",
    status: "expected-fail",
    flipsWhen: "W5 lands the in-memory TTL overlay at the canonical seams and the runner stops refusing `inject`.",
    route: ["easy-test-harness/alpha", "easy-test-harness/beta"],
    // Class O: "overloaded" is a canonical failover REASON, an outcome a
    // dispatch fails with -- not a predicate about the entity. The first
    // version of the inject type let it sit in the predicate slot; the
    // imported vocabulary refuses that confusion at compile time.
    inject: [
      { entity: { kind: "provider", provider: "easy-test-harness" }, class: "outcome", reason: "overloaded" },
    ],
    servedBy: "easy-test-harness/beta",
    decisions: [{ decision: "skip_candidate", candidate: "easy-test-harness/alpha", next: "easy-test-harness/beta" }],
  },

  {
    name: "a signed-out profile is not selected while a sibling is usable",
    intent:
      "PLAN.md 3.5 reconnect matrix, and the 'signed-out / health verdict' fact from the registry, " +
      "which today has four independent computations and a magic string. The scenario asserts the " +
      "behaviour rather than any one of those computations.",
    status: "expected-fail",
    flipsWhen:
      "W5 for the injection, and W3's reason-policy table so 'signed out' is one derived verdict " +
      "rather than four.",
    route: ["easy-test-harness/alpha"],
    profiles: [
      { id: "easy-test-harness:out", provider: "easy-test-harness", type: "oauth" },
      { id: "easy-test-harness:ok", provider: "easy-test-harness", type: "oauth" },
    ],
    // Class P: signed_out is a predicate about the account, refused at
    // selection before any dispatch. And the injector says "account", not
    // "profile" -- consuming its entity type is what keeps this suite from
    // quietly maintaining a second name for the same thing.
    inject: [
      {
        entity: { kind: "account", profileId: "easy-test-harness:out", provider: "easy-test-harness" },
        class: "predicate",
        state: "signed_out",
      },
    ],
    servedBy: "easy-test-harness/alpha",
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
    route: ["easy-test-harness/alpha"],
    profiles: [
      {
        id: "easy-test-harness:recovering",
        provider: "easy-test-harness",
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
    servedBy: "easy-test-harness/alpha",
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
    // Flip conditions are PER-PATH since W4 wiring part 1 (e358bd39a): the
    // rotation path dispatches through the seam already, and the rail itself
    // is PROVEN there end to end -- injector-rotation.test.ts drives the real
    // runWithAuthProfileRotation with a set fault and asserts short-circuit,
    // rotation to the sibling, and a byte-identical store. THIS scenario stays
    // expected-fail only because it rides runWithModelFallback, which reaches
    // the seam with wiring part 2.
    flipsWhen: "Wiring part 2: the runner attempt boundary routes through attemptProviderDispatch.",
    route: ["easy-test-harness/alpha", "easy-test-harness/beta"],
    profiles: [
      { id: "easy-test-harness:a", provider: "easy-test-harness", type: "oauth" },
      { id: "easy-test-harness:b", provider: "easy-test-harness", type: "oauth" },
    ],
    inject: [
      { entity: { kind: "account", profileId: "easy-test-harness:a", provider: "easy-test-harness" }, class: "outcome", reason: "overloaded" },
    ],
    servedBy: "easy-test-harness/alpha",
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
    flipsWhen: "Dispatch seam wired AND the runner supports a second dispatch after injected-clock expiry.",
    route: ["easy-test-harness/alpha"],
    inject: [
      { entity: { kind: "provider", provider: "easy-test-harness" }, class: "predicate", state: "unavailable" },
    ],
    servedBy: "easy-test-harness/alpha",
  },

  {
    name: "an injected reason surfaces as its correct system row",
    intent:
      "PLAN.md 3.3 as a per-reason contract, fault-injection-spec section 9 last item: each " +
      "injected canonical reason must produce the correct system-type row end to end, so a missed " +
      "port fails a test rather than shipping silently. Ruling 15 (no drill transcript row) is what " +
      "makes this assertion meaningful: the transcript reads exactly as the real incident would, " +
      "so the scenario asserts against the behaviour rather than against the drill. One exemplar " +
      "reason here; the family expands to the vocabulary once the seam lands.",
    status: "expected-fail",
    flipsWhen: "Dispatch seam wired; then one scenario per reason in the canonical vocabulary.",
    route: ["easy-test-harness/alpha"],
    inject: [
      { entity: { kind: "provider", provider: "easy-test-harness" }, class: "outcome", reason: "auth" },
    ],
    servedBy: null,
    systemRows: [{ reason: "auth" }],
  },
];
