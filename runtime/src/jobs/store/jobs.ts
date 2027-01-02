/**
 * The jobs table: reads, the upsert, the team merge, and the two delete paths.
 *
 * The store is the writer of record for `jobs` in `jobs/orchestration.db`, and
 * two of its rules are load bearing enough to say out loud here: the job's
 * denormalised `runs` array is INSERT-ONLY on the upsert (only the narrow
 * appendJobRunId / deleteRun operations may change it, so a full save from a
 * stale snapshot cannot erase a run appended in the meantime), and everything a
 * delete must ALWAYS do -- the worker ledger, the project links, the directory
 * on disk -- lives beside the rows it deletes rather than in a caller.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { dropQueuedSessionInputsForJob } from "../../agents/session-input/store.js";
import {
  emitJobDeleted,
  emitJobUpdated,
  emitRunsUpdated,
  emitTasksUpdated,
} from "../../infra/domain-events/publishers.js";
import { logWarn } from "../../logger.js";
import type { Job, JobSummary, OrchestratorState, TeamMember } from "../../orchestration/types.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { getOrchestrationDb, sqlParams } from "../../player-one-db/orchestration-store.js";
import { deleteLinksForEntity, projectMembershipSet } from "../../projects/store.js";
import { jobCallbackIdempotencyKey } from "../orchestrator/completion-turn.js";
import { JobDeletedError } from "./job-deleted.js";
import {
  countJobsForOwnerUpgrade,
  type JobOwnerUpgradeOptions,
  type JobOwnerUpgradeSummary,
} from "./job-origin-migration.js";
import { normaliseJobTeam, rowToJob, sql } from "./rows.js";

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

export async function listJobs(_base?: string): Promise<Job[]> {
  const db = getOrchestrationDb();
  const rows = db.prepare("SELECT * FROM jobs ORDER BY updatedAt DESC").all() as Record<string, unknown>[];
  const jobs = rows.map(rowToJob);
  attachJobCounts(db, jobs);
  return jobs;
}

/**
 * Active jobs only, backed by `idx_jobs_status`, without `attachJobCounts`.
 * Used by `job.healthCheck` (polled every 15 s per open tab) so historical
 * completed/cancelled jobs are never scanned or hydrated on a poll.
 */
export async function listActiveJobs(): Promise<Job[]> {
  const db = getOrchestrationDb();
  const rows = db.prepare("SELECT * FROM jobs WHERE status = 'active' ORDER BY updatedAt DESC").all() as Record<
    string,
    unknown
  >[];
  return rows.map(rowToJob);
}

type TerminalPendingCache = {
  db: ReturnType<typeof getOrchestrationDb>;
  version: number;
  fingerprint: string;
  pendingIds: string[];
};

let jobsWriteVersion = 0;
let terminalPendingCache: TerminalPendingCache | null = null;

function noteJobsTableMutated(): void {
  jobsWriteVersion += 1;
}

function readJobsTableFingerprint(db: ReturnType<typeof getOrchestrationDb>): string {
  const stats = db
    .prepare("SELECT COUNT(*) AS cnt, MAX(rowid) AS maxRowId, MAX(updatedAt) AS maxUpdatedAt FROM jobs")
    .get() as { cnt?: number; maxRowId?: number | null; maxUpdatedAt?: string | null } | undefined;
  const dv = db.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined;
  return `${stats?.cnt ?? 0}:${stats?.maxRowId ?? 0}:${stats?.maxUpdatedAt ?? ""}:${dv?.data_version ?? 0}`;
}

/**
 * Jobs the 30 s orchestrator sweep actually needs to inspect:
 *   1. All `status = 'active'` jobs (via `idx_jobs_status`), and
 *   2. Any `completed` or `cancelled` job that still has an undelivered
 *      operator completion/cancellation callback.
 *
 * Skips `attachJobCounts` (unused by the sweep) and caches the pending
 * terminal-notification ID set keyed on `(db, jobsWriteVersion, table
 * fingerprint)` so steady-state ticks never scan historical completed or
 * cancelled rows.
 */
