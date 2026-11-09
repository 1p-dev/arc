import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("player-one/plugin-sdk/system-entry", () => ({
  appendSystemEntry: vi.fn(),
}));
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { createProjectSkill, readProjectSkillFile } from "../../runtime/src/plugin-sdk/projects.js";
import { createProject, setSessionProjectId } from "player-one/plugin-sdk/projects";
import { buildSkillsHandlers } from "../../runtime/src/agents/skills/rpc.js";
import { createProjectSkillsTool } from "../../runtime/src/agents/tools/project-skills.js";
import { createProjectSkillsAdminTool } from "../../runtime/src/agents/tools/project-skills-admin.js";
import { createSkillsLoadTool } from "../../runtime/src/agents/skills/tools/load-tool.js";
import { createSkillsSearchTool } from "../../runtime/src/agents/skills/tools/search-tool.js";

// `bundledRoots` is the required first argument since chunk 13 moved this
// tool to the runtime: only the plugin can locate its own bundled skill
// content, so the runtime takes it as a dependency. The suites below
// exercise workspace and project skills, so an empty root list is right.
const bundledRoots = () => [] as string[];

let directory: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-skills-rpc-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = join(directory, "state");
  // The skill change route reads the agent's tool ceiling from the config, and
  // an unreadable config fails closed to "no tools at all" -- which reads as an
  // agent that cannot edit anything. `main` here carries no tool policy, which
  // is what an ordinary agent with no ceiling looks like.
  mkdirSync(join(directory, "state"), { recursive: true });
  writeFileSync(
    join(directory, "state", "1p.json"),
    JSON.stringify({ agents: { list: [{ id: "main" }] } }),
  );
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  rmSync(directory, { recursive: true, force: true });
});

function body(name: string): string {
  return `---\nname: ${name}\ndescription: Test skill.\n---\n\n# ${name}\n`;
}

// The skills tools answer through a Record<string, unknown> payload helper, so
// the result type carries only `status`; the rows are read back with a check.
/** A skills_load result as its text: a load that attaches tools comes back as a result object. */
function loadText(result: string | { content: Array<{ text: string }> }): string {
  return typeof result === "string" ? result : result.content.map((part) => part.text).join("\n");
}

function resultsOf(result: unknown): Array<{ name: string }> {
  const results = (result as { results?: unknown }).results;
  if (!Array.isArray(results)) {
    throw new Error(`expected a results list, got ${JSON.stringify(result)}`);
  }
  return results as Array<{ name: string }>;
}

