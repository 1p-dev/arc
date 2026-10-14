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
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  getProjectSkill,
  readProjectSkillFile,
  readProjectSkillsConfig,
  setProjectSkillVisibility,
  type ProjectSkillRef,
} from "../../projects/skills-store.js";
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
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = path.join(fixtureRoot, "state");
  setPlayerOneDbPathForTests(path.join(fixtureRoot, "1p.db"));
});

afterEach(async () => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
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

    const demoted = await call({
      action: "set_visibility",
      project: project.id,
      skill: ref.name,
      visibility: "search",
    });

    expect(demoted.isError).toBe(false);
    expect(demoted.payload.config).toEqual({ version: 1, forceLoaded: [], hinted: [] });
    expect(await getProjectSkill(ref)).toMatchObject({ visibility: "search" });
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
      visibility: "hint",
      files: bundle(ref.name, "second draft"),
    });
    expect(promoted.payload.skill).toMatchObject({ visibility: "hint" });

    const quiet = await call({
      action: "update",
      project: project.id,
      skill: ref.name,
      files: bundle(ref.name, "third draft"),
    });
    expect(quiet.payload.skill).toMatchObject({ visibility: "hint" });
    expect(await readProjectSkillsConfig(project.id)).toEqual({ version: 1, forceLoaded: [], hinted: [ref.name] });
  });
});

/**
 * The schema is prompt-visible byte for byte, so it is where the cost of each
 * mark has to be said. The numbers come from the tiered-skills-visibility cost
 * model: a forced skill spends 200-2000 tokens of every prompt, a hint 15-30,
 * and search nothing until an agent searches.
 */
describe("project_skills_admin visibility guidance", () => {
  const visibility = tool.parameters.properties.visibility;

  it("asks for care in the tool description", () => {
    expect(tool.description).toContain("Visibility is prompt budget");
    expect(tool.description).toContain("leave a new skill searchable unless the operator asked for more");
  });

  it("prices every tier in the argument description", () => {
    expect(visibility.description).toContain("search costs nothing until an agent searches");
    expect(visibility.description).toContain("15-30 tokens of every prompt");
    expect(visibility.description).toContain("ten hinted skills is the project ceiling");
    expect(visibility.description).toContain("200-2000 tokens each turn");
    expect(visibility.description).toContain("needs the operator's confirmation");
    expect(visibility.description).toContain("operator_ask");
  });
});

/**
 * Force is the operator's mark. It loads a whole SKILL.md into every call on
 * the project, so the ruling of 2026-09-06 is that an agent may ask for it and
 * only the operator may grant it. There is no generic operator-approval
 * primitive an agent tool can raise (`exec.approval.*` is exec-shaped and
 * `operator_ask` returns free text, not a decision), so this tool refuses and
 * names the route. The store keeps promoting for the RPC the operator's
 * dashboard uses -- that half is pinned here too.
 */
describe("project_skills_admin force", () => {
  const empty = { version: 1, forceLoaded: [], hinted: [] };

  it("refuses force on create and writes no skill", async () => {
    const project = createProject({ name: "Forced create" });
    const ref = { projectId: project.id, library: "skills", name: "loud-skill" } as const;

    const refused = await call({
      action: "create",
      project: project.id,
      skill: ref.name,
      visibility: "force",
      files: bundle(ref.name),
    });

    expect(refused.isError).toBe(true);
    expect(refused.payload.error).toContain("project_skill_force_requires_operator");
    expect(refused.payload.error).toContain("operator_ask");
    expect(await getProjectSkill(ref)).toBeNull();
    expect(await readProjectSkillsConfig(project.id)).toEqual(empty);
  });

  it("refuses force on update and leaves body and mark as they were", async () => {
    const project = createProject({ name: "Forced update" });
    const ref: ProjectSkillRef = { projectId: project.id, library: "skills", name: "steady-skill" };

    await call({ action: "create", project: project.id, skill: ref.name, files: bundle(ref.name, "first draft") });

    const refused = await call({
      action: "update",
      project: project.id,
      skill: ref.name,
      visibility: "force",
      files: bundle(ref.name, "second draft"),
    });

    expect(refused.isError).toBe(true);
    expect(refused.payload.error).toContain("project_skill_force_requires_operator");
    expect(await getProjectSkill(ref)).toMatchObject({ visibility: "search" });
    expect((await readProjectSkillFile({ ...ref, filePath: "SKILL.md" })).toString("utf-8")).toContain("first draft");
    expect(await readProjectSkillsConfig(project.id)).toEqual(empty);
  });

  it("refuses force on set_visibility and leaves the config untouched", async () => {
    const project = createProject({ name: "Forced promotion" });
    const ref = { projectId: project.id, library: "skills", name: "hinted-skill" } as const;

    await call({
      action: "create",
      project: project.id,
      skill: ref.name,
      visibility: "hint",
      files: bundle(ref.name),
    });

    const refused = await call({
      action: "set_visibility",
      project: project.id,
      skill: ref.name,
      visibility: "force",
    });

    expect(refused.isError).toBe(true);
    expect(refused.payload.error).toContain("project_skill_force_requires_operator");
    expect(await getProjectSkill(ref)).toMatchObject({ visibility: "hint" });
    expect(await readProjectSkillsConfig(project.id)).toEqual({ version: 1, forceLoaded: [], hinted: [ref.name] });
  });

  it("refuses only force: hint and search still go through the tool", async () => {
    const project = createProject({ name: "Other marks" });
    const ref = { projectId: project.id, library: "skills", name: "ordinary-skill" } as const;

    const created = await call({
      action: "create",
      project: project.id,
      skill: ref.name,
      visibility: "hint",
      files: bundle(ref.name),
    });
    const demoted = await call({
      action: "set_visibility",
      project: project.id,
      skill: ref.name,
      visibility: "search",
    });

    expect(created.isError).toBe(false);
    expect(demoted.isError).toBe(false);
    expect(await getProjectSkill(ref)).toMatchObject({ visibility: "search" });
  });

  it("leaves the operator's own path promoting, and the tool preserves what it set", async () => {
    const project = createProject({ name: "Operator promotion" });
    const ref: ProjectSkillRef = { projectId: project.id, library: "skills", name: "operator-forced" };

    await call({ action: "create", project: project.id, skill: ref.name, files: bundle(ref.name) });

    const config = await setProjectSkillVisibility({ projectId: project.id, name: ref.name, visibility: "force" });

    expect(config).toEqual({ version: 1, forceLoaded: [ref.name], hinted: [] });
    expect(await getProjectSkill(ref)).toMatchObject({ visibility: "force" });

    const updated = await call({
      action: "update",
      project: project.id,
      skill: ref.name,
      files: bundle(ref.name, "still forced"),
    });

    expect(updated.isError).toBe(false);
    expect(updated.payload.skill).toMatchObject({ visibility: "force" });
  });
});