export async function listJobsForOrchestratorSweep(): Promise<Job[]> {
  const db = getOrchestrationDb();
  const activeRows = db.prepare("SELECT * FROM jobs WHERE status = 'active' ORDER BY updatedAt DESC").all() as Record<
    string,
    unknown
  >[];

  const fingerprint = readJobsTableFingerprint(db);
  let terminalRows: Record<string, unknown>[];
  if (
    terminalPendingCache &&
    terminalPendingCache.db === db &&
    terminalPendingCache.version === jobsWriteVersion &&
    terminalPendingCache.fingerprint === fingerprint
  ) {
    if (terminalPendingCache.pendingIds.length === 0) {
      terminalRows = [];
    } else {
      const placeholders = terminalPendingCache.pendingIds.map(() => "?").join(",");
      terminalRows = db
        .prepare(`SELECT * FROM jobs WHERE id IN (${placeholders}) ORDER BY updatedAt DESC`)
        .all(...terminalPendingCache.pendingIds) as Record<string, unknown>[];
    }
  } else {
    terminalRows = db
      .prepare(
        `SELECT * FROM jobs
         WHERE (
           status = 'completed'
           AND (operatorSession IS NOT NULL OR createdBySession IS NOT NULL)
           AND (
             orchestrator IS NULL
             OR (
               json_extract(orchestrator, '$.completionNotifiedAt') IS NULL
               AND json_extract(orchestrator, '$.completionNotifyAbandonedAt') IS NULL
             )
           )
         ) OR (
           status = 'cancelled'
           AND (operatorSession IS NOT NULL OR createdBySession IS NOT NULL)
           AND (
             orchestrator IS NULL
             OR (
               json_extract(orchestrator, '$.cancellationNotifiedAt') IS NULL
               AND json_extract(orchestrator, '$.cancellationNotifyAbandonedAt') IS NULL
             )
           )
         )
         ORDER BY updatedAt DESC`,
      )
      .all() as Record<string, unknown>[];
    terminalPendingCache = {
      db,
      version: jobsWriteVersion,
      fingerprint,
      pendingIds: terminalRows.map((row) => String(row.id)),
    };
  }

  return [...activeRows, ...terminalRows].map(rowToJob);
}

/**
 * Aggregate active-run count for the header badge: runs in status 'active' that
 * belong to a job whose status is also 'active'. Matches the UI's previous
 * derivation (summing counts.runsActive over active jobs) but as a single COUNT
 * query, so the header no longer pulls the whole job list (~118 KB) just to add
 * up one integer. Backs the `job.stats` RPC.
 */
