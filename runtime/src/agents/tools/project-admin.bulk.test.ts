import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { createProvisionedProject } from "../../projects/setup.js";
import {
  DEFAULT_PROJECT_ID,
  countProjects,
  createProject,
  getProject,
  getSessionProjectId,
  setSessionProjectId,
  setSystemAgentIds,
} from "../../projects/store.js";
import { createProjectAdminTool } from "./project-admin.js";
import { createProjectListTool } from "./project-list.js";

let directory = "";
let previousWorkspaceBase: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-admin-bulk-"));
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

async function run(tool: ToolLike, raw: Record<string, unknown>) {
  const result = (await tool.execute("call-1", raw)) as { content: Array<{ text: string }> };
  return { text: result.content[0].text, json: JSON.parse(result.content[0].text) };
}

function makeTestProjects(count: number) {
  return Array.from({ length: count }, (_, i) => createProject({ name: `[TEST] scratch ${i}` }));
}

describe("project_admin write answers", () => {
  it("delete returns the project, where its chats and members went and the count left, never the list", async () => {
    makeTestProjects(40);
    const { project } = await createProvisionedProject({ name: "[TEST] with workspace" });
    setSessionProjectId("agent:main:chat-a", project.id);
    setSessionProjectId("agent:main:chat-b", project.id);
    const before = countProjects();

    const { text, json } = await run(createProjectAdminTool(), { action: "delete", project: project.name });

    expect(json).toMatchObject({
      ok: true,
      action: "delete",
      projects: [{ id: project.id, name: "[TEST] with workspace" }],
      sessionsMoved: 2,
      totalProjects: before - 1,
    });
    expect(json.movedToDefault.workspace).toBe(1);
    expect(json.failed).toBeUndefined();
    expect(text.length).toBeLessThan(700);
    expect(getSessionProjectId("agent:main:chat-a")).toBe(DEFAULT_PROJECT_ID);
  });

  it("create and update answer with the project and the count, not the list", async () => {
    makeTestProjects(40);
    const admin = createProjectAdminTool();

    const created = await run(admin, { action: "create", name: "Acme" });
    expect(created.json).toMatchObject({ ok: true, action: "create", projects: [{ name: "Acme" }], totalProjects: 42 });
    expect(created.json.defaultWorkspace.id).toBeTruthy();
    expect(created.text.length).toBeLessThan(700);

    const updated = await run(admin, { action: "update", project: "Acme", name: "Acme Ltd" });
    expect(updated.json).toMatchObject({ ok: true, action: "update", projects: [{ name: "Acme Ltd" }] });
    expect(updated.text.length).toBeLessThan(500);
  });
});

describe("project_admin delete, one project per call", () => {
  it("a run of 200 deletes costs a few hundred bytes each, not the list", async () => {
    const created = makeTestProjects(200);
    const admin = createProjectAdminTool();
    let bytes = 0;
    for (const project of created) {
      const { text, json } = await run(admin, { action: "delete", project: project.id });
      expect(json).toMatchObject({ ok: true, projects: [{ id: project.id }] });
      bytes += text.length;
    }
    expect(countProjects()).toBe(1);
    expect(bytes / 200).toBeLessThan(500);
  });

  it("refuses the Default Project and leaves it in place", async () => {
    const result = (await createProjectAdminTool().execute("c", { action: "delete", project: DEFAULT_PROJECT_ID })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ ok: false, error: "cannot_delete_default_project" });
    expect(getProject(DEFAULT_PROJECT_ID)).not.toBeNull();
  });

  it("a project that cannot go is refused with its reason, and an unknown one is not found", async () => {
    const parent = createProject({ name: "[TEST] parent" });
    createProject({ name: "Real child", parentId: parent.id });
    const admin = createProjectAdminTool();

    expect((await run(admin, { action: "delete", project: parent.id })).json).toMatchObject({
      ok: false,
      error: "project_has_children",
    });
    expect((await run(admin, { action: "delete", project: "No such project" })).json).toMatchObject({
      ok: false,
      error: "project_not_found",
    });
    expect(getProject(parent.id)).not.toBeNull();
  });
});

describe("project_list finds the projects to delete", () => {
  it("filters by name prefix or substring, case-insensitively, and compact keeps ids and names", async () => {
    makeTestProjects(12);
    createProject({ name: "Keep me" });
    const list = createProjectListTool();

    const prefixed = await run(list, { name_prefix: "[test] scratch 1", compact: true });
    expect(prefixed.json.total).toBe(3);
    expect(prefixed.json.projects[0]).toEqual({
      id: expect.any(String),
      name: expect.stringMatching(/^\[TEST\] scratch 1/),
      parentId: null,
    });

    expect((await run(list, { name_contains: "KEEP" })).json.projects).toMatchObject([{ name: "Keep me" }]);
    expect((await run(list, {})).json.total).toBe(14);
  });
});
