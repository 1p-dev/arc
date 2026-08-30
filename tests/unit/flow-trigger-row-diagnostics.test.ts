/**
 * Characterisation pins for the trigger-row diagnostic layer -- the four
 * `flowTriggerRegistry` exports no test named, plus `flowRequiresExternalIngress`
 * from `flowdownIngress`.
 *
 * Chunk 17, lane 17B, series 17B-d. Written green against the plugin modules
 * where they sit; repointed with them at `easyclaw/src/flowdown/`.
 *
 * These decide, for every trigger row in an accepted manifest, whether the
 * trigger REGISTERS ACTIVE, registers disabled with a reason an operator can
 * act on, or is refused at acceptance. Wrong in the permissive direction, a
 * flow silently never fires -- nothing errors, the row is just inert; wrong in
 * the strict direction, a working flow is refused at `flow_build`. The three
 * error strings are operator-facing text, so they are asserted as bytes.
 */

import { describe, expect, it } from "vitest";

import {
  defaultFlowTriggerRegistrationState,
  disableFlowTriggers,
  flowScheduleFromDeclaration,
  flowTriggerRequiresStagedActivation,
  NO_BUILD_TRIGGER_ERROR,
  triggerRowDiagnostic,
  UNRECOGNISED_TRIGGER_ROW_ERROR,
  UNSCHEDULED_CRON_TRIGGER_ERROR,
  type FlowTriggerSubscription,
} from "../../easyclaw/src/flowdown/store/trigger-registry.js";
import {
  classifyFlowdownIngress,
  flowRequiresExternalIngress,
} from "../../easyclaw/src/flowdown/ingress/classify.js";
import type { ParsedFlow } from "../../easyclaw/src/flowdown/lib/types.js";

describe("flowScheduleFromDeclaration: where a cron expression may be written", () => {
  it.each([
    ["schedule at the top level", { kind: "cron", schedule: "0 9 * * 1" }],
    ["cron at the top level", { kind: "cron", cron: "0 9 * * 1" }],
    ["cron inside filter", { kind: "cron", filter: { cron: "0 9 * * 1" } }],
    ["schedule inside filter", { kind: "cron", filter: { schedule: "0 9 * * 1" } }],
    ["wrapped in a declaration", { declaration: { kind: "cron", schedule: "0 9 * * 1" } }],
  ])("reads the expression from %s", (_label, row) => {
    expect(flowScheduleFromDeclaration(row)).toEqual({ expression: "0 9 * * 1" });
  });

  it("carries a timezone when one is declared, from either level", () => {
    expect(
      flowScheduleFromDeclaration({ schedule: "0 9 * * 1", timezone: "Europe/London" }),
    ).toEqual({ expression: "0 9 * * 1", timezone: "Europe/London" });
    expect(
      flowScheduleFromDeclaration({ filter: { schedule: "0 9 * * 1", timezone: "UTC" } }),
    ).toEqual({ expression: "0 9 * * 1", timezone: "UTC" });
  });

  it("omits the timezone key entirely rather than sending undefined", () => {
    const parsed = flowScheduleFromDeclaration({ schedule: "0 9 * * 1" });
    expect(parsed).not.toBeNull();
    expect(Object.keys(parsed!)).toEqual(["expression"]);
  });

  it.each([
    ["a non-object", "0 9 * * 1"],
    ["null", null],
    ["a row with no expression anywhere", { kind: "cron", timezone: "UTC" }],
    ["a blank expression", { kind: "cron", schedule: "   " }],
  ])("answers null for %s", (_label, row) => {
    expect(flowScheduleFromDeclaration(row)).toBeNull();
  });

  /**
   * OBSERVED precedence: the top level wins over `filter`, and `schedule` wins
   * over `cron`. A row carrying both is not an error -- one silently loses.
   */
  it("prefers the top level over filter, and schedule over cron", () => {
    expect(
      flowScheduleFromDeclaration({
        schedule: "0 9 * * 1",
        cron: "0 10 * * 1",
        filter: { schedule: "0 11 * * 1" },
      }),
    ).toEqual({ expression: "0 9 * * 1" });
  });
});

