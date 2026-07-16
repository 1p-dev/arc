import * as nodePath from "node:path";
import { describe, expect, it } from "vitest";

import { buildCacheOrderedSkillSections } from "../../plugin/src/skills-prompt-builder.js";

describe("cache-ordered skill prompt sections", () => {
  it("keeps shared skills first and moves workspace-owned skills to the agent-specific tail", () => {
    const workspaceDir = nodePath.join(
      nodePath.parse(process.cwd()).root,
      "workspaces",
      "iris",
    );
    const agentSkillsDir = nodePath.join(workspaceDir, "skills");

    const result = buildCacheOrderedSkillSections(
      {
        forceLoaded: [
          {
            name: "iris-core",
            content: "---\nname: iris-core\n---\n# Iris Core",
            path: nodePath.join(agentSkillsDir, "iris-core", "SKILL.md"),
          },
          {
            name: "nano-loop",
            content: "---\nname: nano-loop\n---\n# Shared Worker Loop",
            path: nodePath.join(
              nodePath.parse(process.cwd()).root,
              "state",
              "skills",
              "nano-loop",
              "SKILL.md",
            ),
          },
          {
            name: "channel-webchat",
            content: "# Webchat Guidance",
            path: nodePath.join(
              nodePath.parse(process.cwd()).root,
              "state",
              "skills",
              "channel-webchat",
              "SKILL.md",
            ),
          },
        ],
        hinted: [
          {
            name: "agent-memory",
            description: "Memory routing guidance.",
            path: nodePath.join(
              nodePath.parse(process.cwd()).root,
              "state",
              "skills",
              "agent-memory",
              "SKILL.md",
            ),
          },
        ],
        discoverable: [],
      },
      workspaceDir,
    );

    expect(result.common).toContain("# Shared Worker Loop");
    expect(result.common).toContain("# Webchat Guidance");
    expect(result.common).toContain("## Available Skills");
    expect(result.common).not.toContain("# Iris Core");
    expect(result.agentSpecific).toBe("# Iris Core");
    expect(result.common.indexOf("# Shared Worker Loop")).toBeLessThan(
      result.common.indexOf("# Webchat Guidance"),
    );
  });

  it("does not treat a similarly prefixed sibling directory as agent-owned", () => {
    const workspaceDir = nodePath.join(
      nodePath.parse(process.cwd()).root,
      "workspaces",
      "iris",
    );
    const result = buildCacheOrderedSkillSections(
      {
        forceLoaded: [
          {
            name: "shared-copy",
            content: "# Shared Copy",
            path: nodePath.join(
              `${workspaceDir}-archive`,
              "skills",
              "shared-copy",
              "SKILL.md",
            ),
          },
        ],
        hinted: [],
        discoverable: [],
      },
      workspaceDir,
    );

    expect(result.common).toBe("# Shared Copy");
    expect(result.agentSpecific).toBe("");
  });
});
