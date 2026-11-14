import { describe, expect, it } from "vitest";
import { newlyRefusedKeys, notRoutableFallbackKeys } from "@/lib/routableChainPlace";

// Where a chain may hold a model kept out of automatic use. The runtime's
// routing.set refuses the same writes; this is the editor saying so first.
const KEPT = new Set(["fixture/kept"]);

describe("where a chain may hold a not-routable model", () => {
  it("the default chain refuses it at every position, the first included", () => {
    expect(notRoutableFallbackKeys("default", ["fixture/kept", "fixture/a"], KEPT)).toEqual(["fixture/kept"]);
    expect(notRoutableFallbackKeys("default", ["fixture/a", "fixture/kept"], KEPT)).toEqual(["fixture/kept"]);
  });

  it("a rule's chain lets it lead (a choice on purpose) and refuses it as a fallback", () => {
    expect(notRoutableFallbackKeys("rule", ["fixture/kept", "fixture/a"], KEPT)).toEqual([]);
    expect(notRoutableFallbackKeys("rule", ["fixture/a", "fixture/kept"], KEPT)).toEqual(["fixture/kept"]);
  });

  it("refuses nothing when the list is empty", () => {
    expect(notRoutableFallbackKeys("default", ["fixture/kept"], new Set())).toEqual([]);
  });

  it("reports only what a change newly puts where it is refused, so a chain that already holds one can still be edited", () => {
    const before = ["fixture/a", "fixture/kept"];
    expect(newlyRefusedKeys("rule", before, ["fixture/kept", "fixture/a"], KEPT)).toEqual([]);
    expect(newlyRefusedKeys("rule", before, [...before, "fixture/b"], KEPT)).toEqual([]);
    expect(newlyRefusedKeys("rule", ["fixture/a"], ["fixture/a", "fixture/kept"], KEPT)).toEqual(["fixture/kept"]);
  });
});
