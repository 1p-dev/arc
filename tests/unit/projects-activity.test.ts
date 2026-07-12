import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { createProject, linkEntity } from "../../plugin/src/projects.js";
import { filterOperatorInboxJobsByProject } from "../../plugin/src/rpc/job.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "projects-activity-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
});

afterEach(() => {
  closeEasyDb();
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("project-scoped Activity inbox", () => {
  it("filters jobs before their messages are collected and paginated", () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    linkEntity("job", "job-one", one.id);
    linkEntity("job", "job-two", two.id);
    const jobs = [{ id: "job-one" }, { id: "job-two" }];

    expect(filterOperatorInboxJobsByProject(jobs, one.id)).toEqual([{ id: "job-one" }]);
    expect(filterOperatorInboxJobsByProject(jobs, two.id)).toEqual([{ id: "job-two" }]);
    expect(filterOperatorInboxJobsByProject(jobs)).toBe(jobs);
    expect(filterOperatorInboxJobsByProject(jobs, "missing")).toEqual([]);
  });
});
