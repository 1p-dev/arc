import { afterEach, describe, expect, it } from "vitest";

import { buildHintedSection } from "../../easyclaw/src/agents/prompt/skills-sections.js";
import {
  buildHintedToolsSection,
  buildToolsetsSection,
} from "../../easyclaw/src/agents/prompt/tools-sections.js";

const SKILLS = [
  { name: "website-builder", description: "Build a site", path: "/skills/website-builder" },
  { name: "job-worker", description: "Execute one task", path: "/skills/job-worker" },
] as any;

const TOOLS = [{ name: "oc_cron", description: "Schedule jobs" }];

afterEach(() => {
  delete process.env.OPENCLAW_HIDE_PROMPT_CATALOGUES;
});

describe("OPENCLAW_HIDE_PROMPT_CATALOGUES", () => {
  it("renders the catalogue tables by default", () => {
    expect(buildHintedSection(SKILLS)).toContain("## Available Skills");
    expect(buildHintedToolsSection(TOOLS)).toContain("## Available Tools");
    expect(buildToolsetsSection()).toContain("## Available Toolsets");
  });

  it("drops all three tables when the switch is on", () => {
    process.env.OPENCLAW_HIDE_PROMPT_CATALOGUES = "1";
    expect(buildHintedSection(SKILLS)).toBe("");
    expect(buildHintedToolsSection(TOOLS)).toBe("");
    expect(buildToolsetsSection()).toBe("");
  });

  it("only accepts an explicit on value", () => {
    process.env.OPENCLAW_HIDE_PROMPT_CATALOGUES = "0";
    expect(buildToolsetsSection()).toContain("## Available Toolsets");
    process.env.OPENCLAW_HIDE_PROMPT_CATALOGUES = "";
    expect(buildToolsetsSection()).toContain("## Available Toolsets");
  });
});
