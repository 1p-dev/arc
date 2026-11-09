import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("player-one/plugin-sdk/system-entry", () => ({
  appendSystemEntry: vi.fn(),
}));

import type { ResolvedSkill } from "../../runtime/src/agents/skills/resolution.js";
import {
  classifySkillChangeRoute,
  createSkillsLoadTool,
} from "../../runtime/src/agents/skills/tools/load-tool.js";

// `bundledRoots` is the required first argument since chunk 13 moved this
// tool to the runtime: only the plugin can locate its own bundled skill
// content, so the runtime takes it as a dependency. The suites below
// exercise workspace and project skills, so an empty root list is right.
const bundledRoots = () => [] as string[];

function resolved(source: string, projectId?: string): ResolvedSkill {
  return {
    dir: "/skills/example",
    skillFile: "/skills/example/SKILL.md",
    content: "---\nname: example\n---\n\n# Example\n",
    source,
    ...(projectId ? { projectId, projectLibrary: "skills" as const } : {}),
  };
}

describe("skills_load change routing", () => {
  it("uses the project writer only when it is available to this agent", () => {
    expect(classifySkillChangeRoute({
      hit: resolved("project/skills", "project-1"),
      toolAllowlist: new Set(["project_skills_admin"]),
      bundledGlobal: false,
      sandbox: false,
    })).toEqual({ mode: "direct", tool: "project_skills_admin" });

    expect(classifySkillChangeRoute({
      hit: resolved("project/skill-data", "project-1"),
      toolAllowlist: new Set(["edit"]),
      bundledGlobal: false,
      sandbox: false,
    })).toEqual({ mode: "notes", reason: "edit-tool-unavailable" });
  });

  it("separates an unreadable tool policy from a policy that withholds the tool", () => {
    // Both fail closed to notes. Only the reason differs, so the guidance does
    // not tell an agent it lacks a tool when the policy was never readable.
    expect(classifySkillChangeRoute({
      hit: resolved("project/skills", "project-1"),
      toolAllowlist: new Set(),
      bundledGlobal: false,
      sandbox: false,
      policyAvailable: false,
    })).toEqual({ mode: "notes", reason: "policy-unreadable" });

    expect(classifySkillChangeRoute({
      hit: resolved("workspace"),
      toolAllowlist: new Set(),
      bundledGlobal: false,
      sandbox: false,
      policyAvailable: false,
    })).toEqual({ mode: "notes", reason: "policy-unreadable" });

    expect(classifySkillChangeRoute({
      hit: resolved("project/skills", "project-1"),
      toolAllowlist: new Set(["save_memory"]),
      bundledGlobal: false,
      sandbox: false,
      policyAvailable: true,
    })).toEqual({ mode: "notes", reason: "edit-tool-unavailable" });
  });

  it.each(["workspace", "custom", "global"])(
    "uses edit for a writable %s skill when available",
    (source) => {
      expect(classifySkillChangeRoute({
        hit: resolved(source),
        toolAllowlist: new Set(["edit"]),
        bundledGlobal: false,
        sandbox: false,
      })).toEqual({ mode: "direct", tool: "edit" });
    },
  );

  it("does not claim a writable route when edit is unavailable", () => {
    expect(classifySkillChangeRoute({
      hit: resolved("workspace"),
      toolAllowlist: new Set(["save_memory"]),
      bundledGlobal: false,
      sandbox: false,
    })).toEqual({ mode: "notes", reason: "edit-tool-unavailable" });
  });

  it.each([
    ["global", true],
    ["global/main", false],
    ["global/coder", false],
    ["child", false],
  ] as const)("keeps system-managed source %s notes-only", (source, bundledGlobal) => {
    expect(classifySkillChangeRoute({
      hit: resolved(source),
      toolAllowlist: new Set(["edit", "project_skills_admin"]),
      bundledGlobal,
      sandbox: false,
    })).toEqual({ mode: "notes", reason: "system-managed" });
  });

  it("routes sandbox workspace skills to their owner", async () => {
    expect(classifySkillChangeRoute({
      hit: resolved("workspace"),
      toolAllowlist: new Set(["edit"]),
      bundledGlobal: false,
      sandbox: true,
    })).toEqual({ mode: "owner" });

    const workspace = mkdtempSync(join(tmpdir(), "sandbox-skill-route-"));
    try {
      const skillDir = join(workspace, "skills", "example");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, "SKILL.md"), resolved("workspace").content);
      writeFileSync(join(skillDir, "NOTES.md"), "- Existing owner guidance.\n");
      const output = await createSkillsLoadTool(bundledRoots, workspace, "sandbox", undefined, { sandbox: true })
        .execute("load", { skill: "example" });
      expect(output).toContain("Saving changes: report the change to the owner with `suggestion_record`");
      expect(output).toContain("Only reusable guidance that changes future use of this skill belongs in the skill or its notes");
      expect(output).toContain("Usage history stays in the task or session record");
      expect(output).toContain("Only the owner may clean these agent-workspace notes");
      expect(output).not.toContain("Clean only these agent-workspace notes with `save_memory");
      // The body is the one the search and a guide send: no frontmatter for a
      // caller that cannot edit the file.
      expect(output).toContain("# Example");
      expect(output).not.toContain("name: example");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
