import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { SearchIndexerStatus } from "@/gateway/jobsApi";
import {
  INDEX_POLL_ACTIVE_MS,
  INDEX_POLL_IDLE_MS,
  PROGRESS_STALE_MS,
  documentGroups,
  indexHealth,
  pollIntervalFor,
  progressHealth,
  runElapsedMs,
} from "@/pages/admin/search/index-health";

const NOW = Date.parse("2026-08-17T12:00:00.000Z");

function status(patch: Partial<SearchIndexerStatus> = {}): SearchIndexerStatus {
  return { configured: true, ok: true, ...patch };
}

function running(patch: Record<string, unknown> = {}) {
  return {
    runs: {
      total: 1,
      successful: 0,
      failed: 0,
      latest: {
        status: "running",
        runType: "full",
        startedAt: new Date(NOW - 60_000).toISOString(),
        ...patch,
      },
    },
  } as Partial<SearchIndexerStatus>;
}

describe("progressHealth", () => {
  it("reads a fresh stamp as beating", () => {
    const health = progressHealth(
      { progressAt: new Date(NOW - 4_000).toISOString() },
      NOW,
    );
    expect(health).toEqual({ kind: "beating", agoMs: 4_000 });
  });

  it("calls a run quiet only once its last report is genuinely old", () => {
    expect(progressHealth({ progressAt: new Date(NOW - PROGRESS_STALE_MS + 1_000).toISOString() }, NOW).kind)
      .toBe("beating");
    expect(progressHealth({ progressAt: new Date(NOW - PROGRESS_STALE_MS - 1_000).toISOString() }, NOW).kind)
      .toBe("quiet");
  });

  // Runs begun before the indexer could report progress carry no stamp. An
  // absent instrument is its own answer; reading it as a stall is the mistake
  // that produced a false stall report on a healthy run (issue #402).
  it("keeps a missing stamp distinct from a stalled one", () => {
    expect(progressHealth({}, NOW)).toEqual({ kind: "unreported" });
    expect(progressHealth({ progressAt: "not a date" }, NOW)).toEqual({ kind: "unreported" });
    expect(progressHealth(null, NOW)).toEqual({ kind: "unreported" });
  });
});

describe("indexHealth", () => {
  it("leads with the reason it cannot work before any run detail", () => {
    expect(indexHealth(status({ configured: false }), NOW, false)).toMatchObject({
      tone: "warn",
      label: "Not set up",
    });
    expect(indexHealth(status({ ok: false, error: "connect ECONNREFUSED" }), NOW, false)).toMatchObject({
      tone: "bad",
      label: "Unreachable",
      detail: "connect ECONNREFUSED",
    });
  });

  it("calls a moving run healthy however long it has been going", () => {
    // Seven minutes in, still reporting: a real full reindex here runs that
    // long, so elapsed time must not make it look sick.
    const longRun = status(running({
      startedAt: new Date(NOW - 7 * 60_000).toISOString(),
      progressAt: new Date(NOW - 2_000).toISOString(),
    }));
    expect(indexHealth(longRun, NOW, false)).toMatchObject({ tone: "ok", label: "Indexing now" });
  });

  it("warns only when the run itself goes quiet", () => {
    const quiet = status(running({ progressAt: new Date(NOW - PROGRESS_STALE_MS - 5_000).toISOString() }));
    expect(indexHealth(quiet, NOW, false)).toMatchObject({ tone: "warn", label: "Working, but quiet" });
  });

  it("surfaces a failed last run when nothing is going", () => {
    const failed = status({
      runs: { total: 1, successful: 0, failed: 1, latest: { status: "failed", errorText: "boom" } },
    });
    expect(indexHealth(failed, NOW, false)).toMatchObject({ tone: "bad", detail: "boom" });
  });

  // A check that did not come back is not an outage. The 0.3.244 shakedown read
  // a dead index off this line while the indexer was answering the same URL in
  // 223-728 ms (abnormality 16), so a stale reading has to say so rather than
  // either claim health or claim a failure.
  it("says the status is unavailable, with the last good reading's age, on a timed-out probe", () => {
    const timedOut = status({
      stale: true,
      probe: "timeout",
      ageMs: 125_000,
      documents: { total: 1200 },
      runs: { total: 50, successful: 50, failed: 0 },
    });

    expect(indexHealth(timedOut, NOW, false)).toEqual({
      tone: "warn",
      label: "Status unavailable",
      detail: "The last check did not come back. Showing the reading from 2m 5s ago.",
    });
  });

  it("still calls a genuine outage an outage, timeout or not", () => {
    // No reading to stand on: the runtime says ok:false and names the probe,
    // and the page must not soften that into the stale line above.
    const down = status({
      ok: false,
      probe: "timeout",
      error: "search_indexer_timeout: GET /admin/status did not respond within 10000ms",
    });

    expect(indexHealth(down, NOW, false)).toMatchObject({ tone: "bad", label: "Unreachable" });
  });

  it("distinguishes checking from unknown", () => {
    expect(indexHealth(null, NOW, true).label).toBe("Checking…");
    expect(indexHealth(null, NOW, false).label).toBe("Unknown");
  });
});

describe("pollIntervalFor", () => {
  it("chases a live run and backs off when idle", () => {
    expect(pollIntervalFor(status(running()))).toBe(INDEX_POLL_ACTIVE_MS);
    expect(pollIntervalFor(status())).toBe(INDEX_POLL_IDLE_MS);
    expect(pollIntervalFor(null)).toBe(INDEX_POLL_IDLE_MS);
  });

  it("keeps the idle rate far cheaper than the active one", () => {
    expect(INDEX_POLL_IDLE_MS).toBeGreaterThanOrEqual(INDEX_POLL_ACTIVE_MS * 5);
  });
});

describe("runElapsedMs", () => {
  it("runs live while going and freezes once finished", () => {
    expect(runElapsedMs({ startedAt: new Date(NOW - 5_000).toISOString() }, NOW)).toBe(5_000);
    expect(runElapsedMs({
      startedAt: new Date(NOW - 60_000).toISOString(),
      finishedAt: new Date(NOW - 30_000).toISOString(),
    }, NOW)).toBe(30_000);
    expect(runElapsedMs({}, NOW)).toBeNull();
  });
});

describe("documentGroups", () => {
  it("orders by size, names types for people and shares to 1", () => {
    const groups = documentGroups(status({
      documents: { total: 30, byType: { workspace_file: 5, session: 20, other_thing: 5, empty: 0 } },
    }));
    expect(groups.map((g) => g.label)).toEqual(["Chats", "Workspace files", "Other thing"]);
    expect(groups[0].count).toBe(20);
    expect(groups.reduce((sum, g) => sum + g.share, 0)).toBeCloseTo(1);
  });

  it("has nothing to draw without documents", () => {
    expect(documentGroups(status())).toEqual([]);
  });
});

// The page must not become a background load: the poll has to be torn down
// when the operator leaves it, which is what useVisiblePolling guarantees.
describe("polling stays scoped to the open page", () => {
  it("drives the refresh through useVisiblePolling, gated on the visible tabs", () => {
    const src = readFileSync("src/pages/admin/AdminSearch.tsx", "utf8");
    expect(src).toContain("useVisiblePolling(");
    expect(src).toMatch(/useVisiblePolling\(\s*loadSearchStatus,\s*status === "connected" && watchingIndex/);
    expect(src).toContain("pollIntervalFor(searchStatus)");
    // No hand-rolled timer that would outlive the page.
    expect(src).not.toContain("setInterval(");
  });
});
