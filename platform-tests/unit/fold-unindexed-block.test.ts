/**
 * The two ways a block is built, and the number every surface leads with.
 *
 * The fallback branch is the one that matters most today: no Fold in the fleet
 * carries fold#44, so on 2026-09-12 EVERY instance takes it. Example Org's
 * train-the-brain is the worked example throughout -- 18 JSON exports of 2.5 to
 * 40.8 MB that Fold skipped without a record, while `/stats` reported
 * `files_skipped: 5` (2 tiny, 3 binary) and the project's health read "healthy".
 */

import { describe, expect, it } from "vitest";

import {
  buildFoldUnindexedBlockFromReport,
  buildFoldUnindexedBlockFromStats,
  describeFoldUnindexed,
  isBenignFoldUnindexedReason,
  isHealthyFoldVerdict,
} from "../../runtime/src/knowledge/fold-unindexed.js";
import type { FoldIndexHealthReport } from "../../runtime/src/knowledge/fold-client.js";

function report(overrides: Partial<FoldIndexHealthReport> = {}): FoldIndexHealthReport {
  return {
    files_seen: 742,
    files_indexed: 722,
    files_skipped: 18,
    files_failed: 2,
    unindexed: [],
    page: { page: 0, limit: 200, total: 20, has_more: false },
    last_jobs: { index: null, reindex: null },
    heal: null,
    verdict: null,
    ...overrides,
  };
}

function oversize(path: string) {
  return { path, size: 40_000_000, reason: "file_too_large", last_attempt: null, job_id: null };
}

describe("fold unindexed block, from the #44 report", () => {
  it("counts the files an operator can act on and leaves the benign ones out of the headline", () => {
    const block = buildFoldUnindexedBlockFromReport({
      projectName: "train-the-brain",
      report: report({
        unindexed: [
          ...Array.from({ length: 18 }, (_, index) => oversize(`exports/chat-${index}.json`)),
          { path: "notes/a.md", size: 3, reason: "tiny_file", last_attempt: null, job_id: null },
          { path: "notes/b.md", size: 4, reason: "tiny_file", last_attempt: null, job_id: null },
        ],
        files_skipped: 20,
        files_failed: 0,
        page: { page: 0, limit: 200, total: 20, has_more: false },
      }),
      checkedAt: "2026-09-12T09:00:00Z",
    });

    expect(block.actionable).toBe(18);
    expect(block.byReason).toEqual({ file_too_large: 18, tiny_file: 2 });
    expect(block.byReasonComplete).toBe(true);
    expect(block.source).toBe("health_report");
    expect(block.summary).toBe("18 files not indexed in train-the-brain: 18 over the size limit.");
    expect(block.verdict).toBe("degraded");
  });

  it("does not count a failed file twice when it is already in the list", () => {
    const block = buildFoldUnindexedBlockFromReport({
      projectName: "corpus",
      report: report({
        files_seen: 100,
        files_indexed: 98,
        files_skipped: 0,
        files_failed: 2,
        unindexed: [
          { path: "a.md", size: 10, reason: "summary_failed", last_attempt: null, job_id: null },
          { path: "b.md", size: 10, reason: "embedding_failed", last_attempt: null, job_id: null },
        ],
        page: { page: 0, limit: 200, total: 2, has_more: false },
      }),
    });

    expect(block.actionable).toBe(2);
    expect(block.unaccounted).toBe(0);
  });

  it("counts a list too long to classify from one page in full", () => {
    const files = Array.from({ length: 200 }, (_, index) => oversize(`big-${index}.json`));
    const block = buildFoldUnindexedBlockFromReport({
      projectName: "corpus",
      report: report({
        files_seen: 1_000,
        files_indexed: 500,
        files_skipped: 500,
        files_failed: 0,
        unindexed: files,
        page: { page: 0, limit: 200, total: 500, has_more: true },
      }),
    });

    expect(block.byReasonComplete).toBe(false);
    expect(block.actionable).toBe(500);
    expect(block.hasMore).toBe(true);
  });

  it("is quiet when everything Fold can index is indexed", () => {
    const block = buildFoldUnindexedBlockFromReport({
      projectName: "clean",
      report: report({
        files_seen: 50,
        files_indexed: 50,
        files_skipped: 0,
        files_failed: 0,
        unindexed: [],
        page: { page: 0, limit: 200, total: 0, has_more: false },
      }),
    });

    expect(block.actionable).toBe(0);
    expect(block.verdict).toBe("healthy");
    expect(block.summary).toBe("Everything Fold can index in clean is indexed.");
  });
});

