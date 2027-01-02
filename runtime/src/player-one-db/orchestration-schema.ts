/**
 * The one migrator for the orchestration store: every table, every column
 * added since, the repairs that run at every open, and the seeds.
 *
 * DDL for `orchestration.db` runs here and nowhere else, in the runtime
 * process, from `getOrchestrationDb()` on first open (the migration
 * programme's database rule: one migrator per file). This file is the staging
 * ground: each domain that moves into the runtime carves its own table group
 * out of it and becomes the writer of record for those tables, until nothing
 * is left here but the store's own bookkeeping.
 *
 * Every step is idempotent (`IF NOT EXISTS`, a column add that ignores
 * "already exists", a backfill keyed on what is still NULL), because a step
 * that throws leaves the next open to run the whole sequence again.
 */

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { REQUIRED_SYSTEM_AGENT_IDS, SYSTEM_AGENT_TAG } from "../agents/policy/system-agents.js";
import { INBOX_ENTRY_FIELD_SPECS } from "../channels/operator/entry-fields.js";
import {
  isPreRingStockSleepRouting,
  STOCK_AWAY_ROUTING,
  STOCK_SLEEP_ROUTING,
} from "../notifications/modes-contract.js";
import { buildNotificationTags } from "../notifications/tags.js";
import { getPlayerOneBuildInfo } from "../platform/build-info.js";
import { compareSemver } from "../update-gate/semver.js";

