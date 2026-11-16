import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("player-one/plugin-sdk/system-entry", () => ({
  appendSystemEntry: vi.fn(() => ({ ok: true, messageId: "test-system-entry" })),
}));

vi.mock("player-one/plugin-sdk/config-runtime", () => ({
  SessionStore: {
    mutate: vi.fn(async () => undefined),
  },
}));
import {
  closePlayerOneDb,
  getPlayerOneDb,
  setPlayerOneDbPathForTests,
} from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { getAgentTags } from "../../runtime/src/agents/tags/store.js";
import {
  DEFAULT_PROJECT_ID,
  bulkMembership,
  createProject,
  getProject,
  setProjectLink,
  setSessionProjectId,
  setSystemAgentIds,
} from "player-one/plugin-sdk/projects";
import { createProjectMembershipTool } from "../../runtime/src/agents/tools/project-membership.js";
import { createProjectSessionsTool } from "../../runtime/src/agents/tools/project-sessions.js";
import { createProjectGetTool } from "../../runtime/src/agents/tools/project-get.js";
import { createProjectCurrentTool } from "../../runtime/src/agents/tools/project-current.js";
import { createProjectAdminTool } from "../../runtime/src/agents/tools/project-admin.js";
import { workspaceCreate } from "../../runtime/src/workspaces/manager.js";
import {
  sessionIndexGetProjectId,
  sessionIndexSetProjectId,
} from "../../runtime/src/chat-catalog/session-index.js";

let directory: string;
let previousWorkspaceBase: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-membership-tool-"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  closePlayerOneDb();
  closeDb();
  setPlayerOneDbPathForTests(null);
  setDbPathForTests(null);
  if (previousWorkspaceBase === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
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
      action: "add", entity_type: "flow", entity_id: "workspace-a::flow-a", project: "One",
    }))).toMatchObject({ projects: [{ id: one.id }] });

    expect(body(await execute(tool, {
      action: "add", entity_type: "flow", entity_id: "workspace-a::flow-a", project: two.id,
    }))).toMatchObject({ projects: [{ id: one.id }, { id: two.id }] });

    expect(body(await execute(tool, {
      action: "remove", entity_type: "flow", entity_id: "workspace-a::flow-a", project: one.id,
    }))).toMatchObject({ projects: [{ id: two.id }] });

    expect(body(await execute(tool, {
      action: "set", entity_type: "flow", entity_id: "workspace-a::flow-a", projects: [],
    }))).toMatchObject({ projects: [{ id: DEFAULT_PROJECT_ID }] });
  });

  it.each(["memory", "workspace"])(
    "routes %s writes through context_connections",
    async (entityType) => {
      const project = createProject({ name: `Guarded ${entityType}` });
      const result = await execute(createProjectMembershipTool(), {
        action: "add",
        entity_type: entityType,
        entity_id: `${entityType}-a`,
        project: project.id,
      });
      expect(result.isError).toBe(true);
      expect(body(result)).toMatchObject({
        error: "context_connections_required_for_project_resource",
      });
    },
  );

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
      action: "add", entity_type: "flow", entity_id: "workspace-a::flow-a", project: project.id,
    });

    const getResult = await createProjectGetTool(sessionKey).execute("get", { project: "Navigate" });
    expect(body(getResult)).toMatchObject({
      project: { id: project.id },
    });
    expect(body(getResult).members).toEqual(expect.arrayContaining([
      expect.objectContaining({ entityType: "flow", entityId: "workspace-a::flow-a" }),
    ]));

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
    })) as { projects: Array<{ id: string; name: string }> };
    const project = created.projects[0];
    expect(created).toMatchObject({ ok: true, action: "create", defaultWorkspace: { id: expect.any(String) } });
    expect(project.name).toBe("Managed");
    expect(getProject(project.id)?.avatar).toEqual({ kind: "icon", value: "lucide:briefcase" });

    const chosen = await workspaceCreate({
      name: "Managed files",
      localPath: join(directory, "managed-files"),
      projectIds: [project.id],
    });
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: chosen.id,
      access: "manage",
    });
    expect(body(await admin.execute("default-workspace", {
      action: "set_default_workspace",
      project: project.id,
      workspace: chosen.name,
    }))).toMatchObject({
      projects: [{ id: project.id }],
      defaultWorkspace: { id: chosen.id },
    });
    expect(body(await createProjectGetTool().execute("get", {
      project: project.id,
    }))).toMatchObject({
      project: { defaultWorkspaceId: chosen.id },
      defaultWorkspace: { id: chosen.id },
    });

    expect(body(await admin.execute("update", {
      action: "update",
      project: project.id,
      name: "Renamed",
      description: "",
      avatar_kind: "initials",
    }))).toMatchObject({ ok: true, projects: [{ id: project.id, name: "Renamed" }] });
    expect(getProject(project.id)).toMatchObject({ description: null, avatar: { kind: "initials" } });

    expect(body(await admin.execute("delete", {
      action: "delete", project: "Renamed",
    }))).toMatchObject({ ok: true, action: "delete", projects: [{ id: project.id }], sessionsMoved: 0 });
  });

  it("repairs missing reserved tags before restoring main and System agent membership", async () => {
    const repairResources = vi.fn().mockResolvedValue({
      workspacesRegistered: 2,
      primaryMemoriesChecked: true,
    });
    const admin = createProjectAdminTool({
      repairRequiredAgentResources: repairResources,
    });
    const created = body(await admin.execute("create", {
      action: "create",
      name: "Needs repair",
    })) as { projects: Array<{ id: string }> };
    const project = created.projects[0];

    getDb().prepare(
      "DELETE FROM agent_tags WHERE agentId = 'coordinator' AND lower(tag) = lower('System')",
    ).run();
    getDb().prepare(
      "INSERT OR IGNORE INTO agent_tags (agentId, tag) VALUES ('main', 'System')",
    ).run();
    setSystemAgentIds([]);
    getPlayerOneDb().prepare(
      "DELETE FROM project_links WHERE project_id = ? AND entity_type = 'agent' AND entity_id = 'main'",
    ).run(project.id);
    expect(bulkMembership("agent").main).not.toContain(project.id);
    expect(getAgentTags("coordinator")).not.toContain("System");

    expect(body(await admin.execute("repair", { action: "repair_defaults" }))).toMatchObject({
      ok: true,
      repaired: true,
      mainLinksRestored: 1,
      resources: {
        workspacesRegistered: 2,
        primaryMemoriesChecked: true,
      },
    });
    expect(repairResources).toHaveBeenCalledWith(
      expect.arrayContaining(["main", "coordinator", "flowdown-compiler"]),
    );

    const memberships = bulkMembership("agent");
    expect(getAgentTags("coordinator")).toContain("System");
    expect(memberships.main).toContain(project.id);
    expect(memberships.coordinator).toContain(project.id);
    expect(memberships["flowdown-compiler"]).toContain(project.id);
    expect(memberships.passthrough).toEqual([DEFAULT_PROJECT_ID, project.id]);

    const beforeSecondRepair = bulkMembership("agent");
    expect(body(await admin.execute("repair-again", { action: "repair_defaults" }))).toMatchObject({
      ok: true,
      mainLinksRestored: 0,
    });
    expect(bulkMembership("agent")).toEqual(beforeSecondRepair);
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
