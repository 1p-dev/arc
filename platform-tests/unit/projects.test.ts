import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closePlayerOneDb,
  getPlayerOneDb,
  setPlayerOneDbPathForTests,
} from "../../runtime/src/player-one-db/database.js";

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  assertProjectEntityType,
  bulkMembership,
  createProject,
  deleteLinksForEntity,
  deleteProject,
  getGlobalLink,
  getProject,
  linkEntity,
  listLinksForProject,
  listProjects,
  listProjectsForEntity,
  projectMembershipSet,
  resolveProjectIdByIdOrName,
  setEntityProjects,
  setGlobalLink,
  unlinkEntity,
  updateProject,
} from "player-one/plugin-sdk/projects";
import { ensureProjectEntityLinked, reconcileOrphanProjectLinks, reconcileProjectEntityLinks, registerOrchestrationEntityPresenceChecks } from "../../runtime/src/projects/entity-links.js";
import { reconcileAgentProjectLinks } from "../../runtime/src/projects/entity-links.js";
import { DEFAULT_PROJECT_ID, clearProjectEntityPresenceChecks } from "player-one/plugin-sdk/projects";
import {
  sessionIndexBulkUpsert,
  sessionIndexCount,
  sessionIndexGetProjectId,
  sessionIndexList,
  sessionIndexProjectMembershipSet,
  sessionIndexSetProjectId,
  sessionIndexSetProjectIds,
} from "../../runtime/src/chat-catalog/session-index.js";
import { clearJobs, deleteJob, listJobsPaged } from "../../runtime/src/jobs/store/jobs.js";
import { listJobsView } from "../../runtime/src/jobs/store/job-views.js";
import { filterSearchHitsForProject } from "../../runtime/src/search/project-membership.js";
import { resolveCreationProjectIds } from "player-one/plugin-sdk/projects";
import { createProjectListTool } from "../../runtime/src/agents/tools/project-list.js";
import { ensureNamedWorkspaceForLocalPath } from "../../runtime/src/workspaces/manager.js";

let directory: string;
let databasePath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-projects-"));
  databasePath = join(directory, "test.db");
  setDbPathForTests(databasePath);
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  // Presence checks are process-wide and capture getDb(), so a registration
  // would otherwise outlive this test's database.
  clearProjectEntityPresenceChecks();
  try { rmSync(directory, { recursive: true, force: true }); } catch {}
});

function insertJob(id: string, status = "active"): void {
  const timestamp = "2026-07-10T10:00:00.000Z";
  getDb().prepare(
    `INSERT INTO jobs
       (id, title, description, status, createdAt, updatedAt, workspaces, team, runs)
     VALUES (?, ?, '', ?, ?, ?, '[]', '{}', '[]')`,
  ).run(id, id, status, timestamp, timestamp);
}

