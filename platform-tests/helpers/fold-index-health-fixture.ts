/**
 * The `GET /projects/:id/health` body Fold 0.5.57 actually serves, captured
 * from mai on 2026-09-12, plus the pieces a test needs to vary.
 *
 * It lives in one place because the shape is a FACT with one owner, and the
 * bug this whole lane exists to fix was a second, guessed copy of it: the
 * runtime read `unindexed` and `files_seen` at the top level, the shipped
 * report nests everything under `index`, and mai's sweep logged "0 with fold#44
 * report" against a server that had one. A fixture retyped per test file is how
 * that happens again.
 *
 * The capture: sample Fold project on a live Fold host, Fold 0.5.57, verdict
 * degraded, 1,045 files seen, 1,023 indexed, 22 tiny-file skips. The file rows
 * and the job rows below are its own, abbreviated only in how many of the 22
 * identical tiny-file entries are kept.
 */

/** One row of `index.unindexed_files.files`, in the server's own spelling. */
export type FoldIndexHealthFileFixture = {
  path: string;
  size: number | null;
  reason: string;
  failure_stage: string | null;
  transient: boolean;
  last_attempt: string | null;
  job_id: string | null;
  origin: string;
};

/**
 * The long-standing part of the body: every key Fold served on this route
 * before #44, and the only part a pre-0.5.57 server answers with.
 */
export const FOLD_HEALTH_BODY_WITHOUT_REPORT = {
  project: { id: "11111111-2222-4333-8444-555555555555", slug: "example-project", name: "Example Project" },
  status: "indexing_error",
  activity: "error",
  description: "Indexing stopped after an error. Check the project job logs for details.",
  pause: {
    paused: false,
    phase: "active",
    paused_at: null,
    until: null,
    automatic_resume: false,
    deferred_work: { files: true, commits: false, full_reindex: false, full_commit_sync: false },
  },
  queue: { pending: 0, running: 0, retrying: 0, paused: 0, waiting: 0, failed_last_24_hours: 1 },
  indexing: {
    in_progress: false,
    job_id: null,
    processed_items: null,
    total_items: null,
    progress_percent: null,
    last_indexed_at: null,
    token_usage: null,
  },
  errors: {
    count_last_24_hours: 1,
    last_error_at: "2026-09-12T10:09:40Z",
    issues: [
      {
        status: "indexing_error",
        description: "1 indexing job has failed in the last 24 hours. Check the project job logs for details.",
      },
    ],
  },
  checked_at: "2026-09-12T11:49:44.884122183Z",
};

/** Three of mai's twenty-two tiny-file rows, verbatim. */
export const FOLD_MAI_UNINDEXED_FILES: FoldIndexHealthFileFixture[] = [
  {
    path: "Example Drive/Jobs/2026/Feb/test-job-with-impossible-task/hello.txt",
    size: null,
    reason: "tiny_file",
    failure_stage: null,
    transient: false,
    last_attempt: "2026-07-04T13:41:16.314427431Z",
    job_id: null,
    origin: "indexer",
  },
  {
    path: "Example Drive/Jobs/2026/Mar/data-json-summary/data.json",
    size: null,
    reason: "tiny_file",
    failure_stage: null,
    transient: false,
    last_attempt: "2026-07-04T13:06:21.517073761Z",
    job_id: null,
    origin: "indexer",
  },
  {
    path: "Example Drive/Jobs/2026/Mar/data-json-summary/summary.txt",
    size: null,
    reason: "tiny_file",
    failure_stage: null,
    transient: false,
    last_attempt: "2026-07-04T13:14:21.889766954Z",
    job_id: null,
    origin: "indexer",
  },
];

/**
 * The `index` block as mai serves it: the counters, the two open maps, the
 * paged file list, the two job summaries and the heal history.
 *
 * Both job rows carry a status and counts and NO error text. That is Fold's
 * issue #47 keeping provider error bodies off a route every project member can
 * read, and it is the reason `readFoldJob` no longer builds a sentence from one.
 */
