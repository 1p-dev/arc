import { describe, expect, it } from "vitest";
import {
  MODELS_SUB_TABS,
  modelsSubTabFromWildcard,
  modelsSubTabPath,
} from "@/components/settings/model-tabs";

describe("Agent Models sub-tabs", () => {
  it("defines a dedicated Effort tab and route", () => {
    expect(MODELS_SUB_TABS.map(({ key, label }) => ({ key, label }))).toEqual([
      { key: "default", label: "Default" },
      { key: "effort", label: "Effort" },
      { key: "advanced", label: "Advanced Routing" },
      { key: "simulate", label: "Simulate" },
    ]);
    expect(modelsSubTabPath("effort")).toBe("/settings/models/effort");
  });

  it("resolves every supported URL without changing the existing routes", () => {
    expect(modelsSubTabFromWildcard("models")).toBe("default");
    expect(modelsSubTabFromWildcard("models/effort")).toBe("effort");
    expect(modelsSubTabFromWildcard("models/routing")).toBe("advanced");
    expect(modelsSubTabFromWildcard("models/simulate")).toBe("simulate");
    expect(modelsSubTabFromWildcard("models/unknown")).toBe("default");
    expect(modelsSubTabPath("default")).toBe("/settings/models");
    expect(modelsSubTabPath("advanced")).toBe("/settings/models/routing");
    expect(modelsSubTabPath("simulate")).toBe("/settings/models/simulate");
  });
});
