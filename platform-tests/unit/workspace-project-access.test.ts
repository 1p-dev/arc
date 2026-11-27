import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closePlayerOneDb,
  getPlayerOneDb,
  setPlayerOneDbPathForTests,
} from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  createProject,
  DEFAULT_PROJECT_ID,
  deleteProject,
  deleteProjectLink,
  listProjectsForEntity,
  setProjectDefaultWorkspace,
  setGlobalLink,
  setProjectLink,
  setSessionProjectId,
  setSystemAgentIds,
} from "player-one/plugin-sdk/projects";
import {
  listAccessibleWorkspaces,
  requireWorkspaceAccess,
  requireWorkspaceFileAccess,
  requireWorkspacePathAccess,
  splitWorkspaceRefusal,
  workspaceCallerContext,
  type WorkspaceCallerContext,
} from "../../runtime/src/workspaces/access.js";
import {
  createWorkspaceGetTool,
  createWorkspaceDeleteTool,
  createWorkspaceEditFileTool,
  createWorkspaceDeleteFileTool,
  createWorkspaceListTool,
  createWorkspaceReadFileTool,
  createWorkspaceMoveFileTool,
  createWorkspaceWriteFileTool,
} from "../../runtime/src/workspaces/tools.js";
import { createWorkspaceCreateTool } from "../../runtime/src/workspaces/create-tool.js";
import { resolvePanelSource } from "../../runtime/src/panels/sources.js";
import {
  workspaceCreate,
  workspaceDelete,
  workspaceList,
  workspaceSetDefault,
  workspaceUpdate,
} from "../../runtime/src/workspaces/manager.js";
import { createFlowdownLintTool } from "../../runtime/src/agents/tools/flowdown/flowdown-lint.js";
import { createFlowCompilationNotesTool } from "../../runtime/src/agents/tools/flowdown/flow-compilation-notes.js";
import { createSaveMemoryTool } from "../../runtime/src/agents/memory/save-memory.js";
import { setProjectMemoryAccess } from "../../runtime/src/memory-space-registry/attach.js";
import { setKnowledgeSetting } from "../../runtime/src/projects/knowledge-settings.js";
import { setProjectParent } from "../../runtime/src/projects/store.js";
import type { Workspace } from "../../runtime/src/orchestration/types.js";

let directory: string;
let previousWorkspaceBase: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "workspace-project-access-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  // workspace_create derives its own localPath from the base, so without this
  // the tool-level tests below would write into the developer's real
  // ~/.1p/workspaces. Helpers that pass an explicit localPath ignore it.
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousWorkspaceBase === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
  rmSync(directory, { recursive: true, force: true });
});

async function createWorkspace(input: {
  name: string;
  projectIds: string[];
  agentId?: string;
}): Promise<Workspace> {
  const localPath = join(directory, input.name.toLowerCase().replaceAll(" ", "-"));
  mkdirSync(localPath, { recursive: true });
  const workspace = await workspaceCreate({
    name: input.name,
    localPath,
    projectIds: input.projectIds,
  });
  if (input.agentId) {
    getDb()
      .prepare("UPDATE workspaces SET agentId = ?, kind = 'agent' WHERE id = ?")
      .run(input.agentId, workspace.id);
    return { ...workspace, agentId: input.agentId, kind: "agent" };
  }
  return workspace;
}

// A tool result's blocks are a union: `jsonToolResultWithBlocks` widens the
// array to `unknown[]` so an image can travel beside the JSON. The first block
// being the text one is a contract, not a type, so it is checked here rather
// than asserted away -- a tool that answers with something else is a real
// failure, and this names it instead of throwing on `undefined.text`.
function payload<T = Record<string, unknown>>(result: { content: readonly unknown[] }): T {
  const first = result.content[0];
  if (typeof (first as { text?: unknown } | undefined)?.text !== "string") {
    throw new Error(`expected a leading text block, got ${JSON.stringify(first)}`);
  }
  return JSON.parse((first as { text: string }).text) as T;
}

function insertJob(input: {
  id: string;
  workspaceId: string;
  workspaceUri: string;
  basePath: string;
}): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(`INSERT INTO jobs (
      id, title, description, status, createdAt, updatedAt, workspaces, team, runs
    ) VALUES (?, ?, '', 'active', ?, ?, ?, '{}', '[]')`)
    .run(
      input.id,
      input.id,
      now,
      now,
      JSON.stringify([
        {
          workspaceId: input.workspaceId,
          uri: input.workspaceUri,
          path: input.basePath,
        },
      ]),
    );
}

