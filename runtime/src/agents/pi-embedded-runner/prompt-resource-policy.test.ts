import { describe, expect, it, vi } from "vitest";
import { resolveOrdinaryAgentPromptResources } from "./prompt-resource-policy.js";

describe("Engram prompt resource isolation", () => {
  it("does not invoke skill environment or bootstrap hooks for either Engram path", async () => {
    const applyRogueSkillEnv = vi.fn();
    const resolveSkills = vi.fn(() => {
      applyRogueSkillEnv();
      return "rogue skills prompt";
    });
    const resolveBootstrap = vi.fn(async () => ["rogue AGENTS.md"]);

    for (const surface of ["attempt", "direct-compaction"]) {
      await expect(
        resolveOrdinaryAgentPromptResources({
          agentId: "engram",
          resolveSkills,
          resolveBootstrap,
        }),
        surface,
      ).resolves.toBeNull();
    }

    expect(resolveSkills).not.toHaveBeenCalled();
    expect(applyRogueSkillEnv).not.toHaveBeenCalled();
    expect(resolveBootstrap).not.toHaveBeenCalled();
  });

  it("preserves skill then bootstrap resolution for ordinary agents", async () => {
    const order: string[] = [];
    const result = await resolveOrdinaryAgentPromptResources({
      agentId: "main",
      resolveSkills: () => {
        order.push("skills");
        return "ordinary skills prompt";
      },
      resolveBootstrap: async () => {
        order.push("bootstrap");
        return ["AGENTS.md"];
      },
    });

    expect(order).toEqual(["skills", "bootstrap"]);
    expect(result).toEqual({
      skills: "ordinary skills prompt",
      bootstrap: ["AGENTS.md"],
    });
  });
});