describe("fold unindexed block, from stats and status on today's Fold", () => {
  it("finds the 18 files Fold never recorded, from the gap its own numbers leave", () => {
    const block = buildFoldUnindexedBlockFromStats({
      projectName: "train-the-brain",
      stats: {
        project_id: "p1",
        project_slug: "train-the-brain",
        total_memories: 10_000,
        memories_by_type: {},
        memories_by_source: {},
        total_links: 0,
        total_vectors: 10_000,
        files_skipped: 5,
        skipped_by_reason: { tiny_file: 2, binary_file: 3 },
      },
      status: {
        health: { status: "healthy" },
        filesystem: { root_exists: true, indexable_files_estimate: 745, indexed_files_count: 722 },
      },
      lastJob: null,
      checkedAt: "2026-09-12T09:00:00Z",
    });

    // 745 seen - 722 indexed - 5 reported skips = 18. Exactly the oversize files
    // this Fold does not record at all.
    expect(block.unaccounted).toBe(18);
    expect(block.actionable).toBe(18);
    expect(block.source).toBe("stats_status");
    expect(block.files).toEqual([]);
    expect(block.summary).toBe("18 files not indexed in train-the-brain: 18 Fold saw but did not index or report.");
    // Fold's own word was "healthy". This runtime's reading is not.
    expect(block.verdict).toBe("degraded");
  });

  it("counts the last job's per-file failures and does not double them into the gap", () => {
    const block = buildFoldUnindexedBlockFromStats({
      projectName: "corpus",
      stats: {
        project_id: "p1",
        project_slug: "corpus",
        total_memories: 10,
        memories_by_type: {},
        memories_by_source: {},
        total_links: 0,
        total_vectors: 10,
        files_skipped: 0,
        skipped_by_reason: {},
      },
      status: { filesystem: { indexable_files_estimate: 100, indexed_files_count: 98 } },
      lastJob: { failed_items: 2 },
    });

    expect(block.failed).toBe(2);
    expect(block.unaccounted).toBe(0);
    expect(block.actionable).toBe(2);
  });

  it("stays quiet when the only skips are benign", () => {
    const block = buildFoldUnindexedBlockFromStats({
      projectName: "notes",
      stats: {
        project_id: "p1",
        project_slug: "notes",
        total_memories: 40,
        memories_by_type: {},
        memories_by_source: {},
        total_links: 0,
        total_vectors: 40,
        files_skipped: 5,
        skipped_by_reason: { tiny_file: 2, binary_file: 3 },
      },
      status: { health: { status: "healthy" }, filesystem: { indexable_files_estimate: 45, indexed_files_count: 40 } },
      lastJob: { failed_items: 0 },
    });

    expect(block.actionable).toBe(0);
    expect(block.verdict).toBe("healthy");
    // The benign counts are still carried; they simply do not raise anything.
    expect(block.skipped).toBe(5);
    expect(block.byReason).toEqual({ tiny_file: 2, binary_file: 3 });
  });

  it("leaves the gap unknown rather than guessing when the server gives no filesystem counts", () => {
    const block = buildFoldUnindexedBlockFromStats({
      projectName: "remote",
      stats: null,
      // A github project: fold reports `filesystem: null`.
      status: { health: { status: "healthy" }, filesystem: null },
      lastJob: null,
    });

    expect(block.unaccounted).toBeNull();
    expect(block.actionable).toBe(0);
    expect(block.seen).toBeNull();
  });
});

