import { describe, expect, it } from "vitest";
import { listCoreToolSections, resolveCoreToolProfilePolicy } from "./tool-catalog.js";

describe("tool-catalog", () => {
  it("includes timer in every ordinary profile", () => {
    for (const profile of ["minimal", "coding", "messaging"] as const) {
      const policy = resolveCoreToolProfilePolicy(profile);
      expect(policy?.allow).toContain("timer");
    }
  });

  it("includes web_search and web_fetch in the coding profile policy", () => {
    const policy = resolveCoreToolProfilePolicy("coding");
    expect(policy).toBeDefined();
    expect(policy!.allow).toContain("web_search");
    expect(policy!.allow).toContain("web_fetch");
    expect(policy!.allow).toContain("image_generate");
    expect(policy!.allow).toContain("agent_chat");
  });

  it("catalogues chat_folders as an optional UI tool", () => {
    const ui = listCoreToolSections().find((section) => section.id === "ui");
    expect(ui?.tools).toContainEqual(
      expect.objectContaining({
        id: "chat_folders",
        label: "chat_folders",
      }),
    );
    expect(resolveCoreToolProfilePolicy("coding")?.allow).not.toContain("chat_folders");
  });

  it("does not catalogue the removed canvas agent tool", () => {
    const ui = listCoreToolSections().find((section) => section.id === "ui");
    expect(ui?.tools.map((tool) => tool.id)).not.toContain("canvas");
  });
});
