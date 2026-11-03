import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildWorkspaceSkillCommandSpecs, buildWorkspaceSkillSnapshot, loadWorkspaceSkillEntries } from "./skills.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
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

    const entries = loadWorkspaceSkillEntries(workspace, { projectSkillsDirs: [projectSkills] });
    expect(entries.find((entry) => entry.skill.name === "same-name")?.skill.sourceInfo.source).toBe(
      "player-one-project",
    );
    expect(entries.find((entry) => entry.skill.name === "same-name")?.skill.filePath).toContain(
      path.join("project", "skills", "same-name"),
    );
    expect(buildWorkspaceSkillCommandSpecs(workspace, { projectSkillsDirs: [projectSkills] })).toEqual(
      expect.arrayContaining([expect.objectContaining({ skillName: "project-command" })]),
    );
  });

  it("reads every level of a sub-project's scope, and the nearest level wins a name", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-project-layers-"));
    roots.push(root);
    const workspace = path.join(root, "workspace");
    const [acme, europe, g1] = ["acme", "europe", "g1"].map((name) => path.join(root, name, "skills"));
    writeSkill(path.join(workspace, "skills"), "same-name", "WORKSPACE");
    writeSkill(g1, "same-name", "G1");
    writeSkill(g1, "g1-only", "G1 ONLY");
    writeSkill(europe, "same-name", "EUROPE");
    writeSkill(europe, "europe-only", "EUROPE ONLY");
    writeSkill(acme, "acme-only", "ACME ONLY");

    const entries = loadWorkspaceSkillEntries(workspace, { projectSkillsDirs: [acme, europe, g1] });
    const described = (name: string) => entries.find((entry) => entry.skill.name === name)?.skill.description;
    expect(described("acme-only")).toBe("ACME ONLY");
    expect(described("europe-only")).toBe("EUROPE ONLY");
    expect(described("g1-only")).toBe("G1 ONLY");
    expect(described("same-name")).toBe("EUROPE");

    writeSkill(acme, "same-name", "ACME");
    expect(
      loadWorkspaceSkillEntries(workspace, { projectSkillsDirs: [acme, europe, g1] }).find(
        (entry) => entry.skill.name === "same-name",
      )?.skill.description,
    ).toBe("ACME");
  });
});

describe("the snapshot's project stamp (#657)", () => {
  // The stamp is the cache key a session's next turn is compared against, so a
  // snapshot must never claim a project whose skills are not in it.
  function workspaceWithProject(): { workspace: string; projectSkills: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-project-stamp-"));
    roots.push(root);
    const workspace = path.join(root, "workspace");
    const projectSkills = path.join(root, "project", "skills");
    writeSkill(path.join(workspace, "skills"), "workspace-only", "WORKSPACE");
    writeSkill(projectSkills, "project-only", "PROJECT");
    return { workspace, projectSkills };
  }

  it("records the project whose library it read", () => {
    const { workspace, projectSkills } = workspaceWithProject();
    const snapshot = buildWorkspaceSkillSnapshot(workspace, {
      projectSkillsDirs: [projectSkills],
      projectId: "project-42",
    });
    expect(snapshot.projectId).toBe("project-42");
    expect(snapshot.prompt).toContain("project-only");
  });

  it("records nothing when no project library was read, whatever id it is handed", () => {
    const { workspace } = workspaceWithProject();
    const snapshot = buildWorkspaceSkillSnapshot(workspace, { projectId: "project-42" });
    expect(snapshot.projectId).toBeUndefined();
    expect(snapshot.prompt).toContain("workspace-only");
    expect(snapshot.prompt).not.toContain("project-only");
  });
});
