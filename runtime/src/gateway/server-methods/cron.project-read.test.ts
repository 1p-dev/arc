/**
 * Reading a project's scheduled tasks, or their runs, files nothing: a task nobody filed shows in the Default Project
 * and in no other, and its membership is left as it was. The real project store over a temporary database.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, ensureEntityLinked, listLinkedProjectEntityIds } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { cronHandlers } from "./cron.js";

const JOBS = [
  { id: "job-filed", name: "filed" },
  { id: "job-unfiled", name: "unfiled" },
];

let directory = "";
let projectId = "";
const listPage = vi.fn(async (_params: { ids?: Set<string> }) => ({ jobs: [] }));

async function call(method: "cron.list" | "cron.runs", params: Record<string, unknown>) {
  const respond = vi.fn();
  await cronHandlers[method]({
    params,
    respond: respond as never,
    context: {
      cron: { list: async () => JOBS, listPage },
      cronStorePath: join(directory, "cron", "jobs.json"),
    } as never,
    client: null,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  });
  expect(respond.mock.calls[0][0]).toBe(true);
}

const shownIn = async (id: string) => {
  listPage.mockClear();
  await call("cron.list", { projectId: id });
  return [...(listPage.mock.calls[0][0].ids ?? [])].toSorted();
};

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "cron-project-read-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  projectId = createProject({ name: "Reports" }).id;
  ensureEntityLinked("scheduled_task", "job-filed", [projectId]);
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("a project's scheduled tasks", () => {
  it("shows an unfiled task in the Default Project only", async () => {
    expect(await shownIn(projectId)).toEqual(["job-filed"]);
    expect(await shownIn(DEFAULT_PROJECT_ID)).toEqual(["job-unfiled"]);
  });

  it("files nothing when the tasks or their runs are read", async () => {
    await call("cron.list", { projectId });
    await call("cron.list", { projectId: DEFAULT_PROJECT_ID });
    await call("cron.runs", { projectId, scope: "all" });
    await call("cron.runs", { projectId: DEFAULT_PROJECT_ID, scope: "all" });
    expect(listLinkedProjectEntityIds("scheduled_task")).toEqual(["job-filed"]);
  });
});
