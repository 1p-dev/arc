import * as nodePath from "node:path";
import { describe, expect, it } from "vitest";

import { buildCacheOrderedSkillSections } from "../../runtime/src/agents/prompt/skills-sections.js";

describe("cache-ordered skill prompt sections", () => {
  it("puts universal force-loaded skills before role and agent-specific skills", () => {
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
            name: "nano-main-identity",
            content: "# Main Identity",
            path: nodePath.join(
              nodePath.parse(process.cwd()).root,
              "state",
              "skills-main",
              "nano-main-identity",
              "SKILL.md",
            ),
            promptScope: "role",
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
            promptScope: "shared",
          },
          {
            name: "nano-agent-security",
            content: "# Shared Security",
            path: nodePath.join(
              nodePath.parse(process.cwd()).root,
              "state",
              "skills",
              "nano-agent-security",
              "SKILL.md",
            ),
            promptScope: "shared",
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
            promptScope: "shared",
          },
        ],
        hinted: [
          {
            name: "create-agent",
            description: "Creates an agent.",
            path: nodePath.join(
              nodePath.parse(process.cwd()).root,
              "state",
              "skills-main",
              "create-agent",
              "SKILL.md",
            ),
            promptScope: "role",
          },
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
            promptScope: "shared",
          },
          {
            name: "iris-reference",
            description: "Iris-specific reference.",
            path: nodePath.join(agentSkillsDir, "iris-reference", "SKILL.md"),
            promptScope: "agent",
          },
        ],
        discoverable: [],
      },
      workspaceDir,
    );

    expect(result.shared).toContain("## nano-loop/SKILL.md\n\n# Shared Worker Loop");
    expect(result.shared).toContain("## nano-agent-security/SKILL.md\n\n# Shared Security");
    // Two shared files, one rule between them; the hint table is not a file
    // and never gets one.
    expect(result.shared.split("\n").filter((line) => line === "---")).toHaveLength(1);
    expect(result.shared).not.toContain("# Main Identity");
    expect(result.shared).not.toContain("# Webchat Guidance");
    // No hint row can reach the shared prefix today: the cache-shared hinted set
    // is the intersection of every ordinary role's hinted defaults, and the
    // worker roles hint nothing (ROLE_HINT_DEFAULTS.general is []), so the
    // intersection is empty. A shared hint reappears the moment one is added to
    // every role, at which point this expectation is the thing that should fail.
    expect(result.shared).not.toContain("## Available Skills");
    expect(result.roleSpecific).toContain("# Main Identity");
    expect(result.roleSpecific).toContain("# Webchat Guidance");
    expect(result.roleSpecific).toContain("## Additional Skills");
    expect(result.roleSpecific).toContain("| create-agent | Creates an agent. |");
    expect(result.roleSpecific).toContain("| agent-memory | Memory routing guidance. |");
    expect(result.agentSpecific).toContain("# Iris Core");
    expect(result.agentSpecific).toContain("## Agent Skills");
    expect(result.agentSpecific).toContain("| iris-reference | Iris-specific reference. |");
    // Force-loaded bodies lead each section; the hint table trails them.
    expect(result.roleSpecific.indexOf("# Main Identity")).toBeLessThan(
      result.roleSpecific.indexOf("## Additional Skills"),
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

    expect(result.shared).toBe("");
    expect(result.roleSpecific).toBe("## shared-copy/SKILL.md\n\n# Shared Copy");
    expect(result.agentSpecific).toBe("");
  });

  it("keeps a role override of a universal skill out of the shared prefix", () => {
    const workspaceDir = nodePath.join(
      nodePath.parse(process.cwd()).root,
      "workspaces",
      "iris",
    );
    const result = buildCacheOrderedSkillSections(
      {
        forceLoaded: [
          {
            name: "nano-loop",
            content: "# Main-specific Loop Override",
            path: nodePath.join(
              nodePath.parse(process.cwd()).root,
              "state",
              "skills-main",
              "nano-loop",
              "SKILL.md",
            ),
            promptScope: "role",
          },
        ],
        hinted: [],
        discoverable: [],
      },
      workspaceDir,
    );

    expect(result.shared).toBe("");
    expect(result.roleSpecific).toBe("## nano-loop/SKILL.md\n\n# Main-specific Loop Override");
  });
});
