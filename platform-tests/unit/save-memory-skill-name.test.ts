/**
 * save_memory writes a skill's NOTES.md under the folder the skill name is
 * joined onto: the shared custom-skills folder, or the agent's workspace. The
 * name is one folder name. A name with a separator or a `..` is refused before
 * anything is resolved or written, so it cannot reach a folder outside those
 * homes that happens to hold a SKILL.md (another agent's workspace skill, the
 * bundled skills).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const testPaths = vi.hoisted(() => ({ customSkillsDir: "" }));

// The same seams as save-memory-skill-notes-limit: the catalog resolves only
// what is on disk, and the canon names this test's custom-skills folder.
vi.mock("../../runtime/src/agents/skills/catalog/wiring.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureSkillCatalog: async () => undefined,
  catalogResolve: async () => null,
  catalogWorkspaceSkillFileByDir: async (workspaceDir: string, skillName: string) => {
    const candidate = join(workspaceDir, "skills", skillName, "SKILL.md");
    return existsSync(candidate) ? candidate : null;
  },
}));

vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneCustomSkillsDir: () => testPaths.customSkillsDir,
}));

import { createSaveMemoryTool } from "../../runtime/src/agents/memory/save-memory.js";

let directory: string;
let workspace: string;

function makeSkill(skillDirectory: string, name: string): void {
  mkdirSync(skillDirectory, { recursive: true });
  writeFileSync(join(skillDirectory, "SKILL.md"), `---\nname: ${name}\ndescription: A skill.\n---\n\n# ${name}\n`, "utf8");
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "save-memory-skill-name-"));
  workspace = join(directory, "workspace");
  testPaths.customSkillsDir = join(directory, "custom-skills");
  mkdirSync(testPaths.customSkillsDir, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

describe("save_memory skill name", () => {
  it("refuses a name that climbs out of the skills folder, and writes no notes there", async () => {
    const elsewhere = join(directory, "other-agent", "skills", "their-skill");
    makeSkill(elsewhere, "their-skill");
    const tool = createSaveMemoryTool(workspace);

    const shared = await tool.execute("shared", {
      skill: "../other-agent/skills/their-skill",
      lesson: "Planted note.",
    });
    const replaced = await tool.execute("replace", {
      skill: "../other-agent/skills/their-skill",
      notes: "Planted notes.",
    });

    expect(shared).toMatchObject({ status: "error", error: "invalid_skill_name" });
    expect(replaced).toMatchObject({ status: "error", error: "invalid_skill_name" });
    expect(existsSync(join(elsewhere, "NOTES.md"))).toBe(false);
  });

  it("refuses a separator of either kind, `.` and `..`", async () => {
    const tool = createSaveMemoryTool(workspace);

    for (const skill of ["group/skill", "group\\skill", ".", ".."]) {
      expect(await tool.execute(skill, { skill, lesson: "A note." }), skill).toMatchObject({
        error: "invalid_skill_name",
      });
    }
  });

  it("still writes a shared note for a skill named plainly", async () => {
    makeSkill(join(testPaths.customSkillsDir, "report-writing"), "report-writing");
    const tool = createSaveMemoryTool(workspace);

    const result = await tool.execute("plain", { skill: "report-writing", lesson: "Lead with the figure." });

    expect(result).toMatchObject({ saved: true, skill: "report-writing" });
    expect(readFileSync(join(testPaths.customSkillsDir, "report-writing", "NOTES.md"), "utf8")).toContain(
      "Lead with the figure.",
    );
  });
});