describe("an index Fold calls unhealthy", () => {
  /**
   * On mai several sources read verdict "unhealthy" with every count at zero,
   * and the summary beside them said "Everything Fold can index in X is
   * indexed" -- the surface contradicting itself on one line. Fold's unhealthy
   * means its root is not mounted into the container or its vector collection
   * is missing, and no amount of indexing fixes either, so completeness is
   * exactly the claim that must not be made.
   */
  function unhealthy(issues: string[], status = "unhealthy") {
    return buildFoldUnindexedBlockFromStats({
      projectName: "coordinator",
      stats: null,
      status: { health: { status, issues }, filesystem: null },
      lastJob: null,
    });
  }

  it("says what Fold says, and never claims completeness", () => {
    const block = unhealthy(["Project root path does not exist: /data/projects/coordinator"]);

    expect(block.actionable).toBe(0);
    expect(block.verdict).toBe("unhealthy");
    expect(block.healthIssue).toBe("Project root path does not exist: /data/projects/coordinator");
    expect(block.summary).toBe(
      "Fold reports this index unhealthy: Project root path does not exist: /data/projects/coordinator.",
    );
    expect(block.summary).not.toContain("is indexed");
  });

  it("uses Fold's own word, so degraded does not read as unhealthy", () => {
    expect(unhealthy(["1 jobs paused (waiting for resources)"], "degraded").summary).toBe(
      "Fold reports this index degraded: 1 jobs paused (waiting for resources).",
    );
  });

  it("still says something when Fold names no issue", () => {
    expect(unhealthy([]).summary).toBe("Fold reports this index unhealthy.");
  });

  it("keeps the unhealthy verdict even when this runtime also counted unindexed files", () => {
    const block = buildFoldUnindexedBlockFromStats({
      projectName: "coordinator",
      stats: null,
      status: {
        health: { status: "unhealthy", issues: ["Vector collection not found in Qdrant"] },
        filesystem: { indexable_files_estimate: 100, indexed_files_count: 60 },
      },
      lastJob: null,
    });

    // Counted files win the SENTENCE -- they are the actionable thing -- but the
    // verdict stays Fold's, because "degraded" would understate a missing
    // collection that more indexing cannot fix.
    expect(block.actionable).toBe(40);
    expect(block.verdict).toBe("unhealthy");
    expect(block.summary).toContain("40 files not indexed in coordinator");
  });

  it("claims completeness only when Fold actually says the index is well", () => {
    expect(unhealthy([], "healthy").summary).toBe("Everything Fold can index in coordinator is indexed.");
    expect(unhealthy([], "ready").summary).toBe("Everything Fold can index in coordinator is indexed.");
  });

  it("keeps saying so on a server that carries the fold#44 report", () => {
    const block = buildFoldUnindexedBlockFromReport({
      projectName: "coordinator",
      report: report({
        files_seen: 0,
        files_indexed: 0,
        files_skipped: 0,
        files_failed: 0,
        unindexed: [],
        page: { page: 0, limit: 200, total: 0, has_more: false },
        verdict: "unhealthy",
      }),
    });

    expect(block.actionable).toBe(0);
    expect(block.summary).toBe("Fold reports this index unhealthy.");
  });
});

describe("the sentence", () => {
  it("names the biggest reason first and pluralises one file correctly", () => {
    expect(
      describeFoldUnindexed({
        projectName: "corpus",
        actionable: 1,
        byReason: { summary_failed: 1 },
        source: "health_report",
        unaccounted: 0,
      }),
    ).toBe("1 file not indexed in corpus: 1 that failed to summarise.");
  });

  it("orders reasons by size", () => {
    expect(
      describeFoldUnindexed({
        projectName: "corpus",
        actionable: 20,
        byReason: { summary_failed: 2, file_too_large: 18, tiny_file: 9 },
        source: "health_report",
        unaccounted: 0,
      }),
    ).toBe("20 files not indexed in corpus: 18 over the size limit, 2 that failed to summarise.");
  });
});

describe("Fold's verdict words", () => {
  it("treats healthy and ready as well, and everything else as not", () => {
    expect(isHealthyFoldVerdict("healthy")).toBe(true);
    expect(isHealthyFoldVerdict("ready")).toBe(true);
    expect(isHealthyFoldVerdict("HEALTHY")).toBe(true);
    expect(isHealthyFoldVerdict("degraded")).toBe(false);
    expect(isHealthyFoldVerdict("unhealthy")).toBe(false);
    expect(isHealthyFoldVerdict("indexing_error")).toBe(false);
  });
});

describe("benign reasons", () => {
  it("classifies the four reasons nobody need act on", () => {
    for (const reason of ["tiny_file", "no_chunks", "binary_file", "excluded_by_pattern"]) {
      expect(isBenignFoldUnindexedReason(reason)).toBe(true);
    }
    for (const reason of ["file_too_large", "summary_failed", "embedding_failed", "something_new"]) {
      expect(isBenignFoldUnindexedReason(reason)).toBe(false);
    }
  });
});
