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
    inject: [{ entity: "provider", target: "easy-test-harness", state: "overloaded" }],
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
    inject: [{ entity: "profile", target: "easy-test-harness:out", state: "signed_out" }],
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

    // (b) "a subsequent failure starts the ladder at rung one" and (c) "the
    // maintenance happened at all" are NOT asserted here, and deliberately so.
    //
    // Writing them against the store on disk was the obvious move and it is
    // wrong. `clearExpiredCooldowns` mutates the in-memory store handed to
    // `resolveAuthProfileOrder` (order.ts:81), and the dispatch path never
    // persists it: `model-fallback.ts` contains no `saveAuthProfileStore` call
    // at all. So the reset lives only in whatever store object the caller
    // happens to hold, and a disk assertion tests persistence that does not
    // exist rather than the sweep that does.
    //
    // Asserting it anyway would have produced a red bar blamed on the sweep,
    // or worse, a "fix" that added a write nobody asked for. The honest state
    // is that this needs an observation seam the runner does not have yet.
    // Raised with {9a2} as seam owner, since whether the half-open reset should
    // be durable is a design question for the canon migration and not mine to
    // settle in a test.
  },
];
