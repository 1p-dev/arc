import { describe, expect, it } from "vitest";
import { passthroughStopReason } from "./runtime-stop-reason.js";

/**
 * #565. The guarantee that matters here is a COMPILE-TIME one and cannot be
 * asserted at runtime: `satisfies Record<StopReason, string>` turns an upstream
 * vocabulary change into a red build instead of a silent behaviour change. That
 * half is verified by mutation -- removing a key (as if pi-ai added a member)
 * fails with TS2741, and adding one (as if pi-ai renamed a member) fails with
 * TS2353.
 *
 * What is left to check at runtime is only that the passthrough passes through:
 * this replaced a widening cast and must not have changed any value on the way.
 */
describe("passthroughStopReason", () => {
  it("returns each stop reason unchanged", () => {
    for (const reason of ["stop", "length", "toolUse", "error", "aborted"] as const) {
      expect(passthroughStopReason(reason), reason).toBe(reason);
    }
  });

  it("passes absence through as absence", () => {
    expect(passthroughStopReason(undefined)).toBeUndefined();
  });

  it("never answers with the meta-level `tool_calls` literal", () => {
    // The runtime's word is `toolUse`. `tool_calls` on the run meta can only
    // come from this repository's own client-tool branch, which is what makes
    // the empty-turn suppression coherent (#565).
    for (const reason of ["stop", "length", "toolUse", "error", "aborted"] as const) {
      expect(passthroughStopReason(reason)).not.toBe("tool_calls");
    }
  });
});