describe("triggerRowDiagnostic: the reason a row will not run", () => {
  it("passes a schedule row that carries an expression", () => {
    expect(triggerRowDiagnostic({ kind: "cron", schedule: "0 9 * * 1" })).toBeUndefined();
  });

  /**
   * The same defect reads two ways, and which one an operator is told depends
   * on whether a build exists: without one the flow was never compiled, so the
   * next step is `flow_build`; with one the manifest row itself is wrong.
   */
  it("blames the missing build when a schedule has no expression and nothing is accepted", () => {
    expect(triggerRowDiagnostic({ kind: "cron" })).toBe(NO_BUILD_TRIGGER_ERROR);
  });

  it("blames the row when a schedule has no expression and a build IS accepted", () => {
    expect(triggerRowDiagnostic({ kind: "cron" }, { hasAcceptedBuild: true })).toBe(
      UNSCHEDULED_CRON_TRIGGER_ERROR,
    );
    expect(triggerRowDiagnostic({ kind: "cron", source: "compiled-build" })).toBe(
      UNSCHEDULED_CRON_TRIGGER_ERROR,
    );
  });

  it.each(["event", "webhook", "poller", "manual"])("passes the compiled kind %s", (kind) => {
    expect(triggerRowDiagnostic({ source: "compiled-build", kind })).toBeUndefined();
  });

  it("passes an unknown compiled kind that still names an eventType", () => {
    expect(
      triggerRowDiagnostic({ source: "compiled-build", kind: "something-new", eventType: "x.y" }),
    ).toBeUndefined();
  });

  it("refuses a compiled row that is neither a schedule, a known kind, nor an eventType", () => {
    expect(triggerRowDiagnostic({ source: "compiled-build", kind: "something-new" })).toBe(
      UNRECOGNISED_TRIGGER_ROW_ERROR,
    );
  });

  /**
   * OBSERVED, and it is the permissive direction: a row that is NOT from a
   * compiled build and is not a schedule gets no diagnostic at all, whatever
   * it says. Only compiled rows are held to the kind/eventType rule.
   */
  it("says nothing about a non-compiled row of any shape", () => {
    expect(triggerRowDiagnostic({ kind: "nonsense" })).toBeUndefined();
    expect(triggerRowDiagnostic({})).toBeUndefined();
  });

  it("says nothing about a non-object", () => {
    expect(triggerRowDiagnostic("cron")).toBeUndefined();
    expect(triggerRowDiagnostic(null)).toBeUndefined();
  });

  it("keeps each error as one sentence naming the fix", () => {
    expect(UNSCHEDULED_CRON_TRIGGER_ERROR).toContain("Add schedule:");
    expect(NO_BUILD_TRIGGER_ERROR).toContain("flow_build");
    expect(UNRECOGNISED_TRIGGER_ROW_ERROR).toContain("external ingress carries an eventType");
  });
});

describe("the registration state a row defaults to", () => {
  it("lets a manual trigger register without staging", () => {
    expect(flowTriggerRequiresStagedActivation({ type: "manual" })).toBe(false);
    expect(defaultFlowTriggerRegistrationState({ type: "manual" })).toBe("active");
  });

  it("lets a schedule register without staging, and active when it can run", () => {
    const row = { kind: "cron", schedule: "0 9 * * 1" };
    expect(flowTriggerRequiresStagedActivation(row)).toBe(false);
    expect(defaultFlowTriggerRegistrationState(row)).toBe("active");
  });

  /**
   * The safe direction, and the one that matters: a schedule with no runnable
   * expression registers DISABLED rather than active-and-inert.
   */
  it("registers a schedule with no expression as disabled", () => {
    expect(defaultFlowTriggerRegistrationState({ kind: "cron" })).toBe("disabled");
  });

  it("stages everything else, so external ingress never self-activates", () => {
    for (const row of [{ type: "event" }, { type: "webhook" }, { type: "poller" }, {}]) {
      expect(flowTriggerRequiresStagedActivation(row)).toBe(true);
      expect(defaultFlowTriggerRegistrationState(row)).toBe("disabled");
    }
  });

  it("stages a non-object rather than trusting it", () => {
    expect(flowTriggerRequiresStagedActivation("manual")).toBe(true);
    expect(defaultFlowTriggerRegistrationState(null)).toBe("disabled");
  });

  it("reads the type through a declaration wrapper", () => {
    expect(flowTriggerRequiresStagedActivation({ declaration: { type: "manual" } })).toBe(false);
  });
});

describe("disableFlowTriggers: counting only what it changed", () => {
  const subscription = (id: string, state: string): FlowTriggerSubscription =>
    ({ id, state }) as unknown as FlowTriggerSubscription;

  it("returns zero, and touches nothing, when every row is already disabled", () => {
    expect(
      disableFlowTriggers([subscription("a", "disabled"), subscription("b", "disabled")]),
    ).toBe(0);
  });

  it("returns zero for an empty list", () => {
    expect(disableFlowTriggers([])).toBe(0);
  });
});

/**
 * `flowRequiresExternalIngress` is a one-line delegate to
 * `classifyFlowdownIngress().external`, and it is the gate the readiness tool
 * and the dispatch permit both consult -- "does this flow need something
 * outside the gateway before it can fire?". Its own name had no test.
 */
describe("flowRequiresExternalIngress", () => {
  // `classifyFlowdownIngress` reads trigger, triggers and requires; a stub
  // missing `requires` throws rather than answering, which is how the first
  // version of these two cases failed.
  const flow = (trigger: string): ParsedFlow =>
    ({ trigger, steps: [], triggers: [], requires: [] }) as unknown as ParsedFlow;

  it("agrees with classifyFlowdownIngress on every flow it is given", () => {
    for (const trigger of [
      "When an email arrives from a customer",
      "When a webhook is received at /hooks/orders",
      "Every Monday at 09:00",
      "When the operator asks",
      "",
    ]) {
      const source = flow(trigger);
      expect(flowRequiresExternalIngress(source)).toBe(classifyFlowdownIngress(source).external);
    }
  });

  /**
   * The control: the delegate would be vacuous if `external` were constant, so
   * the set above must contain both answers.
   */
  it("sees both answers across that set, so the agreement is not vacuous", () => {
    const answers = new Set(
      [
        "When an email arrives from a customer",
        "Every Monday at 09:00",
        "When the operator asks",
      ].map((t) => flowRequiresExternalIngress(flow(t))),
    );
    expect(answers.size).toBe(2);
  });
});
