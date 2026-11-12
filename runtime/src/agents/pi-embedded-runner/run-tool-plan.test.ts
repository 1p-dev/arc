import { describe, expect, it } from "vitest";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import {
  createPlanNameResolver,
  createRunToolPlan,
  INERT_RUN_TOOL_PLAN,
  isDeferredToolName,
  isRunToolPlanActive,
  RUN_TOOL_PLAN_DRIFT_EVENT,
  runToolPlanDriftFields,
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

  describe("a tool name read off the wire", () => {
    const plan = createRunToolPlan({ ...base, deferred: ["read", "write", "mcp_lookup", "oc_resource_status"] });
    const nothingOnWire: ReadonlySet<string> = new Set();
    const planName = createPlanNameResolver(plan, nothingOnWire);

    it("comes back in the plan's spelling when the sign-in route sent it in another casing", () => {
      // pi's Claude Code casing, and the sign-in guard's `MCP_` for `mcp_`.
      expect(planName("Read")).toBe("read");
      expect(planName("Write")).toBe("write");
      expect(planName("MCP_lookup")).toBe("mcp_lookup");
    });

    it("leaves a name that is already the plan's, or that the plan does not know, as it is", () => {
      expect(planName("read")).toBe("read");
      expect(planName("tools_load")).toBe("tools_load");
      expect(planName("Edit")).toBe("Edit");
      expect(planName("unplanned_tool")).toBe("unplanned_tool");
    });

    it("does not fold a name onto a plan name that is itself on the wire", () => {
      // A client tool `Read` beside the plan's own `read`: nothing renamed `read`.
      const planNameWithRead = createPlanNameResolver(plan, new Set(["read", "Read"]));
      expect(planNameWithRead("Read")).toBe("Read");
      expect(planNameWithRead("Write")).toBe("write");
    });

    it("keeps the first of two plan names that differ only in case, and prefers an exact match", () => {
      const twins = createPlanNameResolver(createRunToolPlan({ ...base, deferred: ["Read", "read"] }), nothingOnWire);
      expect(twins("Read")).toBe("Read");
      expect(twins("read")).toBe("read");
      expect(twins("READ")).toBe("Read");
    });
  });

  describe("the tripwire's line", () => {
    const fields = (
      drift: { unmatchedDeferred: string[]; unplanned: string[] },
      sessionKey: string | undefined = "agent:main:aa:s1",
    ) =>
      runToolPlanDriftFields({
        runId: "9f1c2d3e-aaaa-bbbb-cccc-000000000000",
        sessionKey,
        model: "anthropic/claude-opus-5-5",
        drift,
      });

    it("is the shipped event, with the ids logs_query joins on and the names", () => {
      expect(RUN_TOOL_PLAN_DRIFT_EVENT).toBe("tool-plan-unmatched");
      const lines: string[] = [];
      const logger = createTaggedLogger(
        { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m), error: (m: string) => lines.push(m) },
        "tools-visibility",
      );

      logger.warn(fields({ unmatchedDeferred: ["read", "write"], unplanned: ["Read", "Write"] }));

      expect(lines).toEqual([
        "[tools-visibility] lvl=warn evt=tool-plan-unmatched run=9f1c2d3e session=agent:main:aa:s1 " +
          "model=anthropic/claude-opus-5-5 unmatchedDeferred=2 unmatchedNames=read,write unplanned=2 unplannedNames=Read,Write",
      ]);
    });

    it("counts every name and shows the first twelve", () => {
      const many = Array.from({ length: 15 }, (_, index) => `tool_${index}`);
      const out = fields({ unmatchedDeferred: many, unplanned: ["Read"] });

      expect(out.unmatchedDeferred).toBe(15);
      expect(out.unmatchedNames).toBe(`${many.slice(0, 12).join(",")},+3`);
      expect(out.unmatchedNames).not.toContain("tool_12");
    });

    it("leaves the session out of the line for a run with no session key", () => {
      const out = runToolPlanDriftFields({
        runId: "9f1c2d3e-aaaa-bbbb-cccc-000000000000",
        sessionKey: undefined,
        model: "anthropic/claude-opus-5-5",
        drift: { unmatchedDeferred: ["read"], unplanned: ["Read"] },
      });
      const lines: string[] = [];
      createTaggedLogger(
        { info: () => {}, warn: (m: string) => lines.push(m), error: () => {} },
        "tools-visibility",
      ).warn(out);

      expect(lines[0]).not.toContain("session=");
    });
  });
});
