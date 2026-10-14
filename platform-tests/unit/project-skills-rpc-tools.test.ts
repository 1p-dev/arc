import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("player-one/plugin-sdk/system-entry", () => ({
  appendSystemEntry: vi.fn(),
}));
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { createProjectSkill } from "../../runtime/src/plugin-sdk/projects.js";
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

    const loaded = await createSkillsLoadTool(bundledRoots, undefined, "main", sessionKey)
      .execute("load", { skill: "agent-created" });
    expect(loaded).toContain(`Source: project/skills (project ${project.id})`);
    expect(loaded).toContain("Saving changes: write changes directly to this skill with `project_skills_admin`");
    expect(loaded).toContain("Only reusable guidance that changes future use of this skill belongs in the skill or its notes");
    expect(loaded).toContain("## Skill notes from project");
    expect(loaded).toContain('save_memory({ skill: "agent-created", notes: "<full text to keep>" })');
    expect(loaded.indexOf("Source:")).toBeLessThan(loaded.indexOf("Saving changes:"));
    expect(loaded.indexOf("Saving changes:")).toBeLessThan(loaded.indexOf("---\nname: agent-created"));
    expect(loaded).not.toContain(process.env.PLAYER_ONE_STATE_DIR);

    const preview = await createSkillsLoadTool(bundledRoots, undefined, "main", sessionKey)
      .execute("preview", { skill: "agent-created", preview: true });
    expect(preview).toContain(`Source: project/skills (project ${project.id})`);
    expect(preview).toContain("Saving changes: this skill can be updated with `project_skills_admin`");
    expect(preview.indexOf("Source:")).toBeLessThan(preview.indexOf("Saving changes:"));
    expect(preview.indexOf("Saving changes:")).toBeLessThan(preview.indexOf("---\nname: agent-created"));
    expect(preview).not.toContain(process.env.PLAYER_ONE_STATE_DIR);

    const suggestions = await createSkillsLoadTool(bundledRoots, undefined, "main", sessionKey)
      .execute("suggest", { skill: "agent-creatd" });
    expect(suggestions).toContain(`Project ${project.id} · skills`);
    expect(suggestions).not.toContain(process.env.PLAYER_ONE_STATE_DIR);

  });
});