/**
 * The hint budget. The tiered-skills-visibility cost model puts an agent's
 * whole hint list at ten and prices each hint at 15-30 tokens of every prompt,
 * so a project that hints everything quietly eats the budget for the agent's
 * own hints as well. Agents drift here rather than decide: each hint looks free
 * on the turn it is set. The ceiling is the tool's, not the store's -- the
 * operator can still hint an eleventh from project settings.
 */
describe("project_skills_admin hint ceiling", () => {
  async function hintSkills(projectId: string, count: number): Promise<string[]> {
    const names: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const name = `hinted-${index}`;
      await call({ action: "create", project: projectId, skill: name, visibility: "hint", files: bundle(name) });
      names.push(name);
    }
    return names;
  }

  it("refuses a further hint at the ceiling, with the count and the remedy", async () => {
    const project = createProject({ name: "Crowded" });
    const names = await hintSkills(project.id, 10);
    const ref = { projectId: project.id, library: "skills", name: "one-too-many" } as const;

    const refused = await call({
      action: "create",
      project: project.id,
      skill: ref.name,
      visibility: "hint",
      files: bundle(ref.name),
    });

    expect(refused.isError).toBe(true);
    expect(refused.payload.error).toContain("project_skill_hint_ceiling_reached");
    expect(refused.payload.error).toContain("already hints 10 skills");
    expect(refused.payload.error).toContain("Demote one");
    expect(await getProjectSkill(ref)).toBeNull();
    expect((await readProjectSkillsConfig(project.id)).hinted).toEqual(names);
  });

  it("lets the tenth hint through", async () => {
    const project = createProject({ name: "Room left" });
    await hintSkills(project.id, 9);
    const ref = { projectId: project.id, library: "skills", name: "the-tenth" } as const;

    const created = await call({
      action: "create",
      project: project.id,
      skill: ref.name,
      visibility: "hint",
      files: bundle(ref.name),
    });

    expect(created.isError).toBe(false);
    expect(await getProjectSkill(ref)).toMatchObject({ visibility: "hint" });
    expect((await readProjectSkillsConfig(project.id)).hinted).toHaveLength(10);
  });

  it("does not refuse a skill that already holds one of the ten hints", async () => {
    const project = createProject({ name: "Already hinted" });
    const names = await hintSkills(project.id, 10);
    const name = names[3];

    const updated = await call({
      action: "update",
      project: project.id,
      skill: name,
      visibility: "hint",
      files: bundle(name, "revised"),
    });
    const remarked = await call({ action: "set_visibility", project: project.id, skill: name, visibility: "hint" });

    expect(updated.isError).toBe(false);
    expect(remarked.isError).toBe(false);
    expect((await readProjectSkillsConfig(project.id)).hinted).toEqual(names);
  });

  it("does not limit the operator's own path", async () => {
    const project = createProject({ name: "Operator hint" });
    await hintSkills(project.id, 10);
    const ref = { projectId: project.id, library: "skills", name: "operator-hinted" } as const;

    await call({ action: "create", project: project.id, skill: ref.name, files: bundle(ref.name) });
    const config = await setProjectSkillVisibility({ projectId: project.id, name: ref.name, visibility: "hint" });

    expect(config.hinted).toHaveLength(11);
    expect(await getProjectSkill(ref)).toMatchObject({ visibility: "hint" });
  });
});
