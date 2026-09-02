/**
 * The derived-state job views: the JS classification the UI mirrors, and the
 * SQL that answers the same question inside SQLite so the dashboard can page.
 *
 * The two halves are kept byte-for-byte in agreement by the jobs-view smoke
 * test, which diffs SQL membership and counts against `jobInView`. Nothing is
 * stored: the freshness cutoff is passed in per call, so the classification is
 * always current at read time.
 */

import { getOrchestrationDb, sqlParams } from "../../easy-db/orchestration-store.js";
import type { Job, JobSummary } from "../../orchestration/types.js";
import { projectMembershipSet } from "../../projects/store.js";
import { attachJobCounts, toJobSummary } from "./jobs.js";
import { rowToJob } from "./rows.js";

// ---------------------------------------------------------------------------
// View-based listing: server-side derived-state classification, tab counts,
// and pagination. Lets the dashboard fetch one page plus the counts for every
// tab instead of pulling the whole job list to derive them client-side.
// ---------------------------------------------------------------------------

/** Derived list views. Mirrors the UI `FilterKey` and `lib/jobState`. */
export type JobView =
  | "all"
  | "active"
  | "working"
  | "needs_input"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"
  | "archived";

export type JobTabCounts = {
  all: number;
  active: number;
  working: number;
  needs_input: number;
  paused: number;
  completed: number;
  /** Completed jobs that finished with task failures (deriveJobState's
   *  `completed_with_failures`). Split out of `completed` so the
   *  Completed tab stays clean and Failed has its own count. */
  failed: number;
  cancelled: number;
  archived: number;
};

export type ListJobsViewParams = {
  view?: JobView;
  search?: string;
  projectId?: string;
  offset?: number;
  limit?: number;
};

export type ListJobsViewResult = {
  jobs: JobSummary[];
  total: number;
  offset: number;
  limit: number;
  counts: JobTabCounts;
};

// A run stays status="active" until explicitly closed, so a crashed
// coordinator from days ago still trips runsActive>0. "Working now" therefore
// requires an open run, no pending resume/review, and a sign of life within
// the window. Kept in sync with the UI's `isActuallyRunning` (lib/jobState.ts)
// and the orchestrator's own staleness view.
export const ACTIVE_STALE_MS = 15 * 60 * 1000;

export function jobIsRunning(job: Job, nowMs: number): boolean {
  if ((job.counts?.runsActive ?? 0) === 0) {
    return false;
  }
  if (job.orchestrator?.needsResume === true) {
    return false;
  }
  if (job.orchestrator?.pendingReview) {
    return false;
  }
  if (job.orchestrator?.needsOperatorAt) {
    return false;
  }
  if (job.orchestrator?.bailedOutAt) {
    return false;
  }
  const lastTouchedAt = Date.parse(job.updatedAt);
  if (!Number.isFinite(lastTouchedAt)) {
    return false;
  }
  return nowMs - lastTouchedAt < ACTIVE_STALE_MS;
}

export function jobNeedsAction(job: Job): boolean {
  return (
    !!job.orchestrator?.pendingReview ||
    !!job.orchestrator?.bailedOutAt ||
    !!job.orchestrator?.needsOperatorAt
  );
}

export function jobHasFailures(job: Job): boolean {
  return (job.counts?.tasksFailed ?? 0) > 0;
}

export function jobInView(job: Job, view: JobView, nowMs: number): boolean {
  // `needs_input` is authoritative: a job whose orchestrator carries
  // pendingReview, needsOperatorAt, or bailedOutAt counts as needing
  // input/attention REGARDLESS of the job's wire-level status. Live hit:
  // a coordinator that asked a question then closed the run can leave
  // pendingReview set on a status="completed" row -- the operator can't
  // answer it from the Completed tab. Dirty terminal jobs can similarly
  // carry needsOperatorAt. Surfacing them via Needs input keeps the
  // action visible. Archived is the one exception: explicit "stop bugging me".
  const needsInput = jobNeedsAction(job) && job.status !== "archived";
  switch (view) {
    case "all":
      return true;
    case "needs_input":
      return needsInput;
    // Terminal tabs exclude needs_input so each job lands in exactly one
    // bucket -- a stranded-question job lives ONLY in Needs input until
    // resolved or archived.
    case "completed":
      return job.status === "completed" && !needsInput && !jobHasFailures(job);
    case "failed":
      return job.status === "completed" && !needsInput && jobHasFailures(job);
    case "cancelled":
      return job.status === "cancelled" && !needsInput;
    case "archived":
      return job.status === "archived";
    case "active":
      return needsInput || (job.status === "active" && jobIsRunning(job, nowMs));
    case "working":
      return job.status === "active" && jobIsRunning(job, nowMs);
    case "paused":
      return job.status === "active" && !jobIsRunning(job, nowMs) && !needsInput;
  }
}