describe("project schema and data layer", () => {
  it("seeds Default Project in 1p.db and idempotently reconciles plugin entities", () => {
    const db = getDb();
    expect(listProjects().map((project) => project.id)).toEqual([DEFAULT_PROJECT_ID]);

    const timestamp = "2026-07-10T10:00:00.000Z";
    db.prepare(
      `INSERT INTO workspaces (id, slug, name, createdAt, updatedAt)
       VALUES ('workspace-1', 'workspace-1', 'Workspace', ?, ?)`,
    ).run(timestamp, timestamp);
    db.prepare(
      `INSERT INTO memory_systems
       (slug, workspace_path, system_root, created_at, updated_at)
       VALUES ('memory-1', '/tmp/workspace', '/tmp/memory', ?, ?)`,
    ).run(timestamp, timestamp);
    insertJob("job-1");
    expect(reconcileOrphanProjectLinks()).toBe(4);
    expect(bulkMembership("workspace")).toEqual({ "workspace-1": [DEFAULT_PROJECT_ID] });
    // A Memory Space is linked by its registry id, its memory_id.
    const memoryOne = (db.prepare("SELECT memory_id FROM memory_systems WHERE slug = 'memory-1'").get() as {
      memory_id: string;
    }).memory_id;
    expect(bulkMembership("memory")).toEqual({ [memoryOne]: [DEFAULT_PROJECT_ID] });
    expect(bulkMembership("job")).toEqual({ "job-1": [DEFAULT_PROJECT_ID] });
    expect(bulkMembership("contact_list")).toEqual({ list_main: [DEFAULT_PROJECT_ID] });
    expect(reconcileOrphanProjectLinks()).toBe(0);
  });

  it("validates CRUD and protects Default Project", () => {
    expect(() => createProject({ name: "   " })).toThrow("project_name_required");
    const created = createProject({ name: "  Launch  ", description: "  First release  " });
    expect(created.name).toBe("Launch");
    expect(created.description).toBe("First release");
    expect(getProject(created.id)?.counts).toEqual({
      agent: 3, workspace: 0, memory: 0, job: 0,
      flow: 0, scheduled_task: 0, contact_list: 0, team: 0,
    });

    expect(updateProject(created.id, { name: " Release ", description: " " })).toMatchObject({
      name: "Release",
      description: null,
    });
    expect(() => updateProject("missing", { name: "Nope" })).toThrow("project_not_found");
    expect(() => updateProject(DEFAULT_PROJECT_ID, { name: "Renamed" })).toThrow(
      "cannot_rename_default_project",
    );
    expect(() => deleteProject("missing")).toThrow("project_not_found");
    expect(() => deleteProject(DEFAULT_PROJECT_ID)).toThrow("cannot_delete_default_project");

    deleteProject(created.id);
    expect(getProject(created.id)).toBeNull();
  });

  it("keeps Default Project first, sorts names case-insensitively, and reports all entity counts", () => {
    const zebra = createProject({ name: "zebra" });
    const alpha = createProject({ name: "Alpha" });
    linkEntity("agent", "agent-a", alpha.id);
    linkEntity("workspace", "workspace-a", alpha.id);
    linkEntity("memory", "memory-a", alpha.id);
    linkEntity("job", "job-a", alpha.id);
    linkEntity("flow", "workspace-a::flow-a", alpha.id);
    linkEntity("scheduled_task", "schedule-a", alpha.id);
    linkEntity("contact_list", "list-a", alpha.id);
    linkEntity("team", "team-a", alpha.id);
    linkEntity("job", "job-z", zebra.id);

    expect(listProjects().map((project) => project.id)).toEqual([
      DEFAULT_PROJECT_ID,
      alpha.id,
      zebra.id,
    ]);
    expect(getProject(alpha.id)?.counts).toEqual({
      agent: 4, workspace: 1, memory: 1, job: 1,
      flow: 1, scheduled_task: 1, contact_list: 1, team: 1,
    });
    expect(getProject(zebra.id)?.counts.job).toBe(1);
  });

  it("resolves ids and exact case-insensitive names and rejects duplicate names", () => {
    const one = createProject({ name: "Launch" });
    expect(resolveProjectIdByIdOrName(one.id)).toBe(one.id);
    expect(resolveProjectIdByIdOrName("launch")).toBe(one.id);
    expect(() => resolveProjectIdByIdOrName("missing")).toThrow("project_not_found");
    expect(() => createProject({ name: "LAUNCH" })).toThrow("project_name_exists");
    const two = createProject({ name: "Other" });
    expect(() => updateProject(two.id, { name: " launch " })).toThrow(
      "project_name_exists",
    );
    expect(() => resolveProjectIdByIdOrName("  ")).toThrow("project_id_required");
  });

  it("validates membership input before replacement and normalises duplicate ids", () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    setEntityProjects("workspace", "workspace-1", [one.id, one.id, ` ${two.id} `]);
    expect(bulkMembership("workspace")["workspace-1"]?.sort()).toEqual([one.id, two.id].sort());

    expect(() => setEntityProjects("workspace", "workspace-1", [one.id, "missing"])).toThrow(
      "project_not_found",
    );
    expect(bulkMembership("workspace")["workspace-1"]?.sort()).toEqual([one.id, two.id].sort());
    setEntityProjects("workspace", "workspace-1", []);
    expect(bulkMembership("workspace")["workspace-1"]).toEqual([DEFAULT_PROJECT_ID]);

    expect(() => linkEntity("agent", " ", one.id)).toThrow("project_entity_id_required");
    expect(() => linkEntity("agent", "agent-1", [])).toThrow("project_id_required");
    expect(() => assertProjectEntityType(undefined)).toThrow("invalid_project_entity_type");
  });

  it("supports idempotent ensure, link listing, membership sets, and link deletion", () => {
    const project = createProject({ name: "Membership" });
    ensureProjectEntityLinked("agent", "agent-1", [project.id, project.id]);
    ensureProjectEntityLinked("agent", "agent-1");
    ensureProjectEntityLinked("agent", "agent-2");
    linkEntity("workspace", "workspace-1", project.id);

    expect(listLinksForProject(project.id).map(({ entityType, entityId }) => [entityType, entityId])).toEqual([
      ["agent", "general"],
      ["agent", "main"],
      ["agent", "passthrough"],
      ["agent", "agent-1"],
      ["workspace", "workspace-1"],
    ]);
    expect(listLinksForProject(project.id, "agent").map((link) => link.entityId)).toEqual([
      "general",
      "main",
      "passthrough",
      "agent-1",
    ]);
    expect(projectMembershipSet(project.id, "agent")).toEqual(
      new Set(["general", "main", "passthrough", "agent-1"]),
    );
    expect(deleteLinksForEntity("agent", "agent-1")).toBe(1);
    expect(deleteLinksForEntity("agent", "agent-1")).toBe(0);
    expect(() => listLinksForProject("missing")).toThrow("project_not_found");
  });

  it("reconciles orphan workspaces, memories, jobs, and agents exactly once", () => {
    const db = getDb();
    const timestamp = "2026-07-10T10:00:00.000Z";
    db.prepare(
      `INSERT INTO workspaces (id, slug, name, createdAt, updatedAt)
       VALUES ('workspace-orphan', 'workspace-orphan', 'Workspace', ?, ?)`,
    ).run(timestamp, timestamp);
    db.prepare(
      `INSERT INTO memory_systems (slug, workspace_path, system_root, created_at, updated_at)
       VALUES ('memory-orphan', '/tmp/workspace', '/tmp/memory', ?, ?)`,
    ).run(timestamp, timestamp);
    insertJob("job-orphan");

    expect(reconcileOrphanProjectLinks()).toBe(4);
    expect(reconcileOrphanProjectLinks()).toBe(0);
    expect(reconcileAgentProjectLinks([" agent-1 ", "agent-1", "", "agent-2"])).toBe(2);
    expect(reconcileAgentProjectLinks(["agent-1", "agent-2"])).toBe(0);
    expect(reconcileAgentProjectLinks([])).toBe(0);
    expect(bulkMembership("agent")).toEqual({
      "agent-1": [DEFAULT_PROJECT_ID],
      "agent-2": [DEFAULT_PROJECT_ID],
      // engram and passthrough are both reserved System agents. engram is
      // derived into Default Project only, passthrough into every Project.
      engram: [DEFAULT_PROJECT_ID],
      general: [DEFAULT_PROJECT_ID],
      main: [DEFAULT_PROJECT_ID],
      passthrough: [DEFAULT_PROJECT_ID],
    });
  });

  // old tracker #240: membership accepted references to jobs that were never
  // created, and removing the last one re-homed the row into Default Project
  // where it kept inflating the job count with no way to clear it.
  it("refuses membership for a job that does not exist and clears legacy orphan rows", () => {
    const project = createProject({ name: "Delivery" });
    insertJob("job-real");

    // Before the plugin claims the type, the store has no way to tell.
    linkEntity("job", "job-ghost", project.id);
    expect(getProject(project.id)?.counts.job).toBe(1);

    registerOrchestrationEntityPresenceChecks();

    expect(() => linkEntity("job", "job-ghost", project.id)).toThrow(
      "project_entity_not_found:job:job-ghost",
    );
    expect(() => setEntityProjects("job", "job-ghost", [project.id])).toThrow(
      "project_entity_not_found:job:job-ghost",
    );
    expect(() => ensureProjectEntityLinked("job", "job-ghost", [project.id])).toThrow(
      "project_entity_not_found:job:job-ghost",
    );
    expect(() => linkEntity("contact_list", "list-ghost", project.id)).toThrow(
      "project_entity_not_found:contact_list:list-ghost",
    );

    // The legacy row removes cleanly instead of landing in Default Project.
    unlinkEntity("job", "job-ghost", project.id);
    expect(bulkMembership("job")["job-ghost"]).toBeUndefined();
    expect(getProject(project.id)?.counts.job).toBe(0);
    expect(getProject(DEFAULT_PROJECT_ID)?.counts.job).toBe(0);

    // Real jobs are unaffected throughout.
    linkEntity("job", "job-real", project.id);
    expect(bulkMembership("job")).toEqual({ "job-real": [project.id] });
  });

  it("sweeps orphaned job memberships at boot while preserving valid ones", () => {
    const project = createProject({ name: "Delivery" });
    insertJob("job-real");
    linkEntity("job", "job-real", project.id);
    linkEntity("job", "job-deleted", project.id);
    linkEntity("job", "job-never-existed", project.id);
    linkEntity("contact_list", "list_main", project.id);
    expect(getProject(project.id)?.counts.job).toBe(3);

    // Deliberately not registering first: the sweep claims the types it needs,
    // so losing the boot call cannot quietly turn it into a no-op.
    expect(reconcileOrphanProjectLinks()).toBeGreaterThan(0);
    expect(reconcileOrphanProjectLinks()).toBe(0);

    expect(bulkMembership("job")).toEqual({ "job-real": [project.id] });
    expect(getProject(project.id)?.counts.job).toBe(1);
    expect(getProject(DEFAULT_PROJECT_ID)?.counts.job).toBe(0);
    // `list_main` is a real seeded contact list, so its membership survives.
    expect(bulkMembership("contact_list")).toEqual({ list_main: [project.id] });
  });

  // old tracker #401: the same gap, for the type whose id names its Workspace.
  it("refuses a flow whose Workspace is gone and keeps one whose Workspace survives", () => {
    const timestamp = "2026-07-10T10:00:00.000Z";
    getDb()
      .prepare(
        `INSERT INTO workspaces (id, slug, name, createdAt, updatedAt)
         VALUES ('workspace-live', 'workspace-live', 'Live', ?, ?)`,
      )
      .run(timestamp, timestamp);
    const project = createProject({ name: "Automations" });
    linkEntity("flow", "workspace-deleted::orphaned", project.id);

    registerOrchestrationEntityPresenceChecks();

    expect(() => linkEntity("flow", "workspace-deleted::another", project.id)).toThrow(
      "project_entity_not_found:flow:workspace-deleted::another",
    );
    // An id that is not a flow id at all names nothing either.
    expect(() => linkEntity("flow", "not-a-flow-id", project.id)).toThrow(
      "project_entity_not_found:flow:not-a-flow-id",
    );

    // A flow in a live Workspace is accepted without reading its file, so a
    // FLOW.md that is mid-edit cannot cost it a membership.
    linkEntity("flow", "workspace-live::daily-digest", project.id);

    expect(reconcileOrphanProjectLinks()).toBeGreaterThan(0);
    expect(bulkMembership("flow")).toEqual({
      "workspace-live::daily-digest": [project.id],
    });
  });

  it("keeps generic Project links only for shared Memory Spaces and standalone Workspaces", () => {
    const db = getDb();
    const project = createProject({ name: "Resource ownership" });
    const timestamp = "2026-07-17T10:00:00.000Z";
    db.prepare(
      `INSERT INTO workspaces (id, slug, name, localPath, kind, agentId, createdAt, updatedAt)
       VALUES
         ('standalone-workspace', 'standalone-workspace', 'Standalone', '/tmp/standalone', 'workspace', NULL, ?, ?),
         ('agent-workspace', 'agent-workspace', 'Agent', '/tmp/agent', 'agent', 'agent-1', ?, ?),
         ('memory-workspace', 'memory-workspace', 'Memory', '/tmp/memory-container', 'workspace', NULL, ?, ?)`,
    ).run(timestamp, timestamp, timestamp, timestamp, timestamp, timestamp);
    db.prepare(
      `INSERT INTO memory_systems
         (slug, workspace_path, system_root, space_kind, owner_agent_id, created_at, updated_at)
       VALUES
         ('shared-memory', '/tmp/memory-container', '/tmp/memory-container/memory/shared', 'shared', NULL, ?, ?),
         ('agent-memory', '/tmp/agent', '/tmp/agent/engram', 'agent', 'agent-1', ?, ?)`,
    ).run(timestamp, timestamp, timestamp, timestamp);

    linkEntity("workspace", "agent-workspace", project.id);
    linkEntity("workspace", "memory-workspace", project.id);
    linkEntity("memory", "agent-memory", project.id);
    linkEntity("memory", "shared-memory", project.id);
    setGlobalLink({ entityType: "workspace", entityId: "agent-workspace", access: "use" });
    setGlobalLink({ entityType: "workspace", entityId: "memory-workspace", access: "use" });
    setGlobalLink({ entityType: "memory", entityId: "agent-memory", access: "use" });

    expect(reconcileOrphanProjectLinks()).toBeGreaterThan(0);
    expect(bulkMembership("workspace")).toEqual({
      "standalone-workspace": [DEFAULT_PROJECT_ID],
    });
    // Links an older build wrote by slug are rewritten to the space's registry id, its memory_id.
    const sharedMemory = (db.prepare("SELECT memory_id FROM memory_systems WHERE slug = 'shared-memory'").get() as {
      memory_id: string;
    }).memory_id;
    expect(bulkMembership("memory")).toEqual({
      [sharedMemory]: [project.id],
    });
    expect(getGlobalLink("workspace", "agent-workspace")).toBeNull();
    expect(getGlobalLink("workspace", "memory-workspace")).toBeNull();
    expect(getGlobalLink("memory", "agent-memory")).toBeNull();

    ensureProjectEntityLinked("workspace", "agent-workspace", [project.id]);
    ensureProjectEntityLinked("memory", "agent-memory", [project.id]);
    expect(bulkMembership("workspace")["agent-workspace"]).toBeUndefined();
    expect(bulkMembership("memory")["agent-memory"]).toBeUndefined();

    linkEntity("workspace", "agent-workspace", project.id);
    linkEntity("memory", "agent-memory", project.id);
    expect(reconcileProjectEntityLinks("workspace", ["agent-workspace"])).toBe(1);
    expect(reconcileProjectEntityLinks("memory", ["agent-memory"])).toBe(1);
    expect(bulkMembership("workspace")["agent-workspace"]).toBeUndefined();
    expect(bulkMembership("memory")["agent-memory"]).toBeUndefined();
    expect(reconcileOrphanProjectLinks()).toBe(0);
  });

  it("registers owner-managed Workspace rows without a transient generic Project link", async () => {
    const project = createProject({ name: "Workspace registration" });
    const adoptedPath = join(directory, "adopted-agent-workspace");
    const standalone = await ensureNamedWorkspaceForLocalPath({
      localPath: adoptedPath,
      name: "Initially standalone",
      projectIds: [project.id],
    });
    expect(bulkMembership("workspace")[standalone.id]).toEqual([project.id]);

    const adopted = await ensureNamedWorkspaceForLocalPath({
      localPath: adoptedPath,
      name: "Owned by agent",
      agentId: "agent-1",
      projectLinkMode: "owner-managed",
    });
    expect(adopted).toMatchObject({ id: standalone.id, agentId: "agent-1", kind: "agent" });
    expect(bulkMembership("workspace")[standalone.id]).toBeUndefined();

    const memoryContainer = await ensureNamedWorkspaceForLocalPath({
      localPath: join(directory, "memory-container"),
      name: "Memory container",
      projectLinkMode: "owner-managed",
    });
    expect(memoryContainer.kind ?? "workspace").toBe("workspace");
    expect(bulkMembership("workspace")[memoryContainer.id]).toBeUndefined();
  });

  it("links, replaces membership, and auto-relinks Default Project on the last unlink", () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    expect(() => linkEntity("invalid" as never, "agent-1", one.id)).toThrow(
      "invalid_project_entity_type",
    );
    expect(() => linkEntity("agent", "agent-1", "missing")).toThrow("project_not_found");

    linkEntity("agent", "agent-1", [one.id, two.id]);
    expect(bulkMembership("agent")["agent-1"]?.sort()).toEqual([one.id, two.id].sort());
    unlinkEntity("agent", "agent-1", one.id);
    expect(bulkMembership("agent")["agent-1"]).toEqual([two.id]);
    unlinkEntity("agent", "agent-1", two.id);
    expect(bulkMembership("agent")["agent-1"]).toEqual([DEFAULT_PROJECT_ID]);

    setEntityProjects("agent", "agent-1", [one.id]);
    sessionIndexSetProjectId("agent:main:aa:deleted-project", one.id);
    expect(listProjectsForEntity("agent", "agent-1").map((project) => project.id)).toEqual([one.id]);
    deleteProject(one.id);
    expect(bulkMembership("agent")["agent-1"]).toEqual([DEFAULT_PROJECT_ID]);
    expect(sessionIndexGetProjectId("agent:main:aa:deleted-project")).toBe(DEFAULT_PROJECT_ID);
  });

  it("deleting one project preserves other memberships and only defaults true orphans", () => {
    const one = createProject({ name: "Delete Me" });
    const two = createProject({ name: "Keep Me" });
    linkEntity("agent", "multi", [one.id, two.id]);
    linkEntity("agent", "orphan", one.id);
    sessionIndexSetProjectId("agent:main:aa:deleted", one.id);

    deleteProject(one.id);

    expect(bulkMembership("agent")["multi"]).toEqual([two.id]);
    expect(bulkMembership("agent")["orphan"]).toEqual([DEFAULT_PROJECT_ID]);
    expect(sessionIndexGetProjectId("agent:main:aa:deleted")).toBe(DEFAULT_PROJECT_ID);
  });
});

