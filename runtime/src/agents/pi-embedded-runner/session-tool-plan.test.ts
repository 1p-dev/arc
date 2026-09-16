import { beforeEach, describe, expect, it } from "vitest";
import type { ToolVisibilityTurnInputs, TurnToolUniverseOptions } from "../tools/policy/turn-allow-list.js";
import { __resetSessionToolPlansForTest, resolveSessionToolPlan } from "./session-tool-plan.js";

const REGISTRY = ["context_search", "skills_search", "tools_search", "tools_load", "oc_resource_status", "web_search"];
const KERNEL = ["context_search", "skills_search", "tools_search", "tools_load"];

function inputs(overrides?: Partial<ToolVisibilityTurnInputs>): ToolVisibilityTurnInputs {
  return {
    agentId: "main",
    isSandbox: false,
    effective: { forceLoaded: KERNEL, hinted: [] },
    allowlist: REGISTRY,
    toolPolicy: null,
    loadedTools: [],
    registryToolNames: [...REGISTRY].toSorted(),
    modeForcedTools: [],
    ...overrides,
  };
}

const FLAGGED: TurnToolUniverseOptions = { supportsDeferredToolUniverse: true, senderIsOwner: true };

describe("the session's run tool plan", () => {
  beforeEach(() => {
    __resetSessionToolPlansForTest();
  });

  it("hands back the SAME plan object while the fingerprint holds, so the tools array cannot drift", () => {
    const first = resolveSessionToolPlan({
      sessionKey: "agent:main:s1",
      inputs: inputs(),
      options: FLAGGED,
      eligible: true,
    });
    // A later turn of the same session, with a tool now loaded.
    const second = resolveSessionToolPlan({
      sessionKey: "agent:main:s1",
      inputs: inputs({ loadedTools: ["oc_resource_status"] }),
      options: FLAGGED,
      eligible: true,
    });

    expect(first.enabled).toBe(true);
    expect(second).toBe(first);
  });

  it("replaces the plan when the allowlist moves, which is the one accepted re-cache", () => {
    const before = resolveSessionToolPlan({
      sessionKey: "agent:main:s2",
      inputs: inputs(),
      options: FLAGGED,
      eligible: true,
    });
    const after = resolveSessionToolPlan({
      sessionKey: "agent:main:s2",
      inputs: inputs({ allowlist: [...REGISTRY, "oc_vault"], registryToolNames: [...REGISTRY, "oc_vault"].toSorted() }),
      options: FLAGGED,
      eligible: true,
    });

    expect(after).not.toBe(before);
    expect(after.fingerprint).not.toEqual(before.fingerprint);
    expect(after.deferred).toContain("oc_vault");
  });

  it("keeps sessions apart", () => {
    const a = resolveSessionToolPlan({ sessionKey: "a", inputs: inputs(), options: FLAGGED, eligible: true });
    const b = resolveSessionToolPlan({
      sessionKey: "b",
      inputs: inputs({ allowlist: KERNEL, registryToolNames: [...KERNEL].toSorted() }),
      options: FLAGGED,
      eligible: true,
    });
    expect(a.deferred.length).toBeGreaterThan(0);
    expect(b.enabled).toBe(false);
  });

  it("is inert for an ineligible surface and for a turn with no visibility inputs", () => {
    const engram = resolveSessionToolPlan({
      sessionKey: "agent:engram:s3",
      inputs: inputs(),
      options: FLAGGED,
      eligible: false,
    });
    const noInputs = resolveSessionToolPlan({
      sessionKey: "agent:main:s4",
      inputs: undefined,
      options: FLAGGED,
      eligible: true,
    });

    expect(engram.enabled).toBe(false);
    expect(engram.deferred).toEqual([]);
    expect(noInputs.enabled).toBe(false);
  });

  it("is inert on an unflagged model even when everything else qualifies", () => {
    const plan = resolveSessionToolPlan({
      sessionKey: "agent:main:s5",
      inputs: inputs(),
      options: { supportsDeferredToolUniverse: false, senderIsOwner: true },
      eligible: true,
    });
    expect(plan.enabled).toBe(false);
    expect(plan.deferred).toEqual([]);
  });

  it("still answers when the run has no session key to remember it by", () => {
    const plan = resolveSessionToolPlan({
      sessionKey: undefined,
      inputs: inputs(),
      options: FLAGGED,
      eligible: true,
    });
    expect(plan.enabled).toBe(true);
  });
});
