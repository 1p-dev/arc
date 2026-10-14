import { afterEach, describe, expect, it } from "vitest";

import { buildHintedSection } from "../../runtime/src/agents/prompt/skills-sections.js";
import {
  buildHintedToolsSection,
  buildToolsetsSection,
} from "../../runtime/src/agents/prompt/tools-sections.js";

const SKILLS = [
  { name: "website-builder", description: "Build a site", path: "/skills/website-builder" },
  { name: "job-worker", description: "Execute one task", path: "/skills/job-worker" },
] as any;

const TOOLS = [{ name: "oc_cron", description: "Schedule jobs" }];

afterEach(() => {
  delete process.env.PLAYER_ONE_HIDE_PROMPT_CATALOGUES;
});

describe("PLAYER_ONE_HIDE_PROMPT_CATALOGUES", () => {
  it("renders the catalogue tables by default", () => {
    expect(buildHintedSection(SKILLS)).toContain("## Available Skills");
    expect(buildHintedToolsSection(TOOLS)).toContain("## Available Tools");
    // The toolsets table is retired (2026-09-16): tools_search and
    // context_search carry the toolsets, the base prompt does not.
    expect(buildToolsetsSection()).toBe("");
  });

  it("drops all three tables when the switch is on", () => {
    process.env.PLAYER_ONE_HIDE_PROMPT_CATALOGUES = "1";
    expect(buildHintedSection(SKILLS)).toBe("");
    expect(buildHintedToolsSection(TOOLS)).toBe("");
    expect(buildToolsetsSection()).toBe("");
  });

  it("only accepts an explicit on value", () => {
    process.env.PLAYER_ONE_HIDE_PROMPT_CATALOGUES = "0";
    expect(buildHintedToolsSection(TOOLS)).toContain("## Available Tools");
    process.env.PLAYER_ONE_HIDE_PROMPT_CATALOGUES = "";
    expect(buildHintedToolsSection(TOOLS)).toContain("## Available Tools");
  });
});
