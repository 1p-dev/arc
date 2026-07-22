import { describe, expect, it } from "vitest";
import { displayedModelEffort } from "@/lib/effort";
import type { ModelEffortSpec } from "@/monitors/hooks";

const effort: ModelEffortSpec = {
  levels: ["low", "medium", "high", "xhigh", "max"],
  native: "medium",
  default: "high",
};

describe("model effort display resolution", () => {
  it("uses each model's configured default when the session effort is inherited", () => {
    expect(displayedModelEffort("max", false, effort, "medium")).toBe("medium");
    expect(displayedModelEffort("max", false, effort, "max")).toBe("max");
  });

  it("keeps an explicit chat effort override across model changes", () => {
    expect(displayedModelEffort("max", true, effort, "medium")).toBe("max");
  });
});
