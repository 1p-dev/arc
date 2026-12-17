import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import {
  PROJECT_MAX_DEPTH,
  createProject,
  getProject,
  listProjects,
  setSessionProjectId,
  setSystemAgentIds,
} from "../../projects/store.js";
import { createProjectAdminTool } from "./project-admin.js";
import { createProjectCurrentTool } from "./project-current.js";
import { createProjectGetTool } from "./project-get.js";
import { createProjectListTool } from "./project-list.js";

let directory = "";
let previousWorkspaceBase: string | undefined;
const SESSION = "agent:main:parents-test";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-admin-parents-"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspace-base");
  setOrchestrationDbPathForTests(join(directory, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousWorkspaceBase === undefined) {
    delete process.env.WORKSPACE_BASE_PATH;
  } else {
    process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
  }
  rmSync(directory, { recursive: true, force: true });
});

type ToolLike = { execute: (id: string, raw: Record<string, unknown>) => Promise<unknown> };

async function run(tool: ToolLike, raw: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = (await tool.execute("call-1", raw)) as { content: Array<{ text: string }> };
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe("project tools and parents", () => {
  it("project_admin sets a parent by id or exact name and clears it with an empty string", async () => {
    const admin = createProjectAdminTool();
    const g1 = createProject({ name: "Northwind Holding" });
    const europe = createProject({ name: "Europe" });

    expect(await run(admin, { action: "update", project: "Europe", parent: "northwind holding" })).toMatchObject({
      projects: [{ id: europe.id, parentId: g1.id }],
    });
    expect(await run(admin, { action: "update", project: europe.id, parent: "" })).toMatchObject({
      projects: [{ parentId: null }],
    });
    expect(await run(admin, { action: "update", project: europe.id, parent: g1.id })).toMatchObject({
      projects: [{ parentId: g1.id }],
    });
    // Leaving `parent` out leaves the parent alone.
    expect(await run(admin, { action: "update", project: europe.id, description: "EU arm" })).toMatchObject({
      projects: [{ parentId: g1.id }],
    });

    const created = await run(admin, { action: "create", name: "Acme Ltd", parent: "Europe" });
    expect(created).toMatchObject({ projects: [{ name: "Acme Ltd", parentId: europe.id }] });

    // An unknown parent is the parent's refusal, not the project's.
    expect(await run(admin, { action: "update", project: europe.id, parent: "Nobody Ltd" })).toMatchObject({
      ok: false,
      error: "project_parent_invalid",
    });
    expect(await run(admin, { action: "create", name: "Lisbon", parent: "Acme Ltd" })).toMatchObject({
      ok: false,
      error: "project_parent_too_deep",
      message: expect.stringMatching(/at most 3 levels/),
    });
    expect(listProjects().map((project) => project.name)).not.toContain("Lisbon");
  });

  it("project_get and project_current show ancestors and children", async () => {
    const g1 = createProject({ name: "Northwind Holding" });
    const europe = createProject({ name: "Europe", parentId: g1.id });
    const acme = createProject({ name: "Acme Ltd", parentId: europe.id });
    setSessionProjectId(SESSION, acme.id);

    expect(await run(createProjectGetTool(SESSION), { project: "Europe" })).toMatchObject({
      project: { id: europe.id, parentId: g1.id },
      ancestors: [{ id: g1.id, name: "Northwind Holding", depth: 1 }],
      children: [{ id: acme.id, name: "Acme Ltd" }],
    });
    expect(await run(createProjectCurrentTool(SESSION), {})).toMatchObject({
      project: { id: acme.id },
      ancestors: [
        { id: europe.id, depth: 1 },
        { id: g1.id, depth: 2 },
      ],
    });
    const listed = await run(createProjectListTool(), {});
    expect(listed.maxProjectDepth).toBe(PROJECT_MAX_DEPTH);
    expect(
      (listed.projects as Array<{ id: string; parentId: string | null }>).find((p) => p.id === acme.id),
    ).toMatchObject({ parentId: europe.id });
  });

  it("project_admin delete names the children it is waiting for", async () => {
    const g1 = createProject({ name: "Northwind Holding" });
    const europe = createProject({ name: "Europe", parentId: g1.id });
    const beta = createProject({ name: "Beta GmbH", parentId: g1.id });
    expect(await run(createProjectAdminTool(), { action: "delete", project: "Northwind Holding" })).toEqual({
      ok: false,
      error: "project_has_children",
      message: "Move Beta GmbH and Europe out of Northwind Holding first.",
      children: [
        { id: beta.id, name: "Beta GmbH" },
        { id: europe.id, name: "Europe" },
      ],
    });
    expect(getProject(g1.id)).not.toBeNull();
  });
});
