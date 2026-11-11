import { describe, expect, it } from "vitest";
import {
  createRunToolPlan,
  INERT_RUN_TOOL_PLAN,
  isDeferredToolName,
  isRunToolPlanActive,
  withSessionLoads,
} from "./run-tool-plan.js";

const base = { kernel: ["tools_load", "tools_search"], enabled: true, fingerprint: "fp-1" };

describe("run tool plan contract", () => {
  it("is inert when the catalogue flag is off, whatever is passed", () => {
    const plan = createRunToolPlan({ ...base, enabled: false, deferred: ["oc_resource_status"] });
    expect(plan).toBe(INERT_RUN_TOOL_PLAN);
    expect(isRunToolPlanActive(plan)).toBe(false);
  });

  it("is inactive with the flag on but nothing to defer, so the payload stays today's", () => {
    const plan = createRunToolPlan({ ...base, deferred: [] });
    expect(plan.enabled).toBe(true);
    expect(isRunToolPlanActive(plan)).toBe(false);
  });

  it("sorts the deferred block by code unit, not by locale or input order", () => {
    const plan = createRunToolPlan({ ...base, deferred: ["zeta", "Alpha", "beta", "alpha"] });
    expect(plan.deferred).toEqual(["Alpha", "alpha", "beta", "zeta"]);
  });

  it("never declares a kernel tool twice, whichever list it arrives in", () => {
    const plan = createRunToolPlan({ ...base, deferred: ["tools_load", "oc_resource_status"] });
    expect(plan.deferred).toEqual(["oc_resource_status"]);
    expect(plan.kernel).toEqual(["tools_load", "tools_search"]);
  });

  it("drops duplicates inside the deferred block", () => {
    const plan = createRunToolPlan({ ...base, deferred: ["a", "a", "b"] });
    expect(plan.deferred).toEqual(["a", "b"]);
  });

  it("keeps the kernel in the order it was given, since the breakpoint rides its last entry", () => {
    const plan = createRunToolPlan({
      kernel: ["z_first", "a_second"],
      deferred: ["m"],
      enabled: true,
      fingerprint: "f",
    });
    expect(plan.kernel).toEqual(["z_first", "a_second"]);
  });

  it("yields the same deferred order for the same names in any input order", () => {
    const names = ["skills_load", "context_search", "oc_vault", "web_search"];
    const forward = createRunToolPlan({ ...base, deferred: names });
    const reversed = createRunToolPlan({ ...base, deferred: names.toReversed() });
    expect(forward.deferred).toEqual(reversed.deferred);
  });

  it("answers membership only for an active plan", () => {
    const active = createRunToolPlan({ ...base, deferred: ["oc_resource_status"] });
    expect(isDeferredToolName(active, "oc_resource_status")).toBe(true);
    expect(isDeferredToolName(active, "tools_load")).toBe(false);
    expect(isDeferredToolName(INERT_RUN_TOOL_PLAN, "oc_resource_status")).toBe(false);
    expect(isDeferredToolName(undefined, "oc_resource_status")).toBe(false);
  });

  it("is frozen, so no consumer can mutate a shared plan", () => {
    const plan = createRunToolPlan({ ...base, deferred: ["a"] });
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.deferred)).toBe(true);
  });

  describe("a run's view of the session's loads", () => {
    const plan = createRunToolPlan({ ...base, deferred: ["oc_resource_status", "teammate"] });

    it("carries the loads on a copy and leaves the remembered plan, its lists and fingerprint alone", () => {
      const run = withSessionLoads(plan, ["teammate", "teammate"]);
      expect(run).not.toBe(plan);
      expect(run.heldAtRunStart).toEqual(["teammate"]);
      expect(run.kernel).toBe(plan.kernel);
      expect(run.deferred).toBe(plan.deferred);
      expect(run.fingerprint).toBe(plan.fingerprint);
      expect(plan.heldAtRunStart).toBeUndefined();
      expect(Object.isFrozen(run)).toBe(true);
      expect(Object.isFrozen(run.heldAtRunStart)).toBe(true);
    });

    it("hands back the plan itself when the run holds nothing or the plan is inert", () => {
      expect(withSessionLoads(plan, [])).toBe(plan);
      expect(withSessionLoads(INERT_RUN_TOOL_PLAN, ["teammate"])).toBe(INERT_RUN_TOOL_PLAN);
    });
  });
});
