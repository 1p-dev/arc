import { describe, expect, it } from "vitest";

import {
  formatSearchableSkillLocation,
  publicSkillLocationFields,
} from "../../easyclaw/src/agents/skills/output.js";

describe("context_search skill output", () => {
  it("renders a shared skill by name while retaining path metadata separately", () => {
    const skill = {
      name: "shared-skill",
      description: "Shared skill.",
      tags: [],
      tier: "deferred" as const,
      path: "C:\\state\\skills\\shared-skill\\SKILL.md",
    };

    expect(formatSearchableSkillLocation(skill)).toBe("shared-skill");
    expect(publicSkillLocationFields(skill)).toEqual({ path: skill.path });
  });
});
