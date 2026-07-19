import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const createAgentSkill = readFileSync(
  join(__dirname, "../../plugin/skills-agent/main/create-agent/SKILL.md"),
  "utf-8",
);
const forgeSkill = readFileSync(
  join(__dirname, "../../plugin/skills-agent/main/forge/SKILL.md"),
  "utf-8",
);

describe("Forge Project setup guidance", () => {
  it("makes the current chat Project explicit before agent creation", () => {
    for (const skill of [createAgentSkill, forgeSkill]) {
      expect(skill).toContain("`project_current({})`");
      expect(skill).toContain("project_id");
      expect(skill).toContain("Project");
    }
    expect(createAgentSkill).toContain("`project_membership`");
  });

  it("asks about shared context and credentials in the bundled setup", () => {
    for (const skill of [createAgentSkill, forgeSkill]) {
      expect(skill).toContain("shared Workspaces");
      expect(skill).toContain("Memory Spaces");
      expect(skill).toMatch(/credentials|saved accounts/);
      expect(skill).toContain("never ask for secret values in chat");
    }
  });

  it("distinguishes owner-following resources from Project-wide links", () => {
    expect(createAgentSkill).toContain("canonical Workspace and primary Memory Space follow");
    expect(createAgentSkill).toContain("Project-wide connections");
    expect(createAgentSkill).toContain("`context_connections");
    expect(createAgentSkill).toContain("`vault-use`");
  });
});
