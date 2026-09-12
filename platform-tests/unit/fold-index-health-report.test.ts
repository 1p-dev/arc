/**
 * Reading 1p-dev/fold#44's index-health report off a route that already
 * existed with a different body.
 *
 * Two traps, and the second one bit. First: `GET /projects/:id/health` has
 * served status, activity, pause, queue and errors since long before #44, so
 * "is the report here" cannot be a 404 check. Second, and the reason this lane
 * exists: 0.5.57 shipped the report NESTED under an `index` key, while this
 * runtime read `unindexed` and `files_seen` at the TOP level, so mai ran a Fold
 * that had the report and swept it logging "0 with fold#44 report". Detection
 * is by shape, and the shape has two accepted layouts.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FOLD_MAI_HEALTH_BODY,
  FOLD_MAI_INDEX_BLOCK,
  FOLD_HEALTH_BODY_WITHOUT_REPORT,
  foldFlatHealthBody,
  foldMixedIndexBlock,
  foldNestedHealthBody,
} from "../helpers/fold-index-health-fixture.js";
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

describe("fold#44 index-health report, shipped shape", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the report mai actually serves, nested under `index`", async () => {
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const parsed = new URL(String(url));
      expect(parsed.pathname).toBe("/projects/p1/health");
      // The shipped paging parameters, not the ones this runtime guessed.
      expect(parsed.searchParams.get("files_offset")).toBe("0");
      expect(parsed.searchParams.get("files_limit")).toBe("200");
      expect(parsed.searchParams.get("page")).toBeNull();
      return jsonResponse(FOLD_MAI_HEALTH_BODY);
    });
    const client = new FoldClient("https://fold.example.test", "t");

    const reading = await client.getProjectIndexHealth("p1", { offset: 0, limit: 200 });

    expect(reading.supported).toBe(true);
    if (!reading.supported) {
      throw new Error("unreachable");
    }
    const report = reading.report;
    expect(report.shape).toBe("nested");
    expect(report.verdict).toBe("degraded");
    expect(report.files_seen).toBe(1045);
    expect(report.files_indexed).toBe(1023);
    expect(report.files_skipped).toBe(22);
    expect(report.files_failed).toBe(0);
    expect(report.unindexed_by_reason).toEqual({ tiny_file: 22 });
    expect(report.failed_by_stage).toEqual({});
    expect(report.unindexed).toHaveLength(3);
    expect(report.unindexed[0]).toMatchObject({
      path: "Example Drive/Jobs/2026/Feb/test-job-with-impossible-task/hello.txt",
      reason: "tiny_file",
      transient: false,
      origin: "indexer",
      failure_stage: null,
    });
    expect(report.page).toMatchObject({ offset: 0, limit: 50, total: 22, has_more: true });
    expect(report.heal_history).toEqual([]);
  });

  it("reads both job summaries, with their status and counts and no error text", () => {
    const report = readFoldIndexHealthReport(FOLD_MAI_HEALTH_BODY);
    expect(report?.last_index_job).toMatchObject({
      id: "11111111-aaaa-4bbb-8ccc-222222222222",
      status: "completed",
      processed: 0,
      failed: 1,
      total: 1,
      at: "2026-07-23T14:28:59Z",
    });
    expect(report?.last_reindex_job).toMatchObject({ status: "failed", processed: 1052, failed: 2 });
    // Fold's issue #47 keeps raw job errors off this route; nothing here may
    // invent a field for one.
    expect(Object.keys(report?.last_index_job ?? {})).not.toContain("error");
  });

  it("reads the heal history the report carries", () => {
    const report = readFoldIndexHealthReport(foldNestedHealthBody(foldMixedIndexBlock()));
    expect(report?.heal_history).toHaveLength(1);
    expect(report?.heal_history[0]).toMatchObject({ id: "heal-1", status: "completed", processed: 40 });
  });

  it("reads the transient flag, the failure stage and the origin of each file", () => {
    const report = readFoldIndexHealthReport(foldNestedHealthBody(foldMixedIndexBlock()));
    const byPath = Object.fromEntries((report?.unindexed ?? []).map((file) => [file.path, file]));
    expect(byPath["docs/pricing.md"]).toMatchObject({
      reason: "index_failed",
      failure_stage: "summary",
      transient: true,
      origin: "indexer",
    });
    expect(byPath["uploads/large-file.pdf"]).toMatchObject({ transient: false, origin: "client" });
    expect(byPath["exports/chatgpt-2026-03.json"]).toMatchObject({ transient: false, origin: "indexer" });
  });

  it("keeps an unknown key in either open map rather than dropping it", () => {
    const report = readFoldIndexHealthReport(
      foldNestedHealthBody({
        ...FOLD_MAI_INDEX_BLOCK,
        unindexed_by_reason: { tiny_file: 22, quarantined_by_policy: 4 },
        failed_by_stage: { summary: 1, unknown: 2, teleportation: 1 },
      }),
    );
    expect(report?.unindexed_by_reason).toEqual({ tiny_file: 22, quarantined_by_policy: 4 });
    expect(report?.failed_by_stage).toEqual({ summary: 1, unknown: 2, teleportation: 1 });
  });

  it("keeps an unknown per-file reason instead of dropping the file", () => {
    const report = readFoldIndexHealthReport(
      foldNestedHealthBody({
        files_seen: 1,
        unindexed_files: { files: [{ path: "x.bin", reason: "quarantined_by_policy" }], total: 1, offset: 0, limit: 50 },
      }),
    );
    expect(report?.unindexed[0]).toMatchObject({ path: "x.bin", reason: "quarantined_by_policy" });
  });

  it("pages the file list by offset, and says when a page is not the whole list", async () => {
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const parsed = new URL(String(url));
      expect(parsed.searchParams.get("files_offset")).toBe("50");
      expect(parsed.searchParams.get("files_limit")).toBe("50");
      return jsonResponse(
        foldNestedHealthBody({
          ...FOLD_MAI_INDEX_BLOCK,
          unindexed_files: {
            files: [{ path: "page-two.md", reason: "tiny_file", transient: false, origin: "indexer" }],
            total: 120,
            offset: 50,
            limit: 50,
          },
        }),
      );
    });
    const client = new FoldClient("https://fold.example.test", "t");

    const reading = await client.getProjectIndexHealth("p1", { offset: 50, limit: 50 });
    if (!reading.supported) {
      throw new Error("unreachable");
    }
    expect(reading.report.page).toMatchObject({ offset: 50, limit: 50, total: 120, has_more: true });
  });

  it("says a page is the whole list when the offset plus the page reaches the total", () => {
    const report = readFoldIndexHealthReport(
      foldNestedHealthBody({
        ...FOLD_MAI_INDEX_BLOCK,
        unindexed_files: { files: [{ path: "last.md", reason: "tiny_file" }], total: 51, offset: 50, limit: 50 },
      }),
    );
    expect(report?.page.has_more).toBe(false);
  });

  it("still reads a server that serves the same fields flat", () => {
    const report = readFoldIndexHealthReport(foldFlatHealthBody(foldMixedIndexBlock()));
    expect(report?.shape).toBe("flat");
    expect(report?.files_seen).toBe(742);
    expect(report?.files_failed).toBe(2);
    expect(report?.unindexed_by_reason).toMatchObject({ file_too_large: 17 });
    expect(report?.unindexed).toHaveLength(4);
    expect(report?.page).toMatchObject({ total: 20, has_more: true });
  });

  it("prefers the nested block when a body somehow carries both", () => {
    const report = readFoldIndexHealthReport({
      ...foldFlatHealthBody(foldMixedIndexBlock()),
      index: FOLD_MAI_INDEX_BLOCK,
    });
    expect(report?.shape).toBe("nested");
    expect(report?.files_seen).toBe(1045);
  });

  it("reports a 200 body without the report as unsupported rather than as an empty index", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse(FOLD_HEALTH_BODY_WITHOUT_REPORT));
    const client = new FoldClient("https://fold.example.test", "t");

    expect(await client.getProjectIndexHealth("p1")).toEqual({ supported: false, reason: "report_missing" });
  });

  it("ignores an `index` key that is not the report", () => {
    expect(readFoldIndexHealthReport({ ...FOLD_HEALTH_BODY_WITHOUT_REPORT, index: { name: "main" } })).toBeNull();
    expect(readFoldIndexHealthReport({ ...FOLD_HEALTH_BODY_WITHOUT_REPORT, index: "main" })).toBeNull();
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
    const report = readFoldIndexHealthReport(foldNestedHealthBody({ files_seen: 10, files_indexed: 10 }));
    expect(report).not.toBeNull();
    expect(report?.unindexed).toEqual([]);
    expect(report?.page.has_more).toBe(false);
  });

  it("drops an unindexed row with no path rather than inventing one", () => {
    const report = readFoldIndexHealthReport(
      foldNestedHealthBody({
        files_seen: 3,
        unindexed_files: { files: [{ reason: "file_too_large" }, { path: "a.json", reason: "file_too_large" }] },
      }),
    );
    expect(report?.unindexed.map((file) => file.path)).toEqual(["a.json"]);
  });

  it("reads a missing transient flag as false and a missing origin as the indexer's", () => {
    // A server that does not say it will retry has not promised to, and "we
    // never sent it" is not a claim to make on a server's behalf.
    const report = readFoldIndexHealthReport(
      foldNestedHealthBody({
        files_seen: 1,
        unindexed_files: { files: [{ path: "a.json", reason: "file_too_large" }], total: 1, offset: 0, limit: 50 },
      }),
    );
    expect(report?.unindexed[0]).toMatchObject({ transient: false, origin: "indexer", failure_stage: null });
  });
});
