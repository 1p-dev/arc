/**
 * `project_skills_admin` -- the agent-facing lifecycle tool for project skills.
 *
 * The tool advertises a `visibility` parameter at the top level of its schema.
 * It used to be read by the `set_visibility` action alone, so a `create` that
 * asked for `hint` was answered with a skill whose visibility read `search` and
 * the caller had to make a second call. These pin the argument being honoured
 * on the write actions, and that a later `set_visibility` still works.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEasyDb, setEasyDbPathForTests } from "../../easy-db/database.js";
import { getProjectSkill, readProjectSkillsConfig, type ProjectSkillRef } from "../../projects/skills-store.js";
import { createProject } from "../../projects/store.js";
import { createProjectSkillsAdminTool } from "./project-skills-admin.js";

let fixtureRoot = "";
let previousStateDir: string | undefined;

const tool = createProjectSkillsAdminTool();

function skillMarkdown(name: string, body = "Follow the project instructions."): string {
  return `---\nname: ${name}\ndescription: Project-local ${name}\n---\n\n# ${name}\n\n${body}\n`;
}

function bundle(name: string, body?: string) {
  return [{ path: "SKILL.md", content: skillMarkdown(name, body) }];
}

async function call(raw: Record<string, unknown>): Promise<{ payload: Record<string, unknown>; isError: boolean }> {
  const response = (await tool.execute("call-1", raw)) as {
    content: { text: string }[];
    isError?: boolean;
  };
  return { payload: JSON.parse(response.content[0].text), isError: response.isError === true };
}

beforeEach(async () => {
  fixtureRoot = await mkdtemp(path.join(os.tmpdir(), "project-skills-admin-"));
  previousStateDir = process.env.EASY_STATE_DIR;
  process.env.EASY_STATE_DIR = path.join(fixtureRoot, "state");
  setEasyDbPathForTests(path.join(fixtureRoot, "easy.db"));
});

afterEach(async () => {
  closeEasyDb();
  setEasyDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.EASY_STATE_DIR;
  } else {
    process.env.EASY_STATE_DIR = previousStateDir;
  }
  await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
});

describe("project_skills_admin visibility", () => {
  it("honours visibility on create and still accepts a later set_visibility", async () => {
    const project = createProject({ name: "Hinted" });
    const ref = { projectId: project.id, library: "skills", name: "release-notes" } as const;

    const created = await call({
      action: "create",
      project: project.id,
      skill: ref.name,
      visibility: "hint",
      files: bundle(ref.name),
    });

    expect(created.isError).toBe(false);
    expect(created.payload.skill).toMatchObject({ ...ref, visibility: "hint" });
    expect(await getProjectSkill(ref)).toMatchObject({ visibility: "hint" });
    expect(await readProjectSkillsConfig(project.id)).toEqual({ version: 1, forceLoaded: [], hinted: [ref.name] });

    const promoted = await call({
      action: "set_visibility",
      project: project.id,
      skill: ref.name,
      visibility: "force",
    });

    expect(promoted.isError).toBe(false);
    expect(promoted.payload.config).toEqual({ version: 1, forceLoaded: [ref.name], hinted: [] });
    expect(await getProjectSkill(ref)).toMatchObject({ visibility: "force" });
  });

  it("leaves the default visibility when the argument is omitted", async () => {
    const project = createProject({ name: "Default" });
    const searchable = { projectId: project.id, library: "skills", name: "searchable-skill" } as const;
    const routed = { projectId: project.id, library: "skill-data", name: "routed-child" } as const;

    const first = await call({
      action: "create",
      project: project.id,
      skill: searchable.name,
      files: bundle(searchable.name),
    });
    const second = await call({
      action: "create",
      project: project.id,
      skill: routed.name,
      library: "skill-data",
      files: bundle(routed.name),
    });

    expect(first.payload.skill).toMatchObject({ visibility: "search" });
    expect(second.payload.skill).toMatchObject({ visibility: "routed" });
    expect(await readProjectSkillsConfig(project.id)).toEqual({ version: 1, forceLoaded: [], hinted: [] });
  });

  it("refuses a visibility the library cannot carry and creates nothing", async () => {
    const project = createProject({ name: "Refused" });
    const searchable = { projectId: project.id, library: "skills", name: "wrongly-routed" } as const;
    const routed = { projectId: project.id, library: "skill-data", name: "wrongly-hinted" } as const;

    const routedInSkills = await call({
      action: "create",
      project: project.id,
      skill: searchable.name,
      visibility: "routed",
      files: bundle(searchable.name),
    });
    const hintedInSkillData = await call({
      action: "create",
      project: project.id,
      skill: routed.name,
      library: "skill-data",
      visibility: "hint",
      files: bundle(routed.name),
    });

    expect(routedInSkills).toMatchObject({ isError: true, payload: { error: "invalid_project_skill_visibility" } });
    expect(hintedInSkillData).toMatchObject({ isError: true, payload: { error: "invalid_project_skill_visibility" } });
    expect(await getProjectSkill(searchable)).toBeNull();
    expect(await getProjectSkill(routed)).toBeNull();
    expect(await readProjectSkillsConfig(project.id)).toEqual({ version: 1, forceLoaded: [], hinted: [] });
  });

  it("honours visibility on update and preserves it when the argument is omitted", async () => {
    const project = createProject({ name: "Updated" });
    const ref: ProjectSkillRef = { projectId: project.id, library: "skills", name: "evolving-skill" };

    await call({ action: "create", project: project.id, skill: ref.name, files: bundle(ref.name) });

    const promoted = await call({
      action: "update",
      project: project.id,
      skill: ref.name,
      visibility: "force",
      files: bundle(ref.name, "second draft"),
    });
    expect(promoted.payload.skill).toMatchObject({ visibility: "force" });

    const quiet = await call({
      action: "update",
      project: project.id,
      skill: ref.name,
      files: bundle(ref.name, "third draft"),
    });
    expect(quiet.payload.skill).toMatchObject({ visibility: "force" });
    expect(await readProjectSkillsConfig(project.id)).toEqual({ version: 1, forceLoaded: [ref.name], hinted: [] });
  });
});
