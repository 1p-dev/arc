import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot, type PlayerOneConfig } from "../config/config.js";
import {
  createManualFoldSource,
  deleteFoldSource,
  listProjectFoldSources,
  replaceProjectFoldSources,
  upsertFoldSource,
} from "../context-sources/store.js";
import {
  closePlayerOneDb,
  getPlayerOneDb,
  resolvePlayerOneDbPath,
  setPlayerOneDbPathForTests,
} from "../player-one-db/database.js";
import { registerAgentProjectEntityPresenceCheck } from "./agent-presence.js";
import { clearProjectEntityPresenceChecks, registerProjectEntityPresenceCheck } from "./entity-presence.js";
import { onProjectsChanged } from "./events.js";
import { registerScheduledTaskProjectEntityPresenceCheck } from "./scheduled-task-presence.js";
import {
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  PROJECT_ENTITY_TYPES,
  assertProjectEntityType,
  applyProjectGraph,
  bulkMembership,
  createProject,
  deleteSessionProjectIds,
  deleteGlobalLink,
  deleteLinksForEntity,
  deleteProjectLink,
  deleteProject,
  ensureEntityLinked,
  exportProjectsBackupState,
  flowProjectEntityId,
  getGlobalLink,
  getProject,
  getProjectLink,
  getSessionProjectId,
  getSessionProjectIds,
  inheritSessionProjectId,
  linkEntity,
  listLinksForProject,
  listPinnedProjectIds,
  listProjects,
  listProjectIdsLinkingEntityId,
  listProjectsForEntity,
  listUnmanageableResources,
  projectMembershipSet,
  purgeAbsentProjectEntityLinks,
  reconcileProjectEntityIds,
  reconcilePrimaryAgentProjectLinks,
  reconcileRequiredAgentProjectLinks,
  restoreProjectsBackupState,
  resolveCreationProjectIds,
  resolveProjectIdByIdOrName,
  setEntityProjects,
  setGlobalLink,
  setProjectDefaultWorkspace,
  setProjectDefaultWorkspaceIfMissing,
  setProjectLink,
  setProjectPinned,
  setSystemAgentIds,
  setSessionProjectId,
  setSessionProjectIds,
  snapshotProjectGraph,
  unlinkEntity,
  updateProject,
} from "./store.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-db-projects-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  // Presence checks live on globalThis, so a test that registers one would
  // otherwise leak it into every later test in this worker.
  clearProjectEntityPresenceChecks();
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

/** Pin the composed registration projection the agent presence check reads. */
function pinAgentRegistrations(agentIds: string[]): void {
  vi.stubEnv("PLAYER_ONE_AGENT_FILES", "off");
  setRuntimeConfigSnapshot({
    agents: { list: agentIds.map((id) => ({ id })) },
  } as PlayerOneConfig);
}

