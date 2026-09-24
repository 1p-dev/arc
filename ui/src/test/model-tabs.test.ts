import { describe, expect, it } from "vitest";
import {
  MODELS_SUB_TABS,
  modelsSubTabFromPath,
  modelsSubTabPath,
} from "@/components/settings/model-tabs";

describe("Agent Models sub-tabs", () => {
  it("defines a dedicated Effort tab and route", () => {
    expect(MODELS_SUB_TABS.map(({ key, label }) => ({ key, label }))).toEqual([
      { key: "default", label: "Default" },
      { key: "effort", label: "Effort" },
      { key: "advanced", label: "Advanced Routing" },
      { key: "simulate", label: "Simulate" },
      { key: "web-search", label: "Web Search" },
    ]);
    expect(modelsSubTabPath("effort")).toBe("/admin/models/effort");
  });

  it("gives every sub-tab a real route under /admin/models", () => {
    expect(modelsSubTabFromPath("/admin/models")).toBe("default");
    expect(modelsSubTabFromPath("/admin/models/effort")).toBe("effort");
    expect(modelsSubTabFromPath("/admin/models/routing")).toBe("advanced");
    expect(modelsSubTabFromPath("/admin/models/simulate")).toBe("simulate");
    expect(modelsSubTabFromPath("/admin/models/web-search")).toBe("web-search");
    expect(modelsSubTabFromPath("/admin/models/unknown")).toBe("default");
    expect(modelsSubTabPath("default")).toBe("/admin/models");
    expect(modelsSubTabPath("advanced")).toBe("/admin/models/routing");
    expect(modelsSubTabPath("simulate")).toBe("/admin/models/simulate");
    expect(modelsSubTabPath("web-search")).toBe("/admin/models/web-search");
  });
});
