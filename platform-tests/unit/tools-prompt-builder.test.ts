import { describe, expect, it } from "vitest";

import {
  buildHintedToolsSection,
  buildToolsetsSection,
} from "../../runtime/src/agents/prompt/tools-sections.js";

describe("tools prompt builder", () => {
  it("shows the exact individual-tool load shape", () => {
    const section = buildHintedToolsSection([
      { name: "job_create", description: "Create a new job." },
    ]);

    expect(section).toContain('tools_load({ tools: ["<name>"] })');
  });

  it("renders no toolsets table: tools_search and context_search carry them", () => {
    // Retired 2026-09-16 with the base-prompt trim; the load shapes for a
    // toolset live in the tools_search result, not in the prompt.
    expect(buildToolsetsSection()).toBe("");
  });
});
