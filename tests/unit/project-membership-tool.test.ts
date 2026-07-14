import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("openclaw/plugin-sdk/system-entry", () => ({
  appendSystemEntry: vi.fn(() => ({ ok: true, messageId: "test-system-entry" })),
}));

vi.mock("openclaw/plugin-sdk/config-runtime", () => ({
  SessionStore: {
    mutate: vi.fn(async () => undefined),
  },
}));
import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import {
  DEFAULT_PROJECT_ID,
  createProject,
  setSessionProjectId,
  setSystemAgentIds,
} from "../../plugin/src/projects.js";
import { createProjectMembershipTool } from "../../plugin/src/tools/project-membership.js";
import { createProjectSessionsTool } from "../../plugin/src/tools/project-sessions.js";
import { createProjectGetTool } from "../../plugin/src/tools/project-get.js";
import { createProjectCurrentTool } from "../../plugin/src/tools/project-current.js";
import { createProjectAdminTool } from "../../plugin/src/tools/project-admin.js";
import {
  sessionIndexGetProjectId,
  sessionIndexSetProjectId,
} from "../../plugin/src/session-index.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-membership-tool-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  closeEasyDb();
  closeDb();
  setEasyDbPathForTests(null);
  setDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

async function execute(
  tool: ReturnType<typeof createProjectMembershipTool>,
  params: Record<string, unknown>,
) {
  return await tool.execute("call-1", params);
}

function body(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

describe("project_membership tool", () => {
  it("lists, adds, removes, and replaces memberships by project id or exact name", async () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    const tool = createProjectMembershipTool();

    expect(body(await execute(tool, {
      action: "add", entity_type: "workspace", entity_id: "workspace-a", project: "One",
    }))).toMatchObject({ projects: [{ id: one.id }] });

    expect(body(await execute(tool, {
      action: "add", entity_type: "workspace", entity_id: "workspace-a", project: two.id,
    }))).toMatchObject({ projects: [{ id: one.id }, { id: two.id }] });

    expect(body(await execute(tool, {
      action: "remove", entity_type: "workspace", entity_id: "workspace-a", project: one.id,
    }))).toMatchObject({ projects: [{ id: two.id }] });

    expect(body(await execute(tool, {
      action: "set", entity_type: "workspace", entity_id: "workspace-a", projects: [],
    }))).toMatchObject({ projects: [{ id: DEFAULT_PROJECT_ID }] });
  });

  it("defaults add/remove to the current chat project and atomically reassigns single-owner jobs", async () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    const sessionKey = "agent:main:aa:project-tool";
    setSessionProjectId(sessionKey, one.id);
    const tool = createProjectMembershipTool(sessionKey);

    expect(body(await execute(tool, {
      action: "add", entity_type: "job", entity_id: "job-a",
    }))).toMatchObject({ projects: [{ id: one.id }] });
    expect(body(await execute(tool, {
      action: "add", entity_type: "job", entity_id: "job-a", project: two.id,
    }))).toMatchObject({ projects: [{ id: two.id }] });
  });

  it("preserves protected System agents and reports validation failures as tool errors", async () => {
    const project = createProject({ name: "Protected" });
    setSystemAgentIds(["coordinator"]);
    const result = await execute(createProjectMembershipTool(), {
      action: "remove",
      entity_type: "agent",
      entity_id: "coordinator",
      project: project.id,
    });
    expect(result.isError).toBe(true);
    expect(body(result).error).toMatch(/system|immutable/i);
  });
});

describe("project inspection, navigation, and administration tools", () => {
  it("inspects project members and switches only the current chat by exact name", async () => {
    const project = createProject({ name: "Navigate" });
    const sessionKey = "agent:main:aa:navigate";
    const membership = createProjectMembershipTool(sessionKey);
    await execute(membership, {
      action: "add", entity_type: "workspace", entity_id: "workspace-a", project: project.id,
    });

    const getResult = await createProjectGetTool(sessionKey).execute("get", { project: "Navigate" });
    expect(body(getResult)).toMatchObject({
      project: { id: project.id },
      members: [{ entityType: "workspace", entityId: "workspace-a" }],
    });

    const current = createProjectCurrentTool(sessionKey);
    const switched = await current.execute("set", { project: "Navigate" });
    expect(body(switched)).toMatchObject({ project: { id: project.id } });
    expect(sessionIndexGetProjectId(sessionKey)).toBe(project.id);
    expect(body(await current.execute("get", {}))).toMatchObject({ project: { id: project.id } });
  });

  it("creates, updates, and deletes projects through the operator admin tool", async () => {
    const admin = createProjectAdminTool();
    const created = body(await admin.execute("create", {
      action: "create",
      name: "Managed",
      description: "Initial",
      avatar_kind: "icon",
      avatar_value: "lucide:briefcase",
    })) as { project: { id: string; name: string; avatar: { kind: string; value: string } } };
    expect(created.project.name).toBe("Managed");
    expect(created.project.avatar).toEqual({ kind: "icon", value: "lucide:briefcase" });

    expect(body(await admin.execute("update", {
      action: "update",
      project: created.project.id,
      name: "Renamed",
      description: "",
      avatar_kind: "initials",
    }))).toMatchObject({
      project: {
        id: created.project.id,
        name: "Renamed",
        description: null,
        avatar: { kind: "initials" },
      },
    });

    expect(body(await admin.execute("delete", {
      action: "delete", project: "Renamed",
    }))).toMatchObject({ deleted: created.project.id });
  });
});

describe("project_sessions tool", () => {
  it("inspects, previews, assigns, and rejects missing session keys before writing", async () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    const first = "agent:main:aa:first";
    const second = "agent:main:aa:second";
    sessionIndexSetProjectId(first, one.id);
    sessionIndexSetProjectId(second, DEFAULT_PROJECT_ID);
    const tool = createProjectSessionsTool();

    expect(body(await tool.execute("inspect", {
      action: "inspect",
      session_keys: [first, second],
    }))).toMatchObject({
      ok: true,
      sessions: [
        { sessionKey: first, previousProjectId: one.id },
        { sessionKey: second, previousProjectId: DEFAULT_PROJECT_ID },
      ],
    });

    expect(body(await tool.execute("preview", {
      action: "set",
      session_keys: [first, second],
      project: "Two",
      dry_run: true,
    }))).toMatchObject({ ok: true, dryRun: true, changedCount: 2 });
    expect(sessionIndexGetProjectId(first)).toBe(one.id);

    expect(body(await tool.execute("set", {
      action: "set",
      session_keys: [first, second, first],
      project: two.id,
    }))).toMatchObject({ ok: true, dryRun: false, changedCount: 2 });
    expect(sessionIndexGetProjectId(first)).toBe(two.id);
    expect(sessionIndexGetProjectId(second)).toBe(two.id);

    const rejected = await tool.execute("missing", {
      action: "set",
      session_keys: [first, "agent:main:aa:missing"],
      project: one.id,
    });
    expect(rejected.isError).toBe(true);
    expect(body(rejected).error).toContain("sessions_not_found");
    expect(sessionIndexGetProjectId(first)).toBe(two.id);
  });
});