export const FOLD_MAI_INDEX_BLOCK = {
  verdict: "degraded",
  files_seen: 1045,
  files_indexed: 1023,
  files_skipped: 22,
  files_failed: 0,
  unindexed_by_reason: { tiny_file: 22 },
  failed_by_stage: {},
  unindexed_files: { files: FOLD_MAI_UNINDEXED_FILES, total: 22, offset: 0, limit: 50 },
  last_index_job: {
    id: "11111111-aaaa-4bbb-8ccc-222222222222",
    status: "completed",
    processed: 0,
    failed: 1,
    total: 1,
    created_at: "2026-07-23T14:28:57Z",
    started_at: "2026-07-23T14:28:59Z",
    completed_at: "2026-07-23T14:28:59Z",
  },
  last_reindex_job: {
    id: "11111111-aaaa-4bbb-8ccc-333333333333",
    status: "failed",
    processed: 1052,
    failed: 2,
    total: 1052,
    created_at: "2026-09-12T09:58:36Z",
    started_at: "2026-09-12T10:08:39Z",
    completed_at: "2026-09-12T10:09:40Z",
  },
  heal_history: [],
};

/** mai's whole body: the pre-#44 keys with the `index` block folded in. */
export const FOLD_MAI_HEALTH_BODY = { ...FOLD_HEALTH_BODY_WITHOUT_REPORT, index: FOLD_MAI_INDEX_BLOCK };

/**
 * A body in the SHIPPED nested layout with an `index` block of your choosing.
 *
 * Used for the cases mai's own projects do not have on hand: a transient
 * failure, a client-reported skip, a reason nobody has taught this build about.
 */
export function foldNestedHealthBody(index: Record<string, unknown>): Record<string, unknown> {
  return { ...FOLD_HEALTH_BODY_WITHOUT_REPORT, index };
}

/**
 * The same fields at the TOP level, which is the layout this runtime shipped
 * against before 0.5.57 existed.
 *
 * No Fold has ever served it. It is kept as a fallback because a server that
 * does serve it flat must still be read, and it costs one branch; these
 * fixtures are what stop that branch rotting unnoticed.
 */
export function foldFlatHealthBody(index: Record<string, unknown>): Record<string, unknown> {
  const { unindexed_files: page, ...rest } = index as { unindexed_files?: { files?: unknown[]; total?: number } };
  return {
    ...FOLD_HEALTH_BODY_WITHOUT_REPORT,
    ...rest,
    unindexed: page?.files ?? [],
    ...(page?.total === undefined ? {} : { unindexed_total: page.total }),
  };
}

/** An index block with one oversize skip, one settled failure and one transient failure. */
export function foldMixedIndexBlock(): Record<string, unknown> {
  return {
    verdict: "degraded",
    files_seen: 742,
    files_indexed: 722,
    files_skipped: 18,
    files_failed: 2,
    unindexed_by_reason: { file_too_large: 17, tiny_file: 1, index_failed: 1, summary_failed: 1 },
    failed_by_stage: { summary: 2 },
    unindexed_files: {
      files: [
        {
          path: "exports/chatgpt-2026-03.json",
          size: 40_812_345,
          reason: "file_too_large",
          failure_stage: null,
          transient: false,
          last_attempt: "2026-09-09T12:24:00Z",
          job_id: "job-1",
          origin: "indexer",
        },
        {
          path: "notes/empty.md",
          size: 3,
          reason: "tiny_file",
          failure_stage: null,
          transient: false,
          last_attempt: null,
          job_id: null,
          origin: "indexer",
        },
        {
          path: "docs/pricing.md",
          size: 9_100,
          reason: "index_failed",
          failure_stage: "summary",
          transient: true,
          last_attempt: "2026-09-09T12:30:00Z",
          job_id: "job-1",
          origin: "indexer",
        },
        {
          path: "uploads/large-file.pdf",
          size: 12_000_000,
          reason: "summary_failed",
          failure_stage: "summary",
          transient: false,
          last_attempt: "2026-09-09T12:31:00Z",
          job_id: null,
          origin: "client",
        },
      ],
      total: 20,
      offset: 0,
      limit: 50,
    },
    last_index_job: {
      id: "job-1",
      status: "completed",
      processed: 722,
      failed: 2,
      total: 724,
      created_at: "2026-09-09T12:20:00Z",
      started_at: "2026-09-09T12:21:00Z",
      completed_at: "2026-09-09T12:24:00Z",
    },
    last_reindex_job: null,
    heal_history: [
      {
        id: "heal-1",
        status: "completed",
        processed: 40,
        failed: 0,
        total: 40,
        created_at: "2026-09-11T02:00:00Z",
        started_at: "2026-09-11T02:00:05Z",
        completed_at: "2026-09-11T02:01:00Z",
      },
    ],
  };
}
