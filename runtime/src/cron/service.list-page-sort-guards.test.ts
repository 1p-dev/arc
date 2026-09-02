import { describe, expect, it } from "vitest";
import { createMockCronStateForJobs } from "./service.test-harness.js";
import { listPage } from "./service/ops.js";
import type { CronJob } from "./types.js";

function createBaseJob(overrides?: Partial<CronJob>): CronJob {
  return {
    id: "job-1",
    name: "job",
    enabled: true,
    schedule: { kind: "cron", expr: "*/5 * * * *", tz: "UTC" },
    sessionTarget: "main",
    wakeMode: "now",
    payload: { kind: "systemEvent", text: "tick" },
    state: { nextRunAtMs: Date.parse("2026-02-27T15:30:00.000Z") },
    createdAtMs: Date.parse("2026-02-27T15:00:00.000Z"),
    updatedAtMs: Date.parse("2026-02-27T15:05:00.000Z"),
    ...overrides,
  };
}

describe("cron listPage sort guards", () => {
  it("does not throw when sorting by name with malformed name fields", async () => {
    const jobs = [
      createBaseJob({ id: "job-a", name: undefined as unknown as string }),
      createBaseJob({ id: "job-b", name: "beta" }),
    ];
    const state = createMockCronStateForJobs({ jobs });

    const page = await listPage(state, { sortBy: "name", sortDir: "asc" });
    expect(page.jobs).toHaveLength(2);
  });

  it("does not throw when tie-break sorting encounters missing ids", async () => {
    const nextRunAtMs = Date.parse("2026-02-27T15:30:00.000Z");
    const jobs = [
      createBaseJob({
        id: undefined as unknown as string,
        name: "alpha",
        state: { nextRunAtMs },
      }),
      createBaseJob({
        id: undefined as unknown as string,
        name: "alpha",
        state: { nextRunAtMs },
      }),
    ];
    const state = createMockCronStateForJobs({ jobs });

    const page = await listPage(state, { sortBy: "nextRunAtMs", sortDir: "asc" });
    expect(page.jobs).toHaveLength(2);
  });

  it("filters by allowed project job ids before paging", async () => {
    const state = createMockCronStateForJobs({
      jobs: [
        createBaseJob({ id: "project-job", name: "Project job" }),
        createBaseJob({ id: "other-job", name: "Other job" }),
      ],
    });

    const page = await listPage(state, { ids: new Set(["project-job"]), limit: 1 });
    expect(page.jobs.map((job) => job.id)).toEqual(["project-job"]);
    expect(page.total).toBe(1);
    expect(page.hasMore).toBe(false);
    expect(page.summary).toEqual({
      total: 1,
      enabledCount: 1,
      runningCount: 0,
      nextRunAtMs: Date.parse("2026-02-27T15:30:00.000Z"),
    });
  });

  it("keeps the scope summary independent from result filters and pagination", async () => {
    const state = createMockCronStateForJobs({
      jobs: [
        createBaseJob({ id: "enabled-job", name: "Enabled match" }),
        createBaseJob({
          id: "disabled-job",
          name: "Disabled match",
          enabled: false,
          state: {},
        }),
        createBaseJob({ id: "other-job", name: "Other" }),
      ],
    });

    const page = await listPage(state, {
      ids: new Set(["enabled-job", "disabled-job"]),
      query: "match",
      enabled: "disabled",
      limit: 1,
    });

    expect(page.jobs.map((job) => job.id)).toEqual(["disabled-job"]);
    expect(page.total).toBe(1);
    expect(page.summary).toEqual({
      total: 2,
      enabledCount: 1,
      runningCount: 0,
      nextRunAtMs: Date.parse("2026-02-27T15:30:00.000Z"),
    });
  });
});
