import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyPackToAgent } from "./apply-pack.js";

describe("applyPackToAgent skill folder installation", () => {
  let root = "";
  let workspaceDir = "";
  let outsideDir = "";
  let packSkillsDir = "";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "apply-pack-pinned-"));
    workspaceDir = path.join(root, "workspace");
    outsideDir = path.join(root, "outside");
    packSkillsDir = path.join(root, "pack-skills");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(packSkillsDir, "sample-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(packSkillsDir, "sample-skill", "SKILL.md"),
      "---\nname: Sample Skill Title\ndescription: Test\n---\n\nBody.\n",
      "utf8",
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const makeDraft = () => ({
    name: "Sample Agent",
    role: "Assistant",
    model: "test/model",
    workspaceFiles: {},
    skills: { forceLoaded: ["sample-skill"], hinted: [] },
    tools: { profile: "standard" },
    mcpServers: [],
  });

  it("installs pack skills inside the workspace and normalizes frontmatter names", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const result = await applyPackToAgent({
      workspaceDir,
      newAgentId: "agent-sample",
      draft: makeDraft() as never,
      packSkillsDir,
      logger,
      refreshSkillIndex: vi.fn(async () => {}),
    });

    expect(result.installedSkills).toEqual(["sample-skill"]);
    const installedSkillMd = fs.readFileSync(path.join(workspaceDir, "skills", "sample-skill", "SKILL.md"), "utf8");
    expect(installedSkillMd).toContain("name: sample-skill");
  });

  it("does not copy pack skills through a workspace skills symlink pointing outside", async () => {
    fs.symlinkSync(outsideDir, path.join(workspaceDir, "skills"));
    const logger = { info: vi.fn(), warn: vi.fn() };

    const result = await applyPackToAgent({
      workspaceDir,
      newAgentId: "agent-sample",
      draft: makeDraft() as never,
      packSkillsDir,
      logger,
      refreshSkillIndex: vi.fn(async () => {}),
    });

    expect(result.installedSkills).toEqual([]);
    expect(fs.existsSync(path.join(outsideDir, "sample-skill"))).toBe(false);
    expect(logger.warn).toHaveBeenCalled();
  });

  it("preserves a linked file inside a pack skill without overwriting its target outside", async () => {
    const outsideTarget = path.join(outsideDir, "outside.md");
    fs.writeFileSync(outsideTarget, "---\nname: Outside\n---\nKeep.\n", "utf8");
    fs.rmSync(path.join(packSkillsDir, "sample-skill", "SKILL.md"));
    fs.symlinkSync(outsideTarget, path.join(packSkillsDir, "sample-skill", "SKILL.md"));

    const logger = { info: vi.fn(), warn: vi.fn() };
    const result = await applyPackToAgent({
      workspaceDir,
      newAgentId: "agent-sample",
      draft: makeDraft() as never,
      packSkillsDir,
      logger,
      refreshSkillIndex: vi.fn(async () => {}),
    });

    expect(result.installedSkills).toEqual(["sample-skill"]);
    expect(fs.lstatSync(path.join(workspaceDir, "skills", "sample-skill", "SKILL.md")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(outsideTarget, "utf8")).toBe("---\nname: Outside\n---\nKeep.\n");
  });
});
