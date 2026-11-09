import { describe, expect, it } from "vitest";
import { normalizeToolName } from "./tool-policy-shared.js";
import { classifyStaleToolName, RENAMED_TOOL_ALIASES } from "./tools/policy/stale-tool-name.js";

describe("the judge tool became decide (2026-11-09)", () => {
  it("makes a saved allow or deny entry under the old name reach decide", () => {
    expect(normalizeToolName("judge")).toBe("decide");
    expect(normalizeToolName("oc_judge")).toBe("decide");
    expect(normalizeToolName("decide")).toBe("decide");
  });

  it("tells the operator the old entry is a rename, not dead weight", () => {
    expect(RENAMED_TOOL_ALIASES.judge).toBe("decide");
    expect(classifyStaleToolName("judge", new Set(["decide"]))).toEqual({ classification: "alias", aliasOf: "decide" });
  });
});
