import { describe, expect, it } from "vitest";
import { mergeBeforePromptBuildToolsFilter } from "./hooks.js";

/**
 * The cross-plugin tools-filter contract: allow shrinks (intersection), deny
 * grows (union), and an absent filter never becomes an empty one that would
 * drop every tool. The attempt site applies this SAME exported function when
 * combining the runtime decider's allow list (from toolVisibilityInputs)
 * with plain `tools` filters, so these cases pin both the hook-runner merge
 * and the decider combination in one place.
 */
describe("mergeBeforePromptBuildToolsFilter", () => {
  it("intersects allow lists, keeping the accumulator's order", () => {
    expect(
      mergeBeforePromptBuildToolsFilter(
        { allow: ["read", "edit", "exec"] },
        { allow: ["exec", "read"] },
      ),
    ).toEqual({ allow: ["read", "exec"] });
  });

  it("a one-sided allow passes through as a copy", () => {
    const allow = ["read", "edit"];
    const merged = mergeBeforePromptBuildToolsFilter({ allow }, undefined);
    expect(merged).toEqual({ allow: ["read", "edit"] });
    expect(merged?.allow).not.toBe(allow);
  });

  it("unions deny lists, and deny survives alongside an intersection", () => {
    expect(
      mergeBeforePromptBuildToolsFilter(
        { allow: ["read", "edit"], deny: ["oc_tts"] },
        { allow: ["edit"], deny: ["web_search", "oc_tts"] },
      ),
    ).toEqual({ allow: ["edit"], deny: ["oc_tts", "web_search"] });
  });

  it("two absent filters merge to undefined, never an empty filter", () => {
    expect(mergeBeforePromptBuildToolsFilter(undefined, undefined)).toBeUndefined();
    expect(mergeBeforePromptBuildToolsFilter({}, {})).toBeUndefined();
  });

  it("an empty intersection is a real (deny-everything) allow, not undefined", () => {
    // Two plugins that disagree completely have decided: nothing survives.
    expect(mergeBeforePromptBuildToolsFilter({ allow: ["read"] }, { allow: ["exec"] })).toEqual({
      allow: [],
    });
  });
});