describe("project skill RPCs and tools", () => {
  it("pages metadata, previews through project scope, and mutates visibility/trash", async () => {
    const project = createProject({ name: "RPC project" });
    for (const name of ["alpha-skill", "beta-skill"]) {
      await createProjectSkill({
        projectId: project.id,
        library: "skills",
        name,
        files: [{ filePath: "SKILL.md", content: body(name) }],
      });
    }
    // Core handlers since chunk 23's cutover: the builder exists for these
    // suites' fakes; production takes the exported map.
    const methods = new Map<string, (request: any) => Promise<void>>(
      Object.entries(buildSkillsHandlers({ log: { info() {}, warn() {} } })) as Array<
        [string, (request: any) => Promise<void>]
      >,
    );
    const call = async (method: string, params: Record<string, unknown>) => {
      let response: { ok: boolean; payload: any } | undefined;
      await methods.get(method)!({
        params,
        respond(ok: boolean, payload: any) { response = { ok, payload }; },
      });
      return response!;
    };

    expect(await call("project.skills.list", { projectId: project.id, limit: 1 }))
      .toMatchObject({ ok: true, payload: { items: [{ name: "alpha-skill" }], nextCursor: "1" } });
    expect(await call("project.skills.list", { projectId: project.id, query: "beta" }))
      .toMatchObject({ ok: true, payload: { items: [{ name: "beta-skill" }], nextCursor: null } });
    const searchResponse = await call("skills.search", {
      query: "alpha",
      projectId: project.id,
      agentId: "main",
    });
    expect(searchResponse).toMatchObject({
      ok: true,
      payload: {
        results: [expect.objectContaining({
          name: "alpha-skill",
          description: "Test skill.",
          source: "project",
          projectId: project.id,
          library: "skills",
        })],
      },
    });
    expect(searchResponse.payload.results[0]).not.toHaveProperty("path");
    expect(JSON.stringify(searchResponse.payload.results[0])).not.toContain(process.env.PLAYER_ONE_STATE_DIR);
    const fileListResponse = await call("skills.files", {
      name: "alpha-skill",
      scope: { kind: "project", projectId: project.id, library: "skills" },
    });
    expect(fileListResponse).toMatchObject({
      ok: true,
      payload: { files: [expect.objectContaining({ path: "SKILL.md" })] },
    });
    expect(fileListResponse.payload).not.toHaveProperty("dir");
    expect(await call("skills.files", {
      name: "alpha-skill",
      path: "SKILL.md",
      scope: { kind: "project", projectId: project.id, library: "skills" },
    })).toMatchObject({ ok: true, payload: { encoding: "utf8", content: expect.stringContaining("alpha-skill") } });
    expect(await call("project.skills.visibility", {
      projectId: project.id,
      name: "alpha-skill",
      visibility: "force",
    })).toMatchObject({ ok: true, payload: { skill: { visibility: "force" } } });
    expect((await call("project.skills.trash", {
      projectId: project.id,
      library: "skills",
      name: "beta-skill",
    })).ok).toBe(true);
  });

  it("exposes safe metadata to ordinary agents and full lifecycle to project admins", async () => {
    const project = createProject({ name: "Tool project" });
    const sessionKey = "agent:main:aa:project-skills-tool";
    setSessionProjectId(sessionKey, project.id);
    const admin = createProjectSkillsAdminTool(sessionKey);
    const created = await admin.execute("create", {
      action: "create",
      skill: "agent-created",
      library: "skills",
      files: [
        { path: "SKILL.md", content: body("agent-created") },
        { path: "NOTES.md", content: "- Existing project-specific correction.\n" },
      ],
    });
    expect(created).not.toMatchObject({ isError: true });

    const read = await createProjectSkillsTool(sessionKey).execute("get", {
      action: "get",
      skill: "agent-created",
    });
    const parsed = JSON.parse(read.content[0]!.text);
    expect(parsed.skill).toMatchObject({
      projectId: project.id,
      library: "skills",
      name: "agent-created",
    });
    expect(JSON.stringify(parsed)).not.toMatch(/directoryPath|skillFilePath|SKILL\.md|[A-Z]:\\/);

    const search = await createSkillsSearchTool(undefined, "main", sessionKey)
      .execute("search", { query: "agent created" });
    const result = resultsOf(search).find((item) => item.name === "agent-created");
    expect(result).toMatchObject({
      source: "project",
      projectId: project.id,
      library: "skills",
    });
    expect(result).not.toHaveProperty("path");
    expect(JSON.stringify(result)).not.toContain(process.env.PLAYER_ONE_STATE_DIR);

    const loaded = loadText(await createSkillsLoadTool(bundledRoots, undefined, "main", sessionKey)
      .execute("load", { skill: "agent-created" }));
    expect(loaded).toContain(`Source: project/skills (project ${project.id})`);
    expect(loaded).toContain(`Saving changes: write changes directly to this skill with \`project_skills_admin\` with \`project: "${project.id}"\``);
    expect(loaded).toContain("Only reusable guidance that changes future use of this skill belongs in the skill or its notes");
    expect(loaded).toContain("## Skill notes from project");
    expect(loaded).toContain('save_memory({ skill: "agent-created", notes: "<full text to keep>" })');
    expect(loaded.indexOf("Source:")).toBeLessThan(loaded.indexOf("Saving changes:"));
    expect(loaded.indexOf("Saving changes:")).toBeLessThan(loaded.indexOf("---\nname: agent-created"));
    expect(loaded).not.toContain(process.env.PLAYER_ONE_STATE_DIR);

    const preview = loadText(await createSkillsLoadTool(bundledRoots, undefined, "main", sessionKey)
      .execute("preview", { skill: "agent-created", preview: true }));
    expect(preview).toContain(`Source: project/skills (project ${project.id})`);
    expect(preview).toContain(`Saving changes: this skill can be updated with \`project_skills_admin\` with \`project: "${project.id}"\``);
    expect(preview.indexOf("Source:")).toBeLessThan(preview.indexOf("Saving changes:"));
    expect(preview.indexOf("Saving changes:")).toBeLessThan(preview.indexOf("---\nname: agent-created"));
    expect(preview).not.toContain(process.env.PLAYER_ONE_STATE_DIR);

    const suggestions = await createSkillsLoadTool(bundledRoots, undefined, "main", sessionKey)
      .execute("suggest", { skill: "agent-creatd" });
    expect(suggestions).toContain(`Project ${project.id} · skills`);
    expect(suggestions).not.toContain(process.env.PLAYER_ONE_STATE_DIR);

  });

  it("lists a sub-project's inherited skills apart, with their owners, and edits only the named owner", async () => {
    const g1 = createProject({ name: "Northwind Holding" });
    const europe = createProject({ name: "Europe", parentId: g1.id });
    const acme = createProject({ name: "Acme Ltd", parentId: europe.id });
    const add = async (projectId: string, library: "skills" | "skill-data", name: string) =>
      await createProjectSkill({ projectId, library, name, files: [{ filePath: "SKILL.md", content: body(name) }] });
    await add(g1.id, "skills", "g1-playbook");
    await add(g1.id, "skill-data", "g1-routed-child");
    await add(g1.id, "skills", "pricing");
    await add(europe.id, "skills", "pricing");
    await add(acme.id, "skills", "acme-own");
    const sessionKey = "agent:main:aa:project-skills-inherited";
    setSessionProjectId(sessionKey, acme.id);
    const tool = createProjectSkillsTool(sessionKey);
    const parse = (value: { content: Array<{ text: string }> }) => JSON.parse(value.content[0]!.text);

    const listed = parse(await tool.execute("list", { action: "list" }));
    // The project's own skills stay where the delete workflow reads them.
    expect(listed.skills.map((skill: { name: string }) => skill.name)).toEqual(["acme-own"]);
    expect(listed.inherited).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ projectId: europe.id, projectName: "Europe", name: "pricing", visibility: "search" }),
        expect.objectContaining({ projectId: g1.id, projectName: "Northwind Holding", name: "g1-playbook" }),
        expect.objectContaining({ projectId: g1.id, name: "g1-routed-child", visibility: "routed" }),
        expect.objectContaining({
          projectId: g1.id,
          name: "pricing",
          shadowedBy: { projectId: europe.id, projectName: "Europe" },
        }),
      ]),
    );
    expect(listed.inherited).toHaveLength(4);
    expect(JSON.stringify(listed)).not.toContain(process.env.PLAYER_ONE_STATE_DIR);
    // The top of the tree inherits nothing, and says so by omission.
    expect(parse(await tool.execute("list", { action: "list", project: g1.id }))).not.toHaveProperty("inherited");

    // `get` finds the copy a load here resolves: the nearest level's.
    expect(parse(await tool.execute("get", { action: "get", skill: "pricing" })).skill).toMatchObject({
      projectId: europe.id,
      inherited: true,
    });
    expect(parse(await tool.execute("get", { action: "get", skill: "acme-own" })).skill).toMatchObject({
      projectId: acme.id,
    });
    expect(parse(await tool.execute("get", { action: "get", skill: "acme-own" })).skill).not.toHaveProperty(
      "inherited",
    );

    // project_skills_admin writes only to the project it names: from Acme,
    // without one, a parent's skill is not Acme's to update.
    const admin = createProjectSkillsAdminTool(sessionKey);
    const updated = { action: "update", skill: "g1-playbook", files: [{ path: "SKILL.md", content: body("g1-playbook") + "\nEDITED\n" }] };
    expect(await admin.execute("update", updated)).toMatchObject({ isError: true });
    const g1Body = async () =>
      (await readProjectSkillFile({ projectId: g1.id, library: "skills", name: "g1-playbook", filePath: "SKILL.md" })).toString("utf8");
    expect(await g1Body()).not.toContain("EDITED");
    expect(await admin.execute("update", { ...updated, project: g1.id })).not.toMatchObject({ isError: true });
    expect(await g1Body()).toContain("EDITED");
  });
});
