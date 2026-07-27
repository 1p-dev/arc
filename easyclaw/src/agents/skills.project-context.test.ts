import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildWorkspaceSkillCommandSpecs, loadWorkspaceSkillEntries } from "./skills.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function writeSkill(root: string, name: string, marker: string): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${marker}\nuser-invocable: true\n---\n\n# ${marker}\n`,
    "utf8",
  );
}

describe("native project skill loading", () => {
  it("places active project skills above workspace skills and exposes their slash command", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-project-skills-"));
    roots.push(root);
    const workspace = path.join(root, "workspace");
    const projectSkills = path.join(root, "project", "skills");
    writeSkill(path.join(workspace, "skills"), "same-name", "WORKSPACE");
    writeSkill(projectSkills, "same-name", "PROJECT");
    writeSkill(projectSkills, "project-command", "PROJECT COMMAND");

    const entries = loadWorkspaceSkillEntries(workspace, { projectSkillsDir: projectSkills });
    expect(entries.find((entry) => entry.skill.name === "same-name")?.skill.sourceInfo.source).toBe(
      "easy-project",
    );
    expect(entries.find((entry) => entry.skill.name === "same-name")?.skill.filePath).toContain(
      path.join("project", "skills", "same-name"),
    );
    expect(buildWorkspaceSkillCommandSpecs(workspace, { projectSkillsDir: projectSkills })).toEqual(
      expect.arrayContaining([expect.objectContaining({ skillName: "project-command" })]),
    );
  });
});