describe("project-scoped sessions", () => {
  it("partitions list/count, rejects unknown projects, and preserves stamps on reindex", () => {
    const project = createProject({ name: "Sessions" });
    sessionIndexSetProjectId("agent:main:aa:one", project.id);
    sessionIndexSetProjectId("agent:main:aa:two", DEFAULT_PROJECT_ID);
    expect(() => sessionIndexSetProjectId("agent:main:aa:bad", "missing")).toThrow(
      "project_not_found",
    );

    expect(sessionIndexList({ projectId: project.id }).map((row) => row.sessionKey)).toEqual([
      "agent:main:aa:one",
    ]);
    expect(sessionIndexCount({ projectId: project.id })).toBe(1);

    sessionIndexBulkUpsert([{
      sessionKey: "agent:main:aa:one",
      sessionId: "session-one",
      updatedAt: "2026-07-10T11:00:00.000Z",
      messageCount: 3,
    }]);
    expect(sessionIndexGetProjectId("agent:main:aa:one")).toBe(project.id);
    expect(sessionIndexGetProjectId("agent:main:aa:missing")).toBe(DEFAULT_PROJECT_ID);
  });

  it("combines project, agent, pinned, deleted, and search filters without count drift", () => {
    const project = createProject({ name: "Combined" });
    // session_index is owned by 1p.db: the plugin database carries a table of
    // the same name that nothing reads, so seeding through getDb() here writes
    // rows the session-index readers never see.
    const db = getPlayerOneDb();
    const now = "2026-07-10T10:00:00.000Z";
    for (const [key, agentId, pinned, deletedAt, title] of [
      ["agent:main:aa:keep", "main", 1, null, "Project needle"],
      ["agent:main:aa:unpinned", "main", 0, null, "Project needle"],
      ["agent:other:aa:other", "other", 1, null, "Project needle"],
      ["agent:main:aa:deleted", "main", 1, now, "Project needle"],
    ] as const) {
      db.prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, projectId, title, isPinned, createdAt, updatedAt, deletedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(key, key, agentId, project.id, title, pinned, now, now, deletedAt);
    }
    // session_projects is the authority for chat membership: an insert trigger
    // rewrites session_index.projectId from it, so seeding the column directly
    // lands every row back in Default Project.
    sessionIndexSetProjectIds(
      [
        "agent:main:aa:keep",
        "agent:main:aa:unpinned",
        "agent:other:aa:other",
        "agent:main:aa:deleted",
      ],
      project.id,
    );

    const filters = { projectId: project.id, agentId: "main", isPinned: true };
    expect(sessionIndexList(filters).map((row) => row.sessionKey)).toEqual(["agent:main:aa:keep"]);
    expect(sessionIndexCount(filters)).toBe(1);
    expect(sessionIndexCount({ ...filters, includeDeleted: true })).toBe(2);
    expect(sessionIndexProjectMembershipSet(project.id)).toEqual(new Set([
      "agent:main:aa:keep",
      "agent:main:aa:unpinned",
      "agent:other:aa:other",
    ]));
  });
});

