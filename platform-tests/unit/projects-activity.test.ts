import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { createProject, linkEntity, setSessionProjectId } from "player-one/plugin-sdk/projects";
import {
  projectIdForJobNotification,
  projectIdsForJobNotifications,
  projectIdForOperatorRequest,
} from "../../runtime/src/projects/notification-projects.js";
import { filterOperatorInboxJobsByProject } from "../../runtime/src/jobs/rpc-job.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "projects-activity-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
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

  it("resolves notification project ids for jobs and agent sessions", () => {
    const project = createProject({ name: "Alerts" });
    linkEntity("job", "job-alert", project.id);
    setSessionProjectId("agent:main:aa:alert", project.id);

    expect(projectIdForJobNotification("job-alert")).toBe(project.id);
    expect(projectIdsForJobNotifications(["job-alert", "missing"])).toEqual(
      new Map([["job-alert", project.id]]),
    );
    expect(projectIdForOperatorRequest({ kind: "job", jobId: "job-alert" })).toBe(project.id);
    expect(projectIdForOperatorRequest({
      kind: "agent",
      sessionKey: "agent:main:aa:alert",
    })).toBe(project.id);
    expect(projectIdForOperatorRequest({ kind: "cron", cronId: "cron-1" })).toBeUndefined();
  });
});
