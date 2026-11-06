import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const testPaths = vi.hoisted(() => ({ customSkillsDir: "" }));

// Mocked at the CANON, not at the `player-one-paths` seam. The seam's
// `getCustomSkillsDir()` is a call-through to `resolvePlayerOneCustomSkillsDir`, so
// overriding the canon covers the plugin modules that still go through the seam
// AND the runtime resolver, which now imports the canon directly. Overriding
// only the seam would leave the resolver reading the real custom-skills dir.
vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneCustomSkillsDir: () => testPaths.customSkillsDir,
}));
import {
  closePlayerOneDb,
  setPlayerOneDbPathForTests,
} from "../../runtime/src/player-one-db/database.js";
import {
  createProjectSkill,
  getProjectSkill,
  readProjectSkillFile,
  resolveProjectSkillDirectory,
} from "../../runtime/src/plugin-sdk/projects.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
// Spied on directly, not through the `player-one/plugin-sdk/projects` re-export: the
// runtime skill resolver imports the skills store itself, so a spy installed on
// the seam object no longer intercepts the read it is meant to fail. Spying on
// the source module covers the seam's consumers as well as the resolver.
import * as projectSkillsStore from "../../runtime/src/projects/skills-store.js";
import { createProject, setSessionProjectId } from "player-one/plugin-sdk/projects";
import {
  readSkillNoteSources,
  sharedSkillNotesDir,
} from "../../runtime/src/agents/skills/notes.js";
import { createSaveMemoryTool } from "../../runtime/src/agents/memory/save-memory.js";

let directory: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-skill-notes-"));
  testPaths.customSkillsDir = join(directory, "custom-skills");
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = join(directory, "state");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  rmSync(directory, { recursive: true, force: true });
});

