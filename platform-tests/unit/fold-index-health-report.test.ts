/**
 * Reading 1p-dev/fold#44's index-health report off a route that already
 * existed with a different body.
 *
 * The trap this pins: `GET /projects/:id/health` has served status, activity,
 * pause, queue and errors since long before #44, so "is the report here" cannot
 * be a 404 check. Every Fold in the fleet on 2026-09-12 (0.5.50 through 0.5.55)
 * answers that route 200 with no report in it, and reading a missing report as
 * an empty one would tell an operator that nothing is unindexed on exactly the
 * servers that cannot say.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { FoldClient, readFoldIndexHealthReport } from "../../runtime/src/knowledge/fold-client.js";

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** The body every Fold in the fleet serves today: no #44 fields anywhere in it. */
const PRE_44_HEALTH_BODY = {
  project: { id: "p1", slug: "train-the-brain", name: "Train the brain" },
  status: "ready",
  activity: "idle",
  description: "Ready",
  pause: { paused: false, phase: "active", paused_at: null, until: null, automatic_resume: false },
  queue: { pending: 0, running: 0, retrying: 0, paused: 0, waiting: 0, failed_last_24_hours: 0 },
  indexing: { in_progress: false, job_id: null, progress_percent: null, last_indexed_at: "2026-09-10T00:00:00Z" },
  errors: { count_last_24_hours: 0, last_error_at: null, issues: [] },
  checked_at: "2026-09-12T00:00:00Z",
};

const WITH_44_HEALTH_BODY = {
  ...PRE_44_HEALTH_BODY,
  files_seen: 742,
  files_indexed: 722,
  files_skipped: 18,
  files_failed: 2,
  unindexed: [
    {
      path: "exports/chatgpt-2026-03.json",
      size: 40_812_345,
      reason: "file_too_large",
      last_attempt: "2026-09-09T12:24:00Z",
      job_id: "job-1",
    },
    { path: "notes/empty.md", size: 3, reason: "tiny_file", last_attempt: null, job_id: null },
    { path: "docs/pricing.md", size: 9_100, reason: "summary_failed", last_attempt: "2026-09-09T12:30:00Z", job_id: "job-1" },
  ],
  unindexed_total: 20,
  last_jobs: {
    index: { id: "job-1", at: "2026-09-09T12:24:00Z", processed: 722, failed: 2 },
    reindex: null,
  },
  heal: { runs: 1 },
  verdict: "degraded",
};

describe("fold#44 index-health report", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the report when the server carries it", async () => {
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const parsed = new URL(String(url));
      expect(parsed.pathname).toBe("/projects/p1/health");
      expect(parsed.searchParams.get("limit")).toBe("200");
      return jsonResponse(WITH_44_HEALTH_BODY);
    });
    const client = new FoldClient("https://fold.example.test", "t");

    const reading = await client.getProjectIndexHealth("p1", { page: 0, limit: 200 });

    expect(reading.supported).toBe(true);
    if (!reading.supported) {
      throw new Error("unreachable");
    }
    expect(reading.report.files_seen).toBe(742);
    expect(reading.report.files_failed).toBe(2);
    expect(reading.report.unindexed).toHaveLength(3);
    expect(reading.report.unindexed[0]).toMatchObject({
      path: "exports/chatgpt-2026-03.json",
      size: 40_812_345,
      reason: "file_too_large",
    });
    expect(reading.report.page.total).toBe(20);
    expect(reading.report.page.has_more).toBe(true);
    expect(reading.report.verdict).toBe("degraded");
    expect(reading.report.last_jobs.index).toMatchObject({ id: "job-1", processed: 722, failed: 2 });
  });

  it("reports a 200 body without the report as unsupported rather than as an empty index", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse(PRE_44_HEALTH_BODY));
    const client = new FoldClient("https://fold.example.test", "t");

    const reading = await client.getProjectIndexHealth("p1");

    expect(reading).toEqual({ supported: false, reason: "report_missing" });
  });

  it("reports a 404 from a server without the route as unsupported", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse({ error: { message: "not found" } }, 404));
    const client = new FoldClient("https://fold.example.test", "t");

    expect(await client.getProjectIndexHealth("p1")).toEqual({ supported: false, reason: "route_missing" });
  });

  it("throws on a failure that is not a missing route, so an outage is never read as clean", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse({ error: { message: "boom" } }, 500));
    const client = new FoldClient("https://fold.example.test", "t");

    await expect(client.getProjectIndexHealth("p1")).rejects.toThrow(/500/u);
  });

  it("accepts a report whose only marker is the counts, with no list yet", () => {
    const report = readFoldIndexHealthReport({ ...PRE_44_HEALTH_BODY, files_seen: 10, files_indexed: 10 });
    expect(report).not.toBeNull();
    expect(report?.unindexed).toEqual([]);
    expect(report?.page.has_more).toBe(false);
  });

  it("drops an unindexed row with no path rather than inventing one", () => {
    const report = readFoldIndexHealthReport({
      files_seen: 3,
      unindexed: [{ reason: "file_too_large" }, { path: "a.json", reason: "file_too_large" }],
    });
    expect(report?.unindexed.map((file) => file.path)).toEqual(["a.json"]);
  });

  it("keeps an unknown reason instead of dropping the file", () => {
    const report = readFoldIndexHealthReport({
      files_seen: 1,
      unindexed: [{ path: "x.bin", reason: "quarantined_by_policy" }],
    });
    expect(report?.unindexed[0]?.reason).toBe("quarantined_by_policy");
  });
});
