/**
 * The search documents the indexer ships (chunk 20 pins, 2026-08-30).
 *
 * `buildWorkspaceFileSearchScope` has two suites; the other three exports had
 * none at all, and they decide what a job, a task and a workspace file look
 * like inside the FTS5 index -- the document id, the scope key the indexer
 * replaces whole, and the tags a filtered search matches on. A drift in any of
 * those is invisible until a search stops finding something.
 *
 * The job- and workspace-store readers are doubled at the REAL runtime modules,
 * not at their `player-one/plugin-sdk/*` seams, so the same doubles bite after
 * `search-documents.ts` moves and imports them directly.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Fixture = {
  job: Record<string, unknown> | null;
  runs: Array<Record<string, unknown>>;
  tasks: Array<Record<string, unknown>>;
  activities: Array<Record<string, unknown>>;
  workspaces: Array<{ id: string; localPath?: string }>;
};

const fixture: Fixture = {
  job: null,
  runs: [],
  tasks: [],
  activities: [],
  workspaces: [],
};

vi.mock("../../runtime/src/jobs/store/jobs.js", () => ({
  getJob: async () => fixture.job,
}));
vi.mock("../../runtime/src/jobs/store/runs.js", () => ({
  listRuns: async () => fixture.runs,
}));
vi.mock("../../runtime/src/jobs/store/tasks.js", () => ({
  listTasks: async () => fixture.tasks,
}));
vi.mock("../../runtime/src/jobs/store/activities.js", () => ({
  listActivities: async () => fixture.activities,
}));
vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceGet: async (id: string) => fixture.workspaces.find((w) => w.id === id) ?? null,
  workspaceList: async () => fixture.workspaces,
}));

const {
  buildJobSearchDocuments,
  buildTaskSearchDocuments,
  findOwningWorkspaceIdForLocalPath,
} = await import("../../runtime/src/search/search-documents.js");

beforeEach(() => {
  fixture.job = null;
  fixture.runs = [];
  fixture.tasks = [];
  fixture.activities = [];
  fixture.workspaces = [];
});

function job(overrides: Record<string, unknown> = {}) {
  return {
    id: "job-1",
    title: "Migrate the indexer",
    shortDescription: "One line",
    description: "The long description",
    status: "running",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-02T00:00:00.000Z",
    workspaces: [],
    team: { members: [] },
    ...overrides,
  };
}

describe("buildJobSearchDocuments", () => {
  it("returns nothing for a job that does not exist", async () => {
    expect(await buildJobSearchDocuments("missing")).toEqual([]);
  });

  it("builds one document keyed on the job, with its status as a tag", async () => {
    fixture.job = job();
    const [doc, ...rest] = await buildJobSearchDocuments("job-1");

    expect(rest).toEqual([]);
    expect(doc).toMatchObject({
      id: "job:job-1",
      type: "job",
      source_id: "job-1",
      title: "Migrate the indexer",
      // The scope key is what the indexer replaces whole; a job's documents are
      // its own scope, so a rebuild of one job never touches another's.
      scope_key: "job:job-1",
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-02T00:00:00.000Z",
      job_id: "job-1",
      tags: ["job", "running"],
    });
    expect(doc.body).toContain("One line");
    expect(doc.body).toContain("The long description");
  });

  it("titles an untitled job by its id and drops an empty status from the tags", async () => {
    fixture.job = job({ title: "", status: "" });
    const [doc] = await buildJobSearchDocuments("job-1");

    expect(doc.title).toBe("job-1");
    expect(doc.tags).toEqual(["job"]);
  });

  it("carries the workspaces, the team and the runs into the searchable body", async () => {
    fixture.job = job({
      workspaces: [{ label: "Docs", uri: "gdrive://docs", provider: "gdrive", mountPath: "/mnt/docs" }],
      team: { members: [{ agentId: "writer", role: "worker", capabilities: ["prose"] }] },
    });
    fixture.runs = [{ id: "run-1", status: "done", startedAt: "2026-08-01T01:00:00.000Z" }];
    const [doc] = await buildJobSearchDocuments("job-1");

    expect(doc.body).toContain("Docs");
    expect(doc.body).toContain("gdrive://docs");
    expect(doc.body).toContain("writer");
    expect(doc.body).toContain("prose");
    expect(doc.body).toContain("Runs:");
  });
});

describe("buildTaskSearchDocuments", () => {
  it("returns nothing when the job has no tasks", async () => {
    fixture.job = job();
    expect(await buildTaskSearchDocuments("job-1")).toEqual([]);
  });

  it("builds one document per task, all under the job's task scope", async () => {
    fixture.job = job();
    fixture.runs = [{ id: "run-1", status: "done" }];
    fixture.tasks = [
      {
        id: "task-1",
        jobId: "job-1",
        runId: "run-1",
        title: "Write the pins",
        description: "cover the three exports",
        status: "done",
        assignedTo: "writer",
        createdAt: "2026-08-01T02:00:00.000Z",
        completedAt: "2026-08-01T03:00:00.000Z",
      },
      { id: "task-2", jobId: "job-1", runId: "run-1", title: "", status: "pending", createdAt: "2026-08-01T02:30:00.000Z" },
    ];
    const docs = await buildTaskSearchDocuments("job-1");

    expect(docs).toHaveLength(2);
    expect(docs[0]).toMatchObject({
      id: "task:task-1",
      type: "task",
      source_id: "task-1",
      title: "Write the pins",
      // Every task of a job shares ONE scope, so a task list is replaced as a
      // set and a deleted task disappears from the index.
      scope_key: "job_tasks:job-1",
      job_id: "job-1",
      run_id: "run-1",
      task_id: "task-1",
      agent_id: "writer",
      tags: ["task", "done", "writer"],
    });
    expect(docs[1]).toMatchObject({ id: "task:task-2", title: "task-2", tags: ["task", "pending"] });
    expect(docs[1].agent_id).toBeUndefined();
  });

  it("takes the newest of the task's own timestamps and its activities as updated_at", async () => {
    fixture.job = job();
    fixture.tasks = [{
      id: "task-1",
      jobId: "job-1",
      runId: "run-1",
      title: "T",
      status: "done",
      createdAt: "2026-08-01T00:00:00.000Z",
      claimedAt: "2026-08-01T01:00:00.000Z",
      completedAt: "2026-08-01T02:00:00.000Z",
    }];
    fixture.activities = [
      { taskId: "task-1", timestamp: "2026-08-01T04:00:00.000Z", message: "the latest word" },
      { taskId: "task-1", timestamp: "2026-08-01T03:00:00.000Z", message: "earlier" },
      { taskId: "other", timestamp: "2026-08-09T00:00:00.000Z", message: "another task's" },
    ];
    const [doc] = await buildTaskSearchDocuments("job-1");

    expect(doc.updated_at).toBe("2026-08-01T04:00:00.000Z");
    expect(doc.body).toContain("the latest word");
    // Another task's activity must not leak into this one's body or timestamp.
    expect(doc.body).not.toContain("another task's");
  });
});

describe("findOwningWorkspaceIdForLocalPath", () => {
  it("answers null when no workspace contains the path", async () => {
    fixture.workspaces = [{ id: "ws-a", localPath: "/srv/alpha" }];
    expect(await findOwningWorkspaceIdForLocalPath("/srv/beta/file.md")).toBeNull();
  });

  it("matches the workspace root itself and anything beneath it", async () => {
    fixture.workspaces = [{ id: "ws-a", localPath: "/srv/alpha" }];
    expect(await findOwningWorkspaceIdForLocalPath("/srv/alpha")).toBe("ws-a");
    expect(await findOwningWorkspaceIdForLocalPath("/srv/alpha/notes/x.md")).toBe("ws-a");
  });

  it("prefers the deepest root when workspaces nest", async () => {
    fixture.workspaces = [
      { id: "outer", localPath: "/srv/alpha" },
      { id: "inner", localPath: "/srv/alpha/nested" },
    ];
    expect(await findOwningWorkspaceIdForLocalPath("/srv/alpha/nested/x.md")).toBe("inner");
    expect(await findOwningWorkspaceIdForLocalPath("/srv/alpha/other/x.md")).toBe("outer");
  });

  it("does not treat a sibling with a shared name prefix as a parent", async () => {
    // `/srv/alpha-2` starts with `/srv/alpha`, and a prefix test without the
    // separator would hand that file to the wrong workspace -- which in the
    // index means one tenant's file filed under another's workspace id.
    fixture.workspaces = [{ id: "ws-a", localPath: "/srv/alpha" }];
    expect(await findOwningWorkspaceIdForLocalPath("/srv/alpha-2/x.md")).toBeNull();
  });

  it("ignores a workspace with no local path", async () => {
    fixture.workspaces = [{ id: "cloud-only" }, { id: "ws-a", localPath: "/srv/alpha" }];
    expect(await findOwningWorkspaceIdForLocalPath("/srv/alpha/x.md")).toBe("ws-a");
  });
});