describe("project skill notes", () => {
  it("defaults save_memory to the active project's skill bundle", async () => {
    const project = createProject({ name: "Notes project" });
    const sessionKey = "agent:main:aa:project-skill-notes";
    const ref = {
      projectId: project.id,
      library: "skills" as const,
      name: "project-process",
    };
    await createProjectSkill({
      ...ref,
      files: [{
        filePath: "SKILL.md",
        content: "---\nname: project-process\ndescription: Project process.\n---\n\n# Project process\n",
      }],
    });
    setSessionProjectId(sessionKey, project.id);

    const result = await createSaveMemoryTool(undefined, {
      sessionKey,
      agentId: "main",
    }).execute("save", {
      skill: ref.name,
      lesson: "Use the project-specific approval sequence.",
    });

    expect(result).toMatchObject({
      saved: true,
      target: "skill_notes",
      skill: ref.name,
      scope: "project",
    });
    expect((await readProjectSkillFile({ ...ref, filePath: "NOTES.md" })).toString("utf8"))
      .toContain("Use the project-specific approval sequence.");
    expect(existsSync(join(sharedSkillNotesDir(ref.name), "NOTES.md"))).toBe(false);

    expect(await createSaveMemoryTool(undefined, {
      sessionKey,
      agentId: "main",
    }).execute("save-shared", {
      skill: ref.name,
      lesson: "Do not leak this into a same-named shared skill.",
      scope: "shared",
    })).toMatchObject({
      status: "error",
      error: "project_skill_scope_required",
    });

    const edited = await createSaveMemoryTool(undefined, {
      sessionKey,
      agentId: "main",
    }).execute("edit", {
      skill: ref.name,
      notes: "- Kept entry only.",
    });
    expect(edited).toMatchObject({
      saved: true,
      target: "skill_notes_edit",
      scope: "project",
      cleared: false,
    });
    expect((await readProjectSkillFile({ ...ref, filePath: "NOTES.md" })).toString("utf8"))
      .toBe("- Kept entry only.\n");

    const cleared = await createSaveMemoryTool(undefined, {
      sessionKey,
      agentId: "main",
    }).execute("clear", {
      skill: ref.name,
      notes: "",
    });
    expect(cleared).toMatchObject({
      saved: true,
      target: "skill_notes_edit",
      scope: "project",
      cleared: true,
    });
    await expect(readProjectSkillFile({ ...ref, filePath: "NOTES.md" })).rejects.toThrow();
  });

  it("reveals current notes after a save and supports pure-text bulk edits", async () => {
    const workspace = join(directory, "workspace-bulk");
    const skillName = "bulk-edit-lessons";
    const skillDirectory = join(workspace, "skills", skillName);
    mkdirSync(skillDirectory, { recursive: true });
    writeFileSync(
      join(skillDirectory, "SKILL.md"),
      `---\nname: ${skillName}\ndescription: Bulk edit test.\n---\n\n# Bulk\n`,
      "utf8",
    );

    const tool = createSaveMemoryTool(workspace, {
      sessionKey: "agent:main:aa:bulk-edit",
      agentId: "main",
    });
    const saved = await tool.execute("save", {
      skill: skillName,
      lesson: "Use the staging cluster for load tests.",
    });
    expect(saved).toMatchObject({ saved: true, scope: "shared" });
    expect((saved as { current_notes: Record<string, string> }).current_notes.shared)
      .toContain("staging cluster");

    expect(await tool.execute("both", {
      skill: skillName,
      lesson: "One entry.",
      notes: "- Replacement.",
    })).toMatchObject({
      status: "error",
      error: "conflicting_params",
    });

    const replaced = await tool.execute("edit", {
      skill: skillName,
      notes: "- Only this entry survives.",
    });
    expect(replaced).toMatchObject({
      saved: true,
      target: "skill_notes_edit",
      scope: "shared",
      cleared: false,
    });
    expect(readFileSync(join(sharedSkillNotesDir(skillName), "NOTES.md"), "utf8"))
      .toBe("- Only this entry survives.\n");
    expect((replaced as { current_notes: Record<string, string> }).current_notes.shared)
      .toBe("- Only this entry survives.\n");

    const cleared = await tool.execute("clear", { skill: skillName, notes: "" });
    expect(cleared).toMatchObject({
      saved: true,
      target: "skill_notes_edit",
      scope: "shared",
      cleared: true,
    });
    expect(existsSync(join(sharedSkillNotesDir(skillName), "NOTES.md"))).toBe(false);
    expect((cleared as { current_notes: Record<string, string> }).current_notes.shared)
      .toBeUndefined();
  });

  it("attaches only bundled notes when a project-owned skill wins resolution", async () => {
    const project = createProject({ name: "Exclusive notes" });
    const ref = {
      projectId: project.id,
      library: "skills" as const,
      name: "same-name",
    };
    await createProjectSkill({
      ...ref,
      files: [
        {
          filePath: "SKILL.md",
          content: "---\nname: same-name\ndescription: Project contract.\n---\n\n# Project contract\n",
        },
        { filePath: "NOTES.md", content: "- Project-only note.\n" },
      ],
    });
    const sharedDirectory = sharedSkillNotesDir(ref.name);
    mkdirSync(sharedDirectory, { recursive: true });
    writeFileSync(join(sharedDirectory, "NOTES.md"), "- Shared same-name note.\n", "utf8");

    const projectDirectory = resolveProjectSkillDirectory(ref);
    const notes = await readSkillNoteSources(ref.name, { projectSkillDir: projectDirectory });

    expect(notes).toEqual({
      project: "- Project-only note.\n",
      user: null,
      shared: null,
    });
    expect(readFileSync(join(sharedDirectory, "NOTES.md"), "utf8"))
      .toContain("Shared same-name note.");
  });

  it("writes a project note OVERLAY for a shared skill on a project chat", async () => {
    const project = createProject({ name: "Shared skill note routing" });
    const sessionKey = "agent:main:aa:shared-skill-note-routing";
    const workspace = join(directory, "workspace");
    const skillName = "workspace-routing-lesson";
    const skillDirectory = join(workspace, "skills", skillName);
    mkdirSync(skillDirectory, { recursive: true });
    writeFileSync(
      join(skillDirectory, "SKILL.md"),
      `---\nname: ${skillName}\ndescription: Test shared routing.\n---\n\n# Shared routing\n`,
      "utf8",
    );
    setSessionProjectId(sessionKey, project.id);

    const tool = createSaveMemoryTool(workspace, { sessionKey, agentId: "main" });
    // Operator-pinned contract (private-repo/1p/plans/skills-resolution-rearchitecture/):
    // scope "project" on a shared skill writes a notes-only OVERLAY in the
    // project; the shared body never forks and never becomes project-owned.
    const overlaid = await tool.execute("project-scope", {
      skill: skillName,
      lesson: "Let resolved skill ownership select the notes destination.",
      scope: "project",
    });
    expect(overlaid).toMatchObject({
      saved: true,
      target: "skill_notes",
      scope: "project",
    });
    const overlayDir = resolveProjectSkillDirectory({
      projectId: project.id,
      library: "skills",
      name: skillName,
    });
    expect(readFileSync(join(overlayDir, "NOTES.md"), "utf8"))
      .toContain("Let resolved skill ownership select the notes destination.");
    expect(existsSync(join(overlayDir, "SKILL.md"))).toBe(false);
    expect(await getProjectSkill({ projectId: project.id, library: "skills", name: skillName }))
      .toBeNull();

    const saved = await tool.execute("default-scope", {
      skill: skillName,
      lesson: "Let resolved skill ownership select the notes destination.",
    });
    expect(saved).toMatchObject({
      saved: true,
      target: "skill_notes",
      skill: skillName,
      scope: "shared",
    });
    expect(readFileSync(join(sharedSkillNotesDir(skillName), "NOTES.md"), "utf8"))
      .toContain("Let resolved skill ownership select the notes destination.");
  });

  it("fails closed when project skill ownership cannot be verified", async () => {
    const project = createProject({ name: "Unreadable project skill" });
    const sessionKey = "agent:main:aa:unreadable-project-skill";
    const skillName = "ownership-sensitive";
    await createProjectSkill({
      projectId: project.id,
      library: "skills",
      name: skillName,
      files: [{
        filePath: "SKILL.md",
        content: `---\nname: ${skillName}\ndescription: Project-owned skill.\n---\n\n# Project skill\n`,
      }],
    });
    const sharedBodyDir = join(testPaths.customSkillsDir, skillName);
    mkdirSync(sharedBodyDir, { recursive: true });
    writeFileSync(
      join(sharedBodyDir, "SKILL.md"),
      `---\nname: ${skillName}\ndescription: Lower-scope duplicate.\n---\n\n# Shared skill\n`,
      "utf8",
    );
    setSessionProjectId(sessionKey, project.id);
    vi.spyOn(projectSkillsStore, "readProjectSkillFile").mockRejectedValueOnce(
      new Error("project_skill_file_unreadable"),
    );

    const result = await createSaveMemoryTool(undefined, {
      sessionKey,
      agentId: "main",
    }).execute("save", {
      skill: skillName,
      lesson: "This must not fall through into shared notes.",
    });

    expect(result).toMatchObject({
      status: "error",
      error: "project_skill_resolution_failed",
    });
    expect(existsSync(join(sharedSkillNotesDir(skillName), "NOTES.md"))).toBe(false);
  });
});