describe("project-aware creation", () => {
  it("uses explicit id/name first, dedupes projectIds, inherits chat scope, and falls back safely", () => {
    const one = createProject({ name: "Creation One" });
    const two = createProject({ name: "Creation Two" });
    sessionIndexSetProjectId("agent:main:aa:creation", one.id);

    expect(resolveCreationProjectIds({ projectId: "creation two", sessionKey: "agent:main:aa:creation" })).toEqual([two.id]);
    expect(resolveCreationProjectIds({ projectIds: [one.id, "Creation One", two.id] })).toEqual([one.id, two.id]);
    expect(resolveCreationProjectIds({ sessionKey: "agent:main:aa:creation" })).toEqual([one.id]);
    expect(resolveCreationProjectIds({ sessionKey: "agent:main:aa:missing" })).toEqual([DEFAULT_PROJECT_ID]);
    expect(() => resolveCreationProjectIds({ projectId: "missing" })).toThrow("project_not_found");

    deleteProject(one.id);
    expect(resolveCreationProjectIds({ sessionKey: "agent:main:aa:creation" })).toEqual([DEFAULT_PROJECT_ID]);
  });

  it("returns project counts through the agent-facing project_list tool", async () => {
    const project = createProject({ name: "Tool Project" });
    linkEntity("workspace", "workspace-tool", project.id);
    const result = await createProjectListTool().execute("c", {});
    const body = JSON.parse(result.content[0]!.text) as { projects: Array<{ id: string; counts: { workspace: number } }> };
    expect(body.projects[0]?.id).toBe(DEFAULT_PROJECT_ID);
    expect(body.projects.find((item) => item.id === project.id)?.counts.workspace).toBe(1);
  });
});