// ---------------------------------------------------------------------------
// SQL classification of the derived job state.
//
// This is the SQL mirror of jobIsRunning / jobNeedsAction / jobInView above:
// it lets the view path page in SQLite instead of loading every job and
// classifying in memory. Every input is queryable -- `status` is a column,
// the orchestrator flags live in the `orchestrator` JSON column (json_extract),
// runsActive / tasksFailed are EXISTS over the `runs` / `tasks` tables, and the
// 15-minute freshness window is applied as `updatedAt > :stale`. The cutoff is
// passed in per call, so the classification is always current at read time --
// nothing is stored or kept in sync. Kept byte-for-byte aligned with the JS
// helpers by the jobs-view smoke test, which diffs SQL membership/counts
// against `jobInView`.
//
// NULLIF(orchestrator,'') guards the rare empty-string row (json_extract on ''
// errors); NULL orchestrator yields NULL extracts -> treated as "flag absent".
const DERIVED_JOBS_CTE = `
  WITH dj AS (
    SELECT j.*,
      (EXISTS (SELECT 1 FROM runs  r WHERE r.jobId = j.id AND r.status = 'active')) AS d_runsActive,
      (EXISTS (SELECT 1 FROM tasks t WHERE t.jobId = j.id AND t.status = 'failed')) AS d_tasksFailed,
      (json_extract(NULLIF(j.orchestrator, ''), '$.pendingReview')    IS NOT NULL
        OR json_extract(NULLIF(j.orchestrator, ''), '$.bailedOutAt')     IS NOT NULL
        OR json_extract(NULLIF(j.orchestrator, ''), '$.needsOperatorAt') IS NOT NULL) AS d_needsAction,
      (json_extract(NULLIF(j.orchestrator, ''), '$.needsResume') = 1) AS d_needsResume
    FROM jobs j
  ),
  djj AS (
    SELECT dj.*,
      (d_needsAction AND status != 'archived') AS needsInput,
      (d_runsActive = 1 AND d_needsResume IS NOT 1 AND d_needsAction = 0 AND updatedAt > ?) AS isRunning
    FROM dj
  )`;

// The active bucket = needs_input OR (active && running). Also the active-order
// leading key. Mirrors jobInView's "active" case.
const IS_ACTIVE_SQL = "(needsInput OR (status = 'active' AND isRunning))";

// Matches the full-text scan in listJobsPaged: a single LIKE over the
// concatenated searchable fields. `(? IS NULL OR ...)` makes the clause a no-op
// when no query is supplied, keeping the bind count constant (2 per query).
const JOBS_SEARCH_CLAUSE =
  "(? IS NULL OR (title || ' ' || COALESCE(slug,'') || ' ' || COALESCE(shortDescription,'') || ' ' || COALESCE(description,'')) LIKE ?)";
// SQL predicate per view -- the exact bucketing of jobInView (terminal tabs
// exclude needs_input so each job lands in one bucket).
function jobViewPredicateSql(view: JobView): string {
  switch (view) {
    case "all":
      return "1";
    case "needs_input":
      return "needsInput";
    case "completed":
      return "status = 'completed' AND NOT needsInput AND NOT d_tasksFailed";
    case "failed":
      return "status = 'completed' AND NOT needsInput AND d_tasksFailed";
    case "cancelled":
      return "status = 'cancelled' AND NOT needsInput";
    case "archived":
      return "status = 'archived'";
    case "active":
      return IS_ACTIVE_SQL;
    case "working":
      return "status = 'active' AND isRunning";
    case "paused":
      return "status = 'active' AND NOT isRunning AND NOT needsInput";
  }
}

