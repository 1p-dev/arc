import { describe, expect, it } from "vitest";

import {
  buildHintedToolsSection,
  buildToolsetsSection,
} from "../../easyclaw/src/agents/prompt/tools-sections.js";

describe("tools prompt builder", () => {
  it("shows the exact individual-tool load shape", () => {
    const section = buildHintedToolsSection([
      { name: "job_create", description: "Create a new job." },
    ]);

    expect(section).toContain('tools_load({ tools: ["<name>"] })');
  });

  it("keeps the tools_load and tools_manage toolset parameters distinct", () => {
    const section = buildToolsetsSection();

    expect(section).toContain('tools_load({ toolsets: ["<id>"] })');
    expect(section).toContain('tools_manage({ action: "hint", toolset: "<id>" })');
    expect(section).not.toContain("`tools_load` with `toolset=");
  });
});