export function countActiveRuns(): number {
  const db = getOrchestrationDb();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM runs
       WHERE status = 'active'
         AND jobId IN (SELECT id FROM jobs WHERE status = 'active')`,
    )
    .get() as { cnt?: number } | undefined;
  return row?.cnt ?? 0;
}

/**
 * Project a full {@link Job} down to the {@link JobSummary} shipped to list
 * views — strips the two large free-text blobs (`description`, `plan`) and
 * passes everything else through. Used by the `job.list` RPC when the caller
 * asks for `summary: true`; the full text is still available via `job.get`.
 */
export function toJobSummary(job: Job): JobSummary {
  const { description: _description, plan: _plan, team, orchestrator, ...rest } = job;
  return {
    ...rest,
    team: {
      coordinator: team.coordinator,
      members: (team.members ?? []).map((m) => ({ agentId: m.agentId, role: m.role })),
      config: team.config,
    },
    orchestrator: orchestrator && {
      needsResume: orchestrator.needsResume,
      needsResumeReason: orchestrator.needsResumeReason,
      pendingReview: orchestrator.pendingReview && { summary: orchestrator.pendingReview.summary },
      bailedOutAt: orchestrator.bailedOutAt,
      needsOperatorAt: orchestrator.needsOperatorAt,
      needsOperatorReason: orchestrator.needsOperatorReason,
    },
  };
}

function attachJobCounts(db: ReturnType<typeof getOrchestrationDb>, jobs: Job[]): void {
  if (jobs.length === 0) {
    return;
  }
  const ids = jobs.map((j) => j.id);
  const placeholders = ids.map(() => "?").join(",");

  const taskRows = db
    .prepare(`SELECT jobId, status, COUNT(*) as cnt FROM tasks WHERE jobId IN (${placeholders}) GROUP BY jobId, status`)
    .all(...ids) as Array<{ jobId: string; status: string; cnt: number }>;

  const runRows = db
    .prepare(`SELECT jobId, status, COUNT(*) as cnt FROM runs WHERE jobId IN (${placeholders}) GROUP BY jobId, status`)
    .all(...ids) as Array<{ jobId: string; status: string; cnt: number }>;

  const agentRows = db
    .prepare(`SELECT DISTINCT jobId, assignedTo FROM tasks WHERE jobId IN (${placeholders}) AND assignedTo IS NOT NULL`)
    .all(...ids) as Array<{ jobId: string; assignedTo: string }>;

  const taskMap = new Map<string, { total: number; done: number; failed: number }>();
  for (const r of taskRows) {
    const entry = taskMap.get(r.jobId) ?? { total: 0, done: 0, failed: 0 };
    entry.total += r.cnt;
    if (r.status === "done") {
      entry.done += r.cnt;
    }
    if (r.status === "failed") {
      entry.failed += r.cnt;
    }
    taskMap.set(r.jobId, entry);
  }

  const runMap = new Map<string, { total: number; active: number; done: number; failed: number }>();
  for (const r of runRows) {
    const entry = runMap.get(r.jobId) ?? { total: 0, active: 0, done: 0, failed: 0 };
    entry.total += r.cnt;
    if (r.status === "active") {
      entry.active += r.cnt;
    }
    if (r.status === "done") {
      entry.done += r.cnt;
    }
    if (r.status === "failed") {
      entry.failed += r.cnt;
    }
    runMap.set(r.jobId, entry);
  }

  const agentMap = new Map<string, string[]>();
  const SKIP_AGENTS = new Set(["coordinator", "unknown"]);
  for (const r of agentRows) {
    if (SKIP_AGENTS.has(r.assignedTo)) {
      continue;
    }
    const entry = agentMap.get(r.jobId) ?? [];
    entry.push(r.assignedTo);
    agentMap.set(r.jobId, entry);
  }

  for (const job of jobs) {
    const t = taskMap.get(job.id) ?? { total: 0, done: 0, failed: 0 };
    const r = runMap.get(job.id) ?? { total: 0, active: 0, done: 0, failed: 0 };
    job.counts = {
      tasks: t.total,
      tasksDone: t.done,
      tasksFailed: t.failed,
      runs: r.total,
      runsActive: r.active,
      runsDone: r.done,
      runsFailed: r.failed,
    };
    job.agents = agentMap.get(job.id) ?? [];
  }
}

export type ListJobsParams = {
  search?: string;
  status?: Job["status"];
  projectId?: string;
  offset?: number;
  limit?: number;
};

export type ListJobsResult = {
  jobs: Job[];
  total: number;
  offset: number;
  limit: number;
};

export async function listJobsPaged(params?: ListJobsParams): Promise<ListJobsResult> {
  const db = getOrchestrationDb();
  const { search, status, projectId, offset = 0, limit = 20 } = params ?? {};

  const conditions: string[] = [];
  const bindings: unknown[] = [];

  if (status) {
    conditions.push("status = ?");
    bindings.push(status);
  }
  if (search) {
    conditions.push("(title LIKE ? OR slug LIKE ? OR shortDescription LIKE ? OR description LIKE ?)");
    const pattern = `%${search}%`;
    bindings.push(pattern, pattern, pattern, pattern);
  }
  if (projectId) {
    const jobIds = [...projectMembershipSet(projectId, "job")];
    if (jobIds.length === 0) {
      return { jobs: [], total: 0, offset, limit };
    }
    conditions.push(`jobs.id IN (${jobIds.map(() => "?").join(", ")})`);
    bindings.push(...jobIds);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const countRow = db.prepare(`SELECT COUNT(*) as cnt FROM jobs ${where}`).get(...sqlParams(...bindings)) as Record<
    string,
    unknown
  >;
  const total = (countRow.cnt as number) ?? 0;

  const rows = db
    .prepare(`SELECT * FROM jobs ${where} ORDER BY updatedAt DESC LIMIT ? OFFSET ?`)
    .all(...sqlParams(...bindings, limit, offset)) as Record<string, unknown>[];

  const jobs = rows.map(rowToJob);
  attachJobCounts(db, jobs);
  return { jobs, total, offset, limit };
}

export async function getJob(jobId: string, _base?: string): Promise<Job | null> {
  const db = getOrchestrationDb();
  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as Record<string, unknown> | undefined;
  return row ? rowToJob(row) : null;
}

/**
 * Resolve the job that owns a coordinator or worker session.
 *
 * Session keys are durable job identities. Keep this lookup in the registry
 * rather than parsing coordinator key shapes so resumed sessions remain
 * covered by their persisted run and worker records.
 */
export function getJobIdForSession(sessionKeyValue: string): string | null {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) {
    return null;
  }
  const db = getOrchestrationDb();

  const coordinator = db
    .prepare("SELECT jobId FROM runs WHERE coordinatorSessionKey = ? ORDER BY createdAt DESC LIMIT 1")
    .get(...sqlParams(sessionKey)) as { jobId: string } | undefined;
  if (coordinator?.jobId) {
    return coordinator.jobId;
  }

  const worker = db
    .prepare(
      `SELECT jobId FROM job_worker_runs
        WHERE workerSessionKey = ?
        ORDER BY COALESCE(lastSeenAt, linkedAt, spawnedAt) DESC
        LIMIT 1`,
    )
    .get(...sqlParams(sessionKey)) as { jobId: string } | undefined;
  if (worker?.jobId) {
    return worker.jobId;
  }
  return null;
}

/**
 * Is this job id still a job? A point read on the PK, for a caller holding a
 * snapshot older than its own next write.
 */
export function jobExists(jobId: string): boolean {
  const db = getOrchestrationDb();
  return db.prepare("SELECT 1 AS present FROM jobs WHERE id = ?").get(jobId) !== undefined;
}

/**
 * When this job was deleted, or undefined if it never was.
 *
 * The tombstone outlives the row precisely so this question has an answer: a
 * deleted job is absent from `jobs`, and absence alone cannot tell "never
 * existed" from "the operator deleted it while you were holding it".
 */
export function jobDeletedAt(jobId: string): string | undefined {
  const db = getOrchestrationDb();
  const row = db.prepare("SELECT deletedAt FROM job_tombstones WHERE jobId = ?").get(jobId) as
    | { deletedAt?: string }
    | undefined;
  return row?.deletedAt;
}

export type SaveJobOptions = {
  /** Permit reopening a terminal (`cancelled`, `completed`, `archived`) job to `active`; set only by callers that intentionally reactivate a job. */
  allowReactivate?: boolean;
};

/** Persist a Job row without publishing an update event. Transactional callers
 * use this so the event is emitted only after their wider commit succeeds.
 *
 * REFUSES a deleted job by code (`job_deleted`). The statement below is an
 * upsert, so without this a save from a snapshot taken before the delete does
 * not fail -- it re-creates the job, which is a delete that quietly comes back
 * and is far harder to diagnose than the stale announcement it travels with.
 *
 * Atomically drops an `active` write over a `cancelled`, `completed`, or
 * `archived` row unless `options.allowReactivate` is true, so a stale unlocked
 * snapshot cannot resurrect an ended job and keep spending turns. Returns
 * `false` when dropped: nothing was written, no `job.updated` event was
 * emitted, and callers must stop rather than report success or dispatch work. */
export function persistJobRecord(job: Job, options?: SaveJobOptions): boolean {
  const db = getOrchestrationDb();
  // Read both halves in one statement: a tombstone WITHOUT a row is the
  // resurrection, because the upsert would INSERT it. A tombstone WITH a row is
  // a job that was deliberately re-created at that id -- the backup restore
  // upserts the `jobs` row directly (backup/apply-entities.ts) -- and such a
  // job must stay writable, so the tombstone is not allowed to poison the id
  // for ever.
  const state = db
    .prepare(
      `SELECT (SELECT 1 FROM jobs WHERE id = ?) AS present,
              (SELECT deletedAt FROM job_tombstones WHERE jobId = ?) AS deletedAt`,
    )
    .get(job.id, job.id) as { present?: number | null; deletedAt?: string | null } | undefined;
  if (!state?.present && state?.deletedAt) {
    throw new JobDeletedError(job.id, state.deletedAt);
  }
  // `runs` is insert-only here. Existing-job membership is owned by the
  // narrow appendJobRunId/deleteRun operations, so a full save from an older
  // Job snapshot cannot erase a run appended in the meantime.
  const upsert = db.prepare(
    `INSERT INTO jobs (id, slug, title, shortDescription, description, status, createdAt, updatedAt, workspaces, team, orchestrator, runs, createdByAgent, createdBySession, operatorSession, plan, planUpdatedAt, operatorDeviceDenial, origin, scheduledJobs, scheduledJobMakers, ownerAuthorityWithheld)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       slug = excluded.slug,
       title = excluded.title,
       shortDescription = excluded.shortDescription,
       description = excluded.description,
       status = excluded.status,
       createdAt = excluded.createdAt,
       updatedAt = excluded.updatedAt,
       workspaces = excluded.workspaces,
       team = excluded.team,
       orchestrator = excluded.orchestrator,
       createdByAgent = excluded.createdByAgent,
       createdBySession = excluded.createdBySession,
       operatorSession = excluded.operatorSession,
       plan = excluded.plan,
       planUpdatedAt = excluded.planUpdatedAt,
       -- Written once: a save from a snapshot that does not carry them never clears them.
       operatorDeviceDenial = COALESCE(jobs.operatorDeviceDenial, excluded.operatorDeviceDenial),
       origin = COALESCE(jobs.origin, excluded.origin),
       scheduledJobs = COALESCE(jobs.scheduledJobs, excluded.scheduledJobs),
       -- And their maker stamps, written with them: a row whose jobs an older build wrote keeps none.
       scheduledJobMakers = CASE WHEN jobs.scheduledJobs IS NULL THEN excluded.scheduledJobMakers ELSE jobs.scheduledJobMakers END,
       ownerAuthorityWithheld = COALESCE(jobs.ownerAuthorityWithheld, excluded.ownerAuthorityWithheld)
     WHERE ? = 1 OR excluded.status != 'active' OR jobs.status NOT IN ('cancelled', 'completed', 'archived')`,
  );
  const result = upsert.run(
    sql(job.id),
    sql(job.slug),
    sql(job.title),
    sql(job.shortDescription),
    sql(job.description),
    sql(job.status),
    sql(job.createdAt),
    sql(job.updatedAt),
    JSON.stringify(job.workspaces ?? []),
    JSON.stringify(job.team ?? {}),
    job.orchestrator ? JSON.stringify(job.orchestrator) : null,
    JSON.stringify(job.runs ?? []),
    sql(job.createdByAgent),
    sql(job.createdBySession),
    sql(job.operatorSession),
    sql(job.plan),
    sql(job.planUpdatedAt),
    sql(job.operatorDeviceDenial),
    sql(job.origin),
    job.scheduledJobs?.length ? JSON.stringify(job.scheduledJobs) : null,
    job.scheduledJobs?.length && job.scheduledJobMakers ? JSON.stringify(job.scheduledJobMakers) : null,
    job.ownerAuthorityWithheld === true ? 1 : null,
    options?.allowReactivate === true ? 1 : 0,
  );
  if (Number(result.changes) === 0) {
    logWarn(`jobs: dropped stale active save for terminal job ${job.id} (pass allowReactivate to reopen)`);
    return false;
  }
  noteJobsTableMutated();
  return true;
}

export function publishJobSaved(jobId: string): void {
  emitJobUpdated(jobId);
}

export async function saveJob(job: Job, options?: string | SaveJobOptions): Promise<boolean> {
  const saveOptions = typeof options === "object" && options !== null ? options : undefined;
  const saved = persistJobRecord(job, saveOptions);
  if (saved) {
    emitJobUpdated(job.id);
  }
  return saved;
}

/**
 * Add a worker to the stored job team without rewriting a stale Job snapshot.
 *
 * Parallel task claims can both begin from the same in-memory Job. Serialising
 * this narrow read-merge-write keeps every member while leaving the rest of the
 * job row untouched.
 */
export function upsertJobTeamMember(jobId: string, member: TeamMember, updatedAt = new Date().toISOString()): boolean {
  const db = getOrchestrationDb();
  let added = false;
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare("SELECT team FROM jobs WHERE id = ?").get(jobId) as { team: string } | undefined;
    if (!row) {
      throw new Error(`Job ${jobId} not found.`);
    }

    const team = normaliseJobTeam(JSON.parse(row.team || "{}"));
    const exists = team.members.some((candidate) => candidate.agentId === member.agentId);
    if (!exists) {
      team.members.push(member);
    }
    added = !exists;

    db.prepare("UPDATE jobs SET team = ?, updatedAt = ? WHERE id = ?").run(JSON.stringify(team), updatedAt, jobId);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  emitJobUpdated(jobId);
  return added;
}

/**
 * Update planUpdatedAt for the active job whose workspaces[0].(uri, path)
 * matches the given (workspace URI, basePath) pair.
 *
 * Called when an agent writes plan.md via workspace_write_file. Matching
 * on URI alone is unsafe when multiple jobs share a workspace (every
 * Flowdown compile job points at /workspaces/main); the basePath
 * disambiguates per-job. `basePath = ""` matches workspace-root writes
 * (jobs with no `path` field).
 */
export async function updatePlanTimestampForWorkspace(uri: string, basePath: string): Promise<void> {
  const db = getOrchestrationDb();
  const now = new Date().toISOString();
  // Filter candidates by URI (still indexed-friendly via LIKE), then
  // disambiguate on the path field in JS.
  const jsonUri = uri.replace(/\\/g, "\\\\");
  const candidates = db
    .prepare(`SELECT id, workspaces FROM jobs WHERE status = 'active' AND workspaces LIKE ?`)
    .all(`%"uri":"${jsonUri}"%`) as Array<{ id: string; workspaces: string }>;
  if (candidates.length === 0) {
    return;
  }

  const matching: string[] = [];
  for (const row of candidates) {
    try {
      const ws = JSON.parse(row.workspaces || "[]");
      const w0 = ws[0];
      if (!w0 || w0.uri !== uri) {
        continue;
      }
      if ((w0.path ?? "") === basePath) {
        matching.push(row.id);
      }
    } catch {
      continue;
    }
  }
  if (matching.length === 0) {
    return;
  }

  const update = db.prepare(`UPDATE jobs SET planUpdatedAt = ? WHERE id = ?`);
  for (const id of matching) {
    update.run(now, id);
    emitJobUpdated(id);
  }
}

export type ClearJobsResult = {
  jobs: number;
  runs: number;
  tasks: number;
  messages: number;
  activities: number;
};

export async function clearJobs(_base?: string): Promise<ClearJobsResult> {
  const db = getOrchestrationDb();
  db.exec("BEGIN");
  try {
    const jobIds = db.prepare("SELECT id FROM jobs").all() as Array<{ id: string }>;
    for (const { id } of jobIds) {
      deleteLinksForEntity("job", id);
    }
    const jobsResult = db.prepare("DELETE FROM jobs").run() as { changes?: number };
    const runsResult = db.prepare("DELETE FROM runs").run() as { changes?: number };
    const tasksResult = db.prepare("DELETE FROM tasks").run() as { changes?: number };
    const messagesResult = db.prepare("DELETE FROM messages").run() as { changes?: number };
    const activitiesResult = db.prepare("DELETE FROM activities").run() as { changes?: number };
    db.prepare("DELETE FROM flow_compile_dispatches").run();

    db.exec("COMMIT");
    noteJobsTableMutated();
    return {
      jobs: jobsResult.changes ?? 0,
      runs: runsResult.changes ?? 0,
      tasks: tasksResult.changes ?? 0,
      messages: messagesResult.changes ?? 0,
      activities: activitiesResult.changes ?? 0,
    };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * What became of a job's directory on disk when the job was deleted.
 *
 * Deleting the files outright would be the wrong default -- they are the
 * workers' output and nothing else has a copy -- so the rule is: remove the
 * directory when it is EMPTY (nothing to lose), otherwise keep it and say where
 * it is, so an operator reclaiming space knows what to go and look at.
 */
export type WorkspaceOutcome =
  | { path: string; state: "removed" }
  | { path: string; state: "kept"; reason: "not empty" }
  | { path: string; state: "absent" }
  | { path: string; state: "unknown"; error: string };

async function settleJobWorkspaces(
  workspaces: Array<{ provider?: string; uri?: string; path?: string }> | undefined,
): Promise<WorkspaceOutcome[]> {
  const outcomes: WorkspaceOutcome[] = [];
  for (const workspace of workspaces ?? []) {
    if (workspace.provider !== "local" || !workspace.uri || !workspace.path) {
      continue;
    }
    const directory = path.join(workspace.uri, workspace.path);
    try {
      const entries = await fs.readdir(directory);
      if (entries.length === 0) {
        await fs.rmdir(directory);
        outcomes.push({ path: directory, state: "removed" });
      } else {
        outcomes.push({ path: directory, state: "kept", reason: "not empty" });
      }
    } catch (error) {
      const err = error as { code?: string; message?: string } | undefined;
      if (err?.code === "ENOENT") {
        outcomes.push({ path: directory, state: "absent" });
      } else {
        outcomes.push({ path: directory, state: "unknown", error: err?.message ?? String(error) });
      }
    }
  }
  return outcomes;
}

/**
 * What a delete may be leaving behind, so the next stale announcement is
 * attributable.
 *
 * The 0.3.212 shakedown of tenant-1a2b3c4e (abnormality 4) watched three lifecycle
 * events arrive for a job across the two minutes AFTER `job_delete` removed it,
 * one of them re-announcing success with links into a workspace that had been
 * settled. The delete is genuine -- `job_status` answers `not_found`.
 *
 * Two of those three now die with the job: the announcements are rows in the
 * durable session-input queue, and `dropJobSessionInputs` drops them by job id
 * immediately after the row delete. The third does not. The
 * `[[e:job-needs-input]]` bubbles go out through the subagent-run dispatch,
 * which has no durable queue to purge -- the run is accepted and then waits as
 * an opaque task in the target chat's in-process lane -- so a bubble already
 * dispatched cannot be recalled from here. See `private-repo/1p/plans/job-stale-events/PLAN.md`.
 *
 * What this function does is make that remainder readable: the delete states,
 * once, which callbacks had already been handed to a queue and which chat they
 * were addressed to. An operator holding a stale card for job X has the delete
 * that orphaned it, the exact idempotency keys to look for, and the session they
 * were queued against.
 *
 * A stamp means "this callback was ENQUEUED", which is exactly the condition
 * that lets it arrive later -- the orchestrator writes it after the queue takes
 * the row (`orchestrator/completion-turn.ts`).
 */
function outstandingJobCallbacks(orchestrator: OrchestratorState | undefined, jobId: string): string[] {
  if (!orchestrator) {
    return [];
  }
  const generation = orchestrator.notifyGeneration ?? 0;
  const keys: string[] = [];
  if (orchestrator.completionNotifiedAt) {
    keys.push(jobCallbackIdempotencyKey("job-completion", jobId, generation));
  }
  if (orchestrator.cancellationNotifiedAt) {
    keys.push(jobCallbackIdempotencyKey("job-cancelled", jobId, generation));
  }
  // These two carry a random suffix per dispatch, so the prefix is all a reader
  // can be given -- and all it needs to match a row in the queue.
  if (orchestrator.pendingReview) {
    keys.push(`job-needs-input:${jobId}:*`);
  }
  if (orchestrator.operatorBubbleAt) {
    keys.push(`job-attention:${jobId}:*`);
  }
  return keys;
}

/**
 * Cancel the job's queued announcements, in the queue that actually holds them.
 *
 * `job-completion`, `job-cancelled` and the workers' `job-cancelled-stop`
 * interrupts are rows in `session_input_queue` (1p.db), not in this store, so
 * the delete reaches them through the queue's own by-job operation rather than
 * by reconstructing idempotency keys it can only guess the generation of.
 *
 * Never throws. The rows are already gone by the time this runs; a failure to
 * reach the other database is a line in the log, not a delete that reports
 * failure after committing.
 */
function dropJobSessionInputs(jobId: string): { dropped: number; leased: number } {
  try {
    return dropQueuedSessionInputsForJob(getPlayerOneDb(), jobId);
  } catch (error) {
    logWarn(
      `jobs: deleted job ${jobId} but could not drain its queued announcements: ${(error as Error)?.message ?? String(error)}`,
    );
    return { dropped: 0, leased: 0 };
  }
}

/**
 * Delete a job and everything that belongs to it, including its directory.
 *
 * The workspace settle lives HERE, in the shared layer, rather than in a
 * caller. #636 put it in `job_delete` the tool, so `job.delete` the RPC -- which
 * is the UI's Delete Job -- never got it: it returned a bare boolean and left
 * the directory behind, even when empty (#642). #635's ledger delete went into
 * this function instead and held on both routes without anyone checking.
 *
 * One fix in the shared layer held; the one in a caller did not. So the rule the
 * pair teaches is that anything a delete must ALWAYS do belongs beside the rows
 * it deletes, where a third caller cannot miss it.
 *
 * The workspaces are read BEFORE the transaction, because the refs go with the
 * job row; the disk is touched only after the rows are actually gone.
 */
export async function deleteJob(jobId: string): Promise<{ deleted: boolean; workspaces?: WorkspaceOutcome[] }> {
  const db = getOrchestrationDb();
  // Read the refs before the rows that hold them are deleted.
  const jobRow = db
    .prepare("SELECT workspaces, orchestrator, operatorSession, createdBySession FROM jobs WHERE id = ?")
    .get(jobId) as
    | { workspaces?: string; orchestrator?: string; operatorSession?: string; createdBySession?: string }
    | undefined;
  let workspaceRefs: Array<{ provider?: string; uri?: string; path?: string }> = [];
  try {
    workspaceRefs = jobRow?.workspaces ? JSON.parse(jobRow.workspaces) : [];
  } catch {
    workspaceRefs = [];
  }
  let orchestratorState: OrchestratorState | undefined;
  try {
    orchestratorState = jobRow?.orchestrator ? (JSON.parse(jobRow.orchestrator) as OrchestratorState) : undefined;
  } catch {
    orchestratorState = undefined;
  }
  const outstanding = outstandingJobCallbacks(orchestratorState, jobId);
  const announcedTo = jobRow?.operatorSession ?? jobRow?.createdBySession;
  let committed = false;
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM activities WHERE taskId IN (SELECT id FROM tasks WHERE jobId = ?)").run(jobId);
    db.prepare("DELETE FROM messages WHERE jobId = ?").run(jobId);
    db.prepare("DELETE FROM flow_compile_dispatches WHERE jobId = ?").run(jobId);
    db.prepare("DELETE FROM tasks WHERE jobId = ?").run(jobId);
    db.prepare("DELETE FROM runs WHERE jobId = ?").run(jobId);
    // The worker ledger goes with the job. Without this the rows outlive every
    // job ever deleted: 244 of them on one dev box, all terminal, all pointing
    // at a job that no longer exists. Two costs -- the table grows for ever,
    // and any diagnostic asking "are there worker rows with no job?" starts
    // with a backlog of false positives it has no reason to expect.
    // `workerSessionKey` is UNIQUE here, so the rows also hold keys for ever.
    db.prepare("DELETE FROM job_worker_runs WHERE jobId = ?").run(jobId);
    deleteLinksForEntity("job", jobId);
    const result = db.prepare("DELETE FROM jobs WHERE id = ?").run(jobId) as { changes?: number };
    committed = (result.changes ?? 0) > 0;
    if (committed) {
      // In the SAME transaction as the row delete: the id must not be
      // deletable without the tombstone that stops it being written back.
      db.prepare("INSERT OR REPLACE INTO job_tombstones (jobId, deletedAt) VALUES (?, ?)").run(
        jobId,
        new Date().toISOString(),
      );
    }
    db.exec("COMMIT");
    if (committed) {
      noteJobsTableMutated();
    }
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  if (!committed) {
    return { deleted: false };
  }
  // The queue the job's announcements live in is a different database, so this
  // cannot join the transaction above; it runs immediately after it instead,
  // and never throws into a delete that has already committed.
  const drained = dropJobSessionInputs(jobId);
  emitJobDeleted(
    jobId,
    outstanding.length > 0
      ? {
          outstandingCallbacks: outstanding,
          ...(announcedTo ? { announcedTo } : {}),
          droppedSessionInputs: drained.dropped,
          leasedSessionInputs: drained.leased,
        }
      : undefined,
  );
  if (outstanding.length > 0 || drained.dropped > 0 || drained.leased > 0) {
    // Warn, not info: a deleted job whose callbacks were queued is the shape of
    // a stale announcement, and this is the only line that can name every half
    // of it -- what was dropped, what could not be, and what was never in a
    // queue this layer can reach.
    logWarn(
      `jobs: deleted job ${jobId} addressed to ${announcedTo ?? "(no operator session)"}: ` +
        `dropped ${drained.dropped} queued session-input announcement(s), ` +
        `left ${drained.leased} already handed to a running turn, ` +
        `${outstanding.length} lifecycle callback(s) on record (${outstanding.join(", ") || "none"}). ` +
        "Attention prompts dispatched through the subagent runtime are not queued here and cannot be recalled.",
    );
  }
  // The disk is touched only after the rows are actually gone, and OUTSIDE the
  // try/catch above: a filesystem failure here must not reach a ROLLBACK for a
  // transaction that has already committed. settleJobWorkspaces never throws --
  // it reports `unknown` with the error instead -- but the boundary is what
  // guarantees that, not its current implementation.
  const workspaces = await settleJobWorkspaces(workspaceRefs);
  return workspaces.length ? { deleted: true, workspaces } : { deleted: true };
}

/**
 * Delete a single run from a job: its tasks + their activities, the run row, and
 * the run id from the job's `runs` array. The job and its other runs are left
 * intact. Used by the operator "Delete Run" action (job.runDelete RPC).
 */
export async function deleteRun(jobId: string, runId: string): Promise<{ deleted: boolean }> {
  const db = getOrchestrationDb();
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM activities WHERE taskId IN (SELECT id FROM tasks WHERE jobId = ? AND runId = ?)").run(
      jobId,
      runId,
    );
    db.prepare(
      "DELETE FROM flow_compile_dispatches WHERE jobId = ? AND taskId IN (SELECT id FROM tasks WHERE jobId = ? AND runId = ?)",
    ).run(jobId, jobId, runId);
    db.prepare("DELETE FROM tasks WHERE jobId = ? AND runId = ?").run(jobId, runId);
    // The run's worker rows go with it, for the same reason deleteJob's do.
    // This is the operator's "Delete Run" action in the UI, so it was the
    // second route by which orphaned ledger rows accumulated -- closing only
    // the job path would have left the count growing.
    db.prepare("DELETE FROM job_worker_runs WHERE jobId = ? AND runId = ?").run(jobId, runId);
    const result = db.prepare("DELETE FROM runs WHERE id = ? AND jobId = ?").run(runId, jobId) as {
      changes?: number;
    };

    // Drop the run id from the job's denormalised runs array.
    const row = db.prepare("SELECT runs FROM jobs WHERE id = ?").get(jobId) as { runs?: string } | undefined;
    if (row?.runs) {
      let runIds: string[] = [];
      try {
        runIds = JSON.parse(row.runs) as string[];
      } catch {
        runIds = [];
      }
      const filtered = runIds.filter((id) => id !== runId);
      if (filtered.length !== runIds.length) {
        db.prepare("UPDATE jobs SET runs = ?, updatedAt = ? WHERE id = ?").run(
          JSON.stringify(filtered),
          new Date().toISOString(),
          jobId,
        );
      }
    }

    db.exec("COMMIT");
    const deleted = (result.changes ?? 0) > 0;
    if (deleted) {
      emitRunsUpdated(jobId);
      emitTasksUpdated(jobId);
      emitJobUpdated(jobId);
    }
    return { deleted };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * One-time upgrade backfill for pre-origin orchestration jobs
 * (`2026-12-07-automation-owner-origin`): sets ONLY `jobs.origin = 'operator'`
 * on rows with `origin IS NULL` and no `operatorDeviceDenial` whose
 * `createdBySession` is an inside session of a local agent. Touches no other
 * columns (including `updatedAt`).
 */
export function applyJobsOwnerUpgrade(
  db: DatabaseSync = getOrchestrationDb(),
  options: JobOwnerUpgradeOptions = {},
): JobOwnerUpgradeSummary {
  const before = countJobsForOwnerUpgrade(db, options);
  if (before.promotedIds.length === 0) {
    return before;
  }
  const stmt = db.prepare(
    `UPDATE jobs
        SET origin = 'operator'
      WHERE id = ?
        AND (origin IS NULL OR TRIM(origin) = '')
        AND (operatorDeviceDenial IS NULL OR TRIM(operatorDeviceDenial) = '')`,
  );
  let changed = 0;
  for (const id of before.promotedIds) {
    const result = stmt.run(id) as { changes?: number };
    changed += Number(result.changes ?? 0);
  }
  if (changed > 0) {
    noteJobsTableMutated();
  }
  return before;
}

/** Shared with {@link file://./job-views.ts}, which pages in SQL and then
 *  attaches the same derived counts to the page it read. */
export { attachJobCounts };
