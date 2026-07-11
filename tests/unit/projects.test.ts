import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DEFAULT_PROJECT_ID,
  closeDb,
  getDb,
  setDbPathForTests,
} from "../../plugin/src/db.js";
import {
  bulkMembership,
  createProject,
  deleteProject,
  getProject,
  linkEntity,
  listProjects,
  listProjectsForEntity,
  setEntityProjects,
  unlinkEntity,
  updateProject,
} from "../../plugin/src/projects.js";
import {
  sessionIndexBulkUpsert,
  sessionIndexCount,
  sessionIndexGetProjectId,
  sessionIndexList,
  sessionIndexSetProjectId,
} from "../../plugin/src/session-index.js";
import { clearJobs, deleteJob, listJobsPaged, listJobsView } from "../../plugin/src/registry.js";
import { filterSearchHitsForProject } from "../../plugin/src/rpc/search-events.js";
import { registerProjectRpcs } from "../../plugin/src/rpc/projects.js";

let directory: string;
let databasePath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "easy-projects-"));
  databasePath = join(directory, "test.db");
  setDbPathForTests(databasePath);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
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
  it("seeds the Default project and idempotently backfills existing entities", () => {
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
    db.prepare("DELETE FROM meta WHERE key = 'projects_backfill_v1'").run();

    closeDb();
    getDb();
    expect(bulkMembership("workspace")).toEqual({ "workspace-1": [DEFAULT_PROJECT_ID] });
    expect(bulkMembership("memory")).toEqual({ "memory-1": [DEFAULT_PROJECT_ID] });
    expect(bulkMembership("job")).toEqual({ "job-1": [DEFAULT_PROJECT_ID] });

    closeDb();
    getDb();
    const count = getDb().prepare("SELECT COUNT(*) AS count FROM project_links").get() as {
      count: number;
    };
    expect(count.count).toBe(3);
  });

  it("registers the complete project RPC surface and returns stable wire envelopes", async () => {
    const methods = new Map<string, (request: any) => Promise<void>>();
    registerProjectRpcs({
      registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
        methods.set(name, handler);
      },
    } as any);
    expect([...methods.keys()]).toEqual([
      "project.list",
      "project.get",
      "project.create",
      "project.update",
      "project.delete",
      "project.link",
      "project.unlink",
      "project.links.list",
      "project.links.bulk",
    ]);

    let response: { ok: boolean; payload: any } | undefined;
    await methods.get("project.create")!({
      params: { name: "RPC Project" },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response?.ok).toBe(true);
    expect(response?.payload.project).toMatchObject({ name: "RPC Project" });

    await methods.get("project.list")!({
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response?.ok).toBe(true);
    expect(response?.payload.projects).toHaveLength(2);

    await methods.get("project.get")!({
      params: { projectId: "missing" },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response).toEqual({ ok: false, payload: { error: "project_not_found" } });
  });

  it("validates CRUD and protects the Default project", () => {
    expect(() => createProject({ name: "   " })).toThrow("project_name_required");
    const created = createProject({ name: "  Launch  ", description: "  First release  " });
    expect(created.name).toBe("Launch");
    expect(created.description).toBe("First release");
    expect(getProject(created.id)?.counts).toEqual({ agent: 0, workspace: 0, memory: 0, job: 0 });

    expect(updateProject(created.id, { name: " Release ", description: " " })).toMatchObject({
      name: "Release",
      description: null,
    });
    expect(() => updateProject("missing", { name: "Nope" })).toThrow("project_not_found");
    expect(() => deleteProject("missing")).toThrow("project_not_found");
    expect(() => deleteProject(DEFAULT_PROJECT_ID)).toThrow("cannot_delete_default_project");

    deleteProject(created.id);
    expect(getProject(created.id)).toBeNull();
  });

  it("links, replaces membership, and auto-relinks Default on the last unlink", () => {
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
});
