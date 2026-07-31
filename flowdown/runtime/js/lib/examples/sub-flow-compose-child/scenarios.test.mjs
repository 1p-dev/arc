// REFERENCE scenarios.test.mjs (v5) — for sub-flow-compose-child.
//
// A direct-callable flow has no asks, so each ScenarioRunner case drives
// main() with a direct invocation and checks the structured rt.result.
// flow_build runs this before smoke.

process.env.FLOWDOWN_TEST_MODE = "1";
import { ScenarioRunner } from "flowdown-runtime/scenario-runner";
import { main } from "./artifact.mjs";

const runner = new ScenarioRunner({ main });

// Use x.result for custom checks. It throws when the artifact saved no result,
// so a missing output cannot make an assertion pass accidentally.

// 1. Happy direct call: valid input -> structured quote result.
runner.scenario("direct call computes a quote", () => {
  return {
    direct: { weightKg: 5, distanceKm: 200, priority: "standard" },
    expect: (x) => {
      const result = x.result;
      x.resultContains({
        ok: true,
        costMinor: 1700,
        currency: "GBP",
        etaDays: 5,
      });
      if (result.breakdown?.baseMinor !== 500) {
        throw new Error("expected a quote breakdown");
      }
    },
  };
});

// 2. Express priority changes the cost + ETA (deterministic).
runner.scenario("express priority is costlier and faster", () => {
  return {
    direct: { weightKg: 5, distanceKm: 200, priority: "express" },
    expect: (x) => x.resultContains({
      ok: true,
      costMinor: 3060,
      etaDays: 2,
      breakdown: { priorityMultiplier: 1.8 },
    }),
  };
});

// 3. Schema-invalid input -> INVALID_INPUT (missing required field).
runner.scenario("schema-invalid input is rejected", () => {
  return {
    direct: { weightKg: 5 },
    expect: (x) => x.resultContains({ ok: false, code: "INVALID_INPUT" }),
  };
});

// 4. Domain-invalid input (non-positive) -> INVALID_INPUT.
runner.scenario("non-positive values are rejected", () => {
  return {
    direct: { weightKg: -1, distanceKm: 200 },
    expect: (x) => x.resultContains({ ok: false, code: "INVALID_INPUT" }),
  };
});

// 5. Wrong reason (this flow is direct-callable only) -> UNSUPPORTED_REASON.
runner.scenario("non-direct reason is refused", () => {
  return {
    trigger: {},
    expect: (x) => x.resultContains({ ok: false, code: "UNSUPPORTED_REASON" }),
  };
});

await runner.run();