function insertSharedMemory(input: {
  slug: string;
  workspacePath: string;
  systemRoot: string;
}): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      is_legacy_engram, created_at, updated_at, space_kind, owner_agent_id
    ) VALUES (?, ?, ?, 'internal', NULL, '[]', ?, 0, ?, ?, 'shared', NULL)`)
    .run(
      input.slug,
      input.workspacePath,
      input.systemRoot,
      JSON.stringify({
        audience: "internal",
        owners: [],
        agents: { "*": { r: false, w: false, s: false } },
      }),
      now,
      now,
    );
}

describe("Workspace project access", () => {
  it("lets an unbound helper write a managed Default Project Workspace", async () => {
    const workspace = await createWorkspace({
      name: "Default Project shared workspace",
      projectIds: [DEFAULT_PROJECT_ID],
    });
    setProjectLink({
      projectId: DEFAULT_PROJECT_ID,
      entityType: "agent",
      entityId: "direct-helper",
      access: "use",
    });
    setProjectLink({
      projectId: DEFAULT_PROJECT_ID,
      entityType: "workspace",
      entityId: workspace.id,
      access: "manage",
    });
    const context: WorkspaceCallerContext = {
      agentId: "direct-helper",
      sessionKey: "agent:direct-helper:main",
    };

    expect(
      payload(
        await createWorkspaceWriteFileTool(context).execute("call", {
          workspaceId: workspace.id,
          path: "helper-created.txt",
          content: "created by helper",
        }),
      ),
    ).toMatchObject({ message: "File written: helper-created.txt" });
    expect(readFileSync(join(workspace.localPath, "helper-created.txt"), "utf8")).toBe(
      "created by helper",
    );
  });

  it("uses ordinary direct membership only for shared standalone Workspaces", async () => {
    const current = createProject({ name: "Direct member current" });
    const linked = createProject({ name: "Direct member linked" });
    const unrelated = createProject({ name: "Direct member unrelated" });
    const shared = await createWorkspace({
      name: "Direct member shared",
      projectIds: [linked.id],
    });
    const hidden = await createWorkspace({
      name: "Direct member hidden",
      projectIds: [unrelated.id],
    });
    const privateWorkspace = await createWorkspace({
      name: "Direct member private",
      projectIds: [linked.id],
      agentId: "other-agent",
    });
    const memoryWorkspace = await createWorkspace({
      name: "Direct member Memory container",
      projectIds: [linked.id],
    });
    const memoryRoot = join(memoryWorkspace.localPath, "memory-root");
    mkdirSync(memoryRoot, { recursive: true });
    insertSharedMemory({
      slug: "direct-member-memory",
      workspacePath: memoryWorkspace.localPath,
      systemRoot: memoryRoot,
    });
    setProjectLink({
      projectId: linked.id,
      entityType: "agent",
      entityId: "direct-helper",
      access: "use",
    });
    for (const workspace of [shared, privateWorkspace, memoryWorkspace]) {
      setProjectLink({
        projectId: linked.id,
        entityType: "workspace",
        entityId: workspace.id,
        access: "manage",
      });
    }
    setProjectLink({
      projectId: unrelated.id,
      entityType: "workspace",
      entityId: hidden.id,
      access: "manage",
    });
    setSessionProjectId("agent:direct-helper:linked", current.id);
    setSessionProjectId("agent:main:direct-member", current.id);
    setSessionProjectId("agent:coordinator:direct-member", current.id);
    setSessionProjectId("agent:custom-system:direct-member", current.id);
    setSystemAgentIds([]);
    setProjectLink({
      projectId: linked.id,
      entityType: "agent",
      entityId: "coordinator",
      access: "use",
    });
    setProjectLink({
      projectId: linked.id,
      entityType: "agent",
      entityId: "custom-system",
      access: "use",
    });
    getDb()
      .prepare("INSERT INTO agent_tags (agentId, tag) VALUES (?, ?)")
      .run("custom-system", "System");
    const context: WorkspaceCallerContext = {
      agentId: "direct-helper",
      sessionKey: "agent:direct-helper:linked",
      sandboxed: false,
    };

    const listedWorkspaceIds = (await listAccessibleWorkspaces(context)).map(
      ({ workspace }) => workspace.id,
    );
    expect(listedWorkspaceIds).toContain(shared.id);
    for (const workspace of [hidden, privateWorkspace, memoryWorkspace]) {
      expect(listedWorkspaceIds).not.toContain(workspace.id);
    }
    expect(
      payload(
        await createWorkspaceWriteFileTool(context).execute("call", {
          workspaceId: shared.id,
          path: "direct-member.txt",
          content: "direct membership",
        }),
      ),
    ).toMatchObject({ message: "File written: direct-member.txt" });
    expect(readFileSync(join(shared.localPath, "direct-member.txt"), "utf8")).toBe(
      "direct membership",
    );

    expect(
      payload(
        await createWorkspaceWriteFileTool(context).execute("call", {
          workspaceId: hidden.id,
          path: "blocked.txt",
          content: "blocked",
        }),
      ),
    ).toMatchObject({ error: "confirm_required" });
    for (const [workspace, expectedError] of [
      [privateWorkspace, "workspace_owned_by_another_agent"],
      [memoryWorkspace, "workspace_holds_memory_spaces"],
    ] as const) {
      expect(
        payload(
          await createWorkspaceWriteFileTool(context).execute("call", {
            workspaceId: workspace.id,
            path: "blocked.txt",
            content: "blocked",
          }),
        ),
      ).toMatchObject({ error: expectedError });
    }
    await expect(
      requireWorkspaceAccess(
        shared.id,
        { agentId: context.agentId, sessionKey: context.sessionKey },
        "manage",
      ),
    ).rejects.toThrow("workspace_in_another_project");
    for (const deniedContext of [
      { ...context, sandboxed: true },
      {
        agentId: "main",
        sessionKey: "agent:main:direct-member",
        sandboxed: false,
      },
      {
        agentId: "coordinator",
        sessionKey: "agent:coordinator:direct-member",
        sandboxed: false,
      },
      {
        agentId: "custom-system",
        sessionKey: "agent:custom-system:direct-member",
        sandboxed: false,
      },
    ]) {
      await expect(requireWorkspaceAccess(shared.id, deniedContext, "manage")).rejects.toThrow(
        "workspace_in_another_project",
      );
    }

    expect(deleteProjectLink(linked.id, "agent", "direct-helper")).toBe(true);
    expect(
      (await listAccessibleWorkspaces(context)).map(({ workspace }) => workspace.id),
    ).not.toContain(shared.id);
    await expect(requireWorkspaceAccess(shared.id, context, "manage")).rejects.toThrow(
      "workspace_in_another_project",
    );
  });

  it("maps trusted plugin sandbox state and leaves missing state fail-closed", () => {
    expect(workspaceCallerContext({ agentId: "worker", sandboxed: false })).toMatchObject({
      agentId: "worker",
      sandboxed: false,
    });
    expect(workspaceCallerContext({ agentId: "worker", sandboxed: true })).toMatchObject({
      agentId: "worker",
      sandboxed: true,
    });
    expect(workspaceCallerContext({ agentId: "worker" }).sandboxed).toBeUndefined();
  });

  it("confirms a stored direct link when derived membership state is stale", async () => {
    const current = createProject({ name: "Stale policy current" });
    const linked = createProject({ name: "Stale policy linked" });
    const unrelated = createProject({ name: "Stale policy unrelated" });
    const shared = await createWorkspace({
      name: "Stale policy shared",
      projectIds: [linked.id],
    });
    const hidden = await createWorkspace({
      name: "Stale policy hidden",
      projectIds: [unrelated.id],
    });
    for (const [projectId, workspaceId] of [
      [linked.id, shared.id],
      [unrelated.id, hidden.id],
    ]) {
      setProjectLink({
        projectId,
        entityType: "workspace",
        entityId: workspaceId,
        access: "manage",
      });
    }
    setSessionProjectId("agent:ordinary:stale-policy", current.id);

    setSystemAgentIds(["ordinary"]);
    try {
      getPlayerOneDb()
        .prepare(
          `INSERT INTO project_links (project_id, entity_type, entity_id, created_at, access)
           VALUES (?, 'agent', 'ordinary', ?, 'use')`,
        )
        .run(linked.id, new Date().toISOString());
      const context: WorkspaceCallerContext = {
        agentId: "ordinary",
        sessionKey: "agent:ordinary:stale-policy",
        sandboxed: false,
      };

      const listedIds = (await listAccessibleWorkspaces(context)).map(
        ({ workspace }) => workspace.id,
      );
      expect(listedIds).toEqual(expect.arrayContaining([shared.id]));
      expect(listedIds).not.toContain(hidden.id);
    } finally {
      setSystemAgentIds([]);
    }
  });

  it("keeps Engram's agent workspace read-only and structurally fixed", async () => {
    const project = createProject({ name: "Default-like project" });
    const workspace = await createWorkspace({
      name: "Engram workspace",
      projectIds: [project.id],
      agentId: "engram",
    });

    await expect(
      requireWorkspaceAccess(workspace.id, { agentId: "engram", projectId: project.id }, "manage"),
    ).rejects.toThrow("protected_system_agent");
    await expect(workspaceUpdate(workspace.id, { name: "Replacement" })).rejects.toThrow(
      "protected_system_agent",
    );
    await expect(workspaceSetDefault(workspace.id)).rejects.toThrow("protected_system_agent");
    await expect(workspaceDelete(workspace.id)).rejects.toThrow("protected_system_agent");
  });

  it("filters unrelated Workspaces and separates use from manage", async () => {
    const current = createProject({ name: "Current workspace project" });
    const other = createProject({ name: "Other workspace project" });
    const useOnly = await createWorkspace({ name: "Use only", projectIds: [current.id] });
    const managed = await createWorkspace({ name: "Managed", projectIds: [current.id] });
    const unrelated = await createWorkspace({ name: "Unrelated", projectIds: [other.id] });
    const owned = await createWorkspace({
      name: "Owned agent workspace",
      projectIds: [other.id],
      agentId: "worker-a",
    });
    setProjectLink({
      projectId: current.id,
      entityType: "workspace",
      entityId: managed.id,
      access: "manage",
    });
    setSessionProjectId("agent:worker-a:current", current.id);
    const context = { agentId: "worker-a", sessionKey: "agent:worker-a:current" };

    const accessible = await listAccessibleWorkspaces(context);
    expect(accessible.map(({ workspace }) => workspace.id)).toEqual(
      expect.arrayContaining([useOnly.id, managed.id, owned.id]),
    );
    expect(accessible.map(({ workspace }) => workspace.id)).not.toContain(unrelated.id);
    await expect(requireWorkspaceAccess(useOnly.id, context, "use")).resolves.toBeDefined();
    await expect(requireWorkspaceAccess(useOnly.id, context, "manage")).rejects.toThrow(
      "workspace_manage_access_required",
    );
    await expect(requireWorkspaceAccess(managed.id, context, "manage")).resolves.toBeDefined();
    await expect(requireWorkspaceAccess(owned.id, context, "manage")).resolves.toMatchObject({
      access: { scope: "owner", use: true, manage: true },
    });
    const listed = payload<Array<{ id: string; kind: string; projects: unknown[] }>>(
      await createWorkspaceListTool(context).execute(),
    );
    expect(listed.find((workspace) => workspace.id === owned.id)).toMatchObject({
      kind: "agent",
      projects: [],
    });
    await expect(requireWorkspaceAccess(unrelated.id, context, "use")).rejects.toThrow(
      "workspace_in_another_project",
    );
  });

  it("keeps a re-homed Workspace manageable after its Project is deleted", async () => {
    // #403. Deleting a Project re-homes its Workspaces into Default Project so
    // they stay reachable, and the chat goes with them. The move used to land
    // the link on "use", so workspace_delete refused the very Workspace
    // workspace_create had handed back and nothing could remove it. The store
    // test covers the link value; this covers the surface the caller hits.
    const project = createProject({ name: "Doomed workspace project" });
    const context = { agentId: "worker-a", sessionKey: "agent:worker-a:doomed" };
    setSessionProjectId(context.sessionKey, project.id);
    const created = payload<{ workspaceId: string }>(
      await createWorkspaceCreateTool(context).execute("call", { name: "Re-homed" }),
    );

    deleteProject(project.id);
    expect(listProjectsForEntity("workspace", created.workspaceId).map(({ id }) => id)).toEqual([
      DEFAULT_PROJECT_ID,
    ]);

    await expect(
      requireWorkspaceAccess(created.workspaceId, context, "manage"),
    ).resolves.toMatchObject({ access: { manage: true, scope: "project" } });
    const deleted = payload<{ deleted?: boolean; error?: string; message?: string }>(
      await createWorkspaceDeleteTool(context).execute("call", {
        workspaceId: created.workspaceId,
      }),
    );
    expect(deleted).toMatchObject({ deleted: true });
    expect((await workspaceList()).some(({ id }) => id === created.workspaceId)).toBe(false);
  });

  it("allows only owner and global Workspaces without a current project", async () => {
    const project = createProject({ name: "Project-only workspace" });
    const projectOnly = await createWorkspace({ name: "Project only", projectIds: [project.id] });
    const global = await createWorkspace({ name: "Global", projectIds: [project.id] });
    const owned = await createWorkspace({
      name: "Owner no project",
      projectIds: [project.id],
      agentId: "worker-a",
    });
    setGlobalLink({ entityType: "workspace", entityId: global.id, access: "use" });
    const context = { agentId: "worker-a" };

    expect((await listAccessibleWorkspaces(context)).map(({ workspace }) => workspace.id)).toEqual(
      expect.arrayContaining([global.id, owned.id]),
    );
    await expect(requireWorkspaceAccess(projectOnly.id, context, "use")).rejects.toThrow(
      "workspace_in_another_project",
    );
    await expect(requireWorkspaceAccess(global.id, context, "use")).resolves.toBeDefined();
    await expect(requireWorkspaceAccess(global.id, context, "manage")).rejects.toThrow(
      "workspace_manage_access_required",
    );
    await expect(requireWorkspaceAccess(owned.id, context, "manage")).resolves.toBeDefined();

    setGlobalLink({ entityType: "workspace", entityId: global.id, access: "manage" });
    await expect(requireWorkspaceAccess(global.id, context, "manage")).resolves.toBeDefined();
  });

  it("ignores stale links to another agent or a Memory Space container", async () => {
    const current = createProject({ name: "Stale owned Workspace links" });
    const agentWorkspace = await createWorkspace({
      name: "Another agent container",
      projectIds: [current.id],
      agentId: "worker-b",
    });
    const memoryWorkspace = await createWorkspace({
      name: "Memory container with stale link",
      projectIds: [current.id],
    });
    const memoryRoot = join(memoryWorkspace.localPath, "shared-memory");
    mkdirSync(memoryRoot, { recursive: true });
    insertSharedMemory({
      slug: "stale-shared-memory",
      workspacePath: memoryWorkspace.localPath,
      systemRoot: memoryRoot,
    });
    setProjectLink({
      projectId: current.id,
      entityType: "workspace",
      entityId: agentWorkspace.id,
      access: "manage",
    });
    setProjectLink({
      projectId: current.id,
      entityType: "workspace",
      entityId: memoryWorkspace.id,
      access: "manage",
    });
    const context: WorkspaceCallerContext = {
      agentId: "worker-a",
      projectId: current.id,
    };

    const listed = await listAccessibleWorkspaces(context);
    expect(listed.map(({ workspace }) => workspace.id)).not.toContain(agentWorkspace.id);
    expect(listed.map(({ workspace }) => workspace.id)).not.toContain(memoryWorkspace.id);
    await expect(requireWorkspaceAccess(agentWorkspace.id, context, "use")).rejects.toThrow(
      "workspace_owned_by_another_agent",
    );
    await expect(requireWorkspaceAccess(memoryWorkspace.id, context, "use")).rejects.toThrow(
      "workspace_holds_memory_spaces",
    );
  });

  it("passes a parent's Workspace down through the project tree, never up or sideways", async () => {
    const parent = createProject({ name: "Parent workspace project" });
    const child = createProject({ name: "Child workspace project", parentId: parent.id });
    const sibling = createProject({ name: "Sibling workspace project", parentId: parent.id });
    const unrelated = createProject({ name: "Unrelated workspace project" });
    const workspace = await createWorkspace({ name: "Inherited", projectIds: [parent.id] });
    setProjectLink({
      projectId: parent.id,
      entityType: "workspace",
      entityId: workspace.id,
      access: "manage",
    });
    const childOnly = await createWorkspace({ name: "Child only", projectIds: [child.id] });

    await expect(
      requireWorkspaceAccess(workspace.id, { agentId: "worker-a", projectId: child.id }, "manage"),
    ).resolves.toBeDefined();
    for (const projectId of [parent.id, sibling.id]) {
      await expect(
        requireWorkspaceAccess(childOnly.id, { agentId: "worker-a", projectId }, "use"),
      ).rejects.toThrow("workspace_in_another_project");
    }
    await expect(
      requireWorkspaceAccess(workspace.id, { agentId: "worker-a", projectId: unrelated.id }, "use"),
    ).rejects.toThrow("workspace_in_another_project");
    // A caller can no longer name ancestor projects by hand: the field is not
    // read, so an unrelated project gets nothing however the context is built.
    const forged = workspaceCallerContext({
      agentId: "worker-a",
      projectId: unrelated.id,
      inheritedProjectIds: [parent.id],
    });
    expect(forged).not.toHaveProperty("inheritedProjectIds");
    await expect(requireWorkspaceAccess(workspace.id, forged, "use")).rejects.toThrow(
      "workspace_in_another_project",
    );
  });

  it("an inherited use Workspace refuses writes and an inherited manage one allows them", async () => {
    const parent = createProject({ name: "Inherited policy parent" });
    const child = createProject({ name: "Inherited policy child", parentId: parent.id });
    const readOnly = await createWorkspace({ name: "Inherited read only", projectIds: [parent.id] });
    const writable = await createWorkspace({ name: "Inherited writable", projectIds: [parent.id] });
    setProjectLink({ projectId: parent.id, entityType: "workspace", entityId: readOnly.id, access: "use" });
    setProjectLink({ projectId: parent.id, entityType: "workspace", entityId: writable.id, access: "manage" });
    writeFileSync(join(readOnly.localPath, "note.txt"), "from the parent", "utf8");
    const context: WorkspaceCallerContext = { agentId: "worker-a", projectId: child.id };

    expect(
      payload(
        await createWorkspaceReadFileTool(context).execute("call", { workspaceId: readOnly.id, path: "note.txt" }),
      ),
    ).toMatchObject({ content: "from the parent" });
    expect(
      payload(
        await createWorkspaceWriteFileTool(context).execute("call", {
          workspaceId: readOnly.id,
          path: "child.txt",
          content: "child write",
        }),
      ),
    ).toMatchObject({ error: "workspace_manage_access_required", message: "workspace_manage_access_required" });
    expect(
      payload(
        await createWorkspaceWriteFileTool(context).execute("call", {
          workspaceId: writable.id,
          path: "child.txt",
          content: "child write",
        }),
      ),
    ).toMatchObject({ message: "File written: child.txt" });
  });

  it("the #285 direct-member write still works beside a parent, and a member project's parent is never walked", async () => {
    const grandparentOfMember = createProject({ name: "Member's parent" });
    const member = createProject({ name: "Direct member project", parentId: grandparentOfMember.id });
    const currentParent = createProject({ name: "Current parent" });
    const current = createProject({ name: "Current with parent", parentId: currentParent.id });
    const shared = await createWorkspace({ name: "Member shared", projectIds: [member.id] });
    const membersParentOnly = await createWorkspace({
      name: "Member parent only",
      projectIds: [grandparentOfMember.id],
    });
    setProjectLink({ projectId: member.id, entityType: "workspace", entityId: shared.id, access: "manage" });
    setProjectLink({
      projectId: grandparentOfMember.id,
      entityType: "workspace",
      entityId: membersParentOnly.id,
      access: "manage",
    });
    setProjectLink({ projectId: member.id, entityType: "agent", entityId: "direct-helper", access: "use" });
    setSessionProjectId("agent:direct-helper:beside-parent", current.id);
    const context: WorkspaceCallerContext = {
      agentId: "direct-helper",
      sessionKey: "agent:direct-helper:beside-parent",
      sandboxed: false,
    };

    expect(
      payload(
        await createWorkspaceWriteFileTool(context).execute("call", {
          workspaceId: shared.id,
          path: "direct-member.txt",
          content: "direct membership",
        }),
      ),
    ).toMatchObject({ message: "File written: direct-member.txt" });
    await expect(requireWorkspaceAccess(membersParentOnly.id, context, "use")).rejects.toThrow(
      "workspace_in_another_project",
    );
  });

  it("a job's base-path grant never widens to an ancestor's jobs", async () => {
    const parent = createProject({ name: "Job parent" });
    const child = createProject({ name: "Job child", parentId: parent.id });
    const shared = await createWorkspace({ name: "Parent jobs", projectIds: [DEFAULT_PROJECT_ID] });
    const parentBasePath = "jobs/parent-job";
    mkdirSync(join(shared.localPath, parentBasePath), { recursive: true });
    writeFileSync(join(shared.localPath, parentBasePath, "brief.txt"), "parent job", "utf8");
    insertJob({ id: "parent-job", workspaceId: shared.id, workspaceUri: shared.localPath, basePath: parentBasePath });
    setProjectLink({ projectId: parent.id, entityType: "job", entityId: "parent-job", access: "manage" });

    expect(
      payload(
        await createWorkspaceReadFileTool({ agentId: "worker-a", projectId: parent.id }).execute("call", {
          workspaceId: shared.id,
          basePath: parentBasePath,
          path: "brief.txt",
        }),
      ),
    ).toMatchObject({ content: "parent job" });
    expect(
      payload(
        await createWorkspaceReadFileTool({ agentId: "worker-a", projectId: child.id }).execute("call", {
          workspaceId: shared.id,
          basePath: parentBasePath,
          path: "brief.txt",
        }),
      ),
    ).toMatchObject({
      error: "workspace_in_another_project",
      message: expect.stringContaining("Parent jobs"),
    });
  });

  it("enforces scope at list, get, read, preview, and write tool boundaries", async () => {
    const current = createProject({ name: "Workspace tools current" });
    const other = createProject({ name: "Workspace tools other" });
    const readable = await createWorkspace({ name: "Readable", projectIds: [current.id] });
    const writable = await createWorkspace({ name: "Writable", projectIds: [current.id] });
    const unrelated = await createWorkspace({ name: "Hidden", projectIds: [other.id] });
    setProjectLink({
      projectId: current.id,
      entityType: "workspace",
      entityId: writable.id,
      access: "manage",
    });
    setProjectDefaultWorkspace(current.id, writable.id);
    writeFileSync(join(readable.localPath, "note.txt"), "project knowledge", "utf8");
    writeFileSync(join(unrelated.localPath, "secret.txt"), "not visible", "utf8");
    setSessionProjectId("agent:worker-a:tools", current.id);
    const context: WorkspaceCallerContext = {
      agentId: "worker-a",
      sessionKey: "agent:worker-a:tools",
    };

    const listed = payload<Array<{
      id: string;
      projects: Array<{
        id: string;
        name: string;
        isCurrent: boolean;
        isDefaultWorkspace: boolean;
      }>;
    }>>(
      await createWorkspaceListTool(context).execute(),
    );
    expect(listed.map((workspace) => workspace.id)).toEqual(
      expect.arrayContaining([readable.id, writable.id]),
    );
    expect(listed.map((workspace) => workspace.id)).not.toContain(unrelated.id);
    expect(listed.find((workspace) => workspace.id === readable.id)?.projects).toEqual([
      {
        id: current.id,
        name: current.name,
        isCurrent: true,
        isDefaultWorkspace: false,
      },
    ]);
    expect(listed.find((workspace) => workspace.id === writable.id)?.projects).toEqual([
      {
        id: current.id,
        name: current.name,
        isCurrent: true,
        isDefaultWorkspace: true,
      },
    ]);

    expect(
      payload(
        await createWorkspaceGetTool(context).execute("call", {
          workspaceId: writable.id,
        }),
      ),
    ).toMatchObject({
      id: writable.id,
      projects: [
        {
          id: current.id,
          name: current.name,
          isCurrent: true,
          isDefaultWorkspace: true,
        },
      ],
    });

    const read = payload(
      await createWorkspaceReadFileTool(context).execute("call", {
        workspaceId: readable.id,
        path: "note.txt",
      }),
    );
    expect(read.content).toBe("project knowledge");
    // The preview boundary: `panels` replaced workspace_preview, and a file tab
    // resolves its source through the same project-scoped access check.
    const opener = { actor: "agent" as const, workspace: context };
    expect(await resolvePanelSource("file", { workspaceId: readable.id, path: "note.txt" }, opener)).toMatchObject({
      ok: true,
      source: { workspaceId: readable.id, path: "note.txt" },
    });
    expect(await resolvePanelSource("file", { workspaceId: unrelated.id, path: "secret.txt" }, opener)).toMatchObject({
      ok: false,
      code: "workspace_access_refused",
    });

    expect(
      payload(
        await createWorkspaceGetTool(context).execute("call", {
          workspaceId: unrelated.id,
        }),
      ),
    ).toMatchObject({
      error: "workspace_in_another_project",
      message: expect.stringContaining("Hidden"),
    });
    expect(
      payload(
        await createWorkspaceWriteFileTool(context).execute("call", {
          workspaceId: readable.id,
          path: "blocked.txt",
          content: "blocked",
        }),
      ),
    ).toMatchObject({
      error: "workspace_manage_access_required",
      message: "workspace_manage_access_required",
    });
    expect(
      payload(
        await createWorkspaceWriteFileTool(context).execute("call", {
          workspaceId: writable.id,
          path: "allowed.txt",
          content: "allowed",
        }),
      ),
    ).toMatchObject({ message: "File written: allowed.txt" });
  });

  it("grants a project job only its recorded Workspace basePath", async () => {
    const current = createProject({ name: "Job workspace current" });
    const other = createProject({ name: "Job workspace other" });
    const shared = await createWorkspace({ name: "Shared jobs", projectIds: [other.id] });
    const ownBasePath = "jobs/2026/July/current-job";
    const otherBasePath = "jobs/2026/July/other-job";
    mkdirSync(join(shared.localPath, ownBasePath), { recursive: true });
    mkdirSync(join(shared.localPath, otherBasePath), { recursive: true });
    writeFileSync(join(shared.localPath, ownBasePath, "input.txt"), "current input", "utf8");
    writeFileSync(join(shared.localPath, otherBasePath, "secret.txt"), "other input", "utf8");
    insertJob({
      id: "current-job",
      workspaceId: shared.id,
      workspaceUri: shared.localPath,
      basePath: ownBasePath,
    });
    insertJob({
      id: "other-job",
      workspaceId: shared.id,
      workspaceUri: shared.localPath,
      basePath: otherBasePath,
    });
    setProjectLink({
      projectId: current.id,
      entityType: "job",
      entityId: "current-job",
      access: "manage",
    });
    setProjectLink({
      projectId: other.id,
      entityType: "job",
      entityId: "other-job",
      access: "manage",
    });
    const context: WorkspaceCallerContext = { agentId: "worker-a", projectId: current.id };

    expect(
      payload(
        await createWorkspaceReadFileTool(context).execute("call", {
          workspaceId: shared.id,
          basePath: ownBasePath,
          path: "input.txt",
        }),
      ),
    ).toMatchObject({ content: "current input" });
    expect(
      payload(
        await createWorkspaceWriteFileTool(context).execute("call", {
          workspaceId: shared.id,
          basePath: ownBasePath,
          path: "plan.md",
          content: "# Plan",
        }),
      ),
    ).toMatchObject({ message: "File written: plan.md" });
    expect(
      payload(
        await createWorkspaceReadFileTool(context).execute("call", {
          workspaceId: shared.id,
          path: "jobs/2026/July/current-job/input.txt",
        }),
      ),
    ).toMatchObject({
      error: "workspace_in_another_project",
      message: expect.stringContaining("Shared jobs"),
    });
    expect(
      payload(
        await createWorkspaceReadFileTool(context).execute("call", {
          workspaceId: shared.id,
          basePath: otherBasePath,
          path: "secret.txt",
        }),
      ),
    ).toMatchObject({
      error: "workspace_in_another_project",
      message: expect.stringContaining("Shared jobs"),
    });
  });

  it("lets Memory policy override its containing Workspace in both directions", async () => {
    const current = createProject({ name: "Memory workspace current" });
    const other = createProject({ name: "Memory workspace other" });
    const workspace = await createWorkspace({ name: "Memory container", projectIds: [current.id] });
    setProjectLink({
      projectId: current.id,
      entityType: "workspace",
      entityId: workspace.id,
      access: "manage",
    });
    const useOnlyRoot = join(workspace.localPath, "memory-use-only");
    const managedRoot = join(workspace.localPath, "memory-managed");
    mkdirSync(useOnlyRoot, { recursive: true });
    mkdirSync(managedRoot, { recursive: true });
    writeFileSync(join(useOnlyRoot, "existing.md"), "before", "utf8");
    writeFileSync(join(managedRoot, "existing.md"), "before", "utf8");
    insertSharedMemory({
      slug: "memory-use-only",
      workspacePath: workspace.localPath,
      systemRoot: useOnlyRoot,
    });
    insertSharedMemory({
      slug: "memory-managed",
      workspacePath: workspace.localPath,
      systemRoot: managedRoot,
    });
    setProjectMemoryAccess({
      projectId: current.id,
      memoryId: "memory-use-only",
      linkPolicy: "use",
    });
    setProjectMemoryAccess({
      projectId: other.id,
      memoryId: "memory-managed",
      linkPolicy: "manage",
    });

    const currentContext: WorkspaceCallerContext = {
      agentId: "worker-a",
      projectId: current.id,
    };
    expect(
      payload(
        await createWorkspaceReadFileTool(currentContext).execute("call", {
          workspaceId: workspace.id,
          path: "memory-use-only/existing.md",
        }),
      ),
    ).toMatchObject({ content: "before" });
    expect(
      payload(
        await createWorkspaceReadFileTool(currentContext).execute("call", {
          workspaceId: workspace.id,
          path: "memory-managed/existing.md",
        }),
      ),
    ).toMatchObject({
      error: "memory_read_access_required",
      message: "memory_read_access_required",
    });
    expect(
      payload(
        await createWorkspaceWriteFileTool(currentContext).execute("call", {
          workspaceId: workspace.id,
          path: "memory-use-only/new.md",
          content: "blocked",
        }),
      ),
    ).toMatchObject({
      error: "memory_write_access_required",
      message: "memory_write_access_required",
    });
    expect(
      payload(
        await createWorkspaceEditFileTool(currentContext).execute("call", {
          workspaceId: workspace.id,
          path: "memory-use-only/existing.md",
          old_string: "before",
          new_string: "blocked",
        }),
      ),
    ).toMatchObject({
      error: "memory_write_access_required",
      message: "memory_write_access_required",
    });

    const otherContext: WorkspaceCallerContext = {
      agentId: "worker-a",
      projectId: other.id,
    };
    expect(
      payload(
        await createWorkspaceReadFileTool(otherContext).execute("call", {
          workspaceId: workspace.id,
          path: "memory-managed/existing.md",
        }),
      ),
    ).toMatchObject({ content: "before" });
    expect(
      payload(
        await createWorkspaceWriteFileTool(otherContext).execute("call", {
          workspaceId: workspace.id,
          path: "memory-managed/new.md",
          content: "allowed",
        }),
      ),
    ).toMatchObject({ message: "File written: memory-managed/new.md" });
    expect(
      payload(
        await createWorkspaceEditFileTool(otherContext).execute("call", {
          workspaceId: workspace.id,
          path: "memory-managed/existing.md",
          old_string: "before",
          new_string: "after",
        }),
      ),
    ).toMatchObject({ message: "Edited memory-managed/existing.md (1 replacement)." });
  });

  it("honours a parent's Memory policy in file tools and save_memory, and drops it when the parent stops passing it on", async () => {
    const parent = createProject({ name: "Parent Memory project" });
    const child = createProject({ name: "Child Memory project" });
    const workspace = await createWorkspace({
      name: "Inherited Memory container",
      projectIds: [parent.id],
    });
    const memoryRoot = join(workspace.localPath, "inherited-memory");
    mkdirSync(join(memoryRoot, "memory", "inbox"), { recursive: true });
    mkdirSync(join(memoryRoot, "memory", "library"), { recursive: true });
    writeFileSync(join(memoryRoot, "READ.md"), "# Recall\n", "utf8");
    writeFileSync(join(memoryRoot, "WRITE.md"), "# Capture\n\nUse the inbox.\n", "utf8");
    writeFileSync(join(memoryRoot, "existing.md"), "inherited knowledge", "utf8");
    insertSharedMemory({
      slug: "inherited-memory",
      workspacePath: workspace.localPath,
      systemRoot: memoryRoot,
    });
    setProjectMemoryAccess({
      projectId: parent.id,
      memoryId: "inherited-memory",
      linkPolicy: "manage",
    });

    const directChildContext: WorkspaceCallerContext = {
      agentId: "worker-a",
      projectId: child.id,
    };
    expect(
      payload(
        await createWorkspaceReadFileTool(directChildContext).execute("call", {
          workspaceId: workspace.id,
          path: "inherited-memory/existing.md",
        }),
      ),
    ).toMatchObject({
      error: "memory_read_access_required",
      message: "memory_read_access_required",
    });
    expect(
      await createSaveMemoryTool(undefined, directChildContext).execute("save", {
        target_slug: "inherited-memory",
      }),
    ).toMatchObject({
      status: "error",
      error: "write_access_denied",
    });

    // The child becomes the parent's sub-project: the next call sees it,
    // because nothing about the tree or the settings is cached.
    setProjectParent(child.id, parent.id);
    const inheritedContext = directChildContext;
    expect(
      payload(
        await createWorkspaceReadFileTool(inheritedContext).execute("call", {
          workspaceId: workspace.id,
          path: "inherited-memory/existing.md",
        }),
      ),
    ).toMatchObject({ content: "inherited knowledge" });
    expect(
      payload(
        await createWorkspaceWriteFileTool(inheritedContext).execute("call", {
          workspaceId: workspace.id,
          path: "inherited-memory/new.md",
          content: "inherited write",
        }),
      ),
    ).toMatchObject({ message: "File written: inherited-memory/new.md" });
    expect(
      await createSaveMemoryTool(undefined, inheritedContext).execute("save", {
        target_slug: "inherited-memory",
      }),
    ).toContain("# Memory System: `inherited-memory`");

    // A setting names the space by its registry id, its memory_id, as its links do.
    const inheritedMemoryId = (
      getDb().prepare("SELECT memory_id FROM memory_systems WHERE slug = 'inherited-memory'").get() as {
        memory_id: string;
      }
    ).memory_id;
    setKnowledgeSetting({ projectId: parent.id, itemType: "memory", itemId: inheritedMemoryId, passOn: false });
    expect(
      payload(
        await createWorkspaceReadFileTool(inheritedContext).execute("call", {
          workspaceId: workspace.id,
          path: "inherited-memory/existing.md",
        }),
      ),
    ).toMatchObject({ error: "memory_read_access_required", message: "memory_read_access_required" });
  });

  it("blocks indirect Flowdown reads and writes to an unrelated Workspace", async () => {
    const current = createProject({ name: "Indirect current" });
    const other = createProject({ name: "Indirect other" });
    const unrelated = await createWorkspace({ name: "Indirect hidden", projectIds: [other.id] });
    const flowDir = join(unrelated.localPath, "flows", "hidden-flow");
    mkdirSync(flowDir, { recursive: true });
    writeFileSync(
      join(flowDir, "FLOW.md"),
      "# Flow: Hidden\n\n## Steps\n\n### One\nDo it.\n",
      "utf8",
    );
    const context: WorkspaceCallerContext = { agentId: "worker-a", projectId: current.id };

    expect(
      payload(
        await createFlowdownLintTool(directory, "worker-a", undefined, context).execute("call", {
          workspaceId: unrelated.id,
          path: "flows/hidden-flow/FLOW.md",
        }),
      ),
    ).toMatchObject({
      error: "workspace_access_failed",
      // This assertion used to read `stringContaining("workspace_in_another_project")`
      // -- it was pinning the leak. The code was in the message because the
      // tool passed the layer's `<code>: <sentence>` string through whole.
      code: "workspace_in_another_project",
      message: "'Indirect hidden' belongs to project Indirect other; this chat is in project Indirect current",
    });
    expect(
      await createFlowCompilationNotesTool(directory, context).execute("call", {
        workspaceId: unrelated.id,
        flowName: "hidden-flow",
        sourceHash: "sha256:test",
      }),
    ).toMatchObject({
      status: "error",
      error: "workspace_access_denied",
      message: expect.stringContaining("workspace_in_another_project"),
    });
  });
});

/**
 * workspace_create used to resolve the caller's Project differently from every
 * tool that later reads it: creation fell back to the Default Project whenever
 * the caller had no session, while access resolution fails closed to global
 * links for exactly that caller. A session-less caller -- `/tools/invoke` with
 * no sessionKey in the body -- therefore registered a Workspace into a Project
 * it was not in, and the id it had just been handed back was invisible to
 * workspace_list and rejected by workspace_delete as
 * workspace_not_found_or_inaccessible. Found on mai, 2026-08-16.
 */
describe("workspace_create Project binding", () => {
  async function createViaTool(
    context: WorkspaceCallerContext,
    input: { name: string; project_id?: string },
  ) {
    return payload<{ workspaceId?: string; error?: string; message?: string }>(
      await createWorkspaceCreateTool(context).execute("create", { ...input }),
    );
  }

  it("refuses to register a Workspace a caller with no Project context could never reach", async () => {
    const context = workspaceCallerContext({ agentId: "main", sandboxed: false });

    const created = await createViaTool(context, { name: "Unreachable Probe" });

    expect(created).toMatchObject({ error: "project_context_required" });
    expect(created.workspaceId).toBeUndefined();
    // Nothing was registered, so nothing is stranded in a Project the caller
    // cannot see -- the failure this whole block exists to prevent.
    expect((await workspaceList()).some((ws) => ws.name === "Unreachable Probe")).toBe(false);
    expect(payload<unknown[]>(await createWorkspaceListTool(context).execute())).toEqual([]);
  });

  it("creates and then deletes its own Workspace from a session with no stored Project", async () => {
    const context = workspaceCallerContext({
      agentId: "main",
      sandboxed: false,
      sessionKey: "agent:main:openai-user:shakedown",
    });

    const created = await createViaTool(context, { name: "Default Session WS" });
    expect(created.workspaceId).toBeTruthy();

    expect(listProjectsForEntity("workspace", created.workspaceId!).map((project: { id: string }) => project.id)).toEqual([
      DEFAULT_PROJECT_ID,
    ]);
    expect(payload<Array<{ id: string; access: string }>>(
      await createWorkspaceListTool(context).execute(),
    )).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: created.workspaceId, access: "manage" }),
      ]),
    );
    expect(payload(
      await createWorkspaceDeleteTool(context).execute("delete", {
        workspaceId: created.workspaceId,
      }),
    )).toMatchObject({ deleted: true, id: created.workspaceId });
  });

  it("creates and then deletes its own Workspace inside the caller's named Project", async () => {
    const project = createProject({ name: "Shakedown" });
    const sessionKey = "agent:main:openai-user:named";
    setSessionProjectId(sessionKey, project.id);
    const context = workspaceCallerContext({ agentId: "main", sandboxed: false, sessionKey });

    const created = await createViaTool(context, { name: "Named Project WS" });
    expect(created.workspaceId).toBeTruthy();

    expect(listProjectsForEntity("workspace", created.workspaceId!).map((project: { id: string }) => project.id)).toEqual([
      project.id,
    ]);
    expect(payload(
      await createWorkspaceDeleteTool(context).execute("delete", {
        workspaceId: created.workspaceId,
      }),
    )).toMatchObject({ deleted: true });
  });

  // `project_id` is gone from the schema and the handler (#629). Nothing
  // refuses it -- the schemas here allow unknown properties, so a model that
  // still emits one gets no error -- but it can no longer move the Workspace.
  it("ignores an explicit project_id and binds to the caller's own Project", async () => {
    const own = createProject({ name: "Caller Project" });
    const target = createProject({ name: "Target Project" });
    const sessionKey = "agent:main:openai-user:explicit";
    setSessionProjectId(sessionKey, own.id);
    const context = workspaceCallerContext({ agentId: "main", sandboxed: false, sessionKey });

    const created = await createViaTool(context, {
      name: "Explicit Target WS",
      project_id: target.id,
    });

    expect(created.workspaceId).toBeTruthy();
    expect(listProjectsForEntity("workspace", created.workspaceId!).map((project: { id: string }) => project.id)).toEqual([
      own.id,
    ]);
  });

  it("refuses a caller with no Project context even when it names one", async () => {
    const target = createProject({ name: "Named By A Session-less Caller" });
    const context = workspaceCallerContext({ agentId: "main", sandboxed: false });

    const created = await createViaTool(context, {
      name: "Session-less Explicit WS",
      project_id: target.id,
    });

    // Naming a Project was the one way a session-less caller could create a
    // reachable Workspace. Without it the guard is the whole answer: move the
    // chat into a Project and create it from there.
    expect(created).toMatchObject({ error: "project_context_required" });
    expect(created.workspaceId).toBeUndefined();
    expect(listProjectsForEntity("workspace", target.id)).toEqual([]);
  });
});

/**
 * A refusal has to say which of the two things happened. While both cases
 * reported the same workspace_not_found_or_inaccessible, "it exists but is
 * scoped to another Project" read exactly like a broken create or delete, and
 * two separate investigations went looking for a create/delete defect that did
 * not exist (mai, 2026-08-16).
 */
describe("Workspace refusal messages", () => {
  it("names the owning Project and the caller's Project when scope excludes it", async () => {
    const theirs = createProject({ name: "Theirs" });
    const mine = createProject({ name: "Mine" });
    const workspace = await createWorkspace({ name: "Their Files", projectIds: [theirs.id] });
    const sessionKey = "agent:main:openai-user:refusal-project";
    setSessionProjectId(sessionKey, mine.id);

    await expect(
      requireWorkspaceAccess(workspace.id, { agentId: "main", sandboxed: false, sessionKey }, "use"),
    ).rejects.toThrow(
      "workspace_in_another_project: 'Their Files' belongs to project Theirs; this chat is in project Mine",
    );
  });

  it("names the owner when the Workspace is another agent's private one", async () => {
    const project = createProject({ name: "Shared" });
    const workspace = await createWorkspace({
      name: "Wanda Files",
      projectIds: [project.id],
      agentId: "wanda",
    });
    const sessionKey = "agent:main:openai-user:refusal-agent";
    setSessionProjectId(sessionKey, project.id);

    await expect(
      requireWorkspaceAccess(workspace.id, { agentId: "main", sandboxed: false, sessionKey }, "use"),
    ).rejects.toThrow(
      "workspace_owned_by_another_agent: 'Wanda Files' is agent wanda's private workspace",
    );
  });

  /**
   * #762. A non-main agent in a project with a `manage` connection to a shared
   * Memory Space was refused "'Memory systems' is linked to no project" while
   * main wrote the same Space. The access rules give both the same answer: a
   * write inside the Space's root lands, for main and for a member alike, and a
   * write that misses the root is refused for both. The refusal used to talk
   * about project links, which sent the customer to link the container -- a
   * move the platform refuses. It now names the Space route.
   */
  it("names the Memory Space route when a write lands outside every Space root", async () => {
    const project = createProject({ name: "Code Breaker" });
    const container = await createWorkspace({ name: "Memory systems", projectIds: [] });
    const memoryRoot = join(container.localPath, "operations-map");
    mkdirSync(join(memoryRoot, "memory", "inbox"), { recursive: true });
    insertSharedMemory({
      slug: "operations-map",
      workspacePath: container.localPath,
      systemRoot: memoryRoot,
    });
    setProjectMemoryAccess({ projectId: project.id, memoryId: "operations-map", linkPolicy: "manage" });
    setProjectLink({ projectId: project.id, entityType: "agent", entityId: "scout", access: "use" });

    for (const agentId of ["main", "scout"]) {
      const sessionKey = `agent:${agentId}:aa:memory-route`;
      setSessionProjectId(sessionKey, project.id);
      const context: WorkspaceCallerContext = { agentId, sessionKey };

      const missed = payload(
        await createWorkspaceWriteFileTool(context).execute("call", {
          workspaceId: container.id,
          path: "memory/inbox/2026-09-24-missed.md",
          content: "outside every Space root",
        }),
      );
      expect(missed).toMatchObject({ error: "workspace_holds_memory_spaces" });
      expect(missed.message).toMatch(/^'Memory systems' holds Memory Spaces/u);
      expect(missed.message).toMatch(/workspaceId and basePath it returns/u);
      expect(missed.message).not.toMatch(/linked to no project|belongs to project/u);

      expect(
        payload(
          await createWorkspaceWriteFileTool(context).execute("call", {
            workspaceId: container.id,
            basePath: "operations-map",
            path: `memory/inbox/2026-09-24-${agentId}.md`,
            content: "inside the Space root",
          }),
        ),
      ).toMatchObject({ message: `File written: memory/inbox/2026-09-24-${agentId}.md` });
    }
  });

  it("still reports a Workspace that does not exist as not found", async () => {
    await expect(
      requireWorkspaceAccess("11111111-2222-3333-4444-555555555555", { agentId: "main" }, "use"),
    ).rejects.toThrow("workspace_not_found_or_inaccessible");
  });

  it("names the missing workspaceId and lists only permission-safe reachable workspaces", async () => {
    const current = createProject({ name: "Missing id current" });
    const other = createProject({ name: "Missing id other" });
    const empty = createProject({ name: "Missing id empty" });
    const reachable = await createWorkspace({ name: "Alpha", projectIds: [current.id] });
    const hidden = await createWorkspace({ name: "Hidden Other", projectIds: [other.id] });
    const wanda = await createWorkspace({
      name: "Wanda Private",
      agentId: "wanda",
      projectIds: [],
    });
    const container = await createWorkspace({ name: "Memory systems", projectIds: [] });
    const memoryRoot = join(container.localPath, "ops-space");
    mkdirSync(join(memoryRoot, "memory", "inbox"), { recursive: true });
    insertSharedMemory({
      slug: "ops-space",
      workspacePath: container.localPath,
      systemRoot: memoryRoot,
    });
    setProjectLink({
      projectId: current.id,
      entityType: "workspace",
      entityId: reachable.id,
      access: "manage",
    });

    const mistypedId = "69780ccc-348e-49f4-8e66-7ed5ec5c71";
    const result = await createWorkspaceWriteFileTool({
      agentId: "worker-a",
      projectId: current.id,
    }).execute("call", {
      workspaceId: mistypedId,
      path: "memory/inbox/note.md",
      content: "hello\n",
    });
    const body = payload(result);
    expect(body.error).toBe("workspace_not_found_or_inaccessible");
    expect((result as { details?: Record<string, unknown> }).details?.refusal).toBe(true);
    expect(body.message).toContain(`No workspace '${mistypedId}' you can reach; check the id.`);
    expect(body.message).toContain(`Workspaces you can reach: Alpha (${reachable.id}).`);
    expect(body.message).not.toContain("Hidden Other");
    expect(body.message).not.toContain(hidden.id);
    expect(body.message).not.toContain("Wanda Private");
    expect(body.message).not.toContain(wanda.id);
    expect(body.message).not.toContain("Memory systems");
    expect(body.message).not.toContain(container.id);

    const noReachableResult = await createWorkspaceWriteFileTool({
      agentId: "worker-a",
      projectId: empty.id,
    }).execute("call", {
      workspaceId: mistypedId,
      path: "note.md",
      content: "hello\n",
    });
    const noReachableBody = payload(noReachableResult);
    expect(noReachableBody.error).toBe("workspace_not_found_or_inaccessible");
    expect((noReachableResult as { details?: Record<string, unknown> }).details?.refusal).toBe(true);
    expect(noReachableBody.message).toBe(`No workspace '${mistypedId}' you can reach; check the id.`);
  });

  /**
   * `requireWorkspacePathAccess` reuses that same code for a different thing:
   * a path inside no Workspace at all. Read bare, the two are indistinguishable
   * -- one is a bad id, the other a path in the wrong place, and only one of
   * them is fixed by naming a different Workspace. The code is unchanged for
   * the callers that branch on it; the sentence says which happened.
   */
  it("distinguishes a path inside no Workspace from a Workspace that is not found", async () => {
    const outside = join(directory, "not-a-workspace", "FLOW.md");
    await expect(
      requireWorkspacePathAccess(outside, { agentId: "main" }, "use"),
    ).rejects.toThrow(
      `workspace_not_found_or_inaccessible: '${outside}' is not inside any Workspace`,
    );
  });

  /**
   * The control the pin above needs: the same call on the same harness resolves
   * for a path that IS inside a Workspace, so the refusal is a decision about
   * the path and not a path-access entry point that refuses everything.
   */
  it("control: the same call resolves for a path inside a Workspace", async () => {
    const workspace = await createWorkspace({
      name: "Inside Files",
      projectIds: [DEFAULT_PROJECT_ID],
    });
    setProjectLink({
      projectId: DEFAULT_PROJECT_ID,
      entityType: "workspace",
      entityId: workspace.id,
      access: "manage",
    });
    await expect(
      requireWorkspacePathAccess(
        join(workspace.localPath, "flows", "a", "FLOW.md"),
        { agentId: "main", sessionKey: "agent:main:main" },
        "use",
      ),
    ).resolves.toMatchObject({ workspace: { id: workspace.id } });
  });
});

/**
 * `splitWorkspaceRefusal` is the inverse of `describeInaccessibleWorkspace`,
 * and it lives beside it so the `<code>: <sentence>` form has one owner rather
 * than a regex copied into every tool that reports a refusal.
 */
describe("splitting a workspace refusal into its code and its sentence", () => {
  /**
   * The round trip, and the reason the two functions are pinned together: every
   * sentence this module composes must split back into exactly the code and the
   * words it was built from, or a tool reports a code the module never emitted.
   */
  it.each([
    [
      "workspace_owned_by_another_agent",
      "'Wanda Files' is agent wanda's private workspace",
    ],
    [
      "workspace_in_another_project",
      "'Their Files' belongs to project Theirs; this chat is in project Mine",
    ],
    ["protected_system_agent", "Engram's agent workspace is fixed"],
    [
      "workspace_holds_memory_spaces",
      "'Memory systems' holds Memory Spaces, so it is reached through one Space at a time, never as a whole or by linking it to a project. Call save_memory with the Space's target_slug and write with exactly the workspaceId and basePath it returns",
    ],
    [
      "workspace_not_found_or_inaccessible",
      "'/tmp/x/FLOW.md' is not inside any Workspace",
    ],
  ])("round-trips the %s sentence", (code, sentence) => {
    expect(splitWorkspaceRefusal(new Error(`${code}: ${sentence}`))).toEqual({
      code,
      message: sentence,
    });
  });

  /**
   * A bare code keeps it as both. There are three left in this module
   * (`requireWorkspaceAccess`, `requireWorkspaceBasePathAccess` and
   * `requireWorkspaceFileAccess` each throw one), and this is what a tool
   * reports until they carry sentences too -- truthful, and no worse than
   * before.
   */
  it("keeps a bare code as its own message rather than inventing prose", () => {
    expect(splitWorkspaceRefusal(new Error("workspace_not_found_or_inaccessible"))).toEqual({
      code: "workspace_not_found_or_inaccessible",
      message: "workspace_not_found_or_inaccessible",
    });
  });

  it("reports a failure that is prose under the generic code", () => {
    expect(
      splitWorkspaceRefusal(new Error("EACCES: permission denied, scandir '/data'")),
    ).toEqual({
      code: "workspace_access_failed",
      message: "EACCES: permission denied, scandir '/data'",
    });
  });

  /**
   * A colon does not make a code. Only a lowercase snake_case token at the very
   * start is one, so prose that happens to contain one is left whole.
   */
  it.each([
    ["a sentence with a colon in it", "Cannot read this Workspace: it is offline"],
    ["a capitalised token", "EACCES: denied"],
    ["a code with a space in it", "not found: nothing here"],
  ])("does not mistake %s for a code", (_label, message) => {
    expect(splitWorkspaceRefusal(new Error(message)).message).toBe(message);
  });

  it("survives something thrown that is not an Error", () => {
    expect(splitWorkspaceRefusal("workspace_not_found_or_inaccessible: it is gone")).toEqual({
      code: "workspace_not_found_or_inaccessible",
      message: "it is gone",
    });
  });
});

/**
 * The path-scoped entry point, which the file tools call for every read and
 * write. `requireWorkspaceAccess` above answers "may this caller touch this
 * Workspace"; this one answers "may it touch this PATH inside it", and the two
 * refusals below are the ones a traversal attempt meets first -- before the
 * file layer's physical containment check ever runs.
 */
describe("Workspace path-scoped access", () => {
  it("refuses a basePath that escapes, is absolute, or is not a path at all", async () => {
    const workspace = await createWorkspace({
      name: "Base path guard",
      projectIds: [DEFAULT_PROJECT_ID],
    });
    setProjectLink({
      projectId: DEFAULT_PROJECT_ID,
      entityType: "workspace",
      entityId: workspace.id,
      access: "manage",
    });
    const context: WorkspaceCallerContext = { agentId: "main", sessionKey: "agent:main:main" };

    // `/etc` is deliberately NOT here: a leading slash is stripped, so it
    // addresses the workspace's own `etc`. It is a control below.
    for (const basePath of ["..", "../escape", "jobs/../..", ".", "C:/windows", "a\0b"]) {
      await expect(
        requireWorkspaceFileAccess(workspace.id, basePath, "notes.txt", context, "use"),
        JSON.stringify(basePath),
      ).rejects.toThrow("invalid_workspace_base_path");
    }

    // The controls: a normal basePath is accepted, and so are the spellings
    // that normalise to one. A LEADING SLASH is stripped rather than read as
    // absolute -- `/etc` addresses the workspace's own `etc`, never the
    // host's -- and backslashes become separators.
    for (const basePath of ["jobs", "jobs/2026", "/jobs", "/etc", "jobs\\2026", " jobs "]) {
      await expect(
        requireWorkspaceFileAccess(workspace.id, basePath, "notes.txt", context, "use"),
        JSON.stringify(basePath),
      ).resolves.toMatchObject({ workspace: { id: workspace.id } });
    }
  });

  it("refuses a relative path that climbs out of its basePath", async () => {
    const workspace = await createWorkspace({
      name: "Relative path guard",
      projectIds: [DEFAULT_PROJECT_ID],
    });
    setProjectLink({
      projectId: DEFAULT_PROJECT_ID,
      entityType: "workspace",
      entityId: workspace.id,
      access: "manage",
    });
    const context: WorkspaceCallerContext = { agentId: "main", sessionKey: "agent:main:main" };

    // Out of the basePath and out of the Workspace root: both are the same
    // refusal, because the root a path is measured against IS the basePath
    // when one is given.
    for (const relative of ["../outside.txt", "../../outside.txt", "a/../../outside.txt"]) {
      await expect(
        requireWorkspaceFileAccess(workspace.id, "jobs", relative, context, "use"),
        relative,
      ).rejects.toThrow("invalid_workspace_path");
    }
    await expect(
      requireWorkspaceFileAccess(workspace.id, undefined, "../outside.txt", context, "use"),
    ).rejects.toThrow("invalid_workspace_path");

    // The control: a `..` that stays inside is not an escape.
    await expect(
      requireWorkspaceFileAccess(workspace.id, "jobs", "a/../notes.txt", context, "use"),
    ).resolves.toMatchObject({ basePath: "jobs" });
  });

  it("reports a missing Workspace as not found rather than as a path error", async () => {
    const context: WorkspaceCallerContext = { agentId: "main", sessionKey: "agent:main:main" };

    await expect(
      requireWorkspaceFileAccess("no-such-workspace", undefined, "notes.txt", context, "use"),
    ).rejects.toThrow("workspace_not_found_or_inaccessible");
  });
});