export const MEMORY_SLEEP_DEFAULT_THRESHOLD_FILES = 15;
export const MEMORY_SLEEP_DEFAULT_THRESHOLD_MINUTES = 48 * 60;
export function ensureOrchestrationSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id               TEXT PRIMARY KEY,
      slug             TEXT,
      title            TEXT NOT NULL,
      shortDescription TEXT,
      description      TEXT NOT NULL,
      status           TEXT NOT NULL DEFAULT 'active',
      createdAt        TEXT NOT NULL,
      updatedAt        TEXT NOT NULL,
      workspaces       TEXT NOT NULL DEFAULT '[]',
      team             TEXT NOT NULL DEFAULT '{}',
      orchestrator     TEXT,
      runs             TEXT NOT NULL DEFAULT '[]',
      createdByAgent   TEXT,
      createdBySession TEXT,
      operatorSession TEXT,
      plan             TEXT,
      planUpdatedAt    TEXT,
      operatorDeviceDenial TEXT,
      origin           TEXT
    );

    -- Back the view-path classification + active-order paging (listJobsView).
    -- jobs had no index beyond its PK; these cover the status filter, the
    -- createdAt DESC ordering, and the updatedAt freshness comparison.
    CREATE INDEX IF NOT EXISTS idx_jobs_status    ON jobs(status);
    CREATE INDEX IF NOT EXISTS idx_jobs_createdAt ON jobs(createdAt);
    CREATE INDEX IF NOT EXISTS idx_jobs_updatedAt ON jobs(updatedAt);

    -- One row per deleted job, for ever. A delete removes the job row, but the
    -- tick that is mid-iteration still holds live in-memory Job objects from a
    -- snapshot taken before it, and persistJobRecord is an upsert: writing one
    -- back RE-CREATES the job (planning/job-stale-events.md). The id is
    -- what the upsert keys on, so the id is what has to outlive the row.
    -- Deliberately not pruned: a tombstone is ~50 bytes against a job row's
    -- kilobytes, and pruning one re-opens the window it exists to close.
    CREATE TABLE IF NOT EXISTS job_tombstones (
      jobId     TEXT PRIMARY KEY,
      deletedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      id          TEXT PRIMARY KEY,
      jobId       TEXT NOT NULL,
      instruction TEXT NOT NULL,
      createdAt   TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'pending',
      tasks       TEXT NOT NULL DEFAULT '[]',
      dependsOn   TEXT NOT NULL DEFAULT '[]',
      plan        TEXT,
      summary     TEXT,
      "order"     INTEGER NOT NULL DEFAULT 0,
      coordinatorSessionKey TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_runs_jobId ON runs(jobId);
    -- Speeds the runsActive EXISTS in listJobsView's derived CTE.
    CREATE INDEX IF NOT EXISTS idx_runs_jobId_status ON runs(jobId, status);

    CREATE TABLE IF NOT EXISTS tasks (
      id              TEXT PRIMARY KEY,
      jobId           TEXT NOT NULL,
      runId           TEXT NOT NULL,
      title           TEXT NOT NULL,
      description     TEXT NOT NULL DEFAULT '',
      status          TEXT NOT NULL DEFAULT 'pending',
      assignedTo      TEXT,
      dependsOn       TEXT NOT NULL DEFAULT '[]',
      createdBy       TEXT NOT NULL,
      createdAt       TEXT NOT NULL,
      claimedAt       TEXT,
      completedAt     TEXT,
      result          TEXT,
      plan            TEXT,
      planApprovedBy  TEXT,
      sessionKey      TEXT,
      workspaceIndexes TEXT NOT NULL DEFAULT '[]',
      artifacts       TEXT NOT NULL DEFAULT '[]',
      recoveryAttempts INTEGER NOT NULL DEFAULT 0,
      assignment      TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_jobId ON tasks(jobId);
    CREATE INDEX IF NOT EXISTS idx_tasks_runId ON tasks(runId);
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_assignedTo ON tasks(assignedTo);
    -- Speeds the tasksFailed EXISTS in listJobsView's derived CTE.
    CREATE INDEX IF NOT EXISTS idx_tasks_jobId_status ON tasks(jobId, status);

    CREATE TABLE IF NOT EXISTS activities (
      id         TEXT PRIMARY KEY,
      jobId      TEXT NOT NULL,
      taskId     TEXT NOT NULL,
      kind       TEXT NOT NULL,
      agent      TEXT NOT NULL,
      message    TEXT,
      timestamp  TEXT NOT NULL,
      sessionKey TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_activities_jobId ON activities(jobId);
    CREATE INDEX IF NOT EXISTS idx_activities_taskId ON activities(taskId);

    CREATE TABLE IF NOT EXISTS messages (
      id          TEXT PRIMARY KEY,
      jobId       TEXT NOT NULL,
      taskId      TEXT,
      fromAgentId TEXT NOT NULL,
      toAgentId   TEXT,
      inputNeeded INTEGER NOT NULL DEFAULT 0,
      alertKind   TEXT,
      subject     TEXT,
      body        TEXT NOT NULL,
      sentAt      TEXT NOT NULL,
      readBy      TEXT NOT NULL DEFAULT '[]'
    );

    CREATE INDEX IF NOT EXISTS idx_messages_jobId ON messages(jobId);
    CREATE INDEX IF NOT EXISTS idx_messages_toAgentId ON messages(toAgentId);

    -- The OAuth relay's sign-in sessions. Nothing reads or writes them since the
    -- relay was removed (2026-10-24). The table stays because every backup made
    -- with secrets before then carries its row dump, and a restore refuses a
    -- table the census does not carry (backup/restore-census.ts).
    CREATE TABLE IF NOT EXISTS oauth_sessions (
      id          TEXT PRIMARY KEY,
      provider    TEXT NOT NULL,
      jobId       TEXT,
      returnUrl   TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'pending',
      remoteName  TEXT,
      error       TEXT,
      createdAt   TEXT NOT NULL,
      completedAt TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_oauth_sessions_status ON oauth_sessions(status);
    CREATE INDEX IF NOT EXISTS idx_oauth_sessions_jobId ON oauth_sessions(jobId);

    CREATE TABLE IF NOT EXISTS workspace_remotes (
      id          TEXT PRIMARY KEY,
      jobId       TEXT,
      remoteName  TEXT NOT NULL,
      provider    TEXT NOT NULL,
      label       TEXT,
      connectionRefId TEXT,
      connectionProjectId TEXT,
      connectionOptions TEXT,
      createdAt   TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_workspace_remotes_jobId ON workspace_remotes(jobId);
    CREATE INDEX IF NOT EXISTS idx_workspace_remotes_provider ON workspace_remotes(provider);

    CREATE TABLE IF NOT EXISTS sync_operations (
      id               TEXT PRIMARY KEY,
      jobId            TEXT NOT NULL,
      remoteId         TEXT NOT NULL,
      mountId          TEXT,
      direction        TEXT NOT NULL,
      status           TEXT NOT NULL,
      startedAt        TEXT NOT NULL,
      completedAt      TEXT,
      error            TEXT,
      bytesTransferred INTEGER,
      rcloneJobId      INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_sync_operations_jobId ON sync_operations(jobId);
    CREATE INDEX IF NOT EXISTS idx_sync_operations_status ON sync_operations(status);

    -- Durable "this sync pair has been baselined" state, split out of
    -- sync_operations (#467). The existence of an old done row in that table
    -- is what firstBisync and workspaceMountHasSuccessfulSync currently probe,
    -- which makes a disposable log row load-bearing and forces the retention in
    -- sync-operations-retention.ts to carry a never-delete floor. This table is
    -- the explicit state those callers should read instead, after which the log
    -- becomes honestly prunable by age.
    --
    -- key is the same grouping the retention uses: the mountId when there is
    -- one, else the job-path triple. A workspace can mount the same remote more
    -- than once, so (jobId, remoteId, direction) alone is NOT unique and cannot
    -- be the primary key -- that would merge two mounts into one baseline.
    -- Both readers are still served: the mount reader keys on mountId, the pair
    -- reader on (jobId, remoteId, direction) via the index below.
    --
    -- Written at runtime by recordSyncBaseline() in sync-baselines.ts. The
    -- one-time seed from the log (sync_baselines_backfill_v1, v0.3.163) was
    -- retired on 2026-08-29 once the whole fleet had run it.
    CREATE TABLE IF NOT EXISTS sync_baselines (
      key         TEXT PRIMARY KEY,
      jobId       TEXT NOT NULL,
      remoteId    TEXT NOT NULL,
      direction   TEXT NOT NULL,
      mountId     TEXT,
      baselinedAt TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sync_baselines_pair ON sync_baselines(jobId, remoteId, direction);
    CREATE INDEX IF NOT EXISTS idx_sync_baselines_mountId ON sync_baselines(mountId);
    -- NOTE: do NOT create idx_sync_operations_mountId here. The mountId column is
    -- added by migrateAddColumn() which runs AFTER this exec block, so on any DB
    -- whose sync_operations predates the column this statement throws
    -- "no such column: mountId" and aborts the ENTIRE exec block -- skipping every
    -- table defined below it (flow_providers, memory_systems, ...), which then
    -- breaks plugin registration. The index is created (guarded) after the
    -- migration instead -- see the idx_sync_operations_mountId block further down.

    CREATE TABLE IF NOT EXISTS workspaces (
      id          TEXT PRIMARY KEY,
      slug        TEXT NOT NULL,
      name        TEXT NOT NULL,
      description TEXT,
      localPath   TEXT NOT NULL DEFAULT '',
      isDefault   INTEGER NOT NULL DEFAULT 0,
      createdAt   TEXT NOT NULL,
      updatedAt   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workspace_mount_points (
      id            TEXT PRIMARY KEY,
      workspaceId   TEXT NOT NULL,
      remoteId      TEXT NOT NULL,
      remotePath    TEXT NOT NULL,
      localSubPath  TEXT NOT NULL DEFAULT '',
      direction     TEXT NOT NULL DEFAULT 'bisync',
      label         TEXT,
      createdAt     TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_workspace_mount_points_workspaceId ON workspace_mount_points(workspaceId);
    CREATE INDEX IF NOT EXISTS idx_workspace_mount_points_remoteId ON workspace_mount_points(remoteId);

    CREATE TABLE IF NOT EXISTS meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS domain_events (
      seq         INTEGER PRIMARY KEY AUTOINCREMENT,
      type        TEXT NOT NULL,
      scopeKey    TEXT NOT NULL,
      entityType  TEXT NOT NULL,
      entityId    TEXT NOT NULL,
      jobId       TEXT,
      workspaceId TEXT,
      taskId      TEXT,
      runId       TEXT,
      payload     TEXT,
      createdAt   TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_domain_events_seq ON domain_events(seq);
    CREATE INDEX IF NOT EXISTS idx_domain_events_type ON domain_events(type);
    CREATE INDEX IF NOT EXISTS idx_domain_events_jobId ON domain_events(jobId);
    CREATE INDEX IF NOT EXISTS idx_domain_events_workspaceId ON domain_events(workspaceId);

    CREATE TABLE IF NOT EXISTS applied_updates (
      filename    TEXT NOT NULL,
      type        TEXT NOT NULL,
      agentId     TEXT NOT NULL,
      appliedAt   TEXT NOT NULL,
      PRIMARY KEY (filename, type, agentId)
    );

    -- Server-side nudge rate-limiter: tracks how many completion nudges
    -- the orchestrator has fired into each webchat session within the
    -- current quiet window. Cleared when the user posts something new.
    -- One row per active sessionKey; deleted on reset.
    CREATE TABLE IF NOT EXISTS session_nudge_state (
      sessionKey   TEXT PRIMARY KEY,
      count        INTEGER NOT NULL DEFAULT 0,
      lastNudgeAt  TEXT NOT NULL
    );

    -- Append-only history of every session that has touched a task.
    -- The activity log carries event-level history; this table is the
    -- queryable session timeline keyed by taskId/jobId/sessionKey for
    -- the UI and back-tracing tools (logs_query, debug_job_trace).
    -- One row per (task, session, role) -- e.g. coordinator claims +
    -- worker links + worker completes is three rows for one task.
    CREATE TABLE IF NOT EXISTS task_sessions (
      id          TEXT PRIMARY KEY,
      jobId       TEXT NOT NULL,
      taskId      TEXT NOT NULL,
      sessionKey  TEXT NOT NULL,
      agentId     TEXT,
      role        TEXT NOT NULL,
      recordedAt  TEXT NOT NULL,
      message     TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_task_sessions_task    ON task_sessions(taskId);
    CREATE INDEX IF NOT EXISTS idx_task_sessions_job     ON task_sessions(jobId);
    CREATE INDEX IF NOT EXISTS idx_task_sessions_session ON task_sessions(sessionKey);

    CREATE TABLE IF NOT EXISTS job_worker_runs (
      id                    TEXT PRIMARY KEY,
      jobId                 TEXT NOT NULL,
      runId                 TEXT NOT NULL,
      taskId                TEXT NOT NULL,
      agentId               TEXT NOT NULL,
      workerSessionKey      TEXT NOT NULL UNIQUE,
      subagentRunId         TEXT,
      parentSessionKey      TEXT,
      coordinatorSessionKey TEXT,
      spawnedAt             TEXT NOT NULL,
      linkedAt              TEXT,
      lastSeenAt            TEXT,
      endedAt               TEXT,
      status                TEXT NOT NULL,
      spawnIdempotencyKey   TEXT,
      error                 TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_job_worker_runs_job    ON job_worker_runs(jobId);
    CREATE INDEX IF NOT EXISTS idx_job_worker_runs_run    ON job_worker_runs(runId);
    CREATE INDEX IF NOT EXISTS idx_job_worker_runs_task   ON job_worker_runs(taskId);
    CREATE INDEX IF NOT EXISTS idx_job_worker_runs_parent ON job_worker_runs(parentSessionKey);
    CREATE INDEX IF NOT EXISTS idx_job_worker_runs_status ON job_worker_runs(status);

    CREATE TABLE IF NOT EXISTS agent_tags (
      agentId  TEXT NOT NULL,
      tag      TEXT NOT NULL,
      PRIMARY KEY (agentId, tag)
    );

    CREATE INDEX IF NOT EXISTS idx_agent_tags_tag ON agent_tags(tag);

    CREATE TABLE IF NOT EXISTS tag_order (
      tag       TEXT PRIMARY KEY,
      position  INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS backup_exports (
      id                     TEXT PRIMARY KEY,
      createdAt              INTEGER NOT NULL,
      createdBy              TEXT NOT NULL,
      selectionJson          TEXT NOT NULL,
      scopeJson              TEXT,
      includeSecrets         INTEGER NOT NULL DEFAULT 0,
      includeWorkspaceFiles  INTEGER NOT NULL DEFAULT 0,
      includeDependencies    INTEGER NOT NULL DEFAULT 1,
      status                 TEXT NOT NULL,
      partCount              INTEGER,
      totalBytes             INTEGER,
      ttlExpiresAt           INTEGER,
      error                  TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_backup_exports_createdAt ON backup_exports(createdAt);
    CREATE INDEX IF NOT EXISTS idx_backup_exports_status ON backup_exports(status);
    CREATE INDEX IF NOT EXISTS idx_backup_exports_ttl ON backup_exports(ttlExpiresAt);

    CREATE TABLE IF NOT EXISTS backup_export_parts (
      exportId    TEXT NOT NULL,
      partNumber  INTEGER NOT NULL,
      filename    TEXT NOT NULL,
      sha256      TEXT NOT NULL,
      bytes       INTEGER NOT NULL,
      serveToken  TEXT NOT NULL,
      PRIMARY KEY (exportId, partNumber)
    );

    CREATE INDEX IF NOT EXISTS idx_backup_export_parts_exportId ON backup_export_parts(exportId);

    -- Everything a finished export recorded about itself, a row each, paged by
    -- backup.export.notes (backup/registry.ts): the items it left out, then
    -- every warning, grouped by store. secretName marks a file left out for a
    -- credential store's name, whose path only an administrator reads.
    CREATE TABLE IF NOT EXISTS backup_export_notes (
      exportId    TEXT NOT NULL,
      seq         INTEGER NOT NULL,
      kind        TEXT NOT NULL,
      type        TEXT,
      id          TEXT,
      reason      TEXT,
      archivePath TEXT,
      groupName   TEXT NOT NULL DEFAULT '',
      secretName  INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (exportId, seq)
    );

    -- How an export is prepared for download or a move (backup/prepared-set.ts):
    -- whole set or rolling window, where it is, and its manifest's link.
    CREATE TABLE IF NOT EXISTS backup_prepared_sets (
      exportId            TEXT PRIMARY KEY,
      mode                TEXT NOT NULL,
      encrypted           INTEGER NOT NULL DEFAULT 0,
      phase               TEXT NOT NULL,
      entitiesDone        INTEGER NOT NULL DEFAULT 0,
      entitiesTotal       INTEGER NOT NULL DEFAULT 0,
      deadlineAt          INTEGER NOT NULL,
      summaryJson         TEXT,
      manifestFilename    TEXT,
      manifestBytes       INTEGER,
      manifestSha256      TEXT,
      manifestServeToken  TEXT
    );

    CREATE TABLE IF NOT EXISTS backup_imports (
      id              TEXT PRIMARY KEY,
      createdAt       INTEGER NOT NULL,
      createdBy       TEXT NOT NULL,
      status          TEXT NOT NULL,
      exportId        TEXT,
      partCount       INTEGER,
      partsReceived   INTEGER NOT NULL DEFAULT 0,
      appliedAt       INTEGER,
      diffJson        TEXT,
      resolutionJson  TEXT,
      error           TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_backup_imports_createdAt ON backup_imports(createdAt);
    CREATE INDEX IF NOT EXISTS idx_backup_imports_status ON backup_imports(status);

    CREATE TABLE IF NOT EXISTS backup_audit (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      at           INTEGER NOT NULL,
      actor        TEXT NOT NULL,
      action       TEXT NOT NULL,
      targetId     TEXT NOT NULL,
      detailsJson  TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_backup_audit_at ON backup_audit(at);
    CREATE INDEX IF NOT EXISTS idx_backup_audit_targetId ON backup_audit(targetId);
    CREATE INDEX IF NOT EXISTS idx_backup_audit_action ON backup_audit(action);

    -- The backup move between two instances (backup/move/store.ts). backup_moves
    -- is the old instance's side, one row per export with a live or past code;
    -- backup_pulls the new instance's, one per import that pulls. Both hold a
    -- key derived from a move code, so neither is ever backed up (census: leave).
    CREATE TABLE IF NOT EXISTS backup_moves (
      exportId         TEXT PRIMARY KEY,
      keyId            TEXT NOT NULL UNIQUE,
      signingKey       TEXT NOT NULL,
      createdAt        INTEGER NOT NULL,
      createdBy        TEXT NOT NULL,
      expiresAt        INTEGER NOT NULL,
      claimDigest      TEXT,
      claimedAt        INTEGER,
      claimedByPeerId  TEXT,
      claimedByLabel   TEXT,
      revokedAt        INTEGER,
      refusal          TEXT,
      refusalPart      INTEGER,
      refusalBytes     INTEGER,
      ageHeader        TEXT
    );

    CREATE TABLE IF NOT EXISTS backup_pulls (
      importId      TEXT PRIMARY KEY,
      createdAt     INTEGER NOT NULL,
      createdBy     TEXT NOT NULL,
      origin        TEXT NOT NULL,
      sourcePeerId  TEXT NOT NULL,
      exportId      TEXT NOT NULL,
      keyId         TEXT NOT NULL,
      signingKey    TEXT NOT NULL,
      claim         TEXT NOT NULL,
      state         TEXT NOT NULL,
      refusal       TEXT,
      refusalPart   INTEGER,
      refusalBytes  INTEGER,
      listingJson   TEXT,
      updatedAt     INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_backup_pulls_source ON backup_pulls(sourcePeerId, exportId);
    CREATE INDEX IF NOT EXISTS idx_backup_pulls_state ON backup_pulls(state);

    -- ----- Flowdown execution engine (v1) -----
    --
    -- flow_runs holds the latest snapshot per run. flow_events is the
    -- append-only audit log. Attempt history is derived from events.
    -- Schema version tracked in meta('flowdown_schema_version').
    CREATE TABLE IF NOT EXISTS flow_runs (
      id                TEXT PRIMARY KEY,
      flowName          TEXT NOT NULL,
      flowPath          TEXT NOT NULL,
      status            TEXT NOT NULL,
      parentRunId       TEXT,
      callerStep        TEXT,
      depth             INTEGER NOT NULL DEFAULT 0,
      currentStep       TEXT,
      activeDispatchId  TEXT,
      currentAttempt    INTEGER NOT NULL DEFAULT 0,
      inputs            TEXT NOT NULL DEFAULT '{}',
      steps             TEXT NOT NULL DEFAULT '{}',
      runScratchpadPath TEXT,
      runScratchpadUpdatedAt TEXT,
      waitState         TEXT,
      triggeredBy       TEXT NOT NULL,
      agentId           TEXT NOT NULL,
      sessionId         TEXT NOT NULL,
      workspaceId       TEXT NOT NULL,
      projectId         TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000',
      mode              TEXT NOT NULL DEFAULT 'live',
      startedAt         TEXT NOT NULL,
      updatedAt         TEXT NOT NULL,
      completedAt       TEXT,
      output            TEXT,
      terminalReason    TEXT,
      eventCount        INTEGER NOT NULL DEFAULT 0,
      errorCount        INTEGER NOT NULL DEFAULT 0,
      retryCount        INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (parentRunId) REFERENCES flow_runs(id)
    );

    CREATE INDEX IF NOT EXISTS idx_flow_runs_status      ON flow_runs(status);
    -- Backs listRuns' startedAt DESC paging + the active-order CASE ordering
    -- (idx_flow_runs_status covers the live-run partition).
    CREATE INDEX IF NOT EXISTS idx_flow_runs_started     ON flow_runs(startedAt);
    CREATE INDEX IF NOT EXISTS idx_flow_runs_parent      ON flow_runs(parentRunId);
    CREATE INDEX IF NOT EXISTS idx_flow_runs_flowName    ON flow_runs(flowName);
    CREATE INDEX IF NOT EXISTS idx_flow_runs_workspace   ON flow_runs(workspaceId);
    CREATE INDEX IF NOT EXISTS idx_flow_runs_agent       ON flow_runs(agentId);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_flow_runs_session ON flow_runs(sessionId);

    CREATE TABLE IF NOT EXISTS flow_events (
      id              TEXT PRIMARY KEY,
      runId           TEXT NOT NULL,
      parentRunId     TEXT,
      dispatchId      TEXT,
      ts              INTEGER NOT NULL,
      kind            TEXT NOT NULL,
      step            TEXT,
      attemptNo       INTEGER,
      payload         TEXT NOT NULL DEFAULT '{}',
      triggeredBy     TEXT,
      FOREIGN KEY (runId) REFERENCES flow_runs(id)
    );

    CREATE INDEX IF NOT EXISTS idx_flow_events_run      ON flow_events(runId, ts);
    CREATE INDEX IF NOT EXISTS idx_flow_events_kind     ON flow_events(kind);
    CREATE INDEX IF NOT EXISTS idx_flow_events_ts       ON flow_events(ts);
    CREATE INDEX IF NOT EXISTS idx_flow_events_step     ON flow_events(runId, step);
    CREATE INDEX IF NOT EXISTS idx_flow_events_dispatch ON flow_events(runId, dispatchId);

    CREATE TABLE IF NOT EXISTS flow_builds (
      id             TEXT PRIMARY KEY,
      workspaceId    TEXT NOT NULL,
      flowName       TEXT NOT NULL,
      flowPath       TEXT NOT NULL,
      executionProjectId TEXT,
      sourceHash     TEXT,
      artifact       TEXT NOT NULL,
      compileReport  TEXT,
      acceptance     TEXT,
      specHashes     TEXT NOT NULL DEFAULT '{}',
      status         TEXT NOT NULL,
      createdAt      TEXT NOT NULL,
      acceptedAt     TEXT,
      acceptedRevision INTEGER,
      artifactAvailable INTEGER NOT NULL DEFAULT 1,
      cleanedAt      TEXT,
      entryPointInputSchema TEXT,
      supersededAt   TEXT,
      supersededBy   TEXT,
      retiredAt      TEXT,
      makerOrigin    TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_flow_builds_flow      ON flow_builds(workspaceId, flowName, createdAt);
    CREATE INDEX IF NOT EXISTS idx_flow_builds_status    ON flow_builds(status);
    CREATE INDEX IF NOT EXISTS idx_flow_builds_createdAt ON flow_builds(createdAt);

    CREATE TABLE IF NOT EXISTS flow_trigger_state (
      id           TEXT PRIMARY KEY,
      workspaceId  TEXT NOT NULL,
      flowName     TEXT NOT NULL,
      flowPath     TEXT NOT NULL,
      state        TEXT NOT NULL DEFAULT 'active',
      fireCount    INTEGER NOT NULL DEFAULT 0,
      lastFiredAt  INTEGER,
      lastRunId    TEXT,
      lastError    TEXT,
      registeredAt INTEGER NOT NULL,
      updatedAt    INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS flow_readiness_reports (
      reportId       TEXT PRIMARY KEY,
      phase          TEXT NOT NULL,
      readyForBuild  INTEGER NOT NULL,
      readyForActivation INTEGER NOT NULL DEFAULT 0,
      buildId        TEXT,
      sourceHash     TEXT NOT NULL,
      ingressDigest  TEXT NOT NULL,
      flowPath       TEXT NOT NULL,
      workspaceId    TEXT NOT NULL,
      generatedAt    TEXT NOT NULL,
      issuedAt       INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_flow_readiness_reports_flow
      ON flow_readiness_reports(workspaceId, flowPath, generatedAt);

    CREATE TABLE IF NOT EXISTS flow_semantic_lint_results (
      id            TEXT PRIMARY KEY,
      sourceHash    TEXT NOT NULL,
      reviewHash    TEXT NOT NULL,
      flowPath      TEXT NOT NULL,
      workspaceId   TEXT NOT NULL,
      status        TEXT NOT NULL CHECK (status IN ('pending', 'pass', 'fail', 'incomplete')),
      results       TEXT NOT NULL DEFAULT '[]',
      error         TEXT,
      createdAt     INTEGER NOT NULL,
      completedAt   INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_flow_semantic_lint_results_flow
      ON flow_semantic_lint_results(workspaceId, flowPath, createdAt);

    CREATE TABLE IF NOT EXISTS flow_dispatch_permits (
      token                    TEXT PRIMARY KEY,
      sourceHash               TEXT NOT NULL,
      reviewHash               TEXT NOT NULL,
      capabilityReportDigest  TEXT NOT NULL,
      externalIngress         INTEGER NOT NULL,
      readinessReportId       TEXT,
      flowPath                 TEXT NOT NULL,
      workspaceId              TEXT NOT NULL,
      issuedAt                 INTEGER NOT NULL,
      consumedAt               INTEGER,
      consumedByJobId          TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_flow_dispatch_permits_flow
      ON flow_dispatch_permits(workspaceId, flowPath, issuedAt);

    CREATE TABLE IF NOT EXISTS flow_compile_dispatches (
      jobId       TEXT NOT NULL,
      stage       TEXT NOT NULL CHECK (stage IN ('planner', 'compiler')),
      taskId      TEXT NOT NULL,
      sourceHash  TEXT NOT NULL,
      planHash    TEXT,
      reservedAt  INTEGER NOT NULL,
      PRIMARY KEY (jobId, stage),
      FOREIGN KEY (jobId) REFERENCES jobs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS flow_providers (
      id              TEXT PRIMARY KEY,
      workspaceId     TEXT NOT NULL,
      name            TEXT NOT NULL,
      description     TEXT,
      path            TEXT NOT NULL,
      kind            TEXT NOT NULL,
      state           TEXT NOT NULL DEFAULT 'draft',
      manifestHash    TEXT NOT NULL,
      manifestJson    TEXT NOT NULL DEFAULT '{}',
      artifactJson    TEXT,
      createdAt       TEXT NOT NULL,
      updatedAt       TEXT NOT NULL,
      approvedAt      TEXT,
      approvedBy      TEXT,
      lastError       TEXT,
      managedBy       TEXT NOT NULL DEFAULT 'compiled-artifact',
      UNIQUE(workspaceId, name)
    );

    CREATE TABLE IF NOT EXISTS flow_provider_runs (
      id              TEXT PRIMARY KEY,
      providerId      TEXT NOT NULL,
      workspaceId     TEXT NOT NULL,
      status          TEXT NOT NULL,
      kind            TEXT NOT NULL,
      pid             INTEGER,
      commandJson     TEXT NOT NULL DEFAULT '{}',
      startedAt       TEXT NOT NULL,
      stoppedAt       TEXT,
      lastHeartbeatAt TEXT,
      restartCount    INTEGER NOT NULL DEFAULT 0,
      stdout          TEXT NOT NULL DEFAULT '',
      stderr          TEXT NOT NULL DEFAULT '',
      lastError       TEXT
    );

    CREATE TABLE IF NOT EXISTS flow_provider_events (
      id                   TEXT PRIMARY KEY,
      providerId           TEXT NOT NULL,
      workspaceId          TEXT NOT NULL,
      eventType            TEXT NOT NULL,
      eventHash            TEXT NOT NULL,
      dedupeKey            TEXT,
      payloadJson          TEXT NOT NULL DEFAULT '{}',
      state                TEXT NOT NULL,
      matchedFlowNamesJson TEXT NOT NULL DEFAULT '[]',
      startedRunIdsJson    TEXT NOT NULL DEFAULT '[]',
      droppedReason        TEXT,
      occurredAt           TEXT,
      createdAt            TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS flow_provider_state (
      providerId TEXT NOT NULL,
      key        TEXT NOT NULL,
      valueJson  TEXT NOT NULL,
      updatedAt  TEXT NOT NULL,
      PRIMARY KEY(providerId, key)
    );

    -- ----- Operator channel (v1) -----
    -- Pending/answered asks from anywhere in the system to the human operator.
    -- Source is a JSON blob telling the reply router which callback to fire.
    CREATE TABLE IF NOT EXISTS operator_requests (
      id            TEXT PRIMARY KEY,
      token         TEXT NOT NULL UNIQUE,
      question      TEXT NOT NULL,
      context       TEXT,
      source        TEXT NOT NULL,
      urgency       TEXT NOT NULL DEFAULT 'normal',
      channels      TEXT NOT NULL DEFAULT '[]',
      status        TEXT NOT NULL DEFAULT 'pending',
      action        TEXT,
      dedupeKey     TEXT,
      actionClaimToken     TEXT,
      actionClaimedAt      TEXT,
      actionClaimExpiresAt TEXT,
      answer        TEXT,
      answeredAt    TEXT,
      answeredVia   TEXT,
      answeredFrom  TEXT,
      createdAt     TEXT NOT NULL,
      deadline      TEXT,
      timedOutAt    TEXT,
      cancelledAt   TEXT,
      cancelReason  TEXT,
      expectsReply  INTEGER,
      options       TEXT,
      noticeUnread  INTEGER,
      readAt        TEXT,
      remindAt      TEXT,
      escalatedAt   TEXT,
      recommendation TEXT,
      explainRequestedAt TEXT,
      pretend       INTEGER,
      tags          TEXT,
      reason        TEXT,
      recipientContactId   TEXT,
      recipientDisplayName TEXT,
      tagline       TEXT,
      body          TEXT,
      priority      TEXT,
      replyTo       TEXT,
      people        TEXT,
      optionEffects TEXT,
      optionFromCard TEXT,
      dismissedAt   TEXT,
      dismissedVia  TEXT,
      dismissedFrom TEXT,
      closedAt      TEXT,
      outcome       TEXT,
      revision      INTEGER,
      revisions     TEXT,
      updatedAt     TEXT,
      updatedMark   INTEGER,
      replyTurnAt   TEXT,
      replyTurnRunId TEXT,
      agentRepliedAt TEXT,
      replyRefusedAt TEXT,
      thread        TEXT,
      pendingDismissAt TEXT,
      pendingDismissMeta TEXT,
      heldUntil     TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_operator_requests_status   ON operator_requests(status);
    CREATE INDEX IF NOT EXISTS idx_operator_requests_deadline ON operator_requests(deadline);
    CREATE INDEX IF NOT EXISTS idx_operator_requests_token    ON operator_requests(token);
    CREATE INDEX IF NOT EXISTS idx_operator_requests_status_createdAt
      ON operator_requests(status, createdAt DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_operator_requests_createdAt
      ON operator_requests(createdAt DESC, id DESC);

    -- Normalized tag lookup table for indexed tag filtering and facet counts (N-12).
    -- Leading tag in PRIMARY KEY (tag, requestId) turns tag filters into index seeks;
    -- idx_operator_request_tags_requestId supports per-request maintenance and excludes.
    CREATE TABLE IF NOT EXISTS operator_request_tags (
      requestId TEXT NOT NULL,
      tag       TEXT NOT NULL,
      PRIMARY KEY (tag, requestId)
    );

    CREATE INDEX IF NOT EXISTS idx_operator_request_tags_requestId
      ON operator_request_tags(requestId);

    -- Indexed lookup from a body card's uiId to open inbox entries referencing it,
    -- so ui_update marks those entries updated in O(log N) without scanning operator_requests.
    CREATE TABLE IF NOT EXISTS operator_request_cards (
      uiId      TEXT NOT NULL,
      requestId TEXT NOT NULL,
      PRIMARY KEY (uiId, requestId)
    );

    CREATE INDEX IF NOT EXISTS idx_operator_request_cards_requestId
      ON operator_request_cards(requestId);

    -- Provider message ids correlate native Reply actions to the exact ask.
    -- The request itself remains the lifecycle authority; delivery rows are
    -- durable addressing metadata and never own a channel conversation.
    CREATE TABLE IF NOT EXISTS operator_request_deliveries (
      requestId      TEXT NOT NULL,
      channel        TEXT NOT NULL,
      accountId      TEXT NOT NULL DEFAULT '',
      conversationId TEXT NOT NULL,
      messageId      TEXT NOT NULL,
      createdAt      TEXT NOT NULL,
      sessionKey     TEXT,
      expiresAt      TEXT,
      PRIMARY KEY (channel, accountId, conversationId, messageId)
    );

    CREATE INDEX IF NOT EXISTS idx_operator_request_deliveries_request
      ON operator_request_deliveries(requestId);

    -- ----- Sandbox workspace shares (v1) -----
    -- Records that the sandboxed agent <agentId> has read-only access to the
    -- named workspace <workspaceId>. A corresponding RO bind-mount is created
    -- in the sandboxed agent's uid home by the sandbox-agent CLI. This table
    -- is the source of truth the gateway reconciles mounts against on startup.
    CREATE TABLE IF NOT EXISTS sandbox_workspace_shares (
      agentId     TEXT NOT NULL,
      workspaceId TEXT NOT NULL,
      sharedAt    TEXT NOT NULL,
      sharedBy    TEXT NOT NULL,
      mountPath   TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (agentId, workspaceId)
    );

    CREATE INDEX IF NOT EXISTS idx_sandbox_shares_agentId ON sandbox_workspace_shares(agentId);
    CREATE INDEX IF NOT EXISTS idx_sandbox_shares_workspaceId ON sandbox_workspace_shares(workspaceId);

    -- ----- Dynamic tool invocation audit (v1) -----
    -- One row per invocation of a dynamic tool, covering who called it,
    -- what inputs they passed, how long it took, and how the upstream
    -- responded. Inputs are stored as JSON; we deliberately do not store
    -- the resolved secret values. Retention is operator-managed.
    CREATE TABLE IF NOT EXISTS dynamic_tool_invocations (
      id               TEXT PRIMARY KEY,
      toolName         TEXT NOT NULL,
      toolVersion      INTEGER NOT NULL,
      agentId          TEXT NOT NULL,
      sessionKey       TEXT,
      startedAt        TEXT NOT NULL,
      durationMs       INTEGER NOT NULL,
      statusCode       INTEGER,
      outcome          TEXT NOT NULL,           -- 'ok' | 'validation_error' | 'http_error' | 'timeout' | 'executor_error'
      inputJson        TEXT NOT NULL DEFAULT '{}',
      outputFieldCount INTEGER NOT NULL DEFAULT 0,
      errorMessage     TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_dyn_tool_inv_toolName  ON dynamic_tool_invocations(toolName);
    CREATE INDEX IF NOT EXISTS idx_dyn_tool_inv_agentId   ON dynamic_tool_invocations(agentId);
    CREATE INDEX IF NOT EXISTS idx_dyn_tool_inv_startedAt ON dynamic_tool_invocations(startedAt);
    CREATE INDEX IF NOT EXISTS idx_dyn_tool_inv_outcome   ON dynamic_tool_invocations(outcome);

    -- ----- Memory systems registry (v0.2.2) -----
    -- One row per memory system on this instance. Source of truth is the
    -- four contract files on disk (README.md, READ.md, WRITE.md, access.json)
    -- at system_root; this table is a fast index built by the
    -- memory_systems.register RPC. is_legacy_engram flags the
    -- engram-inside-main-workspace special case; everything else lives in
    -- its own Player One workspace under mem-slug.
    CREATE TABLE IF NOT EXISTS memory_systems (
      slug             TEXT PRIMARY KEY,
      memory_id        TEXT NOT NULL DEFAULT (
                           lower(hex(randomblob(4))) || '-' ||
                           lower(hex(randomblob(2))) || '-' ||
                           lower(hex(randomblob(2))) || '-' ||
                           lower(hex(randomblob(2))) || '-' ||
                           lower(hex(randomblob(6)))
                         ),
      binding_version  INTEGER NOT NULL DEFAULT 1,
      workspace_path   TEXT NOT NULL,
      system_root      TEXT NOT NULL,
      audience         TEXT NOT NULL DEFAULT 'internal',
      purpose          TEXT,
      categories       TEXT NOT NULL DEFAULT '[]',
      access_json      TEXT NOT NULL DEFAULT '{}',
      fold_project     TEXT,
      -- Robust Fold binding (immutable UUID + endpoint identity). Survives
      -- slug renames; disambiguates across multiple Fold endpoints. Null
      -- when no Fold project is attached.
      fold_project_id    TEXT,
      fold_endpoint_url  TEXT,
      fold_token_var     TEXT,
      is_legacy_engram INTEGER NOT NULL DEFAULT 0,
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL,
      last_indexed     TEXT,
      -- sleep / reconcile state (v0.2.2+):
      -- threshold_files: trigger sleep when inbox file count >= this
      -- threshold_minutes: trigger sleep when minutes since last_sleep_at >= this
      -- (whichever fires first wins)
      -- sleep_enabled: 0 to disable sleep entirely for this system
      -- last_sleep_at: ISO ts of last successful sleep run
      -- last_sleep_started_at: durable automatic-run rate limit, including
      -- failed starts and gateway restarts
      -- sleep_run_id / sleep_pending_snapshot: durable in-flight run guard
      -- sleep_fault_*: circuit breaker state requiring operator attention
      threshold_files     INTEGER NOT NULL DEFAULT ${MEMORY_SLEEP_DEFAULT_THRESHOLD_FILES},
      threshold_minutes   INTEGER NOT NULL DEFAULT ${MEMORY_SLEEP_DEFAULT_THRESHOLD_MINUTES},
      sleep_enabled       INTEGER NOT NULL DEFAULT 1,
      last_sleep_at       TEXT,
      last_sleep_started_at TEXT,
      sleep_run_id          TEXT,
      sleep_pending_snapshot TEXT,
      sleep_fault_at        TEXT,
      sleep_fault_reason    TEXT,
      -- Canonical ownership metadata cached from system/settings.json.
      -- A partial unique index below enforces one primary space per agent.
      space_kind          TEXT NOT NULL DEFAULT 'shared'
                            CHECK (space_kind IN ('agent', 'shared')),
      owner_agent_id      TEXT,
      -- Display title caches the README H1. Recall-time summary caches
      -- SUMMARY.md, with a legacy README fallback. Source stays on disk.
      title               TEXT,
      summary             TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_memory_systems_workspace ON memory_systems(workspace_path);
    CREATE INDEX IF NOT EXISTS idx_memory_systems_audience ON memory_systems(audience);

    -- The unified inbound-webhook registry (Plan 04): one row per inbound
    -- endpoint, whatever it dispatches to. CRUD lives in
    -- infra/webhook-endpoints.ts; the table is created here with the rest of
    -- the store, by the one migrator, on the one connection.
    CREATE TABLE IF NOT EXISTS webhook_endpoints (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      kind          TEXT NOT NULL,
      target        TEXT NOT NULL DEFAULT '{}',
      source        TEXT NOT NULL,
      owner         TEXT,
      creator       TEXT,
      auth          TEXT NOT NULL DEFAULT '{"mode":"path"}',
      enabled       INTEGER NOT NULL DEFAULT 1,
      disabledReason TEXT,
      oneShot       INTEGER NOT NULL DEFAULT 0,
      contentTypes  TEXT NOT NULL DEFAULT '[]',
      maxBytes      INTEGER NOT NULL DEFAULT 1048576,
      ipAllowlist   TEXT,
      createdAt     INTEGER NOT NULL,
      expiresAt     INTEGER,
      revokedAt     INTEGER,
      revokedReason TEXT,
      lastFiredAt   INTEGER,
      fireCount     INTEGER NOT NULL DEFAULT 0,
      lastError     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_whk_kind    ON webhook_endpoints(kind);
    CREATE INDEX IF NOT EXISTS idx_whk_source  ON webhook_endpoints(source);
    CREATE INDEX IF NOT EXISTS idx_whk_expires ON webhook_endpoints(expiresAt);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_whk_name_active
      ON webhook_endpoints(name) WHERE revokedAt IS NULL;
  `);

  // Stamp the flowdown schema version in the meta table if not already present.
  db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('flowdown_schema_version', '1')").run();

  // Migrations for existing databases
  // Legacy message_offset_index/message_offsets tables are intentionally left
  // in place for rollback safety. The runtime now owns its derived index in
  // 1p.db, and new plugin databases no longer create these tables.
  // Legacy context_sources/agent_context_defaults follow the same rule: the
  // plugin imports them once into runtime-owned fold_sources/project_fold_sources
  // in 1p.db, then stops reading or writing them during normal operation.
  // Memory sleep columns. The durable start/run/fault fields close the
  // restart and failed-launch gaps left by the original in-process-only gate.
  // Durable registry identity is independent of the editable slug. Existing
  // rows receive one unique UUID during migration; binding_version changes
  // only when the registered workspace/root binding moves.
  // A bisync pass that ran with --resync cannot delete anything: rclone's
  // --resync makes both sides "a matching superset", copying files unique to
  // either side to the other, so a file deleted on one side and still present
  // on the other comes back. Without this column every surface reports such a
  // pass as an ordinary successful two-way sync, which is how a mirror can
  // grow for weeks with nothing to see (#492).
  migrateAddColumn(db, "sync_operations", "resync", "INTEGER NOT NULL DEFAULT 0");
  // Which engine ran the pass: "daemon" (the rclone rcd sidecar) or "child"
  // (rclone spawned by the gateway). Rows written before the child path exists
  // carry NULL and are reconciled over the rc API exactly as they always were.
  migrateAddColumn(db, "sync_operations", "runner", "TEXT");
  // Distinguish an explicit operator disable from a temporary hooks-off pause so
  // boot/reload reconciles never re-enable an operator-disabled config webhook.
  migrateAddColumn(db, "webhook_endpoints", "disabledReason", "TEXT");
  // "walk" pins this mount to the folder-by-folder listing after a recursive
  // one was stopped at the sync memory ceiling. NULL is the ordinary listing.
  migrateAddColumn(db, "workspace_mount_points", "listing", "TEXT");
  migrateAddColumn(db, "memory_systems", "memory_id", "TEXT");
  migrateAddColumn(db, "memory_systems", "binding_version", "INTEGER NOT NULL DEFAULT 1");
  backfillMemorySystemIdentity(db);
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_systems_memory_id
      ON memory_systems(memory_id COLLATE NOCASE);

    -- Databases upgraded from the pre-identity schema cannot gain a
    -- non-constant UUID default through ALTER TABLE. Keep inserts from an
    -- older rollback-compatible writer safe by filling any omitted identity.
    CREATE TRIGGER IF NOT EXISTS memory_systems_fill_identity_after_insert
      AFTER INSERT ON memory_systems
      WHEN NEW.memory_id IS NULL OR trim(NEW.memory_id) = ''
    BEGIN
      UPDATE memory_systems
         SET memory_id = lower(hex(randomblob(4))) || '-' ||
                         lower(hex(randomblob(2))) || '-' ||
                         lower(hex(randomblob(2))) || '-' ||
                         lower(hex(randomblob(2))) || '-' ||
                         lower(hex(randomblob(6)))
       WHERE rowid = NEW.rowid;
    END;
  `);
  migrateAddColumn(
    db,
    "memory_systems",
    "threshold_files",
    `INTEGER NOT NULL DEFAULT ${MEMORY_SLEEP_DEFAULT_THRESHOLD_FILES}`,
  );
  migrateAddColumn(db, "backup_exports", "scopeJson", "TEXT");
  migrateAddColumn(db, "backup_export_parts", "state", "TEXT NOT NULL DEFAULT 'ready'");
  // Server-side select all (the full backup round): the ids left out of a
  // selection key that stays "all", so a stored selection never lists every id.
  migrateAddColumn(db, "backup_exports", "excludeJson", "TEXT");
  // A restore's own state beside the import row: phase, progress, the preview
  // summary, the plan digest, the hold and the Finish setting up checklist
  // (backup/restore-state.ts). JSON, because every field is a shared contract
  // shape the UI reads whole, and it survives the restore's restart.
  migrateAddColumn(db, "backup_imports", "restoreJson", "TEXT");
  // When an applied import's staging was deleted (backup/applied-staging-sweep.ts):
  // the sweep asks the database which applied imports still have one, so a pass
  // with nothing to delete touches no folder.
  migrateAddColumn(db, "backup_imports", "stagingClearedAt", "INTEGER");
  // Every finished set's plain-language note, and the whole set as one tar
  // (backup/prepared-set.ts): their link ids, re-served after a restart.
  migrateAddColumn(db, "backup_prepared_sets", "infoFilename", "TEXT");
  migrateAddColumn(db, "backup_prepared_sets", "infoServeToken", "TEXT");
  migrateAddColumn(db, "backup_prepared_sets", "bundleServeToken", "TEXT");
  // What kind of failure a failed export had, for its row's short reason (backup/registry.ts).
  migrateAddColumn(db, "backup_exports", "errorCode", "TEXT");
  // What a chosen-items export carries beyond its selection (a project's home
  // Workspace, a flow's workspace), for its row (backup/registry.ts).
  migrateAddColumn(db, "backup_exports", "addedJson", "TEXT");
  // Which chat started an agent-driven backup or import, and when its end-of-job
  // system notice was sent (backup/job-notice.ts). Null for page-started jobs;
  // neither table travels in an export (census: leave).
  migrateAddColumn(db, "backup_exports", "startedBySessionKey", "TEXT");
  migrateAddColumn(db, "backup_exports", "endNoticeSentAt", "INTEGER");
  // Non-secret delivery metadata (Vault refs and workspace paths; never secret values)
  // for agent- and host-started exports (backup/agent-tools/export-run.ts).
  migrateAddColumn(db, "backup_exports", "agentDeliveryJson", "TEXT");
  migrateAddColumn(db, "backup_imports", "startedBySessionKey", "TEXT");
  migrateAddColumn(db, "backup_imports", "endNoticeSentAt", "INTEGER");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_backup_exports_pending_notice
      ON backup_exports(id)
      WHERE startedBySessionKey IS NOT NULL AND endNoticeSentAt IS NULL;
    CREATE INDEX IF NOT EXISTS idx_backup_imports_pending_notice
      ON backup_imports(id)
      WHERE startedBySessionKey IS NOT NULL AND endNoticeSentAt IS NULL;
  `);
  migrateAddColumn(
    db,
    "memory_systems",
    "threshold_minutes",
    `INTEGER NOT NULL DEFAULT ${MEMORY_SLEEP_DEFAULT_THRESHOLD_MINUTES}`,
  );
  migrateAddColumn(db, "memory_systems", "sleep_enabled", "INTEGER NOT NULL DEFAULT 1");
  migrateAddColumn(db, "memory_systems", "last_sleep_at", "TEXT");
  migrateAddColumn(db, "memory_systems", "last_sleep_started_at", "TEXT");
  migrateAddColumn(db, "memory_systems", "sleep_run_id", "TEXT");
  migrateAddColumn(db, "memory_systems", "sleep_pending_snapshot", "TEXT");
  migrateAddColumn(db, "memory_systems", "sleep_fault_at", "TEXT");
  migrateAddColumn(db, "memory_systems", "sleep_fault_reason", "TEXT");
  db.prepare(
    `UPDATE memory_systems
        SET last_sleep_started_at = last_sleep_at
      WHERE last_sleep_started_at IS NULL AND last_sleep_at IS NOT NULL`,
  ).run();
  // Robust Fold binding: store the immutable project UUID + the endpoint
  // identity alongside the human slug. Lets the link survive slug renames
  // and disambiguates across multiple Fold endpoints. Backfilled below
  // from the Fold source registry for memories that already have a fold_project slug.
  migrateAddColumn(db, "memory_systems", "fold_project_id", "TEXT");
  migrateAddColumn(db, "memory_systems", "fold_endpoint_url", "TEXT");
  migrateAddColumn(db, "memory_systems", "fold_token_var", "TEXT");
  // Descriptive title caches the README H1. Recall summary caches SUMMARY.md,
  // with a legacy README fallback. These columns are refreshed from disk.
  migrateAddColumn(db, "memory_systems", "title", "TEXT");
  migrateAddColumn(db, "memory_systems", "summary", "TEXT");
  migrateAddColumn(
    db,
    "memory_systems",
    "space_kind",
    "TEXT NOT NULL DEFAULT 'shared' CHECK (space_kind IN ('agent', 'shared'))",
  );
  migrateAddColumn(db, "memory_systems", "owner_agent_id", "TEXT");
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_systems_primary_agent
       ON memory_systems(owner_agent_id)
     WHERE space_kind = 'agent' AND owner_agent_id IS NOT NULL AND owner_agent_id != ''`,
  );

  migrateAddColumn(db, "jobs", "createdByAgent", "TEXT");
  migrateAddColumn(db, "jobs", "createdBySession", "TEXT");
  migrateAddColumn(db, "jobs", "operatorSession", "TEXT");
  migrateAddColumn(db, "jobs", "slug", "TEXT");
  migrateAddColumn(db, "jobs", "shortDescription", "TEXT");
  migrateAddColumn(db, "jobs", "plan", "TEXT");
  migrateAddColumn(db, "jobs", "planUpdatedAt", "TEXT");
  // Why the turn that created the job could not reach the operator's paired
  // devices, as an older build wrote it; read as an outside origin
  // (jobs/store/job-origin.ts).
  migrateAddColumn(db, "jobs", "operatorDeviceDenial", "TEXT");
  // Where the turn that created the job came from; written once
  // (jobs/store/job-origin.ts).
  migrateAddColumn(db, "jobs", "origin", "TEXT");
  // The scheduled jobs the turn that created the job descends from, a JSON list;
  // written once with origin (jobs/store/job-origin.ts).
  migrateAddColumn(db, "jobs", "scheduledJobs", "TEXT");
  // And their maker stamps, a JSON map by job id, written with the list
  // (sessions/turn-scheduled-jobs.ts); none on a row an older build wrote.
  migrateAddColumn(db, "jobs", "scheduledJobMakers", "TEXT");
  // Whether the turn that created the job had owner authority withheld
  // (for example, a waking harness-notice turn); written once with origin.
  migrateAddColumn(db, "jobs", "ownerAuthorityWithheld", "INTEGER");

  migrateAddColumn(db, "runs", "dependsOn", "TEXT NOT NULL DEFAULT '[]'");
  if (!hasColumn(db, "runs", "dependsOn")) {
    migrateAddColumn(db, "runs", "dependsOn", "TEXT");
  }
  migrateAddColumn(db, "runs", "plan", "TEXT");
  migrateAddColumn(db, "runs", "summary", "TEXT");
  migrateAddColumn(db, "runs", `"order"`, "INTEGER NOT NULL DEFAULT 0");
  if (!hasColumn(db, "runs", "order")) {
    migrateAddColumn(db, "runs", `"order"`, "INTEGER");
  }
  migrateAddColumn(db, "runs", "coordinatorSessionKey", "TEXT");
  migrateAddColumn(db, "messages", "inputNeeded", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "messages", "alertKind", "TEXT");
  migrateAddColumn(db, "messages", "taskId", "TEXT");
  migrateAddColumn(db, "oauth_sessions", "jobId", "TEXT");
  migrateAddColumn(db, "oauth_sessions", "remoteName", "TEXT");

  // sync_operations.mountId -- added so first-run bisync can detect "no prior
  // successful sync for this mount" and start with --resync. Pre-existing
  // installs created sync_operations without the column.
  migrateAddColumn(db, "sync_operations", "mountId", "TEXT");
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_sync_operations_mountId ON sync_operations(mountId)");
  } catch {
    /* ignore */
  }
  migrateAddColumn(db, "oauth_sessions", "error", "TEXT");
  migrateAddColumn(db, "oauth_sessions", "completedAt", "TEXT");
  migrateAddColumn(db, "workspace_remotes", "jobId", "TEXT");
  migrateAddColumn(db, "workspace_remotes", "label", "TEXT");
  migrateAddColumn(db, "workspace_remotes", "connectionRefId", "TEXT");
  migrateAddColumn(db, "workspace_remotes", "connectionProjectId", "TEXT");
  migrateAddColumn(db, "workspace_remotes", "connectionOptions", "TEXT");
  migrateAddColumn(db, "sync_operations", "bytesTransferred", "INTEGER");
  migrateAddColumn(db, "sync_operations", "rcloneJobId", "INTEGER");
  migrateAddColumn(db, "workspaces", "slug", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "workspaces", "localPath", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "workspaces", "isDefault", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "workspaces", "isManual", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "workspaces", "agentId", "TEXT");
  migrateAddColumn(db, "workspaces", "kind", "TEXT NOT NULL DEFAULT 'workspace'");
  migrateAddColumn(db, "workspaces", "foldProjectId", "TEXT");
  migrateAddColumn(db, "workspaces", "foldSubdir", "TEXT");
  migrateAddColumn(db, "workspaces", "isPinned", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "workspaces", "lastUsedAt", "TEXT");
  // Last-turn outgoing prompt size (= input + cacheRead + cacheWrite from the
  // most recent llm_output event). NOT cumulative. Used by the model picker
  // to flag "Too small" candidates: cumulative inputTokens can be 10x the
  // real prompt size on long sessions, falsely blocking valid switches.
  migrateAddColumn(db, "session_index", "lastTurnPromptTokens", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(
    db,
    "session_index",
    "contextProjectionSource",
    "TEXT CHECK (contextProjectionSource IS NULL OR contextProjectionSource IN ('transcript-path', 'compaction'))",
  );
  // Detailed provider usage is opt-in per session generation. Migration leaves
  // established rows at version 0; only authoritative versioned metadata promotes them.
  migrateAddColumn(db, "session_index", "usageSchemaVersion", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "session_index", "lastTurnInputTokens", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "session_index", "lastTurnOutputTokens", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "session_index", "lastTurnCacheReadTokens", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "session_index", "lastTurnCacheWriteTokens", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "session_index", "sinceCompactionInputTokens", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "session_index", "sinceCompactionOutputTokens", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "session_index", "sinceCompactionCacheReadTokens", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "session_index", "sinceCompactionCacheWriteTokens", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "session_index", "sinceCompactionTurnCount", "INTEGER NOT NULL DEFAULT 0");
  // Provider id (e.g. "anthropic", "ollama", "xai") for the session's active
  // model, captured on llm_input alongside `model`. Lets the topbar usage chips
  // aggregate per-provider token sums in SQL (debug.session.tokenUsage) instead
  // of reading + JSON-parsing every agent's sessions.json on every 30s poll.
  // Backfills lazily: a row gets its provider on its next llm_input turn.
  migrateAddColumn(db, "session_index", "modelProvider", "TEXT");
  migrateAddColumn(db, "tasks", "recoveryAttempts", "INTEGER NOT NULL DEFAULT 0");
  // Why a task's assignee got it, as JSON, when the claim had to say (#641).
  migrateAddColumn(db, "tasks", "assignment", "TEXT");

  migrateAddColumn(db, "session_index", "handoffFromSessionKey", "TEXT");
  migrateAddColumn(db, "session_index", "handoffFromAgentId", "TEXT");
  // The single preview the old pane last had open, as a small JSON bag. No
  // longer written: panels/store.ts reads it once to convert it into the chat's
  // first tab, and sessionIndexSetPanels clears it. Dropped a release after
  // planning/panels phase 1.
  migrateAddColumn(db, "session_index", "currentPreview", "TEXT");
  // Provenance flag: set to 1 once the user manually renames this session. The
  // auto-titler writes its title with source 'auto', which is refused while
  // this is 1, so a generated title can never
  // overwrite a title the operator typed. Cleared back to 0 if the user blanks
  // the title, re-enabling auto-titling.
  migrateAddColumn(db, "session_index", "titleSetByUser", "INTEGER NOT NULL DEFAULT 0");
  // Set once the LLM auto-titler has titled a session. Makes auto-titling
  // idempotent (runs at most once) via a durable server-side flag instead of
  // fragile in-memory UI state. The sessions.db authority now enforces this.
  migrateAddColumn(db, "session_index", "titleSetByAuto", "INTEGER NOT NULL DEFAULT 0");
  // Positive title provenance: 'user' (manual rename, locked), 'auto' (LLM
  // auto-titler, at-most-once), 'derived' (cheap first-message/channel title),
  // 'system' (placeholder seed like "New Agent"). NULL = unknown/legacy -- a
  // row with a title but NULL source is treated as potentially user-named and
  // is NEVER auto-retitled. This supersedes the two boolean flags above (kept
  // in the schema but no longer written).
  migrateAddColumn(db, "session_index", "titleSource", "TEXT");
  migrateAddColumn(db, "flow_runs", "runScratchpadPath", "TEXT");
  migrateAddColumn(db, "flow_runs", "runScratchpadUpdatedAt", "TEXT");
  migrateAddColumn(db, "flow_runs", "buildId", "TEXT");
  migrateAddColumn(db, "flow_runs", "sourceHash", "TEXT");
  migrateAddColumn(db, "flow_runs", "artifactSnapshot", "TEXT");
  // v6 multi-shape: which shape's executor runs this (state-machine | agent |
  // llm-stepped). Defaults to state-machine for rows minted before v6.
  migrateAddColumn(db, "flow_runs", "shape", "TEXT NOT NULL DEFAULT 'state-machine'");
  // v6 run identity: a private api-key-like secret (auth for callbacks /
  // flow_response / webhooks; never placed in a human channel) and a short,
  // human-quotable reference code (correlation only, NOT auth).
  migrateAddColumn(db, "flow_runs", "runKey", "TEXT");
  migrateAddColumn(db, "flow_runs", "runCode", "TEXT");
  // Runtime context is fixed when a run starts. This prevents a later browser
  // project switch from changing which project skills a live/resumed run sees.
  migrateAddColumn(db, "flow_runs", "projectId", "TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'");

  migrateAddColumn(db, "flow_builds", "sourceHash", "TEXT");
  migrateAddColumn(db, "flow_builds", "compileReport", "TEXT");
  migrateAddColumn(db, "flow_builds", "acceptance", "TEXT");
  migrateAddColumn(db, "flow_builds", "specHashes", "TEXT NOT NULL DEFAULT '{}'");
  migrateAddColumn(db, "flow_builds", "acceptedAt", "TEXT");
  // #613: an accepted build that a later build replaced is still an accepted
  // row, so reading one told you nothing about whether it was the live one.
  // Ordering already decides that (highest acceptedRevision wins); these two
  // columns only record the decision so a row can be read on its own.
  migrateAddColumn(db, "flow_builds", "supersededAt", "TEXT");
  migrateAddColumn(db, "flow_builds", "supersededBy", "TEXT");
  // The origin of the turn that built the flow (`flowdown/builds/maker-origin.ts`), written by the runtime only. NULL on
  // every build accepted before it existed, which reads as a maker nobody recorded: outside.
  migrateAddColumn(db, "flow_builds", "makerOrigin", "TEXT");
  // The origin that caps a run's build maker when its starter was outside (an app's start is `api`), written by the
  // runtime only (`flowdown/builds/maker-origin.ts`). NULL: the build's maker alone counts.
  migrateAddColumn(db, "flow_runs", "starterOrigin", "TEXT");
  // Backfill, and self-healing on every open. Without it the columns would be
  // NULL on every build accepted before they existed, and NULL reads as "this
  // is the live build" -- which is the exact ambiguity #613 is about, just
  // moved. An accepted build is superseded by the next accepted build of the
  // same flow by revision order, so the answer is already determined; this only
  // writes it down. `supersededAt IS NULL` makes it idempotent and lets a row
  // missed by a crash mid-accept be repaired at the next start.
  db.exec(`
    UPDATE flow_builds AS b
       SET supersededBy = (
             SELECT n.id FROM flow_builds n
              WHERE n.workspaceId = b.workspaceId AND n.flowName = b.flowName
                AND n.acceptedAt IS NOT NULL
                AND COALESCE(n.acceptedRevision, 0) > COALESCE(b.acceptedRevision, 0)
              ORDER BY COALESCE(n.acceptedRevision, 0), n.createdAt, n.id LIMIT 1),
           supersededAt = (
             SELECT n.createdAt FROM flow_builds n
              WHERE n.workspaceId = b.workspaceId AND n.flowName = b.flowName
                AND n.acceptedAt IS NOT NULL
                AND COALESCE(n.acceptedRevision, 0) > COALESCE(b.acceptedRevision, 0)
              ORDER BY COALESCE(n.acceptedRevision, 0), n.createdAt, n.id LIMIT 1)
     WHERE b.acceptedAt IS NOT NULL
       AND b.supersededAt IS NULL
       AND EXISTS (
             SELECT 1 FROM flow_builds n
              WHERE n.workspaceId = b.workspaceId AND n.flowName = b.flowName
                AND n.acceptedAt IS NOT NULL
                AND COALESCE(n.acceptedRevision, 0) > COALESCE(b.acceptedRevision, 0))
  `);
  migrateAddColumn(db, "flow_builds", "acceptedRevision", "INTEGER");
  migrateAddColumn(db, "flow_builds", "artifactAvailable", "INTEGER NOT NULL DEFAULT 1");
  migrateAddColumn(db, "flow_builds", "cleanedAt", "TEXT");
  migrateAddColumn(db, "flow_builds", "entryPointInputSchema", "TEXT");
  // Set when the flow is deleted (flowdown.deleteFlow): the build stays as
  // history for the runs that used it, and no start may use it again.
  migrateAddColumn(db, "flow_builds", "retiredAt", "TEXT");
  migrateAddColumn(db, "flow_builds", "executionProjectId", "TEXT");
  // v6 multi-shape: the canonical shape of this build. Propagated to
  // flow_runs.shape at run creation. Defaults to state-machine (v5 builds).
  migrateAddColumn(db, "flow_builds", "shape", "TEXT NOT NULL DEFAULT 'state-machine'");
  // v6 stable builds: a content hash of the flowdown-runtime copied (vendored)
  // into the flow at build time. Lets us tell which flows are pinned to an old
  // runtime and need a recompile. Null for builds made before vendoring.
  migrateAddColumn(db, "flow_builds", "runtimeVersion", "TEXT");
  // Build authority is logical, not chronological. Historical/imported rows
  // can carry future acceptedAt values, so wall-clock time cannot decide which
  // accepted build is current. Backfill a stable per-flow revision once; every
  // new accepted build then takes max(revision) + 1.
  db.exec(`
    WITH existing AS (
      SELECT workspaceId,
             flowName,
             COALESCE(MAX(CASE WHEN acceptedRevision >= 1 THEN acceptedRevision END), 0) AS maxRevision
        FROM flow_builds
       WHERE status = 'built'
       GROUP BY workspaceId, flowName
    ), missing AS (
      SELECT id,
             workspaceId,
             flowName,
             ROW_NUMBER() OVER (
               PARTITION BY workspaceId, flowName
               ORDER BY COALESCE(acceptedAt, createdAt), createdAt, id
             ) AS ordinal
        FROM flow_builds
       WHERE status = 'built' AND (acceptedRevision IS NULL OR acceptedRevision < 1)
    )
    UPDATE flow_builds
       SET acceptedRevision = (
         SELECT existing.maxRevision + missing.ordinal
           FROM missing
           JOIN existing
             ON existing.workspaceId = missing.workspaceId
            AND existing.flowName = missing.flowName
          WHERE missing.id = flow_builds.id
       )
     WHERE status = 'built' AND (acceptedRevision IS NULL OR acceptedRevision < 1);
  `);

  migrateAddColumn(db, "flow_trigger_state", "workspaceId", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_trigger_state", "flowName", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_trigger_state", "flowPath", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_trigger_state", "state", "TEXT NOT NULL DEFAULT 'active'");
  migrateAddColumn(db, "flow_trigger_state", "fireCount", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "flow_trigger_state", "lastFiredAt", "INTEGER");
  migrateAddColumn(db, "flow_trigger_state", "lastRunId", "TEXT");
  migrateAddColumn(db, "flow_trigger_state", "lastError", "TEXT");
  migrateAddColumn(db, "flow_trigger_state", "registeredAt", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "flow_trigger_state", "updatedAt", "INTEGER NOT NULL DEFAULT 0");

  migrateAddColumn(db, "flow_readiness_reports", "ingressDigest", "TEXT");
  migrateAddColumn(db, "flow_readiness_reports", "readyForActivation", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "flow_readiness_reports", "buildId", "TEXT");
  migrateAddColumn(db, "flow_dispatch_permits", "consumedAt", "INTEGER");
  migrateAddColumn(db, "flow_dispatch_permits", "consumedByJobId", "TEXT");

  migrateAddColumn(db, "flow_providers", "workspaceId", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_providers", "name", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_providers", "description", "TEXT");
  migrateAddColumn(db, "flow_providers", "path", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_providers", "kind", "TEXT NOT NULL DEFAULT 'poller'");
  migrateAddColumn(db, "flow_providers", "state", "TEXT NOT NULL DEFAULT 'draft'");
  migrateAddColumn(db, "flow_providers", "manifestHash", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_providers", "manifestJson", "TEXT NOT NULL DEFAULT '{}'");
  migrateAddColumn(db, "flow_providers", "artifactJson", "TEXT");
  migrateAddColumn(db, "flow_providers", "createdAt", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_providers", "updatedAt", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_providers", "approvedAt", "TEXT");
  migrateAddColumn(db, "flow_providers", "approvedBy", "TEXT");
  migrateAddColumn(db, "flow_providers", "lastError", "TEXT");
  migrateAddColumn(db, "flow_providers", "managedBy", "TEXT NOT NULL DEFAULT 'compiled-artifact'");

  migrateAddColumn(db, "flow_provider_runs", "providerId", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_provider_runs", "workspaceId", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_provider_runs", "status", "TEXT NOT NULL DEFAULT 'running'");
  migrateAddColumn(db, "flow_provider_runs", "kind", "TEXT NOT NULL DEFAULT 'poller'");
  migrateAddColumn(db, "flow_provider_runs", "pid", "INTEGER");
  migrateAddColumn(db, "flow_provider_runs", "commandJson", "TEXT NOT NULL DEFAULT '{}'");
  migrateAddColumn(db, "flow_provider_runs", "startedAt", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_provider_runs", "stoppedAt", "TEXT");
  migrateAddColumn(db, "flow_provider_runs", "lastHeartbeatAt", "TEXT");
  migrateAddColumn(db, "flow_provider_runs", "restartCount", "INTEGER NOT NULL DEFAULT 0");
  migrateAddColumn(db, "flow_provider_runs", "stdout", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_provider_runs", "stderr", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_provider_runs", "lastError", "TEXT");

  migrateAddColumn(db, "flow_provider_events", "providerId", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_provider_events", "workspaceId", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_provider_events", "eventType", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_provider_events", "eventHash", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_provider_events", "dedupeKey", "TEXT");
  migrateAddColumn(db, "flow_provider_events", "payloadJson", "TEXT NOT NULL DEFAULT '{}'");
  migrateAddColumn(db, "flow_provider_events", "state", "TEXT NOT NULL DEFAULT 'draft'");
  migrateAddColumn(db, "flow_provider_events", "matchedFlowNamesJson", "TEXT NOT NULL DEFAULT '[]'");
  migrateAddColumn(db, "flow_provider_events", "startedRunIdsJson", "TEXT NOT NULL DEFAULT '[]'");
  migrateAddColumn(db, "flow_provider_events", "droppedReason", "TEXT");
  migrateAddColumn(db, "flow_provider_events", "occurredAt", "TEXT");
  migrateAddColumn(db, "flow_provider_events", "createdAt", "TEXT NOT NULL DEFAULT ''");

  migrateAddColumn(db, "flow_provider_state", "providerId", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_provider_state", "key", "TEXT NOT NULL DEFAULT ''");
  migrateAddColumn(db, "flow_provider_state", "valueJson", "TEXT NOT NULL DEFAULT '{}'");
  migrateAddColumn(db, "flow_provider_state", "updatedAt", "TEXT NOT NULL DEFAULT ''");

  // Stores the Player One session-binding id we created for the lock, so we
  // can unbind it on release rather than letting it linger until its own
  // TTL. Nullable: a lock can exist without a binding if bind failed.
  migrateAddColumn(db, "flow_conversation_locks", "bindingId", "TEXT");

  // operator_requests.action -- an optional JSON click-action carried by a
  // notification (e.g. {kind:"open_chat", agentId, prompt}). Lets the in-app
  // bell render a request as a one-click nudge that opens a chat and starts a
  // prompt. NULL for ordinary asks/notifications. See notifyOpenChat().
  migrateAddColumn(db, "operator_requests", "action", "TEXT");
  // Optional stable identity for notifications that must have at most one
  // pending row. A cancelled, answered, or timed-out row releases the key so a
  // later occurrence can notify the operator again.
  migrateAddColumn(db, "operator_requests", "dedupeKey", "TEXT");
  // Short server-owned lease used when a browser consumes an in-app action.
  // These fields are deliberately not exposed through OperatorRequest: only
  // the claimant receives its opaque token through the claim RPC.
  migrateAddColumn(db, "operator_requests", "actionClaimToken", "TEXT");
  migrateAddColumn(db, "operator_requests", "actionClaimedAt", "TEXT");
  migrateAddColumn(db, "operator_requests", "actionClaimExpiresAt", "TEXT");
  // Whether anything waits for an answer. A bell or notice that stays pending
  // (a permission request's bell, a resource alert) is not a question, so a
  // reply never answers it. NULL on rows from before: those with delivery rows
  // were all questions, because only questions recorded deliveries then.
  migrateAddColumn(db, "operator_requests", "expectsReply", "INTEGER");
  // A question's choices, a JSON array of strings (operator_ask's `options`).
  migrateAddColumn(db, "operator_requests", "options", "TEXT");
  // A notice the in-app bell still shows (1) until the operator reads or
  // dismisses it (#880), and when they did. Notices are closed at once, so the
  // bell cannot find them by status.
  migrateAddColumn(db, "operator_requests", "noticeUnread", "INTEGER");
  migrateAddColumn(db, "operator_requests", "readAt", "TEXT");
  // A quiet question (Now and the bell only) is pushed to the operator's
  // channels at `remindAt` if still unanswered, once; `escalatedAt` is when it
  // was. NULL on every other row.
  migrateAddColumn(db, "operator_requests", "remindAt", "TEXT");
  migrateAddColumn(db, "operator_requests", "escalatedAt", "TEXT");
  // A question's recommended answer: one of its options' text, or a short line
  // of the asker's own. Channels show it first and marked. NULL when none.
  migrateAddColumn(db, "operator_requests", "recommendation", "TEXT");
  // 1 when a chat of a pretend project raised the request (D-1127): decided and written when the request is made, and the
  // operator's own lists leave it out. NULL on every other row and on every row made before the column.
  migrateAddColumnChecked(db, "operator_requests", "pretend", "INTEGER");
  // When the operator last pressed "Explain more" on a question that waits:
  // the asking chat is asked to explain it, at most once a minute, and the
  // cards say so. NULL until they press it, and again once the asker updates
  // the question.
  migrateAddColumn(db, "operator_requests", "explainRequestedAt", "TEXT");
  // Fixed system tags (`source:*`, `kind:*`, `recipient:*`, `channel:*`, `project:*`)
  // plus validated free-form tags, stored as a JSON array so every inbox view can
  // filter from one store (A1, 30 Nov 2026). Existing NULL rows are backfilled once.
  migrateAddColumnChecked(db, "operator_requests", "tags", "TEXT");
  // Normalized tag lookup table + supporting indexes & cleanup triggers (N-12).
  // Created before backfills so both NULL-tag backfill and existing-JSON backfill
  // can populate `operator_request_tags` atomically.
  db.exec(`
    CREATE TABLE IF NOT EXISTS operator_request_tags (
      requestId TEXT NOT NULL,
      tag       TEXT NOT NULL,
      PRIMARY KEY (tag, requestId)
    );
    CREATE INDEX IF NOT EXISTS idx_operator_request_tags_requestId
      ON operator_request_tags(requestId);

    -- Indexed lookup from a body card's uiId to open inbox entries referencing it,
    -- so ui_update marks those entries updated in O(log N) without scanning operator_requests.
    CREATE TABLE IF NOT EXISTS operator_request_cards (
      uiId      TEXT NOT NULL,
      requestId TEXT NOT NULL,
      PRIMARY KEY (uiId, requestId)
    );

    CREATE INDEX IF NOT EXISTS idx_operator_request_cards_requestId
      ON operator_request_cards(requestId);
    CREATE INDEX IF NOT EXISTS idx_operator_requests_status_createdAt
      ON operator_requests(status, createdAt DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_operator_requests_createdAt
      ON operator_requests(createdAt DESC, id DESC);
    CREATE TRIGGER IF NOT EXISTS operator_requests_tags_after_delete
    AFTER DELETE ON operator_requests
    BEGIN
      DELETE FROM operator_request_tags WHERE requestId = OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS operator_requests_tags_clear_invalid_after_update
    AFTER UPDATE OF tags ON operator_requests
    WHEN NEW.tags IS NULL OR NOT json_valid(NEW.tags) OR json_type(NEW.tags) != 'array'
    BEGIN
      DELETE FROM operator_request_tags WHERE requestId = NEW.id;
    END;
  `);
  backfillOperatorRequestTags(db);
  backfillOperatorRequestTagIndex(db);
  // One-line reason required for Urgent items, shown on inbox items and
  // text-carrying channel notifications (D7, N-08). NULL when not given.
  migrateAddColumnChecked(db, "operator_requests", "reason", "TEXT");
  // 0-based step index persisted for one-after-another mode escalation (N-07)
  // so gateway restarts never reset or repeat already-delivered steps.
  migrateAddColumnChecked(db, "operator_requests", "escalationStep", "INTEGER");
  // The bell asks for these every few seconds; only a handful are ever unread.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_operator_requests_unread_notices ON operator_requests(createdAt) WHERE noticeUnread = 1",
  );

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_operator_requests_pending_dedupe
      ON operator_requests(dedupeKey)
      WHERE status = 'pending' AND dedupeKey IS NOT NULL;
    CREATE TABLE IF NOT EXISTS operator_request_deliveries (
      requestId      TEXT NOT NULL,
      channel        TEXT NOT NULL,
      accountId      TEXT NOT NULL DEFAULT '',
      conversationId TEXT NOT NULL,
      messageId      TEXT NOT NULL,
      createdAt      TEXT NOT NULL,
      PRIMARY KEY (channel, accountId, conversationId, messageId)
    );
    CREATE INDEX IF NOT EXISTS idx_operator_request_deliveries_request
      ON operator_request_deliveries(requestId);
    CREATE INDEX IF NOT EXISTS idx_flow_builds_accepted  ON flow_builds(workspaceId, flowName, acceptedAt);
    CREATE INDEX IF NOT EXISTS idx_flow_builds_revision  ON flow_builds(workspaceId, flowName, acceptedRevision);
    CREATE INDEX IF NOT EXISTS idx_flow_runs_code         ON flow_runs(runCode);
    CREATE INDEX IF NOT EXISTS idx_flow_runs_project      ON flow_runs(projectId);
    CREATE INDEX IF NOT EXISTS idx_flow_trigger_state_flow ON flow_trigger_state(workspaceId, flowName);
    CREATE INDEX IF NOT EXISTS idx_flow_trigger_state_state ON flow_trigger_state(state);
    CREATE TABLE IF NOT EXISTS flow_conversation_locks (
      channel        TEXT NOT NULL,
      accountId      TEXT NOT NULL DEFAULT '',
      conversationId TEXT NOT NULL,
      flowName       TEXT NOT NULL,
      runId          TEXT,
      acquiredAt     INTEGER NOT NULL,
      expiresAt      INTEGER NOT NULL,
      reason         TEXT,
      bindingId      TEXT,
      PRIMARY KEY (channel, accountId, conversationId)
    );
    CREATE INDEX IF NOT EXISTS idx_flow_conversation_locks_expires ON flow_conversation_locks(expiresAt);
    CREATE INDEX IF NOT EXISTS idx_flow_conversation_locks_run ON flow_conversation_locks(runId);
    CREATE INDEX IF NOT EXISTS idx_flow_conversation_locks_flow ON flow_conversation_locks(flowName);
    CREATE INDEX IF NOT EXISTS idx_flow_providers_workspace ON flow_providers(workspaceId);
    CREATE INDEX IF NOT EXISTS idx_flow_providers_state ON flow_providers(state);
    CREATE INDEX IF NOT EXISTS idx_flow_providers_managed_by ON flow_providers(managedBy);
    CREATE INDEX IF NOT EXISTS idx_flow_provider_runs_provider ON flow_provider_runs(providerId, startedAt);
    CREATE INDEX IF NOT EXISTS idx_flow_provider_runs_status ON flow_provider_runs(status);
    CREATE INDEX IF NOT EXISTS idx_flow_provider_events_provider ON flow_provider_events(providerId, createdAt);
    CREATE INDEX IF NOT EXISTS idx_flow_provider_events_workspace ON flow_provider_events(workspaceId, createdAt);
    CREATE INDEX IF NOT EXISTS idx_flow_provider_events_type ON flow_provider_events(eventType);

    -- ----- Flow Runtime v4 -----
    -- pending_asks: every in-flight ask_human / ask_agent / ask_flow.
    -- See planning/runtime/SURFACE.md § 6.
    CREATE TABLE IF NOT EXISTS pending_asks (
      correlationId       TEXT PRIMARY KEY,
      kind                TEXT NOT NULL,                  -- 'agent' | 'human' | 'flow'
      ownerRunId          TEXT NOT NULL,
      ownerStep           TEXT,
      mediatorSessionKey  TEXT,                           -- only set for kind='human'
      target              TEXT NOT NULL,                  -- JSON
      goal                TEXT,
      schema              TEXT NOT NULL,                  -- JSON Schema
      status              TEXT NOT NULL DEFAULT 'open',
      idleTimeoutMs       INTEGER NOT NULL,
      hardTimeoutMs       INTEGER NOT NULL,
      idleDeadline        TEXT NOT NULL,                  -- ISO8601
      hardDeadline        TEXT NOT NULL,                  -- ISO8601
      extendedByMs        INTEGER NOT NULL DEFAULT 0,
      lastActivityAt      TEXT NOT NULL,
      resultPayload       TEXT,
      failureReason       TEXT,
      metadata            TEXT,
      createdAt           TEXT NOT NULL,
      completedAt         TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_pending_asks_status     ON pending_asks(status);
    CREATE INDEX IF NOT EXISTS idx_pending_asks_idle       ON pending_asks(idleDeadline);
    CREATE INDEX IF NOT EXISTS idx_pending_asks_hard       ON pending_asks(hardDeadline);
    CREATE INDEX IF NOT EXISTS idx_pending_asks_owner      ON pending_asks(ownerRunId);
    CREATE INDEX IF NOT EXISTS idx_pending_asks_mediator   ON pending_asks(mediatorSessionKey);

    -- flow_run_waits: every rt.await registration; consumed on match.
    -- See planning/runtime/SURFACE.md § 6.
    CREATE TABLE IF NOT EXISTS flow_run_waits (
      waitId          TEXT PRIMARY KEY,
      runId           TEXT NOT NULL,
      invocationId    TEXT NOT NULL,
      matcher         TEXT NOT NULL,                      -- JSON EventMatcher
      timeoutMs       INTEGER,
      awakeAt         TEXT,                               -- ISO8601 wallclock; precomputed for timer matchers
      status          TEXT NOT NULL DEFAULT 'open',
      matchedEventId  TEXT,
      createdAt       TEXT NOT NULL,
      resolvedAt      TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_flow_run_waits_status   ON flow_run_waits(status);
    CREATE INDEX IF NOT EXISTS idx_flow_run_waits_awakeAt  ON flow_run_waits(awakeAt);
    CREATE INDEX IF NOT EXISTS idx_flow_run_waits_run      ON flow_run_waits(runId);

    -- flow_run_state: per-run K/V state (rt.state.get / set / delete), keyed
    -- by (runId, key); the value is JSON-serialised. Read and written by
    -- runtime/runState.ts.
    CREATE TABLE IF NOT EXISTS flow_run_state (
      runId       TEXT NOT NULL,
      key         TEXT NOT NULL,
      value       TEXT NOT NULL,
      updatedAt   TEXT NOT NULL,
      PRIMARY KEY (runId, key)
    );
    CREATE INDEX IF NOT EXISTS idx_flow_run_state_run ON flow_run_state(runId);

    -- webhook_registrations: every rt.webhook.register call. Maps a
    -- public URL path segment to a flow run's open await. The HTTP
    -- ingress handler reads this table to look up the correlationId and
    -- publish a webhook.fired event. One-shot rows are revoked after
    -- the first delivery; the dispatcher sweep also revokes expired rows.
    -- See planning/runtime/SURFACE.md § webhook receiver plumbing.
    CREATE TABLE IF NOT EXISTS webhook_registrations (
      name            TEXT PRIMARY KEY,                   -- URL path segment (auto-minted for one-shot)
      runId           TEXT NOT NULL,
      correlationId   TEXT NOT NULL,                      -- links to the open flow_run_waits row
      oneShot         INTEGER NOT NULL DEFAULT 1,         -- 0 = persistent (operator-named), 1 = revoke after first delivery
      signingSecret   TEXT,                               -- HMAC secret; NULL = path-is-secret mode
      contentTypes    TEXT NOT NULL DEFAULT '[]',         -- JSON array; empty = accept any
      maxBytes        INTEGER NOT NULL DEFAULT 1048576,
      ipAllowlist     TEXT,                               -- JSON array of CIDRs; NULL = any
      expiresAt       INTEGER NOT NULL,                   -- unix ms
      createdAt       INTEGER NOT NULL,
      revokedAt       INTEGER,                            -- NULL until revoked
      revokedReason   TEXT,                               -- 'one_shot_fired' | 'expired' | 'explicit' | 'run_terminated'
      lastFiredAt     INTEGER,
      fireCount       INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_webhook_reg_run        ON webhook_registrations(runId);
    CREATE INDEX IF NOT EXISTS idx_webhook_reg_expires    ON webhook_registrations(expiresAt);
    CREATE INDEX IF NOT EXISTS idx_webhook_reg_correlation ON webhook_registrations(correlationId);

    -- subscription_registrations: generic non-flow consumer subscriptions
    -- against the same trigger sources flows already use (channel.message,
    -- webhook.fired, etc). Lets other plugins / agent tools / future
    -- subsystems register their own callbacks without going through the
    -- flow build lifecycle. The dispatch layer (subscriptionConsumers.ts)
    -- routes each match to the right consumer kind.
    --
    -- consumer is a JSON-encoded discriminated union:
    --   {kind:"callback", id:"my-handler-id"}
    --     → calls a runtime-registered in-process function
    --   {kind:"event", topic:"oauth.callback"}
    --     → publishes a typed event onto the v4 internal bus
    -- Flow consumers DO NOT use this table — they go through
    -- flow_trigger_state, owned by flow.build.
    CREATE TABLE IF NOT EXISTS subscription_registrations (
      id              TEXT PRIMARY KEY,                   -- 'sub_<ulid>'
      eventType       TEXT NOT NULL,                      -- 'webhook.fired' | 'channel.message' | ...
      filter          TEXT NOT NULL DEFAULT '{}',         -- JSON; same shape as flow trigger filter
      consumer        TEXT NOT NULL,                      -- JSON; {kind:"callback"|"event", ...}
      consumerKey     TEXT NOT NULL,                      -- denormalised for indexed lookup (kind+id|topic)
      ownerTag        TEXT,                               -- optional: which subsystem owns this row (for cleanup)
      enabled         INTEGER NOT NULL DEFAULT 1,
      createdAt       INTEGER NOT NULL,
      updatedAt       INTEGER NOT NULL,
      lastFiredAt     INTEGER,
      fireCount       INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_sub_reg_eventType   ON subscription_registrations(eventType);
    CREATE INDEX IF NOT EXISTS idx_sub_reg_consumer    ON subscription_registrations(consumerKey);
    CREATE INDEX IF NOT EXISTS idx_sub_reg_owner       ON subscription_registrations(ownerTag);

    -- contacts: directory of people/external accounts the workspace can communicate with.
    -- See planning/runtime/CONTACTS.md § 2.
    -- 2026-05-17: listId is the primary partition. workspaceId
    -- preserved on disk for back-compat (callers still pass it; reads
    -- ignore it) -- safer than dropping a column in flight.
    CREATE TABLE IF NOT EXISTS contacts (
      id              TEXT PRIMARY KEY,                   -- 'contact_<ulid>' or stable slug
      listId          TEXT NOT NULL DEFAULT 'list_main',  -- primary partition (top-level)
      workspaceId     TEXT NOT NULL DEFAULT 'default',    -- LEGACY; preserved for back-compat reads, ignored 2026-05-17+
      displayName     TEXT NOT NULL,
      kind            TEXT NOT NULL,                      -- 'operator' | 'team' | 'customer' | 'external'
      isPrimary       INTEGER NOT NULL DEFAULT 0,
      metadata        TEXT,                               -- JSON
      createdAt       TEXT NOT NULL,
      updatedAt       TEXT NOT NULL
    );

    -- Legacy indexes kept so EXPLAIN QUERY PLAN doesn't degrade on
    -- old code paths that still join through workspaceId.
    CREATE INDEX IF NOT EXISTS idx_contacts_workspace_kind ON contacts(workspaceId, kind);
    CREATE INDEX IF NOT EXISTS idx_contacts_workspace_name ON contacts(workspaceId, displayName);

    -- Active indexes (post-2026-05-17 model): list-scoped.
    CREATE INDEX IF NOT EXISTS idx_contacts_list_kind ON contacts(listId, kind);

    -- Partial unique: at most one primary contact per (listId, kind).
    -- Migrated 2026-05-17 from (workspaceId, kind). The DROP runs
    -- before the CREATE so existing installs flip cleanly. New
    -- installs only hit the CREATE.
    DROP INDEX IF EXISTS idx_contacts_primary_per_kind;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_primary_per_list_kind
      ON contacts(listId, kind) WHERE isPrimary = 1;

    -- contact_lists: named directories of contacts. Top-level
    -- partition above contacts. The "main" list is the host system's
    -- primary directory; named lists ("guest-conference-2026", etc.)
    -- carry their own contacts. Address uniqueness is enforced PER
    -- LIST so the same address can appear in main + a guest list
    -- without collision (and so guest systems can carry their own
    -- contacts independently of the host's main book).
    CREATE TABLE IF NOT EXISTS contact_lists (
      id              TEXT PRIMARY KEY,                   -- 'list_main' | 'list_<slug>' | 'clist_<ulid>'
      name            TEXT NOT NULL,                      -- human-readable: 'Main', 'Conference 2026 attendees'
      description     TEXT,
      createdAt       TEXT NOT NULL,
      updatedAt       TEXT NOT NULL,
      UNIQUE(name)
    );

    -- Seed the always-present 'main' list. INSERT OR IGNORE so it's
    -- idempotent across boots.
    INSERT OR IGNORE INTO contact_lists (id, name, description, createdAt, updatedAt)
      VALUES ('list_main', 'Main', 'The host system''s primary contact directory.',
              CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);

    -- contact_channels: per-contact ways to reach the person.
    -- listId is denormalised from the parent contact so the
    -- UNIQUE(listId, channel, address) constraint can be enforced
    -- at the DB level. Each list is its own phone book.
    CREATE TABLE IF NOT EXISTS contact_channels (
      id              TEXT PRIMARY KEY,
      contactId       TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
      listId          TEXT,                                -- denormalised from contacts.listId; non-null after migration
      channel         TEXT NOT NULL,
      account         TEXT,
      address         TEXT NOT NULL,                      -- channel-specific grammar
      urgencies       TEXT NOT NULL,                      -- JSON array
      priority        INTEGER NOT NULL DEFAULT 0,
      verified        INTEGER NOT NULL DEFAULT 0,
      notifyVia       TEXT REFERENCES contact_channels(id) ON DELETE SET NULL,
      createdAt       TEXT NOT NULL,
      updatedAt       TEXT NOT NULL,
      UNIQUE(contactId, channel, address)
    );

    CREATE INDEX IF NOT EXISTS idx_contact_channels_contact ON contact_channels(contactId);
    CREATE INDEX IF NOT EXISTS idx_contact_channels_lookup  ON contact_channels(channel, address);

    -- contact_modes & contact_active_modes (notifications plan Round 2, N-06):
    -- Named per-contact notification routing modes and the mode currently in force
    -- (supporting both named modes and one-off overrides with optional timed expiry).
    -- Composite PK (contactId, id) scopes built-in mode ids ("current", "work", ...)
    -- per contact so multiple contacts can each hold their own built-in set.
    CREATE TABLE IF NOT EXISTS contact_modes (
      id           TEXT NOT NULL,
      contactId    TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
      name         TEXT NOT NULL,
      builtIn      INTEGER NOT NULL DEFAULT 0,
      routing      TEXT NOT NULL,
      instructions TEXT NOT NULL DEFAULT '',
      createdAt    TEXT NOT NULL,
      updatedAt    TEXT NOT NULL,
      PRIMARY KEY (contactId, id),
      UNIQUE(contactId, name COLLATE NOCASE)
    );

    CREATE INDEX IF NOT EXISTS idx_contact_modes_contact ON contact_modes(contactId);

    CREATE TABLE IF NOT EXISTS contact_active_modes (
      contactId            TEXT PRIMARY KEY REFERENCES contacts(id) ON DELETE CASCADE,
      modeId               TEXT,
      modeName             TEXT NOT NULL,
      overrideRouting      TEXT,
      overrideInstructions TEXT,
      setBy                TEXT NOT NULL,
      setAt                TEXT NOT NULL,
      endsAt               TEXT,
      previousModeId       TEXT,
      previousEndsAt       TEXT,
      updatedAt            TEXT NOT NULL
    );

    -- The Trusted switch of a contact card (flowdown/runtime/contact-trust.ts): the exact channel row, address and
    -- account the operator turned it on for, and the operator's chat the person's messages reach. A row here is a
    -- grant, so it is never a contact's own column and never travels with a contact list.
    CREATE TABLE IF NOT EXISTS contact_trust (
      contactId         TEXT PRIMARY KEY REFERENCES contacts(id) ON DELETE CASCADE,
      channelId         TEXT NOT NULL,
      channel           TEXT NOT NULL,
      address           TEXT NOT NULL,
      account           TEXT,
      messageSessionKey TEXT NOT NULL,
      grantedAt         TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_contact_trust_sender ON contact_trust(channel, address);
  `);

  // The channel conversation a delivered message was copied into, and when a
  // native reply to it stops being routed to where it came from. Rows past
  // `expiresAt` are pruned by the operator channel's sweep.
  migrateAddColumn(db, "operator_request_deliveries", "sessionKey", "TEXT");
  migrateAddColumn(db, "operator_request_deliveries", "expiresAt", "TEXT");
  // A settled ask's outcome event, kept until its parent registers a wait on
  // it, and when a wait received the outcome (pending-asks.ts, #891). The sweep
  // clears kept events whose parent run has ended, by owner.
  migrateAddColumn(db, "pending_asks", "retainedEvent", "TEXT");
  migrateAddColumn(db, "pending_asks", "outcomeDeliveredAt", "TEXT");
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_pending_asks_retained ON pending_asks(ownerRunId) WHERE retainedEvent IS NOT NULL",
  );
  // Every prompt build asks which open questions were delivered into its chat.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_operator_request_deliveries_session ON operator_request_deliveries(sessionKey)",
  );

  // -- Migrations on existing databases --------------------------------
  // Add listId to contacts. Backfill from the legacy workspaceId path:
  // every existing contact (which all live under workspaceId='default')
  // joins the seeded 'list_main' list.
  migrateAddColumn(db, "contacts", "listId", "TEXT");
  db.exec(`UPDATE contacts SET listId = 'list_main' WHERE listId IS NULL`);

  // Same for contact_channels (denormalised so the UNIQUE constraint
  // can sit on the channels table, not require a join).
  migrateAddColumn(db, "contact_channels", "listId", "TEXT");
  db.exec(`
    UPDATE contact_channels
       SET listId = (SELECT listId FROM contacts WHERE contacts.id = contact_channels.contactId)
     WHERE listId IS NULL
  `);

  // Per-list address uniqueness: a given (channel, address) pair can
  // belong to at most one contact within a list. Partial index skips
  // rows where listId is still null (shouldn't happen after backfill;
  // defensive).
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_contact_channels_list_address
      ON contact_channels(listId, channel, address)
      WHERE listId IS NOT NULL
  `);

  // Index on contacts.listId for browse/list queries.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_contacts_list ON contacts(listId)`);

  // Tags column for ad-hoc labels within a list (orthogonal to
  // membership: a contact in 'main' might be tagged ['VIP', 'beta']).
  migrateAddColumn(db, "contacts", "tags", "TEXT NOT NULL DEFAULT '[]'");

  // Whether the contact is an agent rather than a person. A column rather than
  // metadata because the Connections page filters agents and people apart at
  // thousands of rows, and `kind` stays the relationship (operator, team,
  // customer, external). See planning/a2a-agent-sharing/contacts-for-remote-parties.md.
  migrateAddColumn(db, "contacts", "isAgent", "INTEGER NOT NULL DEFAULT 0");
  db.exec(`CREATE INDEX IF NOT EXISTS idx_contacts_list_agent ON contacts(listId, isAgent)`);

  // Who last set or cleared `verified` on a channel, and when: 'platform',
  // 'operator' or 'agent:<id>'. Both null means nobody has decided yet, which
  // is how an unverified row starts.
  migrateAddColumn(db, "contact_channels", "verifiedBy", "TEXT");
  migrateAddColumn(db, "contact_channels", "verifiedAt", "TEXT");

  // A contact's short handle (`c-7kq2`), the one id a model ever sees for it
  // (`flowdown/runtime/contact-handle.ts`). Issued at creation; a row from
  // before this column, or restored from a bundle without one, is given one
  // the first time it is read. `contact_handles` remembers every handle ever
  // issued, so a deleted contact's handle is never handed to somebody else.
  migrateAddColumn(db, "contacts", "handle", "TEXT");
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_handle ON contacts(handle);
    CREATE TABLE IF NOT EXISTS contact_handles (
      handle   TEXT PRIMARY KEY,
      issuedAt TEXT NOT NULL
    );
  `);

  // A contact's picture: a bare same-origin path this instance serves
  // (`/__avatars__/shared/...`), never a URL. Written by the A2A ingress, from
  // the speaker's imported picture and only when it changed
  // (`setContactAvatarRef`), and by the operator's upload on the Contacts page
  // (`flowdown/runtime/contact-avatar.ts`). Null for a contact nobody has a
  // picture of.
  migrateAddColumn(db, "contacts", "avatarRef", "TEXT");
  // Who filed that picture: `peer` (the ingress, or an imported agent's
  // share), `operator` (the upload) or `platform` (a built-in or pack picture
  // on one of this installation's agent cards, `agent-card-picture.ts`).
  // The ingress never replaces an operator's picture; removing it clears both
  // columns, so the next peer picture may fill it. Null with no picture, and
  // on a row filed before this column, which reads as the peer's.
  migrateAddColumn(db, "contacts", "avatarSource", "TEXT");
  // One line about who this is ("Head of design at Acme"), shown under the
  // name. The operator's own card uses it as the line under their name in the
  // sidebar (`flowdown/runtime/operator-card.ts`). Null when there is none.
  migrateAddColumn(db, "contacts", "description", "TEXT");
  // A contact merged into another (`mergeContacts`): the id of the contact it
  // went into, null for every live contact. The row stays as a tombstone so
  // its id and handle keep resolving (session participants hold contact ids
  // and are never rewritten); every list, count and search leaves it out.
  // Chains are collapsed at merge time, so a pointer always names a live
  // contact and a reader follows one hop. Indexed for the re-pointing a merge
  // does and the tombstones a deletion takes with it; partial, because nearly
  // every row is null.
  migrateAddColumn(db, "contacts", "mergedInto", "TEXT");
  db.exec(`CREATE INDEX IF NOT EXISTS idx_contacts_merged_into ON contacts(mergedInto) WHERE mergedInto IS NOT NULL`);
  // The operator card's own fields (`flowdown/runtime/operator-card.ts`): the
  // notes every non-sandboxed agent is given about the operator, in Markdown,
  // and their time zone as a canonical IANA name. Null on every other contact,
  // and read only from the card.
  migrateAddColumn(db, "contacts", "agentNotes", "TEXT");
  migrateAddColumn(db, "contacts", "timezone", "TEXT");
  // When the contact was last heard from: a message from them reached an agent
  // here (the A2A and public-link ingress, a harness over MCP, an inbound
  // channel message). ISO 8601, written through the one throttled writer
  // (`touchContactLastSeen`: at most once a minute per contact, and only when
  // the read the ingress already makes says it is stale), null for a contact
  // nobody has heard from. Indexed with the list for the "last seen" sort.
  migrateAddColumn(db, "contacts", "lastSeenAt", "TEXT");
  db.exec(`CREATE INDEX IF NOT EXISTS idx_contacts_list_last_seen ON contacts(listId, lastSeenAt)`);
  // The operator card's language, an ISO 639-1 code (`infra/speech-language.ts`):
  // the hint the operator's voice notes are transcribed with. Null on every
  // other contact, and read only from the card.
  migrateAddColumn(db, "contacts", "language", "TEXT");
  // The operator card's team message display (`infra/team-chat-display.ts`):
  // how the operator's chats draw messages between agents. Null on every other
  // contact and on a card nobody has set, which reads as the default, `show`.
  migrateAddColumn(db, "contacts", "teamChatDisplay", "TEXT");
  // An agent card's emoji (`flowdown/runtime/agent-card-emoji.ts`): one emoji,
  // checked on write and on read, the one home of the agent's emoji beside
  // its name and picture (operator ruling, 2026-10-27). Null on every other
  // contact and on an agent card with none.
  migrateAddColumn(db, "contacts", "emoji", "TEXT");
  // The operator card's Gravatar switch (A-1125-41, Frank 25 Nov 2026): 1 lets
  // the app ask gravatar.com for a picture when the operator's name is an
  // email. Null or 0 is off, the default: nothing reaches Gravatar.
  migrateAddColumn(db, "contacts", "gravatar", "INTEGER");

  // Contact card channel ordering and target metadata (N-05, D1/D10).
  // Additive only: existing `urgencies` and `priority` columns stay for
  // rollback compatibility; routing ignores them.
  migrateAddColumn(db, "contact_channels", "position", "INTEGER");
  migrateAddColumn(db, "contact_channels", "label", "TEXT");
  migrateAddColumn(db, "contact_channels", "targetMetadata", "TEXT");
  backfillContactChannelPositions(db);

  // Recipient identity on operator_requests (N-13):
  // Placed after contacts + contacts.listId + contacts.mergedInto migrations so
  // the primary operator lookup succeeds on every legacy upgrade path.
  migrateAddColumnChecked(db, "operator_requests", "recipientContactId", "TEXT");
  migrateAddColumnChecked(db, "operator_requests", "recipientDisplayName", "TEXT");
  // Unified inbox entry fields:
  // driven from the single canonical declaration in `channels/operator/entry-fields.ts`.
  for (const spec of INBOX_ENTRY_FIELD_SPECS) {
    migrateAddColumnChecked(db, "operator_requests", spec.column, spec.sqlType);
  }
  // Unified inbox lifecycle outcome fields (dismissed / closed by agent):
  migrateAddColumnChecked(db, "operator_requests", "dismissedAt", "TEXT");
  migrateAddColumnChecked(db, "operator_requests", "dismissedVia", "TEXT");
  migrateAddColumnChecked(db, "operator_requests", "dismissedFrom", "TEXT");
  migrateAddColumnChecked(db, "operator_requests", "closedAt", "TEXT");
  migrateAddColumnChecked(db, "operator_requests", "outcome", "TEXT");
  // Unified inbox revision history, conversation state, thread pointers, and dismiss-undo fields:
  migrateAddColumnChecked(db, "operator_requests", "revision", "INTEGER");
  migrateAddColumnChecked(db, "operator_requests", "revisions", "TEXT");
  migrateAddColumnChecked(db, "operator_requests", "updatedAt", "TEXT");
  migrateAddColumnChecked(db, "operator_requests", "updatedMark", "INTEGER");
  migrateAddColumnChecked(db, "operator_requests", "replyTurnAt", "TEXT");
  migrateAddColumnChecked(db, "operator_requests", "replyTurnRunId", "TEXT");
  migrateAddColumnChecked(db, "operator_requests", "agentRepliedAt", "TEXT");
  migrateAddColumnChecked(db, "operator_requests", "replyRefusedAt", "TEXT");
  migrateAddColumnChecked(db, "operator_requests", "thread", "TEXT");
  migrateAddColumnChecked(db, "operator_requests", "pendingDismissAt", "TEXT");
  migrateAddColumnChecked(db, "operator_requests", "pendingDismissMeta", "TEXT");
  migrateAddColumnChecked(db, "operator_requests", "heldUntil", "TEXT");
  // Backfill updatedAt from createdAt once for legacy rows so status+updatedAt indexes
  // keep untouched rows in createdAt order while revised/settled rows bubble to the top.
  if (db.prepare("SELECT 1 FROM operator_requests WHERE updatedAt IS NULL LIMIT 1").get()) {
    db.prepare("UPDATE operator_requests SET updatedAt = createdAt WHERE updatedAt IS NULL").run();
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_operator_requests_recipient_status_created
      ON operator_requests(recipientContactId, status, createdAt DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_operator_requests_recipient_status_updated
      ON operator_requests(recipientContactId, status, updatedAt DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_operator_requests_status_updatedAt
      ON operator_requests(status, updatedAt DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_operator_requests_updatedAt
      ON operator_requests(updatedAt DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_operator_requests_pending_dismiss
      ON operator_requests(pendingDismissAt) WHERE pendingDismissAt IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_operator_requests_held
      ON operator_requests(heldUntil) WHERE heldUntil IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_operator_requests_reply_waiting
      ON operator_requests(replyTurnAt) WHERE replyTurnAt IS NOT NULL AND agentRepliedAt IS NULL;
    CREATE TABLE IF NOT EXISTS operator_request_cards (
      uiId      TEXT NOT NULL,
      requestId TEXT NOT NULL,
      PRIMARY KEY (uiId, requestId)
    );
    CREATE INDEX IF NOT EXISTS idx_operator_request_cards_requestId
      ON operator_request_cards(requestId);
    CREATE TRIGGER IF NOT EXISTS operator_requests_cards_after_delete
    AFTER DELETE ON operator_requests
    BEGIN
      DELETE FROM operator_request_cards WHERE requestId = OLD.id;
    END;
  `);
  backfillOperatorRequestRecipients(db);

  // Operator channel routing migrated once from operator.json (N-05).
  // Kept beside contacts until N-06 reads it to seed the Current mode, so
  // nothing reads operator.json for routing after migration.
  // Intentionally omits `ON DELETE CASCADE` on `contacts(id)`: this table is
  // instance-owned (not part of the contact-list backup bundle), so a
  // selective Main-list import (`DELETE` / `INSERT OR REPLACE` on `contacts`)
  // must never cascade the migrated routing row away.
  db.exec(`
    CREATE TABLE IF NOT EXISTS operator_channel_routing (
      contactId  TEXT PRIMARY KEY,
      routing    TEXT NOT NULL,
      migratedAt TEXT NOT NULL,
      updatedAt  TEXT NOT NULL,
      inboxHoldMinutes    INTEGER,
      inboxHoldMaxMinutes INTEGER
    );
  `);
  migrateAddColumnChecked(db, "operator_channel_routing", "inboxHoldMinutes", "INTEGER");
  migrateAddColumnChecked(db, "operator_channel_routing", "inboxHoldMaxMinutes", "INTEGER");

  seedDefaultTags(db);
  repairRequiredSystemAgentTagsInDb(db);
  migrateStockSleepModeNoRing(db);
  migrateBuiltInAwayMode(db);
}

const SLEEP_NO_RING_MIGRATION_META_KEY = "sleep_mode_urgent_no_ring_migrated";
const BUILT_IN_AWAY_MODE_MIGRATION_META_KEY = "built_in_away_mode_migrated";

/**
 * One-shot upgrade for existing installs seeded before T-1204: sets `urgent.ring = false`
 * on untouched stock Sleep rows (`builtIn = 1`, `name = 'Sleep'`, `instructions = ''`,
 * `createdAt = updatedAt`, and exact pre-ring stock routing). Any operator-edited Sleep
 * row is left alone, and the `meta` marker ensures later operator edits are never overwritten.
 */
export function migrateStockSleepModeNoRing(db: DatabaseSync): number {
  const marker = db.prepare("SELECT value FROM meta WHERE key = ?").get(SLEEP_NO_RING_MIGRATION_META_KEY) as
    | { value: string }
    | undefined;
  if (marker) {
    return 0;
  }
  const rows = db
    .prepare(
      `SELECT contactId, routing
         FROM contact_modes
        WHERE id = 'sleep'
          AND builtIn = 1
          AND name = 'Sleep'
          AND instructions = ''
          AND createdAt = updatedAt`,
    )
    .all() as Array<{ contactId: string; routing: string }>;
  const update = db.prepare(`UPDATE contact_modes SET routing = ? WHERE contactId = ? AND id = 'sleep'`);
  const targetJson = JSON.stringify(STOCK_SLEEP_ROUTING);
  let updated = 0;
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.routing);
    } catch {
      continue;
    }
    if (!isPreRingStockSleepRouting(parsed)) {
      continue;
    }
    update.run(targetJson, row.contactId);
    updated += 1;
  }
  db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`).run(SLEEP_NO_RING_MIGRATION_META_KEY, "1");
  return updated;
}

/**
 * One-shot upgrade for existing seeded installs: adds the built-in Away mode
 * (`id = 'away'`, `name = 'Away'`, `builtIn = 1`) for the primary operator
 * contact when they already have seeded modes and do not already have a mode
 * with id `'away'` or named `'Away'` (any capitalization). Unseeded installs
 * are skipped so initial seeding creates all six built-in modes. Safe to run
 * twice, changes no other mode, and never changes `contact_active_modes`.
 */
export function migrateBuiltInAwayMode(db: DatabaseSync): number {
  const marker = db.prepare("SELECT value FROM meta WHERE key = ?").get(BUILT_IN_AWAY_MODE_MIGRATION_META_KEY) as
    | { value: string }
    | undefined;
  if (marker) {
    return 0;
  }

  const nowIso = new Date().toISOString();
  const routingJson = JSON.stringify(STOCK_AWAY_ROUTING);
  let inserted = 0;

  db.exec("BEGIN IMMEDIATE");
  try {
    const again = db.prepare("SELECT value FROM meta WHERE key = ?").get(BUILT_IN_AWAY_MODE_MIGRATION_META_KEY) as
      | { value: string }
      | undefined;
    if (again) {
      db.exec("COMMIT");
      return 0;
    }

    const operators = db
      .prepare(
        `SELECT id
           FROM contacts
          WHERE listId = 'list_main'
            AND kind = 'operator'
            AND isPrimary = 1
            AND mergedInto IS NULL`,
      )
      .all() as Array<{ id: string }>;

    const hasSeededMode = db.prepare("SELECT 1 FROM contact_modes WHERE contactId = ? LIMIT 1");
    const hasActiveMode = db.prepare("SELECT 1 FROM contact_active_modes WHERE contactId = ? LIMIT 1");
    const hasAwayMode = db.prepare(
      `SELECT 1
         FROM contact_modes
        WHERE contactId = ?
          AND (id = 'away' OR LOWER(TRIM(name)) = 'away')
        LIMIT 1`,
    );
    const insertAway = db.prepare(
      `INSERT OR IGNORE INTO contact_modes (
         id, contactId, name, builtIn, routing, instructions, createdAt, updatedAt
       ) VALUES ('away', ?, 'Away', 1, ?, '', ?, ?)`,
    );

    for (const operator of operators) {
      if (!hasSeededMode.get(operator.id) && !hasActiveMode.get(operator.id)) {
        continue;
      }
      if (hasAwayMode.get(operator.id)) {
        continue;
      }
      const res = insertAway.run(operator.id, routingJson, nowIso, nowIso);
      inserted += Number(res.changes);
    }

    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
      BUILT_IN_AWAY_MODE_MIGRATION_META_KEY,
      "1",
    );
    db.exec("COMMIT");
    return inserted;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore rollback failure */
    }
    throw err;
  }
}

function seedDefaultTags(db: DatabaseSync): void {
  const marker = db.prepare("SELECT value FROM meta WHERE key = 'agent_tags_seeded'").get() as
    | { value: string }
    | undefined;
  if (marker) {
    return;
  }

  // Fresh installs only ship four core agents. Default tag layout:
  //   Management -- main + coordinator (operator entry point + orchestrator)
  //   Workers    -- general (the lightweight stand-in worker; future forged
  //                 workers also land here by default)
  //   System     -- passthrough (pure LLM relay, not a user-facing surface)
  // Legacy groupings (Coders / Research / Creative) were stale on new
  // installs -- they referenced specialist ids that no longer auto-provision.
  // Operators can rename or add tags via the UI after creating agents.
  const defaults: Record<string, string[]> = {
    Management: ["main", "coordinator"],
    Workers: ["general"],
    System: ["passthrough", "flowdown-compiler", "engram"],
  };

  db.exec("BEGIN");
  try {
    let position = 0;
    for (const [tag, agentIds] of Object.entries(defaults)) {
      db.prepare("INSERT OR IGNORE INTO tag_order (tag, position) VALUES (?, ?)").run(tag, position++);
      for (const agentId of agentIds) {
        db.prepare("INSERT OR IGNORE INTO agent_tags (agentId, tag) VALUES (?, ?)").run(agentId, tag);
      }
    }
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("agent_tags_seeded", new Date().toISOString());
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function repairRequiredSystemAgentTagsInDb(db: DatabaseSync): void {
  db.exec("BEGIN");
  try {
    const existing = db
      .prepare("SELECT MIN(position) AS position FROM tag_order WHERE lower(tag) = lower(?)")
      .get(SYSTEM_AGENT_TAG) as { position: number | null } | undefined;
    let position = existing?.position;
    db.prepare("DELETE FROM tag_order WHERE lower(tag) = lower(?)").run(SYSTEM_AGENT_TAG);
    if (position === null || position === undefined) {
      const maxRow = db.prepare("SELECT MAX(position) AS maxPos FROM tag_order").get() as
        | { maxPos: number | null }
        | undefined;
      position = (maxRow?.maxPos ?? -1) + 1;
    }
    db.prepare("INSERT INTO tag_order (tag, position) VALUES (?, ?)").run(SYSTEM_AGENT_TAG, position);
    for (const agentId of REQUIRED_SYSTEM_AGENT_IDS) {
      db.prepare("DELETE FROM agent_tags WHERE agentId = ? AND lower(tag) = lower(?) AND tag <> ?").run(
        agentId,
        SYSTEM_AGENT_TAG,
        SYSTEM_AGENT_TAG,
      );
      db.prepare("INSERT OR IGNORE INTO agent_tags (agentId, tag) VALUES (?, ?)").run(agentId, SYSTEM_AGENT_TAG);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Record that a build which treats `sync_baselines` as the authority has opened
 * this store (#467 phase 2). Written at open and names the FIRST such build:
 * a later build does not overwrite it. Every build from v0.3.163 on treats the
 * table as the authority, so every open qualifies; the gate on the retired
 * backfill marker went with the backfill.
 *
 * This is forensic, not a guard. An older build never reads it; #576 records
 * what such a build does to a store the newer one has pruned. What this buys is
 * that, after the fact, someone can tell which build first owned the log as
 * disposable -- the question an operator asks at 2am with a restored volume.
 *
 * A build is named by its COMMIT. The first version of this wrote only
 * `readRawBuildInfoVersion()`, whose documented purpose is to preserve the
 * `0.0.0` dev sentinel so callers can tell a release from a dev build -- and on
 * mai it recorded `{"build":"0.0.0"}`, which names nothing. A marker already
 * written in that shape (no commit) is repaired once, here, so that store does
 * not keep a useless record for ever; a marker that carries a commit is left
 * alone, whatever build wrote it.
 */
export function markSyncBaselinesAuthoritative(db: DatabaseSync): void {
  try {
    const existing = db.prepare("SELECT value FROM meta WHERE key = ?").get("sync_baselines_authoritative") as
      | { value?: unknown }
      | undefined;
    if (existing && typeof existing.value === "string") {
      try {
        const parsed = JSON.parse(existing.value) as { commit?: unknown };
        if (typeof parsed?.commit === "string" && parsed.commit.trim()) {
          return;
        }
      } catch {
        // unparseable: treat as carrying no commit and repair below
      }
    }
    const info = getPlayerOneBuildInfo();
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
      "sync_baselines_authoritative",
      JSON.stringify({
        at: new Date().toISOString(),
        version: info.version,
        commit: info.commit,
        ...(existing ? { repairedFrom: existing.value } : {}),
      }),
    );
  } catch (err) {
    // A record about the store must never stop the store opening.
    console.warn(`[orchestration-store] sync_baselines authority marker failed: ${(err as Error).message}`);
  }
}

/**
 * `migrateAddColumn`, then proof the column is there, with one more try when it is not. `migrateAddColumn` swallows
 * every error (it cannot tell "already there" from "locked"), so a failed ALTER would leave a half-migrated table that
 * every query naming the column then fails on. For a column the operator's own lists read, that is worse than a boot
 * that stops with the reason, so this throws.
 */
export function migrateAddColumnChecked(db: DatabaseSync, table: string, column: string, type: string): void {
  migrateAddColumn(db, table, column, type);
  if (!hasColumn(db, table, column)) {
    migrateAddColumn(db, table, column, type);
  }
  if (!hasColumn(db, table, column)) {
    throw new Error(`could not add ${table}.${column}: the database refused the ALTER TABLE`);
  }
}

function migrateAddColumn(db: DatabaseSync, table: string, column: string, type: string): void {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  } catch {
    // Column already exists -- ignore
  }
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  return rows.some((row) => row.name === column);
}

const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Give every pre-identity memory registry row a durable, unique UUID. Keep any
 * existing valid unique UUID unchanged so opening the database is idempotent;
 * repair missing, malformed, or duplicate values before adding the unique
 * index. binding_version starts at one for every existing binding.
 */
function backfillMemorySystemIdentity(db: DatabaseSync): void {
  const rows = db
    .prepare("SELECT rowid, memory_id, binding_version FROM memory_systems ORDER BY rowid ASC")
    .all() as Array<{
    rowid: number | bigint;
    memory_id: unknown;
    binding_version: unknown;
  }>;
  const seen = new Set<string>();
  const update = db.prepare("UPDATE memory_systems SET memory_id = ?, binding_version = ? WHERE rowid = ?");

  for (const row of rows) {
    const candidate = typeof row.memory_id === "string" ? row.memory_id : "";
    const candidateKey = candidate.toLowerCase();
    const keepCandidate = CANONICAL_UUID_RE.test(candidate) && !seen.has(candidateKey);
    let memoryId = candidate;
    if (!keepCandidate) {
      do {
        memoryId = randomUUID();
      } while (seen.has(memoryId.toLowerCase()));
    }
    seen.add(memoryId.toLowerCase());

    const parsedVersion = Number(row.binding_version);
    const bindingVersion = Number.isSafeInteger(parsedVersion) && parsedVersion >= 1 ? parsedVersion : 1;
    if (memoryId !== row.memory_id || bindingVersion !== parsedVersion) {
      update.run(memoryId, bindingVersion, row.rowid);
    }
  }
}

/**
 * Populate fixed system tags for operator_requests rows created before the
 * `tags` column existed. Runs the read and updates inside one `BEGIN IMMEDIATE`
 * transaction (one fsync regardless of row count) and touches only `tags IS NULL` rows.
 */
function backfillOperatorRequestTags(db: DatabaseSync): void {
  const hasUntagged = db.prepare("SELECT 1 FROM operator_requests WHERE tags IS NULL LIMIT 1").get();
  if (!hasUntagged) {
    return;
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db
      .prepare("SELECT id, source, expectsReply, action, channels FROM operator_requests WHERE tags IS NULL")
      .all() as Array<{
      id: string;
      source: string;
      expectsReply: number | null;
      action: string | null;
      channels: string;
    }>;
    const update = db.prepare("UPDATE operator_requests SET tags = ? WHERE id = ? AND tags IS NULL");
    const insertTag = db.prepare("INSERT OR IGNORE INTO operator_request_tags (requestId, tag) VALUES (?, ?)");
    for (const row of rows) {
      let sourceKind = "agent";
      try {
        const parsed = JSON.parse(row.source) as { kind?: unknown };
        if (typeof parsed?.kind === "string" && parsed.kind.trim()) {
          sourceKind = parsed.kind;
        }
      } catch {
        // Keep default sourceKind when legacy row JSON is malformed.
      }
      let channels: string[] = [];
      try {
        const parsed = JSON.parse(row.channels) as unknown;
        if (Array.isArray(parsed)) {
          channels = parsed.filter((c): c is string => typeof c === "string");
        }
      } catch {
        channels = [];
      }
      let projectId: string | undefined;
      if (row.action) {
        try {
          const parsedAction = JSON.parse(row.action) as { kind?: unknown; projectId?: unknown };
          if (parsedAction?.kind === "open_chat" && typeof parsedAction.projectId === "string") {
            projectId = parsedAction.projectId;
          }
        } catch {
          // Ignore malformed legacy action JSON.
        }
      }
      const kind = row.expectsReply === 0 || Boolean(row.action) ? "notice" : "question";
      const tags = buildNotificationTags({
        sourceKind,
        kind,
        recipientRole: "operator",
        channels,
        projectId,
      });
      const updated = update.run(JSON.stringify(tags), row.id);
      if (Number(updated.changes) > 0) {
        for (const tag of tags) {
          insertTag.run(row.id, tag);
        }
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Populate the normalized `operator_request_tags` lookup table for any
 * `operator_requests` row whose valid JSON `tags` array is not yet indexed.
 * Runs in one `BEGIN IMMEDIATE` transaction (one fsync) and is idempotent on
 * every reopen without writing a one-time migration marker to `meta`.
 */
function backfillOperatorRequestTagIndex(db: DatabaseSync): void {
  const needsBackfill = db
    .prepare(
      `SELECT 1 FROM operator_requests r
        WHERE r.tags IS NOT NULL
          AND r.tags != '[]'
          AND json_valid(r.tags)
          AND json_type(r.tags) = 'array'
          AND json_array_length(r.tags) > 0
          AND NOT EXISTS (SELECT 1 FROM operator_request_tags t WHERE t.requestId = r.id)
        LIMIT 1`,
    )
    .get();
  if (!needsBackfill) {
    return;
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db
      .prepare(
        `SELECT r.id, r.tags FROM operator_requests r
          WHERE r.tags IS NOT NULL
            AND r.tags != '[]'
            AND json_valid(r.tags)
            AND json_type(r.tags) = 'array'
            AND json_array_length(r.tags) > 0
            AND NOT EXISTS (SELECT 1 FROM operator_request_tags t WHERE t.requestId = r.id)`,
      )
      .all() as Array<{ id: string; tags: string }>;
    const insertTag = db.prepare("INSERT OR IGNORE INTO operator_request_tags (requestId, tag) VALUES (?, ?)");
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.tags);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed)) {
        continue;
      }
      for (const entry of parsed) {
        if (typeof entry === "string" && entry.length > 0) {
          insertTag.run(row.id, entry);
        }
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Resolve pre-N-13 `operator_requests` rows (`recipientContactId IS NULL`) to
 * the primary operator contact in one `BEGIN IMMEDIATE` transaction, keeping
 * `recipient:operator` in `operator_request_tags`. Marker-free and idempotent;
 * returns cleanly on empty DBs with no primary operator contact yet.
 */
function backfillOperatorRequestRecipients(db: DatabaseSync): void {
  const hasMissing = db.prepare("SELECT 1 FROM operator_requests WHERE recipientContactId IS NULL LIMIT 1").get();
  if (!hasMissing) {
    return;
  }
  const primaryOperator = db
    .prepare(
      `SELECT id, displayName FROM contacts
        WHERE listId = 'list_main' AND kind = 'operator' AND isPrimary = 1 AND mergedInto IS NULL
        LIMIT 1`,
    )
    .get() as { id?: string; displayName?: string } | undefined;
  if (!primaryOperator?.id) {
    return;
  }
  const displayName =
    typeof primaryOperator.displayName === "string" && primaryOperator.displayName.trim()
      ? primaryOperator.displayName.trim()
      : null;

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `UPDATE operator_requests
          SET recipientContactId = ?,
              recipientDisplayName = COALESCE(NULLIF(TRIM(recipientDisplayName), ''), ?)
        WHERE recipientContactId IS NULL`,
    ).run(primaryOperator.id, displayName);
    db.prepare(
      `INSERT OR IGNORE INTO operator_request_tags (requestId, tag)
       SELECT r.id, 'recipient:operator'
         FROM operator_requests r
        WHERE r.recipientContactId = ?
          AND NOT EXISTS (
            SELECT 1 FROM operator_request_tags t
             WHERE t.requestId = r.id AND t.tag = 'recipient:other'
          )`,
    ).run(primaryOperator.id);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Assign 0-based `position` values per contact for pre-N-05 `contact_channels`
 * rows (`position IS NULL`), preserving existing `priority DESC, createdAt ASC`
 * order inside a single `BEGIN IMMEDIATE` transaction. Idempotent on re-open.
 */
function backfillContactChannelPositions(db: DatabaseSync): void {
  const hasUnpositioned = db.prepare("SELECT 1 FROM contact_channels WHERE position IS NULL LIMIT 1").get();
  if (!hasUnpositioned) {
    return;
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const contactRows = db
      .prepare("SELECT DISTINCT contactId FROM contact_channels WHERE position IS NULL")
      .all() as Array<{ contactId: string }>;
    const selectForContact = db.prepare(
      `SELECT id, position FROM contact_channels
        WHERE contactId = ?
        ORDER BY (position IS NULL) ASC, position ASC, priority DESC, createdAt ASC, id ASC`,
    );
    const updatePosition = db.prepare("UPDATE contact_channels SET position = ? WHERE id = ? AND position IS NULL");
    for (const { contactId } of contactRows) {
      const rows = selectForContact.all(contactId) as Array<{
        id: string;
        position: number | null;
      }>;
      let nextPos = 0;
      for (const row of rows) {
        if (row.position !== null && Number.isFinite(Number(row.position))) {
          const existing = Number(row.position);
          if (existing >= nextPos) {
            nextPos = existing + 1;
          }
          continue;
        }
        updatePosition.run(nextPos++, row.id);
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * A semantic lint that was `pending` when the process died is not going to
 * finish; say so at open, so a reader does not wait for it.
 */
export function resetInterruptedSemanticLints(db: DatabaseSync, now: number = Date.now()): void {
  db.prepare(
    `UPDATE flow_semantic_lint_results
        SET status = 'incomplete',
            error = COALESCE(error, 'Semantic lint was interrupted before completion.'),
            completedAt = COALESCE(completedAt, ?)
      WHERE status = 'pending'`,
  ).run(now);
}

/**
 * Permanent `orchestration.db` `meta` keys that are not one-time data migrations:
 * schema/format stamps, forensic stamps, and the fresh-install default-tag seed
 * (whose marker ensures operator-deleted tag groupings stay deleted).
 */
export const ORCHESTRATION_NON_MIGRATION_META_KEYS: ReadonlySet<string> = new Set([
  "agent_tags_seeded",
  "flowdown_schema_version",
  "store_version",
  "sync_baselines_authoritative",
]);

/** One-time data migration whose completion marker lives in `orchestration.db`'s `meta` table. */
export interface OrchestrationOneTimeMigration {
  /** Key in `orchestration.db` `meta` that marks this migration done. */
  readonly markerKey: string;
  /** Release version that first shipped this migration. */
  readonly introducedIn: string;
  /** Runs the migration against `db` and re-stamps `markerKey` when finished. */
  readonly run: (db: DatabaseSync) => number;
}

/**
 * Every one-time data migration marked in `orchestration.db`'s `meta` table.
 * Full restore (`backup/boot-restore.ts`) clears and re-runs only entries introduced
 * after the backup's `sourceRuntimeVersion`, so restored rows get newer one-time
 * upgrades on the same boot without undoing edits or deletions from newer backups.
 */
export const ORCHESTRATION_ONE_TIME_MIGRATIONS: readonly OrchestrationOneTimeMigration[] = [
  {
    markerKey: SLEEP_NO_RING_MIGRATION_META_KEY,
    introducedIn: "4.0.50",
    run: migrateStockSleepModeNoRing,
  },
  {
    markerKey: BUILT_IN_AWAY_MODE_MIGRATION_META_KEY,
    introducedIn: "4.2.0",
    run: migrateBuiltInAwayMode,
  },
];

/**
 * Clears the `meta` marker and re-runs every registered `orchestration.db` one-time
 * migration introduced after `release`. Because `boot-restore.ts` opens `orchestration.db`
 * (running `ensureOrchestrationSchema`) before inserting the backup's row dumps and keeps
 * that singleton connection open for the rest of the boot, re-running here guarantees the
 * upgrades reach restored rows on the same boot. Returns the marker keys that were cleared.
 */
export function reapplyOrchestrationMigrationsIntroducedAfter(
  db: DatabaseSync,
  release: string,
  migrations: readonly OrchestrationOneTimeMigration[] = ORCHESTRATION_ONE_TIME_MIGRATIONS,
): string[] {
  const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  if (!hasMeta) {
    return [];
  }
  const cleared: string[] = [];
  const read = db.prepare("SELECT value FROM meta WHERE key = ?");
  const remove = db.prepare("DELETE FROM meta WHERE key = ?");
  const restore = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
  for (const migration of migrations) {
    if (compareSemver(migration.introducedIn, release) <= 0) {
      continue;
    }
    const previous = read.get(migration.markerKey) as { value: string } | undefined;
    if (Number(remove.run(migration.markerKey).changes ?? 0) > 0) {
      cleared.push(migration.markerKey);
    }
    try {
      migration.run(db);
    } catch (error) {
      if (previous !== undefined) {
        restore.run(migration.markerKey, previous.value);
      }
      throw error;
    }
  }
  return cleared;
}