describe("project-scoped jobs", () => {
  it("scopes paged results, derived view counts, deletion, and clear cleanup", async () => {
    const one = createProject({ name: "Jobs One" });
    const two = createProject({ name: "Jobs Two" });
    insertJob("job-one");
    insertJob("job-two");
    insertJob("job-three", "completed");
    linkEntity("job", "job-one", one.id);
    linkEntity("job", "job-two", two.id);
    linkEntity("job", "job-three", one.id);

    const paged = await listJobsPaged({ projectId: one.id, limit: 20 });
    expect(paged.jobs.map((job) => job.id).sort()).toEqual(["job-one", "job-three"]);
    expect(paged.total).toBe(2);

    const view = await listJobsView({ projectId: one.id, view: "all", limit: 20 });
    expect(view.jobs.map((job) => job.id).sort()).toEqual(["job-one", "job-three"]);
    expect(view.counts.all).toBe(2);
    expect(view.counts.completed).toBe(1);

    await deleteJob("job-one");
    expect(bulkMembership("job")["job-one"]).toBeUndefined();
    await clearJobs();
    expect(bulkMembership("job")).toEqual({});
  });
});

describe("project-scoped search", () => {
  it("keeps only matching entity documents while retaining global skills", () => {
    const hits = [
      { type: "job", job_id: "job-1" },
      { type: "task", job_id: "job-2" },
      { type: "workspace_file", workspace_id: "workspace-1" },
      { type: "agent", source_id: "agent-1" },
      { type: "session_message", session_key: "session-1" },
      { type: "skill", source_id: "skill-1" },
      { type: "unknown", source_id: "leak" },
    ];
    expect(filterSearchHitsForProject(hits, {
      agents: new Set(["agent-1"]),
      workspaces: new Set(["workspace-1"]),
      jobs: new Set(["job-1"]),
      sessions: new Set(["session-1"]),
    })).toEqual([hits[0], hits[2], hits[3], hits[4], hits[5]]);
  });

  it("covers every supported document type, agent id precedence, empty ids, and unknown types", () => {
    const hits = [
      { type: "job", job_id: "job-1" },
      { type: "task", job_id: "job-1" },
      { type: "workspace_file", workspace_id: "workspace-1" },
      { type: "agent", agent_id: "agent-1", source_id: "wrong-source" },
      { type: "agent", source_id: "agent-2" },
      { type: "session", session_key: "session-1" },
      { type: "session_message", session_key: "session-1" },
      { type: "skill", source_id: "global" },
      { type: "job", job_id: "" },
      { type: "agent", agent_id: "wrong", source_id: "agent-1" },
      { type: "mystery", source_id: "agent-1" },
    ];
    expect(filterSearchHitsForProject(hits, {
      agents: new Set(["agent-1", "agent-2"]),
      workspaces: new Set(["workspace-1"]),
      jobs: new Set(["job-1"]),
      sessions: new Set(["session-1"]),
    })).toEqual(hits.slice(0, 8));
  });
});
