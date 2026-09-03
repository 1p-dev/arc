/**
 * Whole-flow scenario suite (PLAN.md W6).
 *
 * One test per scenario, driving the real flow end to end. The assertions here
 * are deliberately thin: a scenario declares what should be true, and this file
 * only enforces it. Anything clever belongs in the scenario or the runner, not
 * scattered through the expectations.
 *
 * `expected-fail` scenarios assert that they do NOT hold yet, so the suite is
 * green today and a fix turns the marker rather than the test. When one starts
 * passing, this file fails and says so, which is the signal to flip its status.
 */

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { setLoggerOverride } from "../../logging/logger.js";
import { resetModelFallbackFixture } from "../test-helpers/model-fallback-config-fixture.js";
import { formatWalk } from "./decisions.js";
import { runScenario, type ScenarioOutcome } from "./runner.js";
import type { WholeFlowScenario } from "./scenario.js";
import { WHOLE_FLOW_SCENARIOS } from "./scenarios.js";

/**
 * The logger is configured ONCE, and never reset between scenarios.
 *
 * This is load-bearing, not tidiness. `logModelFallbackDecision` writes through
 * a module-level logger bound at import time:
 *
 *     const decisionLog = createSubsystemLogger("model-fallback").child("decision");
 *
 * Transports attach to a logger instance. Calling `resetLogger()` (or
 * `setLoggerOverride`) mid-suite drops the cached parent, so every transport
 * registered afterwards binds to a logger that `decisionLog` is not using, and
 * the capture goes silent. The symptom is the confusing one: the first scenario
 * captures its walk perfectly and every scenario after it captures nothing,
 * which reads like a runner bug rather than a logger-lifetime one.
 *
 * Set the level to `warn` rather than `silent`: the decision records are the
 * instrument, and silencing the logger suppresses them before any transport can
 * see them.
 */
beforeAll(() => {
  setLoggerOverride({ level: "warn", consoleLevel: "silent" });
});

afterEach(() => {
  resetModelFallbackFixture();
});

function checkScenario(scenario: WholeFlowScenario, outcome: ScenarioOutcome): void {
  const walk = () =>
    `\nwalk:\n${formatWalk(outcome.decisions)}\nattempted: ${outcome.attempted.join(", ") || "(none)"}`;

  if (scenario.servedBy !== undefined) {
    expect(outcome.servedBy, `served-by mismatch${walk()}`).toBe(scenario.servedBy);
  }

  if (scenario.decisions) {
    // Compare the walk positionally: order is part of the claim, per 3.5's
    // "walks the written chain in order with truthful attribution".
    const actual = outcome.decisions.map((d) => ({ decision: d.decision, candidate: d.candidate, next: d.next }));
    const expected = scenario.decisions.map((d) => ({
      decision: d.decision,
      candidate: d.candidate,
      next: d.next ?? "none",
    }));
    expect(actual, `candidate walk mismatch${walk()}`).toEqual(expected);

    for (const [i, want] of scenario.decisions.entries()) {
      if (want.reason) {
        expect(outcome.decisions[i]?.reason, `decision ${i + 1} reason${walk()}`).toBe(want.reason);
      }
    }
  }

  if (scenario.systemRows && scenario.status === "pins-current") {
    // Latent vacuous pass, guarded until the capture exists: nothing enforces
    // SystemRowAssertion yet, so a pins-current scenario carrying one would go
    // green while asserting nothing. Expected-fail scenarios may carry them as
    // stated intent; a pins-current one may not until the harness can check it.
    throw new Error(
      `whole-flow: scenario "${scenario.name}" asserts systemRows, which the harness cannot ` +
        `check yet -- a green here would be vacuous. Keep it expected-fail until system-row ` +
        `capture lands.`,
    );
  }

  if (scenario.profilesAfter) {
    const stats = (outcome.profilesAfter?.usageStats ?? {}) as Record<string, Record<string, unknown> | undefined>;
    for (const want of scenario.profilesAfter) {
      const got = stats[want.id];
      expect(got, `no usage stats for profile ${want.id}${walk()}`).toBeTruthy();
      if (want.errorCount !== undefined) {
        expect(got?.errorCount ?? 0, `${want.id} errorCount${walk()}`).toBe(want.errorCount);
      }
      if (want.failureCountsCleared) {
        expect(got?.failureCounts, `${want.id} failureCounts should be cleared${walk()}`).toBeFalsy();
      }
      if (want.cooldownCleared) {
        expect(got?.usageCooldownUntil, `${want.id} usageCooldownUntil should be cleared${walk()}`).toBeFalsy();
        expect(got?.cooldownUntil, `${want.id} cooldownUntil should be cleared${walk()}`).toBeFalsy();
      }
    }
  }

  if (scenario.failsStructured) {
    expect(outcome.error, `expected a structured failure${walk()}`).toBeTruthy();
    const last = outcome.decisions.at(-1);
    expect(last?.next, `structured failure must end with next=none${walk()}`).toBe(scenario.failsStructured.next);
    if (scenario.failsStructured.reason) {
      expect(last?.reason).toBe(scenario.failsStructured.reason);
    }
  }
}

describe("whole-flow scenarios (PLAN.md W6)", () => {
  for (const scenario of WHOLE_FLOW_SCENARIOS) {
    const label = `[${scenario.status}] ${scenario.name}`;

    it(label, async () => {
      if (scenario.status === "expected-fail") {
        // The scenario states behaviour the platform does not have yet. Assert
        // that it still does not, so the suite is honest today and noisy the
        // moment it stops being true. `flipsWhen` says what has to land.
        let held = true;
        try {
          const outcome = await runScenario(scenario);
          checkScenario(scenario, outcome);
        } catch {
          held = false;
        }
        expect(
          held,
          `"${scenario.name}" now passes. Flip its status to pins-current.\nflipsWhen: ${scenario.flipsWhen ?? "(unstated)"}`,
        ).toBe(false);
        return;
      }

      const outcome = await runScenario(scenario);
      checkScenario(scenario, outcome);
    });
  }
});
