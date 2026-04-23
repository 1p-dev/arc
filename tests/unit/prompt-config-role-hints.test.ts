import { describe, expect, it } from "vitest";

import {
  buildForgedSkillsConfig,
  getDefaultForceLoadedSkills,
  getDefaultHintedSkills,
  inferPromptConfigRoleHint,
  inferSkillsRoleHint,
} from "../../plugin/src/prompt-config.js";

describe("prompt-config role inference", () => {
  it("maps blank Forge frontend roles to coder defaults", () => {
    expect(
      inferSkillsRoleHint({
        title: "Frontend Developer",
        domain: "general",
        description: "Builds responsive React apps.",
      }),
    ).toBe("coder");

    expect(
      inferPromptConfigRoleHint({
        title: "Frontend Developer",
        domain: "general",
        description: "Builds responsive React apps.",
      }),
    ).toBe("worker");
  });

  it("maps writer-like roles from natural language, not only exact ids", () => {
    expect(
      inferSkillsRoleHint({
        title: "Blog Writer",
        domain: "general",
        description: "Writes SEO articles and content briefs.",
      }),
    ).toBe("writer");
  });

  it("builds forged configs with role defaults even when the draft had no explicit skills", () => {
    const config = buildForgedSkillsConfig({
      title: "Frontend Developer",
      domain: "general",
      description: "Builds responsive React apps.",
      forceLoaded: [],
      hinted: [],
    });

    expect(config.forceLoaded).toContain("job-worker-code");
    expect(config.hinted).toContain("git-workspace");
  });

  it("keeps passthrough skill defaults empty", () => {
    expect(inferSkillsRoleHint({ agentId: "passthrough" })).toBe("passthrough");
    expect(getDefaultForceLoadedSkills("passthrough")).toEqual([]);
    expect(getDefaultHintedSkills("passthrough")).toEqual([]);
  });
});