describe("1p.db Projects store", () => {
  it("uses 1p.db, seeds Default Project once, and survives a reopen", () => {
    expect(resolvePlayerOneDbPath()).toBe(join(directory, "1p.db"));
    expect(listProjects()).toEqual([expect.objectContaining({ id: DEFAULT_PROJECT_ID, name: DEFAULT_PROJECT_NAME })]);
    const persistent = createProject({ name: "Persistent" });
    expect(setProjectPinned(persistent.id, true)).toBe(true);
    expect(setProjectPinned(persistent.id, true)).toBe(false);
    closePlayerOneDb();
    expect(listProjects().map((project) => project.name)).toEqual([DEFAULT_PROJECT_NAME, "Persistent"]);
    expect(listPinnedProjectIds()).toEqual([persistent.id]);
    expect(setProjectPinned(persistent.id, false)).toBe(true);
    expect(listPinnedProjectIds()).toEqual([]);
    expect(() => setProjectPinned("missing", true)).toThrow("project_not_found");
  });

  it("supports CRUD, normalisation, ordering, and the Default Project guards", () => {
    expect(() => createProject({ name: "   " })).toThrow("project_name_required");
    const zebra = createProject({
      name: " zebra ",
      description: " later ",
      avatar: { kind: "icon", value: "lucide:brain" },
    });
    const alpha = createProject({ name: "Alpha" });
    expect(listProjects().map((project) => project.id)).toEqual([DEFAULT_PROJECT_ID, alpha.id, zebra.id]);
    expect(updateProject(zebra.id, { name: "Release", description: " " })).toMatchObject({
      name: "Release",
      description: null,
      avatar: { kind: "icon", value: "lucide:brain" },
    });
    expect(
      updateProject(zebra.id, {
        avatar: { kind: "icon", value: "lucide:workflow" },
      }),
    ).toMatchObject({
      avatar: { kind: "icon", value: "lucide:workflow" },
    });
    expect(updateProject(zebra.id, { avatar: { kind: "default" } })).toMatchObject({
      avatar: { kind: "default" },
    });
    expect(() =>
      updateProject(zebra.id, {
        avatar: { kind: "icon", value: "lucide:not-an-icon" },
      }),
    ).toThrow("invalid_project_avatar_icon");
    expect(() => updateProject("missing", { name: "No" })).toThrow("project_not_found");
    expect(() => updateProject(DEFAULT_PROJECT_ID, { name: "Renamed" })).toThrow("cannot_rename_default_project");
    expect(updateProject(DEFAULT_PROJECT_ID, { description: "Fallback work" })).toMatchObject({
      name: DEFAULT_PROJECT_NAME,
      description: "Fallback work",
    });
    expect(() => deleteProject(DEFAULT_PROJECT_ID)).toThrow("cannot_delete_default_project");
    deleteProject(alpha.id);
    expect(getProject(alpha.id)).toBeNull();
  });

  it("stores a nullable per-project default Workspace without owning its lifecycle", () => {
    const project = createProject({ name: "Workspace default" });
    expect(project.defaultWorkspaceId).toBeNull();

    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "workspace-primary",
      access: "manage",
    });
    expect(setProjectDefaultWorkspace(project.id, " workspace-primary ")).toMatchObject({
      id: project.id,
      defaultWorkspaceId: "workspace-primary",
    });
    closePlayerOneDb();
    expect(getProject(project.id)?.defaultWorkspaceId).toBe("workspace-primary");

    expect(setProjectDefaultWorkspace(project.id, null).defaultWorkspaceId).toBeNull();
    expect(() => setProjectDefaultWorkspace(project.id, "   ")).toThrow("project_default_workspace_id_required");
    expect(() => setProjectDefaultWorkspace("missing", "workspace-primary")).toThrow("project_not_found");
  });

  it("sets a missing default Workspace once without overwriting the winner", () => {
    const project = createProject({ name: "Workspace race" });
    for (const entityId of ["workspace-first", "workspace-second"]) {
      setProjectLink({
        projectId: project.id,
        entityType: "workspace",
        entityId,
        access: "manage",
      });
    }
    const listener = vi.fn();
    const unsubscribe = onProjectsChanged(listener);

    expect(setProjectDefaultWorkspaceIfMissing(project.id, "workspace-first").defaultWorkspaceId).toBe(
      "workspace-first",
    );
    expect(setProjectDefaultWorkspaceIfMissing(project.id, "workspace-second").defaultWorkspaceId).toBe(
      "workspace-first",
    );

    unsubscribe();
    expect(listener.mock.calls.map(([event]) => event.action)).toEqual(["default_workspace_set"]);
  });

  it("resolves ids and case-insensitive names while rejecting duplicate names", () => {
    const project = createProject({ name: "Launch" });
    expect(resolveProjectIdByIdOrName(project.id)).toBe(project.id);
    expect(resolveProjectIdByIdOrName("launch")).toBe(project.id);
    expect(() => resolveProjectIdByIdOrName("missing")).toThrow("project_not_found");
    expect(() => createProject({ name: "LAUNCH" })).toThrow("project_name_exists");
    const other = createProject({ name: "Other" });
    expect(() => updateProject(other.id, { name: " launch " })).toThrow("project_name_exists");
  });

  it("counts and accepts every durable project entity type", () => {
    const project = createProject({ name: "Everything" });
    for (const entityType of PROJECT_ENTITY_TYPES) {
      linkEntity(entityType, `${entityType}-1`, project.id);
    }
    expect(getProject(project.id)?.counts).toEqual({
      agent: 4,
      workspace: 1,
      memory: 1,
      job: 1,
      flow: 1,
      scheduled_task: 1,
      contact_list: 1,
      team: 1,
    });
    expect(() => assertProjectEntityType("contact")).toThrow("invalid_project_entity_type");
  });

  it("links, replaces, lists, and restores Default Project after the final unlink", () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    linkEntity("agent", "agent-1", [one.id, two.id]);
    expect(bulkMembership("agent")["agent-1"]?.toSorted()).toEqual([one.id, two.id].toSorted());
    expect(
      listProjectsForEntity("agent", "agent-1")
        .map((project) => project.id)
        .toSorted(),
    ).toEqual([one.id, two.id].toSorted());
    expect(projectMembershipSet(one.id, "agent")).toEqual(new Set(["agent-1", "general", "main", "passthrough"]));
    const oneAgentLinks = listLinksForProject(one.id, "agent");
    expect(oneAgentLinks).toHaveLength(4);
    expect(oneAgentLinks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entityId: "main", entityType: "agent", projectId: one.id }),
        expect.objectContaining({ entityId: "general", entityType: "agent", projectId: one.id }),
        expect.objectContaining({ entityId: "agent-1", entityType: "agent", projectId: one.id }),
        expect.objectContaining({ entityId: "passthrough", entityType: "agent", projectId: one.id }),
      ]),
    );

    unlinkEntity("agent", "agent-1", one.id);
    expect(bulkMembership("agent")["agent-1"]).toEqual([two.id]);
    unlinkEntity("agent", "agent-1", two.id);
    expect(bulkMembership("agent")["agent-1"]).toEqual([DEFAULT_PROJECT_ID]);

    setEntityProjects("agent", "agent-1", [one.id, one.id]);
    expect(bulkMembership("agent")["agent-1"]).toEqual([one.id]);
    setEntityProjects("agent", "agent-1", []);
    expect(bulkMembership("agent")["agent-1"]).toEqual([DEFAULT_PROJECT_ID]);
  });

  it("names the projects that link an id of any entity type, and none for an id nothing links", () => {
    const left = createProject({ name: "Left" });
    const right = createProject({ name: "Right" });
    linkEntity("job", "job-by-id", [left.id]);
    linkEntity("team", "team-by-id", [left.id, right.id]);
    expect(listProjectIdsLinkingEntityId("job-by-id")).toEqual([left.id]);
    expect(listProjectIdsLinkingEntityId("team-by-id").toSorted()).toEqual([left.id, right.id].toSorted());
    expect(listProjectIdsLinkingEntityId("nothing-links-this")).toEqual([]);
    expect(() => listProjectIdsLinkingEntityId("  ")).toThrow("project_entity_id_required");
  });

  it("validates all replacement targets before changing membership", () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    setEntityProjects("workspace", "workspace-1", [one.id, two.id]);
    expect(() =>
      setEntityProjects("workspace", "workspace-1", [one.id, "11111111-1111-4111-8111-111111111111"]),
    ).toThrow("project_not_found");
    expect(bulkMembership("workspace")["workspace-1"]?.toSorted()).toEqual([one.id, two.id].toSorted());
  });

  it("protects the direct manage link of a Project default Workspace", () => {
    const project = createProject({ name: "Workspace default" });
    const other = createProject({ name: "Other" });

    expect(() => setProjectDefaultWorkspace(project.id, "workspace-primary")).toThrow(
      "project_default_workspace_requires_manage",
    );
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "workspace-primary",
      access: "manage",
    });
    setProjectDefaultWorkspace(project.id, "workspace-primary");

    expect(() =>
      setProjectLink({
        projectId: project.id,
        entityType: "workspace",
        entityId: "workspace-primary",
        access: "use",
      }),
    ).toThrow("cannot_change_project_default_workspace_link:Workspace default");
    expect(() => deleteProjectLink(project.id, "workspace", "workspace-primary")).toThrow(
      "cannot_change_project_default_workspace_link:Workspace default",
    );
    expect(() => unlinkEntity("workspace", "workspace-primary", project.id)).toThrow(
      "cannot_change_project_default_workspace_link:Workspace default",
    );
    expect(() => setEntityProjects("workspace", "workspace-primary", [other.id])).toThrow(
      "cannot_change_project_default_workspace_link:Workspace default",
    );
    expect(() => deleteLinksForEntity("workspace", "workspace-primary")).toThrow(
      "cannot_change_project_default_workspace_link:Workspace default",
    );
    expect(() =>
      applyProjectGraph({
        projects: [{ targetId: other.id, name: other.name, description: null, create: false }],
        memberships: [
          {
            targetProjectId: other.id,
            entityType: "workspace",
            targetEntityId: "workspace-primary",
            mode: "set",
          },
        ],
      }),
    ).toThrow("cannot_change_project_default_workspace_link:Workspace default");
    expect(() =>
      applyProjectGraph({
        projects: [{ targetId: project.id, name: project.name, description: null, create: false }],
        memberships: [
          {
            targetProjectId: project.id,
            entityType: "workspace",
            targetEntityId: "workspace-primary",
            mode: "add",
            access: "use",
          },
        ],
      }),
    ).toThrow("cannot_change_project_default_workspace_link:Workspace default");

    setEntityProjects("workspace", "workspace-primary", [project.id, other.id]);
    expect(getProjectLink(project.id, "workspace", "workspace-primary")?.access).toBe("manage");
    setProjectDefaultWorkspace(project.id, null);
    expect(deleteProjectLink(project.id, "workspace", "workspace-primary")).toBe(true);
  });

  it("refuses membership writes for an entity its owner reports missing", () => {
    const project = createProject({ name: "Delivery" });
    const jobs = new Set(["job-real"]);
    registerProjectEntityPresenceCheck("job", (entityId) => jobs.has(entityId));

    expect(() => linkEntity("job", "job-ghost", project.id)).toThrow("project_entity_not_found:job:job-ghost");
    expect(() => setEntityProjects("job", "job-ghost", [project.id])).toThrow("project_entity_not_found:job:job-ghost");
    expect(() => ensureEntityLinked("job", "job-ghost", [project.id])).toThrow(
      "project_entity_not_found:job:job-ghost",
    );
    expect(() => setProjectLink({ projectId: project.id, entityType: "job", entityId: "job-ghost" })).toThrow(
      "project_entity_not_found:job:job-ghost",
    );
    expect(bulkMembership("job")).toEqual({});

    linkEntity("job", "job-real", project.id);
    expect(bulkMembership("job")).toEqual({ "job-real": [project.id] });
    // A type nobody claims stays writable: the store cannot invent an answer.
    linkEntity("flow", "ws::unclaimed", project.id);
    expect(bulkMembership("flow")).toEqual({ "ws::unclaimed": [project.id] });
  });

  it("removes memberships of a vanished entity instead of re-homing them to Default Project", () => {
    const project = createProject({ name: "Delivery" });
    const jobs = new Set(["job-gone", "job-live"]);
    registerProjectEntityPresenceCheck("job", (entityId) => jobs.has(entityId));
    linkEntity("job", "job-gone", project.id);
    linkEntity("job", "job-live", project.id);
    jobs.delete("job-gone");

    unlinkEntity("job", "job-gone", project.id);
    expect(bulkMembership("job")["job-gone"]).toBeUndefined();
    expect(getProject(DEFAULT_PROJECT_ID)?.counts.job).toBe(0);
    // A live entity keeps the Default Project fallback that makes it reachable.
    unlinkEntity("job", "job-live", project.id);
    expect(bulkMembership("job")).toEqual({ "job-live": [DEFAULT_PROJECT_ID] });
  });

  it("clears a vanished entity through an empty set, and drops it with its last project", () => {
    const project = createProject({ name: "Delivery" });
    const jobs = new Set(["job-gone", "job-live"]);
    registerProjectEntityPresenceCheck("job", (entityId) => jobs.has(entityId));
    linkEntity("job", "job-gone", project.id);
    jobs.delete("job-gone");

    setEntityProjects("job", "job-gone", []);
    expect(bulkMembership("job")).toEqual({});
    expect(getProject(DEFAULT_PROJECT_ID)?.counts.job).toBe(0);

    // An entity that still exists keeps falling back to Default Project.
    linkEntity("job", "job-live", project.id);
    setEntityProjects("job", "job-live", []);
    expect(bulkMembership("job")).toEqual({ "job-live": [DEFAULT_PROJECT_ID] });

    // Deleting the owning project must not resurrect a vanished member either.
    const doomed = createProject({ name: "Doomed" });
    jobs.add("job-doomed");
    linkEntity("job", "job-doomed", doomed.id);
    jobs.delete("job-doomed");
    deleteProject(doomed.id);
    expect(bulkMembership("job")).toEqual({ "job-live": [DEFAULT_PROJECT_ID] });
  });

  it("purges legacy rows for vanished entities while preserving valid memberships", () => {
    const project = createProject({ name: "Delivery" });
    const now = new Date().toISOString();
    for (const [entityType, entityId] of [
      ["job", "job-live"],
      ["job", "job-ghost"],
      ["flow", "ws::flow"],
    ] as const) {
      getPlayerOneDb()
        .prepare(
          `INSERT INTO project_links (project_id, entity_type, entity_id, created_at, access)
           VALUES (?, ?, ?, ?, 'use')`,
        )
        .run(project.id, entityType, entityId, now);
    }
    expect(purgeAbsentProjectEntityLinks()).toBe(0);

    registerProjectEntityPresenceCheck("job", (entityId) => entityId === "job-live");
    expect(purgeAbsentProjectEntityLinks()).toBe(1);
    expect(purgeAbsentProjectEntityLinks()).toBe(0);
    expect(bulkMembership("job")).toEqual({ "job-live": [project.id] });
    // Unclaimed types are left exactly as they were.
    expect(bulkMembership("flow")).toEqual({ "ws::flow": [project.id] });
    expect(getProject(project.id)?.counts).toMatchObject({ job: 1, flow: 1 });
  });

  it("refuses membership for an agent id that names no registered agent", () => {
    pinAgentRegistrations(["main", "coder"]);
    registerAgentProjectEntityPresenceCheck();
    const project = createProject({ name: "Delivery" });

    expect(() => linkEntity("agent", "no-such-agent", project.id)).toThrow(
      "project_entity_not_found:agent:no-such-agent",
    );
    expect(() => setEntityProjects("agent", "no-such-agent", [project.id])).toThrow(
      "project_entity_not_found:agent:no-such-agent",
    );
    expect(bulkMembership("agent")["no-such-agent"]).toBeUndefined();

    linkEntity("agent", "coder", project.id);
    expect(bulkMembership("agent").coder).toEqual([project.id]);
  });

  it("clears a phantom agent row instead of re-homing it to Default Project", () => {
    // The row a pre-fix instance left behind: written when nothing could tell
    // the store that the agent had never existed.
    const project = createProject({ name: "Delivery" });
    linkEntity("agent", "no-such-agent", project.id);
    pinAgentRegistrations(["main", "general", "coder"]);
    registerAgentProjectEntityPresenceCheck();

    unlinkEntity("agent", "no-such-agent", project.id);
    expect(listProjectsForEntity("agent", "no-such-agent")).toEqual([]);

    // And the boot sweep clears one nobody removes by hand.
    linkEntity("agent", "coder", project.id);
    getPlayerOneDb()
      .prepare(
        `INSERT INTO project_links (project_id, entity_type, entity_id, created_at, access)
         VALUES (?, 'agent', 'no-such-agent-rerun', ?, 'use')`,
      )
      .run(DEFAULT_PROJECT_ID, new Date().toISOString());
    expect(purgeAbsentProjectEntityLinks()).toBe(1);
    expect(listProjectsForEntity("agent", "no-such-agent-rerun")).toEqual([]);
    expect(bulkMembership("agent").coder).toEqual([project.id]);
  });

  it("keeps agent membership writable while the registration projection is unavailable", () => {
    // Boot sanitization drops a schema-invalid `agents` entry and carries on, so
    // an empty projection is a configuration that lost its agents rather than an
    // instance without any. Answering "absent" from it would purge the lot.
    const project = createProject({ name: "Delivery" });
    linkEntity("agent", "coder", project.id);
    pinAgentRegistrations([]);
    registerAgentProjectEntityPresenceCheck();

    linkEntity("agent", "researcher", project.id);
    expect(purgeAbsentProjectEntityLinks()).toBe(0);
    expect(bulkMembership("agent").coder).toEqual([project.id]);
    expect(bulkMembership("agent").researcher).toEqual([project.id]);
  });

  it("refuses a scheduled task the cron service does not hold, and waits while it is unloaded", () => {
    const jobs = new Set(["task-real"]);
    let loaded = false;
    registerScheduledTaskProjectEntityPresenceCheck(() => ({
      hasLoadedStore: () => loaded,
      getJob: (id: string) => (jobs.has(id) ? { id } : undefined),
    }));
    const project = createProject({ name: "Automations" });

    // An unloaded or disabled cron service knows nothing about any task and
    // must not be able to report every one of them as deleted.
    linkEntity("scheduled_task", "task-ghost", project.id);
    expect(purgeAbsentProjectEntityLinks()).toBe(0);

    loaded = true;
    expect(() => linkEntity("scheduled_task", "task-ghost", project.id)).toThrow(
      "project_entity_not_found:scheduled_task:task-ghost",
    );
    expect(purgeAbsentProjectEntityLinks()).toBe(1);

    linkEntity("scheduled_task", "task-real", project.id);
    expect(bulkMembership("scheduled_task")).toEqual({ "task-real": [project.id] });
  });

  it("never purges the derived membership of a system or primary agent", () => {
    setSystemAgentIds(["coordinator"]);
    const project = createProject({ name: "Delivery" });
    const now = new Date().toISOString();
    for (const agentId of ["main", "coordinator", "passthrough"]) {
      getPlayerOneDb()
        .prepare(
          `INSERT OR IGNORE INTO project_links (project_id, entity_type, entity_id, created_at, access)
           VALUES (?, 'agent', ?, ?, 'use')`,
        )
        .run(project.id, agentId, now);
    }
    // Neither the system nor the primary agent appears in the projection, so
    // only the skip keeps their rows.
    pinAgentRegistrations(["general"]);
    registerAgentProjectEntityPresenceCheck();

    expect(purgeAbsentProjectEntityLinks()).toBe(0);
    expect(Object.keys(bulkMembership("agent")).toSorted()).toEqual([
      "coordinator",
      "engram",
      "general",
      "main",
      "passthrough",
    ]);
  });

  it("drops an import membership whose entity is missing instead of failing the whole graph", () => {
    const project = createProject({ name: "Imported" });
    registerProjectEntityPresenceCheck("job", (entityId) => entityId === "job-imported");

    const result = applyProjectGraph({
      projects: [{ targetId: project.id, name: project.name, description: null, create: false }],
      memberships: [
        {
          targetProjectId: project.id,
          entityType: "job",
          targetEntityId: "job-imported",
          mode: "set",
        },
        {
          targetProjectId: project.id,
          entityType: "job",
          targetEntityId: "job-never-arrived",
          mode: "set",
        },
        {
          targetProjectId: project.id,
          entityType: "flow",
          targetEntityId: "ws::flow",
          mode: "set",
        },
      ],
    });

    // The good memberships still land -- one stale reference must not abort a restore.
    expect(bulkMembership("job")).toEqual({ "job-imported": [project.id] });
    expect(bulkMembership("flow")).toEqual({ "ws::flow": [project.id] });
    expect(result.droppedMemberships).toEqual([{ entityType: "job", entityId: "job-never-arrived" }]);
    expect(getProject(project.id)?.counts).toMatchObject({ job: 1, flow: 1 });
  });

  it("treats a failing presence check as unknown rather than refusing the write", () => {
    const project = createProject({ name: "Delivery" });
    registerProjectEntityPresenceCheck("job", () => {
      throw new Error("orchestration database unavailable");
    });
    linkEntity("job", "job-any", project.id);
    expect(bulkMembership("job")).toEqual({ "job-any": [project.id] });
    expect(purgeAbsentProjectEntityLinks()).toBe(0);
  });

  it("files an unlinked flow under its Workspace's projects, and under Default only when the Workspace has none", () => {
    const testing = createProject({ name: "Testing" });
    const other = createProject({ name: "Other" });
    setEntityProjects("workspace", "ws-testing", [testing.id]);
    setEntityProjects("workspace", "ws-shared", [testing.id, other.id]);

    expect(reconcileProjectEntityIds("flow", ["ws-testing::draft", "ws-shared::report", "ws-loose::note"])).toBe(4);
    const membership = bulkMembership("flow");
    expect(membership["ws-testing::draft"]).toEqual([testing.id]);
    expect(membership["ws-shared::report"]?.toSorted()).toEqual([testing.id, other.id].toSorted());
    expect(membership["ws-loose::note"]).toEqual([DEFAULT_PROJECT_ID]);

    // Additive: a flow already linked anywhere is left exactly as it is.
    setEntityProjects("flow", "ws-testing::kept", [other.id]);
    expect(reconcileProjectEntityIds("flow", ["ws-testing::kept"])).toBe(0);
    expect(bulkMembership("flow")["ws-testing::kept"]).toEqual([other.id]);

    // Other types keep landing in Default, whatever their id looks like.
    expect(reconcileProjectEntityIds("contact_list", ["ws-testing::list"])).toBe(1);
    expect(bulkMembership("contact_list")["ws-testing::list"]).toEqual([DEFAULT_PROJECT_ID]);
  });

  it("reconciles external ids idempotently and deletes all links for an entity", () => {
    expect(reconcileProjectEntityIds("flow", [" ws::flow ", "ws::flow", ""])).toBe(1);
    expect(reconcileProjectEntityIds("flow", ["ws::flow"])).toBe(0);
    expect(bulkMembership("flow")).toEqual({ "ws::flow": [DEFAULT_PROJECT_ID] });
    expect(deleteLinksForEntity("flow", "ws::flow")).toBe(1);
    expect(deleteLinksForEntity("flow", "ws::flow")).toBe(0);
  });

  it("seeds main into every project and repairs missing primary-agent links idempotently", () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    expect(new Set(bulkMembership("agent").main)).toEqual(new Set([DEFAULT_PROJECT_ID, one.id, two.id]));

    expect(() => deleteProjectLink(one.id, "agent", "main")).toThrow("project_entity_membership_immutable");
    expect(() => setEntityProjects("agent", "main", [one.id])).toThrow("project_entity_membership_immutable");
    expect(listLinksForProject(one.id, "agent")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entityId: "general", mutable: true }),
        expect.objectContaining({ entityId: "main", mutable: false }),
      ]),
    );
    getPlayerOneDb()
      .prepare("DELETE FROM project_links WHERE project_id = ? AND entity_type = 'agent' AND entity_id = 'main'")
      .run(one.id);
    expect(reconcileRequiredAgentProjectLinks({ systemAgentIds: ["coordinator", "passthrough"] })).toEqual({
      primaryAgentId: "main",
      primaryLinksAdded: 1,
      systemAgentIds: ["coordinator"],
    });
    expect(reconcilePrimaryAgentProjectLinks()).toBe(0);
    expect(new Set(bulkMembership("agent").main)).toEqual(new Set([DEFAULT_PROJECT_ID, one.id, two.id]));

    setSystemAgentIds(["main"]);
    expect(listLinksForProject(two.id, "agent")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entityId: "general", mutable: true }),
        expect.objectContaining({ entityId: "main", mutable: false }),
      ]),
    );
    expect(reconcilePrimaryAgentProjectLinks()).toBe(0);

    expect(reconcileRequiredAgentProjectLinks({ systemAgentIds: ["coordinator", "passthrough"] })).toEqual({
      primaryAgentId: "main",
      primaryLinksAdded: 0,
      systemAgentIds: ["coordinator"],
    });
    expect(listLinksForProject(two.id, "agent")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entityId: "coordinator", mutable: false }),
        expect.objectContaining({ entityId: "general", mutable: true }),
        expect.objectContaining({ entityId: "main", mutable: false }),
      ]),
    );
  });

  it("seeds general into new projects as an ordinary removable member", () => {
    const project = createProject({ name: "General starts here" });

    expect(projectMembershipSet(project.id, "agent").has("general")).toBe(true);
    expect(listLinksForProject(project.id, "agent")).toContainEqual(
      expect.objectContaining({ entityId: "general", mutable: true }),
    );

    expect(deleteProjectLink(project.id, "agent", "general")).toBe(true);
    expect(projectMembershipSet(project.id, "agent").has("general")).toBe(false);
  });

  // Frank, 21 Nov 2026: the seeded harness agents join every project the way General does.
  it("seeds the seeded harness agents into new projects as ordinary removable members with use access", async () => {
    // Somebody's own ordinary `codex`, made before harness agents, has no harness row: it is not added.
    expect(projectMembershipSet(createProject({ name: "Before" }).id, "agent").has("codex")).toBe(false);
    await setAgentHarness(defaultAgentHarnessRow("claude", "claude"));
    await setAgentHarness(defaultAgentHarnessRow("codex", "codex"));
    // A harness agent somebody made is not.
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    const project = createProject({ name: "Harnesses start here" });
    expect(projectMembershipSet(project.id, "agent").has("robin")).toBe(false);

    for (const agentId of ["claude", "codex"]) {
      expect(projectMembershipSet(project.id, "agent").has(agentId), agentId).toBe(true);
      expect(getProjectLink(project.id, "agent", agentId)?.access, agentId).toBe("use");
      expect(listLinksForProject(project.id, "agent")).toContainEqual(
        expect.objectContaining({ entityId: agentId, mutable: true }),
      );
    }
    expect(deleteProjectLink(project.id, "agent", "claude")).toBe(true);
    expect(projectMembershipSet(project.id, "agent").has("claude")).toBe(false);
    expect(projectMembershipSet(project.id, "agent").has("codex")).toBe(true);
  });

  it("keeps other memberships and defaults true orphans when deleting a project", () => {
    const remove = createProject({ name: "Remove" });
    const keep = createProject({ name: "Keep" });
    linkEntity("workspace", "multi", [remove.id, keep.id]);
    linkEntity("job", "orphan", remove.id);
    setSessionProjectId("agent:main:chat", remove.id);

    deleteProject(remove.id);

    expect(bulkMembership("workspace")["multi"]).toEqual([keep.id]);
    expect(bulkMembership("job")["orphan"]).toEqual([DEFAULT_PROJECT_ID]);
    expect(getSessionProjectId("agent:main:chat")).toBe(DEFAULT_PROJECT_ID);
  });

  it("carries manage access into Default Project when a member is re-homed", () => {
    // The fallback exists to keep a resource reachable. Landing it on the
    // default "use" instead of the access it held strands it: a scoped
    // workspace_delete needs manage, so the Workspace could never be removed.
    const setUp = (projectName: string, entityId: string) => {
      const project = createProject({ name: projectName });
      linkEntity("workspace", entityId, project.id);
      setProjectLink({
        projectId: project.id,
        entityType: "workspace",
        entityId,
        access: "manage",
      });
      return project;
    };

    deleteProject(setUp("Deleted", "ws-deleted").id);
    expect(getProjectLink(DEFAULT_PROJECT_ID, "workspace", "ws-deleted")?.access).toBe("manage");

    const unlinked = setUp("Unlinked", "ws-unlinked");
    unlinkEntity("workspace", "ws-unlinked", unlinked.id);
    expect(getProjectLink(DEFAULT_PROJECT_ID, "workspace", "ws-unlinked")?.access).toBe("manage");

    const cleared = setUp("Cleared", "ws-cleared");
    setEntityProjects("workspace", "ws-cleared", []);
    expect(getProjectLink(DEFAULT_PROJECT_ID, "workspace", "ws-cleared")?.access).toBe("manage");
    expect(getProjectLink(cleared.id, "workspace", "ws-cleared")).toBeNull();

    // A member that only ever had "use" is not silently promoted by the move.
    const plain = createProject({ name: "Plain" });
    linkEntity("workspace", "ws-plain", plain.id);
    deleteProject(plain.id);
    expect(getProjectLink(DEFAULT_PROJECT_ID, "workspace", "ws-plain")?.access).toBe("use");
  });

  it("reports only the shared resources that no connection can manage", () => {
    const alpha = createProject({ name: "Alpha" });
    const beta = createProject({ name: "Beta" });
    const manageable = (entityType: "workspace" | "memory", entityId: string, projectId: string) =>
      setProjectLink({ projectId, entityType, entityId, access: "manage" });

    // Stranded: every link it holds grants use only.
    linkEntity("workspace", "ws-stranded", [alpha.id, beta.id]);
    linkEntity("memory", "mem-stranded", alpha.id);
    // Manageable somewhere, so not stranded even though Alpha only grants use.
    linkEntity("workspace", "ws-elsewhere", alpha.id);
    manageable("workspace", "ws-elsewhere", beta.id);
    // Manageable globally rather than through a project.
    linkEntity("workspace", "ws-global", alpha.id);
    setGlobalLink({ entityType: "workspace", entityId: "ws-global", access: "manage" });
    // A global link that only grants use does not rescue it.
    linkEntity("memory", "mem-global-use", alpha.id);
    setGlobalLink({ entityType: "memory", entityId: "mem-global-use", access: "use" });
    // Other entity types are managed through their own surfaces, never here.
    linkEntity("job", "job-use", alpha.id);

    expect(listUnmanageableResources()).toEqual([
      { entityType: "memory", entityId: "mem-global-use", projectIds: [alpha.id] },
      { entityType: "memory", entityId: "mem-stranded", projectIds: [alpha.id] },
      {
        entityType: "workspace",
        entityId: "ws-stranded",
        projectIds: expect.arrayContaining([alpha.id, beta.id]),
      },
    ]);

    // Raising the access on any one link clears it, which is the documented fix.
    manageable("workspace", "ws-stranded", beta.id);
    expect(listUnmanageableResources().map(({ entityId }) => entityId)).toEqual(["mem-global-use", "mem-stranded"]);
  });

  it.each(["job", "scheduled_task"] as const)("moves each %s atomically between projects", (entityType) => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    linkEntity(entityType, `${entityType}-1`, one.id);
    linkEntity(entityType, `${entityType}-1`, two.id);
    expect(bulkMembership(entityType)[`${entityType}-1`]).toEqual([two.id]);
    expect(() => setEntityProjects(entityType, `${entityType}-1`, [one.id, two.id])).toThrow(
      "project_single_assignment_required",
    );
    unlinkEntity(entityType, `${entityType}-1`, two.id);
    expect(bulkMembership(entityType)[`${entityType}-1`]).toEqual([DEFAULT_PROJECT_ID]);
  });

  it("derives System agents and passthrough across projects and keeps engram in Default Project only", () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    setSystemAgentIds(["coordinator", "flowdown-compiler", "engram", "passthrough"]);

    expect(bulkMembership("agent")).toEqual({
      coordinator: [DEFAULT_PROJECT_ID, one.id, two.id],
      engram: [DEFAULT_PROJECT_ID],
      "flowdown-compiler": [DEFAULT_PROJECT_ID, one.id, two.id],
      general: [DEFAULT_PROJECT_ID, one.id, two.id],
      main: [DEFAULT_PROJECT_ID, one.id, two.id],
      passthrough: [DEFAULT_PROJECT_ID, one.id, two.id],
    });
    expect(projectMembershipSet(two.id, "agent")).toEqual(
      new Set(["coordinator", "flowdown-compiler", "general", "main", "passthrough"]),
    );
    expect(listProjectsForEntity("agent", "coordinator").map((project) => project.id)).toEqual([
      DEFAULT_PROJECT_ID,
      one.id,
      two.id,
    ]);
    expect(listProjectsForEntity("agent", "passthrough").map((project) => project.id)).toEqual([
      DEFAULT_PROJECT_ID,
      one.id,
      two.id,
    ]);
    expect(listProjectsForEntity("agent", "engram").map((project) => project.id)).toEqual([DEFAULT_PROJECT_ID]);
    expect(listLinksForProject(one.id, "agent")).toEqual([
      expect.objectContaining({ entityId: "coordinator", mutable: false }),
      expect.objectContaining({ entityId: "flowdown-compiler", mutable: false }),
      expect.objectContaining({ entityId: "general", mutable: true }),
      expect.objectContaining({ entityId: "main", mutable: false }),
      expect.objectContaining({ entityId: "passthrough", mutable: false }),
    ]);
    expect(listLinksForProject(DEFAULT_PROJECT_ID, "agent")).toContainEqual(
      expect.objectContaining({ entityId: "passthrough", mutable: false }),
    );
    expect(listLinksForProject(DEFAULT_PROJECT_ID, "agent")).toContainEqual(
      expect.objectContaining({ entityId: "engram", mutable: false }),
    );
    expect(getProject(one.id)?.counts.agent).toBe(5);
    expect(getProject(DEFAULT_PROJECT_ID)?.counts.agent).toBe(6);

    for (const agentId of ["coordinator", "flowdown-compiler", "engram", "passthrough"]) {
      expect(() => linkEntity("agent", agentId, one.id)).toThrow("project_entity_membership_immutable");
      expect(() => unlinkEntity("agent", agentId, DEFAULT_PROJECT_ID)).toThrow("project_entity_membership_immutable");
    }
  });

  it("inherits creation from session scope with explicit id/name precedence", () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    setSessionProjectId("agent:main:chat", one.id);
    expect(resolveCreationProjectIds({ sessionKey: "agent:main:chat" })).toEqual([one.id]);
    expect(resolveCreationProjectIds({ projectId: "two", sessionKey: "agent:main:chat" })).toEqual([two.id]);
    expect(resolveCreationProjectIds({ projectIds: [one.id, "One", two.id] })).toEqual([one.id, two.id]);
    expect(resolveCreationProjectIds({ sessionKey: "missing" })).toEqual([DEFAULT_PROJECT_ID]);
  });

  it("assigns session batches transactionally and emits one change", () => {
    const project = createProject({ name: "Batch" });
    const listener = vi.fn();
    const unsubscribe = onProjectsChanged(listener);

    expect(setSessionProjectIds(["agent:main:aa:one", "agent:main:aa:two", "agent:main:aa:one"], project.id)).toBe(2);
    expect(getSessionProjectId("agent:main:aa:one")).toBe(project.id);
    expect(getSessionProjectId("agent:main:aa:two")).toBe(project.id);
    expect(setSessionProjectIds(["agent:main:aa:one"], project.id)).toBe(0);
    expect(() => setSessionProjectIds([], project.id)).toThrow("session_keys_required");

    unsubscribe();
    expect(listener.mock.calls.map(([event]) => event.action)).toEqual(["session_set"]);
  });

  it("keeps reserved Engram sessions in Default Project", () => {
    const project = createProject({ name: "Other" });
    const engramKey = "agent:ENGRAM:sleep:legal-memory:run-1";
    const ordinaryKey = "agent:main:aa:ordinary";

    expect(() => setSessionProjectId(engramKey, project.id)).toThrow("engram_session_project_immutable");
    expect(() => setSessionProjectIds([ordinaryKey, engramKey], project.id)).toThrow(
      "engram_session_project_immutable",
    );
    expect(getSessionProjectId(ordinaryKey)).toBe(DEFAULT_PROJECT_ID);

    expect(setSessionProjectIds([engramKey], DEFAULT_PROJECT_ID)).toBe(1);
    expect(getSessionProjectId(engramKey)).toBe(DEFAULT_PROJECT_ID);
    expect(getSessionProjectIds([engramKey]).get(engramKey)).toBe(DEFAULT_PROJECT_ID);

    const db = getPlayerOneDb();
    db.exec(`
      DROP TRIGGER trg_session_projects_engram_default_insert;
      DROP TRIGGER trg_session_projects_engram_default_update;
    `);
    db.prepare("UPDATE session_projects SET project_id = ? WHERE session_key = ?").run(project.id, engramKey);
    expect(db.prepare("SELECT project_id FROM session_projects WHERE session_key = ?").get(engramKey)).toEqual({
      project_id: project.id,
    });
    expect(getSessionProjectId(engramKey)).toBe(DEFAULT_PROJECT_ID);
    expect(getSessionProjectIds([engramKey]).get(engramKey)).toBe(DEFAULT_PROJECT_ID);
  });

  it("copies the authoritative Project to a new child session", () => {
    const project = createProject({ name: "Inherited" });
    setSessionProjectId("agent:main:parent", project.id);

    expect(inheritSessionProjectId("agent:main:parent", "agent:main:subagent:child")).toBe(project.id);
    expect(getSessionProjectId("agent:main:subagent:child")).toBe(project.id);
  });

  it("removes permanent chat project assignments transactionally", () => {
    const project = createProject({ name: "Disposable sessions" });
    setSessionProjectIds(["agent:main:aa:one", "agent:main:aa:two"], project.id);
    const listener = vi.fn();
    const unsubscribe = onProjectsChanged(listener);

    expect(deleteSessionProjectIds(["agent:main:aa:one", "agent:main:aa:two", "agent:main:aa:one"])).toBe(2);
    expect(getSessionProjectId("agent:main:aa:one")).toBe(DEFAULT_PROJECT_ID);
    expect(getSessionProjectId("agent:main:aa:two")).toBe(DEFAULT_PROJECT_ID);
    expect(deleteSessionProjectIds(["agent:main:aa:one"])).toBe(0);
    expect(deleteSessionProjectIds([])).toBe(0);

    unsubscribe();
    expect(listener.mock.calls.map(([event]) => event.action)).toEqual(["session_delete"]);
  });

  it("emits changes for direct plugin-facing mutations", () => {
    const listener = vi.fn();
    const unsubscribe = onProjectsChanged(listener);
    const project = createProject({ name: "Events" });
    setProjectPinned(project.id, true);
    setProjectPinned(project.id, true);
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "workspace-primary",
      access: "manage",
    });
    setProjectDefaultWorkspace(project.id, "workspace-primary");
    setProjectDefaultWorkspace(project.id, "workspace-primary");
    ensureEntityLinked("memory", "memory-1", [project.id]);
    deleteLinksForEntity("memory", "memory-1");
    unsubscribe();
    createProject({ name: "Ignored" });
    expect(listener.mock.calls.map(([event]) => event.action)).toEqual([
      "create",
      "pin_set",
      "link_access_set",
      "default_workspace_set",
      "link",
      "delete_links",
    ]);
  });

  it("uses the canonical composite flow identity", () => {
    expect(flowProjectEntityId(" workspace-1 ", " Daily brief ")).toBe("workspace-1::Daily brief");
  });

  it("round-trips every Projects-owned 1p.db table as one logical snapshot", () => {
    const project = createProject({
      name: "Backed Up",
      avatar: { kind: "icon", value: "lucide:archive" },
    });
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "workspace-a",
      access: "manage",
    });
    linkEntity("job", "job-a", project.id);
    setGlobalLink({ entityType: "memory", entityId: "global-memory", access: "manage" });
    setProjectPinned(project.id, true);
    setProjectDefaultWorkspace(project.id, "workspace-a");
    setSessionProjectId("agent:main:aa:backup", project.id);
    createManualFoldSource({
      id: "fold-backup-primary",
      name: "Primary context",
      endpointUrl: "https://fold.invalid",
      foldProjectId: "11111111-1111-4111-8111-111111111111",
      config: { tokenVar: "FOLD_TOKEN", url: "https://fold.invalid" },
    });
    createManualFoldSource({
      id: "fold-backup-secondary",
      name: "Secondary context",
      endpointUrl: "https://secondary.invalid",
      foldProjectId: "22222222-2222-4222-8222-222222222222",
      config: { tokenVar: "SECONDARY_FOLD_TOKEN", url: "https://secondary.invalid" },
    });
    replaceProjectFoldSources(project.id, ["fold-backup-primary", "fold-backup-secondary"]);
    const snapshot = exportProjectsBackupState();

    createProject({ name: "Created Later" });
    setProjectDefaultWorkspace(project.id, null);
    setEntityProjects("workspace", "workspace-a", [DEFAULT_PROJECT_ID]);
    deleteGlobalLink("memory", "global-memory");
    setSessionProjectId("agent:main:aa:backup", DEFAULT_PROJECT_ID);
    replaceProjectFoldSources(project.id, ["fold-backup-secondary"]);
    restoreProjectsBackupState(snapshot);

    expect(listProjects().map((item) => item.name)).toEqual([DEFAULT_PROJECT_NAME, "Backed Up"]);
    expect(bulkMembership("workspace")["workspace-a"]).toEqual([project.id]);
    expect(getProjectLink(project.id, "workspace", "workspace-a")?.access).toBe("manage");
    expect(getGlobalLink("memory", "global-memory")?.access).toBe("manage");
    expect(bulkMembership("job")["job-a"]).toEqual([project.id]);
    expect(getSessionProjectId("agent:main:aa:backup")).toBe(project.id);
    expect(listPinnedProjectIds()).toEqual([project.id]);
    expect(getProject(project.id)?.avatar).toEqual({ kind: "icon", value: "lucide:archive" });
    expect(getProject(project.id)?.defaultWorkspaceId).toBe("workspace-a");
    expect(listProjectFoldSources(project.id)).toEqual(snapshot.projectFoldSources);
    expect(JSON.stringify(snapshot)).not.toContain("SECONDARY_FOLD_TOKEN");
    expect(exportProjectsBackupState()).toEqual(snapshot);
  });

  it("rejects Global links for resource categories which cannot be shared globally", () => {
    expect(() => setGlobalLink({ entityType: "job" as never, entityId: "job-one", access: "use" })).toThrow(
      "invalid_global_link_entity_type",
    );
    expect(() =>
      applyProjectGraph({
        projects: [],
        memberships: [],
        globalLinks: [{ entityType: "flow" as never, targetEntityId: "workspace::flow", access: "use" }],
      }),
    ).toThrow("invalid_global_link_entity_type");

    const snapshot = exportProjectsBackupState();
    snapshot.globalLinks = [
      {
        entityType: "agent" as never,
        entityId: "worker",
        access: "use",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    expect(() => restoreProjectsBackupState(snapshot)).toThrow("invalid_global_link_entity_type");
  });

  it("refuses to approximate a restore when a referenced Fold source is missing", () => {
    const project = createProject({ name: "Missing source guard" });
    createManualFoldSource({
      id: "fold-removed",
      name: "Removed",
      endpointUrl: "https://removed.invalid",
      foldProjectId: "33333333-3333-4333-8333-333333333333",
    });
    replaceProjectFoldSources(project.id, ["fold-removed"]);
    const snapshot = exportProjectsBackupState();

    deleteFoldSource("fold-removed");
    const beforeRestore = exportProjectsBackupState();

    expect(() => restoreProjectsBackupState(snapshot)).toThrow("project_fold_source_source_missing");
    expect(exportProjectsBackupState()).toEqual(beforeRestore);
  });

  it("refuses to restore a direct project edge to a non-custom Fold source", () => {
    const project = createProject({ name: "Custom source restore guard" });
    upsertFoldSource({
      id: "fold-derived",
      name: "Workspace-derived source",
      endpointUrl: "https://derived.invalid",
      foldProjectId: "55555555-5555-4555-8555-555555555555",
      config: { slug: "derived" },
    });
    const snapshot = exportProjectsBackupState();
    snapshot.projectFoldSources = [
      {
        projectId: project.id,
        sourceId: "fold-derived",
        priority: 1,
        createdAt: new Date().toISOString(),
      },
    ];

    expect(() => restoreProjectsBackupState(snapshot)).toThrow("project_fold_source_source_missing");
    expect(listProjectFoldSources(project.id)).toEqual([]);
  });

  it("normalizes the built-in project name when restoring an older backup", () => {
    const snapshot = exportProjectsBackupState();
    const builtIn = snapshot.projects.find((project) => project.id === DEFAULT_PROJECT_ID)!;
    builtIn.name = "Default";
    delete builtIn.defaultWorkspaceId;

    restoreProjectsBackupState(snapshot);

    expect(getProject(DEFAULT_PROJECT_ID)?.name).toBe(DEFAULT_PROJECT_NAME);
    expect(getProject(DEFAULT_PROJECT_ID)?.defaultWorkspaceId).toBeNull();
  });

  it("snapshots one project or the complete stored graph without derived agents", () => {
    const one = createProject({
      name: "One",
      description: "First",
      avatar: { kind: "icon", value: "lucide:brain" },
    });
    const two = createProject({ name: "Two" });
    linkEntity("workspace", "shared", [one.id, two.id]);
    linkEntity("job", "job-one", one.id);
    setGlobalLink({ entityType: "memory", entityId: "global-memory", access: "manage" });
    setSystemAgentIds(["coordinator", "passthrough"]);

    expect(snapshotProjectGraph({ kind: "project", projectId: one.id })).toEqual({
      projects: [
        {
          sourceId: one.id,
          name: "One",
          description: "First",
          defaultWorkspaceSourceId: null,
          avatar: { kind: "icon", value: "lucide:brain" },
          isDefault: false,
          isPinned: false,
          parentSourceId: null,
        },
      ],
      memberships: [
        {
          sourceProjectId: one.id,
          entityType: "agent",
          sourceEntityId: "general",
          access: "use",
        },
        {
          sourceProjectId: one.id,
          entityType: "job",
          sourceEntityId: "job-one",
          access: "use",
        },
        {
          sourceProjectId: one.id,
          entityType: "workspace",
          sourceEntityId: "shared",
          access: "use",
        },
      ],
      globalLinks: [{ entityType: "memory", sourceEntityId: "global-memory", access: "manage" }],
      knowledgeSettings: [],
    });
    const all = snapshotProjectGraph({ kind: "allProjects" });
    expect(all.projects.map((project) => project.sourceId)).toEqual([DEFAULT_PROJECT_ID, one.id, two.id]);
    expect(all.memberships).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceEntityId: "coordinator" }),
        expect.objectContaining({ sourceEntityId: "passthrough" }),
      ]),
    );
  });

  it("creates mapped projects and applies successful memberships atomically", () => {
    const existing = createProject({ name: "Existing" });
    applyProjectGraph({
      projects: [
        { targetId: existing.id, name: existing.name, description: null, create: false },
        {
          targetId: "11111111-1111-4111-8111-111111111111",
          name: "Imported",
          description: "Portable",
          avatar: { kind: "icon", value: "lucide:sparkles" },
          create: true,
        },
      ],
      memberships: [
        {
          targetProjectId: existing.id,
          entityType: "workspace",
          targetEntityId: "kept-workspace",
          mode: "add",
          access: "manage",
        },
        {
          targetProjectId: "11111111-1111-4111-8111-111111111111",
          entityType: "job",
          targetEntityId: "imported-job",
          mode: "set",
        },
      ],
      globalLinks: [{ entityType: "memory", targetEntityId: "portable-memory", access: "manage" }],
    });

    expect(getProject("11111111-1111-4111-8111-111111111111")).toMatchObject({
      name: "Imported",
      description: "Portable",
      avatar: { kind: "icon", value: "lucide:sparkles" },
    });
    expect(bulkMembership("workspace")["kept-workspace"]).toEqual([existing.id]);
    expect(getProjectLink(existing.id, "workspace", "kept-workspace")?.access).toBe("manage");
    expect(bulkMembership("job")["imported-job"]).toEqual(["11111111-1111-4111-8111-111111111111"]);
    expect(getGlobalLink("memory", "portable-memory")?.access).toBe("manage");
  });

  it("carries projects.is_pinned through snapshotProjectGraph and applyProjectGraph", () => {
    const pinned = createProject({ name: "Pinned" });
    const unpinned = createProject({ name: "Unpinned" });
    setProjectPinned(pinned.id, true);
    setProjectPinned(DEFAULT_PROJECT_ID, true);

    const graph = snapshotProjectGraph({ kind: "allProjects" });
    expect(graph.projects.find((project) => project.sourceId === DEFAULT_PROJECT_ID)?.isPinned).toBe(true);
    expect(graph.projects.find((project) => project.sourceId === pinned.id)?.isPinned).toBe(true);
    expect(graph.projects.find((project) => project.sourceId === unpinned.id)?.isPinned).toBe(false);

    // Reset target pin state, then apply onto created and existing projects.
    setProjectPinned(DEFAULT_PROJECT_ID, false);
    const createdPinnedId = "22222222-2222-4222-8222-222222222221";
    const createdUnpinnedId = "22222222-2222-4222-8222-222222222222";
    applyProjectGraph({
      projects: [
        { targetId: DEFAULT_PROJECT_ID, name: DEFAULT_PROJECT_NAME, description: null, create: false, isPinned: true },
        { targetId: createdPinnedId, name: "Restored Pinned", description: null, create: true, isPinned: true },
        { targetId: createdUnpinnedId, name: "Restored Unpinned", description: null, create: true },
      ],
      memberships: [],
    });
    expect(listPinnedProjectIds()).toEqual(expect.arrayContaining([DEFAULT_PROJECT_ID, pinned.id, createdPinnedId]));
    expect(listPinnedProjectIds()).not.toContain(createdUnpinnedId);

    // Omitting isPinned on an existing project preserves its pin state; false clears it.
    applyProjectGraph({
      projects: [{ targetId: DEFAULT_PROJECT_ID, name: DEFAULT_PROJECT_NAME, description: null, create: false }],
      memberships: [],
    });
    expect(listPinnedProjectIds()).toContain(DEFAULT_PROJECT_ID);

    applyProjectGraph({
      projects: [
        { targetId: DEFAULT_PROJECT_ID, name: DEFAULT_PROJECT_NAME, description: null, create: false, isPinned: false },
      ],
      memberships: [],
    });
    expect(listPinnedProjectIds()).not.toContain(DEFAULT_PROJECT_ID);
  });

  it("rolls project creation back when a graph membership is invalid", () => {
    expect(() =>
      applyProjectGraph({
        projects: [
          {
            targetId: "11111111-1111-4111-8111-111111111111",
            name: "Rolled back",
            description: null,
            create: true,
          },
        ],
        memberships: [
          {
            targetProjectId: "22222222-2222-4222-8222-222222222222",
            entityType: "workspace",
            targetEntityId: "workspace-a",
            mode: "set",
          },
        ],
      }),
    ).toThrow("project_not_found");
    expect(getProject("11111111-1111-4111-8111-111111111111")).toBeNull();
  });

  it("rolls a failed Projects restore back without leaving 1p.db half-empty", () => {
    const project = createProject({ name: "Keep Me" });
    linkEntity("workspace", "workspace-a", project.id);
    createManualFoldSource({
      id: "fold-keep",
      name: "Keep",
      endpointUrl: "https://keep.invalid",
      foldProjectId: "44444444-4444-4444-8444-444444444444",
    });
    replaceProjectFoldSources(project.id, ["fold-keep"]);
    const before = exportProjectsBackupState();
    const broken = structuredClone(before);
    broken.projectFoldSources!.push({ ...broken.projectFoldSources![0] });

    expect(() => restoreProjectsBackupState(broken)).toThrow();
    expect(exportProjectsBackupState()).toEqual(before);
  });

  it("rejects malformed pin state in a Projects backup", () => {
    const snapshot = exportProjectsBackupState();
    snapshot.projects[0].pinned = "yes" as never;

    expect(() => restoreProjectsBackupState(snapshot)).toThrow("invalid_project_pinned");
  });

  it("rejects malformed default Workspace state in a Projects backup", () => {
    const snapshot = exportProjectsBackupState();
    snapshot.projects[0].defaultWorkspaceId = " " as never;

    expect(() => restoreProjectsBackupState(snapshot)).toThrow("project_default_workspace_id_required");
  });

  it("rejects a backup default Workspace without its direct manage link", () => {
    const project = createProject({ name: "Broken default backup" });
    const snapshot = exportProjectsBackupState();
    const archived = snapshot.projects.find((item) => item.id === project.id)!;
    archived.defaultWorkspaceId = "workspace-primary";

    expect(() => restoreProjectsBackupState(snapshot)).toThrow("project_default_workspace_manage_link_missing");
  });

  it("rejects unsafe Project IDs before graph apply or logical restore", () => {
    expect(() =>
      applyProjectGraph({
        projects: [
          {
            targetId: "../../outside",
            name: "Unsafe",
            description: null,
            create: true,
          },
        ],
        memberships: [],
      }),
    ).toThrow("invalid_project_id");

    const snapshot = exportProjectsBackupState();
    snapshot.projects[0].id = "../../outside";
    expect(() => restoreProjectsBackupState(snapshot)).toThrow("invalid_project_id");
  });
});
