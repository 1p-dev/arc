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

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeEasyDb,
  setEasyDbPathForTests,
} from "../../easyclaw/src/easy-db/database.js";
import {
  createProjectSkill,
  readProjectSkillFile,
  resolveProjectSkillDirectory,
} from "../../easyclaw/src/plugin-sdk/projects.js";
import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import { createProject, setSessionProjectId } from "../../plugin/src/projects.js";
import {
  readSkillNoteSources,
  sharedSkillNotesDir,
} from "../../plugin/src/skill-notes.js";
import { createSaveMemoryTool } from "../../plugin/src/tools/save-memory.js";

let directory: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-skill-notes-"));
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = join(directory, "state");
  setEasyDbPathForTests(join(directory, "easy.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = previousStateDir;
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
});