export async function listJobsView(params?: ListJobsViewParams): Promise<ListJobsViewResult> {
  const { view = "all", search, projectId, offset = 0, limit = 20 } = params ?? {};
  const db = getOrchestrationDb();

  // Freshness cutoff for the working/paused split. updatedAt/createdAt are all
  // written via new Date().toISOString(), so a lexicographic string compare is
  // exact and monotonic. Mirrors jobIsRunning's `now - updatedAt < STALE`.
  const stale = new Date(Date.now() - ACTIVE_STALE_MS).toISOString();
  const q = search?.trim() ? `%${search.trim()}%` : null;
  const projectJobIds = projectId ? [...projectMembershipSet(projectId, "job")] : null;
  const projectClause =
    projectJobIds === null
      ? "1"
      : projectJobIds.length === 0
        ? "0"
        : `id IN (${projectJobIds.map(() => "?").join(", ")})`;
  const projectBindings = projectJobIds ?? [];

  // Counts: one pass over the derived set, one disjoint bucket per tab. counts
  // keys mirror JobView exactly, so the page total is just counts[view].
  const countsRow = db
    .prepare(
      `${DERIVED_JOBS_CTE}
       SELECT
         COUNT(*) AS c_all,
         SUM(CASE WHEN needsInput THEN 1 ELSE 0 END) AS c_needs_input,
         SUM(CASE WHEN ${IS_ACTIVE_SQL} THEN 1 ELSE 0 END) AS c_active,
         SUM(CASE WHEN status = 'active' AND isRunning THEN 1 ELSE 0 END) AS c_working,
         SUM(CASE WHEN status = 'active' AND NOT isRunning AND NOT needsInput THEN 1 ELSE 0 END) AS c_paused,
         SUM(CASE WHEN status = 'completed' AND NOT needsInput AND NOT d_tasksFailed THEN 1 ELSE 0 END) AS c_completed,
         SUM(CASE WHEN status = 'completed' AND NOT needsInput AND d_tasksFailed THEN 1 ELSE 0 END) AS c_failed,
         SUM(CASE WHEN status = 'cancelled' AND NOT needsInput THEN 1 ELSE 0 END) AS c_cancelled,
         SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) AS c_archived
       FROM djj
       WHERE ${JOBS_SEARCH_CLAUSE} AND ${projectClause}`,
    )
    .get(...sqlParams(stale, q, q, ...projectBindings)) as Record<string, number>;

  const counts: JobTabCounts = {
    all: countsRow.c_all ?? 0,
    active: countsRow.c_active ?? 0,
    working: countsRow.c_working ?? 0,
    needs_input: countsRow.c_needs_input ?? 0,
    paused: countsRow.c_paused ?? 0,
    completed: countsRow.c_completed ?? 0,
    failed: countsRow.c_failed ?? 0,
    cancelled: countsRow.c_cancelled ?? 0,
    archived: countsRow.c_archived ?? 0,
  };

  const predicate = jobViewPredicateSql(view);

  // active-order: active bucket first, then createdAt DESC. Server-owned -- the
  // UI never chooses ordering. Pages in SQLite via LIMIT/OFFSET; page 0 always
  // holds every active row regardless of age.
  const pageRows = db
    .prepare(
      `${DERIVED_JOBS_CTE}
       SELECT * FROM djj
       WHERE (${predicate}) AND ${JOBS_SEARCH_CLAUSE} AND ${projectClause}
       ORDER BY (CASE WHEN ${IS_ACTIVE_SQL} THEN 0 ELSE 1 END), createdAt DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...sqlParams(stale, q, q, ...projectBindings, limit, offset)) as Record<string, unknown>[];

  const jobs = pageRows.map(rowToJob);
  attachJobCounts(db, jobs);
  return { jobs: jobs.map(toJobSummary), total: counts[view], offset, limit, counts };
}
