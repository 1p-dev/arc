/**
 * Whole-flow scenario definitions (PLAN.md W6, architecture decision 3.5).
 *
 * The operator's directive, verbatim: "i want tests that cover the whole flow in
 * one go - not just individual parts - those tests should cover routing, model
 * fallover, failures in auth - everything."
 *
 * A scenario is declarative on purpose. It states the world (route, profiles,
 * wire behaviour), it states what should come out (served result, the candidate
 * walk in order, emitted system rows), and it says nothing about how the flow
 * gets from one to the other. That separation is what lets a scenario survive
 * the canon migration: when W3/W4 move classification into `canon/`, the
 * arrangement and the assertions are still true, and only the runner changes.
 *
 * Two design constraints are load-bearing and should not be quietly relaxed:
 *
 * 1. Assertions name **canonical reasons**, never prose. The harness owns what a
 *    provider returns on the wire; canon owns what that return means. A scenario
 *    that asserts on an error message is pinned to today's wording and will fail
 *    for the wrong reason the moment someone improves a sentence.
 *
 * 2. `inject` exists before the injector does. W5 (fault injection) has not
 *    landed, so the runner refuses any scenario that uses it. The field is here
 *    anyway so that scenarios written now can already express state-level
 *    arrangement, and so W5 slots into a waiting seam rather than being bolted
 *    onto a shape that never expected it.
 */

import type { FailoverReason } from "../../canon/reason-policy.js";
import type { FaultEntity, PredicateFaultState } from "../../faults/injection-store.js";
import type { TestHarnessStep } from "../test-harness/scenario.js";

/**
 * Where a scenario sits relative to the behaviour it describes.
 *
 * `pins-current` records what the platform does today, so a refactor that
 * changes it fails loudly rather than silently. `expected-fail` records what the
 * platform *should* do while it still does something else: the scenario runs,
 * the assertion is expected not to hold, and the fix flips it green without
 * anybody rewriting the test. A scenario that changes category is a one-word
 * edit and a note saying which change earned it.
 */
export type ScenarioStatus = "pins-current" | "expected-fail";

/** A profile's arranged state in the auth store, before the flow runs. */
export interface ScenarioProfile {
  /** Profile id as the store keys it, e.g. `anthropic:default`. */
  id: string;
  provider: string;
  type: "oauth" | "api_key";
  /**
   * Usage bookkeeping to arrange. Omit for a clean profile. These are the
   * fields that decide rotation and skipping today; when W3's reason-policy
   * table lands they become derived, and this shape narrows to the facts that
   * actually drive the decision.
   */
  usage?: {
    errorCount?: number;
    lastUsedMs?: number;
    lastFailureAtMs?: number;
    cooldownUntilMs?: number;
    failureCounts?: Record<string, number>;
  };
}

/**
 * A fault to inject before the flow runs (PLAN.md 3.4, fault-injection-spec).
 *
 * The types here are IMPORTED from the injector, not restated. The first
 * version of this interface invented its own flat enum, which mixed the two
 * fault classes into one list and said `profile` where the injector says
 * `account` -- exactly the parallel-vocabulary drift the plan forbids, living
 * in the very suite meant to guard against it. Consuming `FaultEntity` and the
 * class vocabularies directly makes that drift impossible rather than merely
 * caught.
 *
 * The two arms mirror the spec's two classes, which never answer for each
 * other. Class P states an entity the selection layer should refuse before
 * dispatch. Class O states the canonical outcome a dispatch synthetically
 * fails with; `failed` is the operator preset for the generic hard failure.
 *
 * The injection store exists (`src/faults/injection-store.ts`); what does not
 * exist yet is the named dispatch seam that makes a fault take effect in the
 * flow. The runner refuses `inject` until that seam is wired.
 */
export type ScenarioInjection =
  | { entity: FaultEntity; class: "predicate"; state: PredicateFaultState }
  | { entity: FaultEntity; class: "outcome"; reason: FailoverReason | "failed" };

/** What a single decision in the candidate walk must look like. */
export interface DecisionAssertion {
  decision: "skip_candidate" | "probe_cooldown_candidate" | "candidate_failed" | "candidate_succeeded";
  /** `provider/model`, matched against the candidate the flow actually took. */
  candidate: string;
  /** Canonical failover reason. Never an error message. */
  reason?: string;
  /** `provider/model` of the next candidate, or the literal "none". */
  next?: string;
}

/**
 * What a profile must look like in the store AFTER the flow.
 *
 * Some behaviour leaves no trace in the candidate walk. The cooldown sweep is
 * the clearest example: it runs as a side effect of order resolution, and its
 * effect is a mutation of usage state rather than a decision. A scenario that
 * only watched the walk would call that green while the backoff ladder was left
 * starting at the wrong rung.
 */
export interface ProfileStateAssertion {
  id: string;
  /** Expected error count. 0 asserts the circuit breaker went half-open. */
  errorCount?: number;
  /** Whether `failureCounts` must have been dropped. */
  failureCountsCleared?: boolean;
  /** Whether every cooldown window must have been cleared. */
  cooldownCleared?: boolean;
}

/** An emitted system row (PLAN.md 3.3), asserted by canonical reason. */
export interface SystemRowAssertion {
  reason: string;
  /**
   * Substring the surfaced row must contain. Use sparingly: this is the one
   * place prose is allowed, because 3.3 requires the existing user-visible
   * messages keep working, and a message nobody asserts on can regress
   * unnoticed. Prefer `reason` alone where the row's identity is enough.
   */
  contains?: string;
}

export interface WholeFlowScenario {
  name: string;
  /** Why this scenario exists. Cite the plan section or the issue it pins. */
  intent: string;
  status: ScenarioStatus;
  /**
   * When `status` is `expected-fail`, what has to change for it to pass. Kept
   * next to the scenario so nobody has to reconstruct the intent from a diff.
   */
  flipsWhen?: string;

  /** ARRANGE: the routing chain, in order, as `provider/model`. */
  route: string[];
  /** ARRANGE: auth store contents. */
  profiles?: ScenarioProfile[];
  /** ARRANGE: wire behaviour per candidate, keyed `provider/model`. */
  wire?: Record<string, TestHarnessStep[]>;
  /** ARRANGE: state-level injection. Refused by the runner until W5 lands. */
  inject?: ScenarioInjection[];

  /** ASSERT: `provider/model` expected to serve, or `null` for total failure. */
  servedBy?: string | null;
  /**
   * ASSERT: the candidate walk, in order. A scenario that lists decisions is
   * asserting the order too: "walks the written chain in order with truthful
   * attribution" (3.5) is only meaningful if order is part of the claim.
   */
  decisions?: DecisionAssertion[];
  /** ASSERT: emitted system rows (3.3). */
  systemRows?: SystemRowAssertion[];
  /** ASSERT: profile state after the flow, for side effects the walk cannot show. */
  profilesAfter?: ProfileStateAssertion[];
  /**
   * ASSERT: the on-disk auth store is BYTE-identical after the flow. This is
   * the injector's shadow-write rail as a test: an injected failure must run
   * the full classification and rotation path without persisting anything.
   * Bytes, not parsed shape -- "parses the same" would wave through exactly
   * the stray write the rail forbids.
   */
  expectStoreUnchanged?: boolean;
  /**
   * ASSERT: the structured shape of a total failure. 3.5 names the
   * single-candidate contract explicitly: it must fail structured with
   * `next=none` rather than collapsing into an unstructured error.
   */
  failsStructured?: { next: "none"; reason?: string };
}
