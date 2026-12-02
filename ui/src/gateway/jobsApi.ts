import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useGateway, useGatewayStatus } from "./hooks";
import { useOrchestrationEvents } from "./useOrchestrationEvents";
import { useVisiblePolling } from "./useVisiblePolling";
import { findWorkspace, type WorkspaceLookup } from "./workspaceLookup";
import { loadSessionIndexEntry, type SessionIndexRow } from "./sessionIndexReadCache";
export type { SessionIndexRow } from "./sessionIndexReadCache";
import { normaliseApiKeyUsage, type ApiKeyUsageResult } from "@/lib/api-key-usage";
import { normaliseUsageLog, type UsageLogEvent, type UsageLogResult } from "@/lib/usage-log";
import { isForgeBootstrapMessage } from "@/lib/forgeBootstrap";
import { isHiddenKickoffMessage } from "@/lib/hiddenKickoff";
import { moveChatToTrash, permanentlyDeleteChat } from "@/lib/chat-trash";
import { describeCooldownReason } from "@/lib/cooldown-copy";
import { explainRequest, type ExplainResult } from "@/lib/operator-explain";
import type { NotificationLevel } from "@/lib/notification-level";
import { toast } from "sonner";
import { createThrottledTask } from "@/lib/throttledTask";
import {
  clearAccountCooldown,
  getCachedProviderHealth,
  getProviderUsageStore,
  indexAccountCooldowns,
  loadProviderCooldowns,
  loadProviderHealth,
  type ProviderAccountCooldown,
  type ProviderAccountIssue,
  type ProviderHealthSummary,
  subscribeProviderUsageRefresh,
  type ProviderUsageSnapshot,
  type ProviderUsageSummary,
  type ProviderUsageWindow,
} from "./providerUsage";
export type {
  ProviderAccountCooldown,
  ProviderAccountIssue,
  ProviderHealthSummary,
  ProviderUsageSnapshot,
  ProviderUsageSummary,
  ProviderUsageWindow,
} from "./providerUsage";
import {
  getCachedProviderAccounts,
  loadProviderAccounts,
  type ProviderAccountsMap,
  subscribeProviderAccountsRefresh,
} from "./providerAccounts";
export type { ProviderAccount, ProviderAccountsMap, ProviderRouterUpstreamSummary } from "./providerAccounts";

type ChatContentBlock = {
  type: string;
  text?: string;
  [key: string]: unknown;
};

type ChatHistoryMessage = {
  role: string;
  content?: string | ChatContentBlock[];
  text?: string;
  timestamp?: string | number;
  createdAt?: string | number;
  created_at?: string | number;
  [key: string]: unknown;
};

function extractChatText(msg: ChatHistoryMessage): string {
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    const parts: string[] = [];
    for (const block of msg.content) {
      if (block.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  if (typeof msg.text === "string") return msg.text;
  return "";
}

export type WorkspaceRef = {
  provider: string;
  uri: string;
  mountPath?: string;
  label?: string;
  workspaceId?: string;
  /** Relative path within the workspace for this job (e.g. "jobs/2026/Mar/slug"). */
  path?: string;
};

export type WorkspaceSelector = {
  workspaceIndex?: number;
  workspaceLabel?: string;
};

export type WorkspaceDirEntry = {
  name: string;
  path: string;
  kind: "directory" | "file";
  size?: number;
  childCount?: number; // directories only
  modifiedAt: string;
};

export type WorkspaceListResult = {
  root: string;
  path: string;
  entries: WorkspaceDirEntry[];
};

export type WorkspaceSearchHit = {
  path: string;
  match: "name" | "content";
  snippet?: string;
};

export type WorkspaceSearchResult = {
  root: string;
  path: string;
  query: string;
  hits: WorkspaceSearchHit[];
};

export type MountSyncProgress = {
  running: boolean;
  operationId?: string;
  startedAt?: string;
  /** False when the transfer runs in an isolated child whose counters are not visible to the daemon. */
  liveStatsAvailable?: boolean;
  /** Live rclone group stats; null when the job hasn't registered yet. */
  stats?: {
    bytes?: number;
    totalBytes?: number;
    speed?: number;
    eta?: number | null;
    transfers?: number;
    totalTransfers?: number;
    checks?: number;
    totalChecks?: number;
    transferring?: Array<{
      name?: string;
      size?: number;
      bytes?: number;
      percentage?: number;
      speed?: number;
    }>;
  } | null;
};

export type WorkspaceDirSummary = {
  fileCount: number;
  dirCount: number;
  totalBytes: number;
  /** Largest files first. */
  sample: Array<{ path: string; size: number }>;
  /** True when the walk hit its cap; counts are lower bounds. */
  truncated: boolean;
};

export type WorkspaceDownloadResult = {
  root: string;
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
  contentBase64: string;
  /**
   * Set for an agent's AGENTS.md that is longer than a prompt carries: what
   * every prompt leaves out of it (#859).
   */
  warning?: string;
};

export type WorkspaceUploadResult = {
  root: string;
  path: string;
  fileName: string;
  size: number;
  modifiedAt: string;
};

export type OAuthProvider = "gdrive" | "dropbox" | "onedrive" | "box";

/** Providers connected via a credentials form (no OAuth, always available). */
export type FormProvider = "webdav" | "s3" | "sftp";

export type StorageProvider = OAuthProvider | FormProvider;

/** One input in a form provider's credential form. Server-defined; the UI renders from this. */
export type ProviderFormField = {
  name: string;
  label: string;
  type: "text" | "password" | "url" | "select" | "number";
  required: boolean;
  placeholder?: string;
  /** For type "select". */
  options?: Array<{ value: string; label: string }>;
  defaultValue?: string;
};

export type WorkspaceRemote = {
  id: string;
  jobId?: string;
  remoteName: string;
  provider: StorageProvider;
  label?: string;
  connectionRefId?: string;
  connectionProjectId?: string;
  /** Non-secret backend options: a OneDrive drive ID, a Dropbox team namespace. */
  connectionOptions?: Record<string, string>;
  createdAt: string;
};

export type CloudDriveConnectResult =
  | { status: "connected"; remote: WorkspaceRemote }
  | {
      status: "choose_account";
      accounts: Array<{ connectionId: string; accountEmail?: string }>;
    }
  | {
      status: "setup_required";
      reason: string;
      sessionKey: string;
    }
  | { status: "connect_on_page"; adapter: string }
  | { status: "error"; reason: string; message: string };

export type WorkspaceSyncDirection = "push" | "pull" | "bisync";

export type WorkspaceSyncResult = {
  operationId: string;
};

export type WorkspaceRemoteDisconnectResult = {
  disconnected: true;
  remoteId: string;
  remoteName: string;
};

export type WorkspaceSyncStatus = {
  id: string;
  jobId: string;
  remoteId: string;
  direction: WorkspaceSyncDirection;
  status: "running" | "done" | "failed" | "unknown";
  startedAt: string;
  completedAt?: string;
  error?: string;
  bytesTransferred?: number;
};

export type WorkspaceProviderStatus = {
  provider: StorageProvider;
  /** Human name from the runtime; older runtimes omit it. */
  displayName?: string;
  configured: boolean;
  /** "oauth" (a cloud drive connected through a connection) vs "form" (credentials form); older runtimes omit it. */
  kind?: "oauth" | "form";
  /** Credential form definition, present on kind "form" entries. */
  fields?: ProviderFormField[];
};

export type SharePointSite = {
  id: string;
  name: string;
  webUrl: string;
};

export type WorkspaceRcloneStatus = {
  running: boolean;
  version?: string;
};

export type NamedWorkspace = {
  id: string;
  slug: string;
  name: string;
  description?: string;
  localPath: string;
  isDefault: boolean;
  isManual: boolean;
  /** Agent ID if this workspace belongs to a provisioned agent. */
  agentId?: string;
  /** Distinguishes standard workspaces, agent working dirs, and agent config dirs. */
  kind?: "workspace" | "agent" | "files";
  /** Fold project ID if semantic indexing is attached. */
  foldProjectId?: string;
  /**
   * Subdirectory within the workspace that Fold actually indexes (e.g. "fold").
   * When set, only `<localPath>/<foldSubdir>` is searchable; the rest is
   * working state. Null/undefined means legacy behaviour: indexes the whole
   * workspace. Auto-set to "fold" when Fold attaches to an agent workspace.
   */
  foldSubdir?: string;
  /** Whether the workspace is pinned to the top of the list. */
  isPinned?: boolean;
  /** Explicit instance-wide shared access for non-agent Workspaces. */
  globalAccess?: "use" | "manage" | null;
  /** ISO timestamp of last user interaction. */
  lastUsedAt?: string;
  createdAt: string;
  updatedAt: string;
};

/** One structured hit from memory_systems.context_search -- the facts behind
 *  the markdown `text`, so the UI can build deep links without parsing it. */
export type ContextSearchHit = {
  /** The file's ref (`<space ref>/<path>#L<a>-<b>`), the name every output gives it. */
  ref?: string;
  /** The space's ref. */
  space?: string;
  provider: string;
  type?: string;
  path: string;
  file_path?: string;
  line_start?: number;
  line_end?: number;
  score?: number;
  snippet: string;
  sections?: Array<{ range: string; score?: number; snippet?: string }>;
  angle?: number;
  angles?: number[];
  query_scores?: Array<{ angle: number; score: number }>;
};

export type WorkspaceMountPoint = {
  id: string;
  workspaceId: string;
  remoteId: string;
  remotePath: string;
  localSubPath: string;
  direction: WorkspaceSyncDirection;
  label?: string;
  createdAt: string;
  /** Most recent sync operation for this mount, if any. */
  lastSync?: {
    status: "running" | "done" | "failed" | "unknown";
    startedAt: string;
    completedAt?: string;
    /** Raw (ANSI-stripped) detail -- debug material, show behind a tooltip/expander. */
    error?: string;
    /** Client-facing sentence for headline display. */
    friendlyError?: string;
    /** "collision" = benign duplicate-run skip; render muted, not as a failure. */
    errorKind?: string;
    bytesTransferred?: number;
  };
};

export type WorkspaceMountCapacityPreflight = {
  applies: boolean;
  decision: "ok" | "warn" | "block";
  remoteBytes: number;
  files: number;
  sizelessFiles: number;
  availableBytes?: number;
  fractionOfAvailable?: number;
  message?: string;
};

export type MountSyncRun = {
  id: string;
  status: "running" | "done" | "failed" | "unknown";
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  bytesTransferred?: number;
  friendlyError?: string;
  errorKind?: string;
  detail?: string;
};

export type NamedWorkspaceDetail = {
  workspace: NamedWorkspace;
  mounts: WorkspaceMountPoint[];
  /** Relative paths (recursive) that cannot be deleted, renamed, or moved. */
  protectedPaths?: string[];
  /** Relative paths (exact only) that cannot be deleted, renamed, or moved. Children are free. */
  protectedExact?: string[];
};

export type WorkspaceSyncAllResult = Array<{
  mountId: string;
  operationId: string;
  /** "skipped" = the scheduler backed off a repeatedly failing mount. */
  status: "done" | "failed" | "running" | "skipped" | "unknown";
  error?: string;
  bytesTransferred?: number;
}>;

export type TeamMember = {
  agentId: string;
  role: string;
  capabilities?: string[];
};

export type JobTeam = {
  coordinator: { agentId: string; role: string; mode: "normal" | "delegate"; sessionKey?: string };
  members: TeamMember[];
  config: {
    planApproval: boolean;
    maxSpawnDepth?: number;
    maxPingPongTurns?: number;
    requirePlanning?: boolean;
  };
};

export type Job = {
  id: string;
  slug?: string;
  title: string;
  shortDescription?: string;
  description: string;
  status: "active" | "completed" | "cancelled" | "archived";
  createdAt: string;
  updatedAt: string;
  /** Agent that created the job, if any. */
  createdByAgent?: string;
  /** Session key that created the job, used to resolve the coordinator session. */
  createdBySession?: string;
  workspaces: WorkspaceRef[];
  team: JobTeam;
  orchestrator?: {
    needsResume?: boolean;
    needsResumeReason?: string;
    needsResumeSince?: string;
    lastResumedAt?: string;
    resumeAttempts?: number;
    /** Coordinator escalated an operator-only decision; job is parked
     *  awaiting an answer (job_request_input). Visible, resumable. */
    pendingReview?: {
      summary: string;
      questions: string[];
      requestedAt: string;
      callingSession?: string;
      answer?: string;
    };
    /** Orchestrator gave up after MAX_RESUME_ATTEMPTS; needs operator. */
    bailedOutAt?: string;
    needsOperatorAt?: string;
    needsOperatorReason?: string;
    operatorAlertedAt?: string;
  };
  runs: string[];
  plan?: string;
  planUpdatedAt?: string;
  counts?: {
    tasks: number;
    tasksDone: number;
    tasksFailed: number;
    runs: number;
    runsActive: number;
    runsDone: number;
    runsFailed: number;
  };
  agents?: string[];
};

/**
 * Job shape returned by the list endpoints: the full {@link Job} minus the
 * fields list/dashboard views never render, so `job.list` stays small even
 * with many jobs. Mirrors the plugin-side `JobSummary` in
 * `runtime/src/orchestration/types.ts` (the server projects via `toJobSummary`):
 *
 * - `description` / `plan` — multi-KB free-text blobs, loaded on demand by
 *   {@link useJobDetail} via `job.get`.
 * - `team.members[].capabilities` — never rendered in the list.
 * - `orchestrator` — only the fields `lib/jobState` derives state from;
 *   `pendingReview` keeps just its `summary` (the hover title).
 *
 * List-rendering components and the `lib/jobState` helpers type their input as
 * `JobSummary`, so the compiler rejects any read of a field the list omits. A
 * full `Job` stays assignable to `JobSummary`, so detail-page callers (which
 * fetch the full object) still satisfy those helpers.
 */
export type JobSummary = Omit<Job, "description" | "plan" | "team" | "orchestrator"> & {
  team: {
    coordinator: JobTeam["coordinator"];
    members: Array<Pick<TeamMember, "agentId" | "role">>;
    config: JobTeam["config"];
  };
  orchestrator?: {
    needsResume?: boolean;
    needsResumeReason?: string;
    pendingReview?: { summary: string };
    bailedOutAt?: string;
    needsOperatorAt?: string;
    needsOperatorReason?: string;
  };
};

export type Run = {
  id: string;
  jobId: string;
  instruction: string;
  createdAt: string;
  status: "planned" | "pending" | "active" | "done" | "failed" | "cancelled";
  tasks: string[];
  dependsOn: string[];
  plan?: string;
  summary?: string;
  order: number;
  coordinatorSessionKey?: string;
};

export type ChatSessionMessage = {
  role: "user" | "assistant" | "system";
  content: string;
  createdAt?: Date;
};

/** Rich message preserving full content block arrays from runtime. */
export type RichChatMessage = {
  role: "user" | "assistant" | "system";
  content: string | ChatContentBlock[];
  createdAt?: Date;
};

export type TaskArtifactKind =
  | "file_diff"
  | "test_result"
  | "generated_file"
  | "reference"
  | "text";

export type TaskArtifact = {
  id: string;
  kind: TaskArtifactKind;
  title: string;
  content: string;
  mimeType?: string;
  createdAt: string;
  createdBy: string;
};

export type Task = {
  id: string;
  jobId: string;
  runId: string;
  title: string;
  description: string;
  status:
    | "pending"
    | "planning"
    | "approved"
    | "claimed"
    | "done"
    | "failed"
    | "dropped"
    | "cancelled";
  assignedTo?: string;
  dependsOn: string[];
  createdBy: string;
  createdAt: string;
  claimedAt?: string;
  completedAt?: string;
  result?: string;
  plan?: string;
  planApprovedBy?: string;
  sessionKey?: string;
  workspaceIndexes?: number[];
  artifacts?: TaskArtifact[];
  /** Why the assignee got this task, when the claim had to say (#641). */
  assignment?: TaskAssignmentNote;
};

/**
 * The runtime's record of an assignment that was not the obvious one: the job
 * named other agents, or the generic worker took a specialist's kind of work.
 * Mirrors `TaskAssignmentNote` in runtime/src/orchestration/types.ts.
 */
export type TaskAssignmentNote = {
  reason?: string;
  namedAgents?: string[];
  matchingSpecialists?: string[];
};

export type TaskActivityKind =
  | "created"
  | "plan_submitted"
  | "plan_approved"
  | "plan_rejected"
  | "claimed"
  | "completed"
  | "failed"
  | "session_linked"
  | "log"
  | "retried"
  | "escalated";

export type TaskActivity = {
  id: string;
  jobId: string;
  taskId: string;
  kind: TaskActivityKind;
  agent: string;
  message?: string;
  timestamp: string;
  sessionKey?: string;
};

export type MailboxMessage = {
  id: string;
  jobId: string;
  /** Set on task-lifecycle alerts so the UI can deep-link to the task's session. */
  taskId?: string;
  fromAgentId: string;
  toAgentId?: string;
  inputNeeded?: boolean;
  alertKind?: "task_failure";
  subject?: string;
  body: string;
  sentAt: string;
  readBy: string[];
};

/**
 * Slim operator-inbox alert (job.operatorInbox). A short `bodyPreview` for
 * display, plus the navigation hints the bell needs to deep-link on click
 * (extracted server-side from the full body, so a short preview never breaks
 * navigation). `body` is present only when the inbox is queried with
 * `preview: false` (the Messages page, which fuzzy-searches it). The per-job
 * Messages view uses job.messages, which still returns the full
 * {@link MailboxMessage}.
 */
export type MailboxAlert = {
  id: string;
  jobId: string;
  taskId?: string;
  fromAgentId: string;
  toAgentId?: string;
  inputNeeded?: boolean;
  alertKind?: "task_failure";
  subject?: string;
  bodyPreview: string;
  sessionKeyHint?: string;
  runIdHints?: string[];
  body?: string;
  sentAt: string;
  readBy: string[];
  projectId?: string;
};

/**
 * One row in the Team tab sidebar. Coordinator pins first; workers follow,
 * one row per (sessionKey, taskId) pair so an agent that claimed two tasks
 * appears twice with each task title.
 */
export type JobSession = {
  sessionKey: string;
  agentId: string;
  kind: "coordinator" | "worker";
  taskId?: string;
  taskTitle?: string;
  taskStatus?: Task["status"];
  lastActiveAt?: string;
};

export type OperatorInboxQuery = {
  limit?: number;
  offset?: number;
  includeRead?: boolean;
  onlyInputNeeded?: boolean;
  toOperatorOnly?: boolean;
  onlyTaskFailureAlerts?: boolean;
  projectId?: string;
  /** Preview mode (default true): ship only a short bodyPreview + nav hints.
   *  Set `preview: false` to also include the full body — the Messages page
   *  does this so it can fuzzy-search the body client-side. */
  preview?: boolean;
};

export type OperatorInboxResult = {
  messages: MailboxAlert[];
  total: number;
  offset: number;
  limit: number;
};

/** Derived list views — mirrors the plugin `JobView` and `lib/jobState`. */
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

/** Per-tab job counts computed server-side, one entry per {@link JobView}. */
/** Mirrors plugin's JobTabCounts. Add new keys here when adding tabs. */
export type JobTabCounts = {
  all: number;
  active: number;
  working: number;
  needs_input: number;
  paused: number;
  completed: number;
  /** Completed jobs that finished with task failures. Split out of completed. */
  failed: number;
  cancelled: number;
  archived: number;
};

export type ListJobsParams = {
  search?: string;
  status?: Job["status"];
  /** Derived-state view: server filters + counts by this instead of raw status. */
  view?: JobView;
  offset?: number;
  limit?: number;
  projectId?: string;
};

export type ListJobsResult = {
  jobs: JobSummary[];
  total: number;
  offset: number;
  limit: number;
};

/** A server-paged page plus the per-tab counts (view path). */
export type JobListPage = ListJobsResult & { counts?: JobTabCounts };

export type ClearJobsResult = {
  jobs: number;
  runs: number;
  tasks: number;
  messages: number;
  activities: number;
};

export type OrchestrationEventType =
  | "job.updated"
  | "job.deleted"
  | "tasks.updated"
  | "runs.updated"
  | "mailbox.updated"
  | "activity.updated"
  | "workspace.updated"
  | "workspace.deleted"
  | "workspace.files.updated"
  | "projects.updated"
  | "context_connections.updated";

export type OrchestrationEvent = {
  seq: number;
  type: OrchestrationEventType;
  scopeKey: string;
  entityType: string;
  entityId: string;
  createdAt: string;
  jobId?: string;
  workspaceId?: string;
  taskId?: string;
  runId?: string;
  payload?: Record<string, unknown>;
};

export type SearchIndexerStatus = {
  configured: boolean;
  ok: boolean;
  url?: string;
  error?: string;
  /**
   * How the runtime's last probe of the indexer went, when it did not bring
   * back a fresh reading. `timeout` is the probe's own outcome and says
   * nothing about the indexer: in the 0.3.244 shakedown the gateway timed out
   * on a sidecar that was answering the same URL in 223-728 ms.
   */
  probe?: "timeout" | "error";
  /** The probe's message. Kept off `error` so a stale reading is not a red one. */
  probeError?: string;
  /** Everything above is the last reading the indexer gave, not a fresh one. */
  stale?: boolean;
  /** When that reading was taken, and how old it was when the runtime answered. */
  lastOkAt?: string;
  ageMs?: number;
  version?: string;
  indexName?: string;
  documents?: {
    total: number;
    lastIndexedAt?: string;
    meiliNumberOfDocuments?: number;
    byType?: Record<string, number>;
  };
  runs?: {
    total: number;
    successful: number;
    failed: number;
    lastFinishedAt?: string;
    latest?: {
      id?: string;
      runType?: string;
      source?: string;
      status?: string;
      startedAt?: string;
      finishedAt?: string;
      processedCount?: number;
      upsertedCount?: number;
      deletedCount?: number;
      errorCount?: number;
      errorText?: string;
      /** Last time the run reported progress. The indexer stamps this roughly
       *  every two seconds while working, so a run is alive or wedged by how
       *  old this is -- never by how long it has been going. Absent on runs
       *  begun before the indexer gained progress reporting. */
      progressAt?: string;
    } | null;
    recent?: Array<{
      id?: string;
      runType?: string;
      source?: string;
      status?: string;
      startedAt?: string;
      finishedAt?: string;
      processedCount?: number;
      upsertedCount?: number;
      deletedCount?: number;
      errorCount?: number;
      errorText?: string;
      progressAt?: string;
    }>;
  };
  watchers?: {
    watcherCount: number;
    workspaceCount: number;
    roots: Array<{ root: string; workspaces: number }>;
    foldNotifier?: {
      pendingWorkspaces: number;
      totalPendingFiles: number;
      flushCount: number;
    };
  };
};

export type SearchIndexerReindexResult = {
  ok: boolean;
  runId?: string;
  indexed?: number;
  deleted?: number;
  accepted?: boolean;
  alreadyRunning?: boolean;
  skipped?: boolean;
  error?: string;
};

export type SessionIndexListParams = {
  agentId?: string;
  sessionKeys?: string[];
  excludeAgentIds?: string[];
  excludeSessionKeyContains?: string[];
  isPinned?: boolean;
  isArchived?: boolean;
  unread?: boolean;
  includeDeleted?: boolean;
  limit?: number;
  offset?: number;
  orderBy?: "updatedAt" | "createdAt" | "lastTextAt";
  order?: "asc" | "desc";
  projectId?: string;
};

export type SessionIndexListResult = {
  sessions: SessionIndexRow[];
  total: number;
};

export type SessionIndexStats = {
  total: number;
  active: number;
  deleted: number;
  pinned: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  byAgent: Record<string, number>;
  oldestAt: string | null;
  newestAt: string | null;
};

export type SessionIndexReindexResult = {
  ok: boolean;
  /** Catalogue rows written: created + updated. */
  processed?: number;
  created?: number;
  updated?: number;
  /** Sessions read from the runtime's store, a page at a time. */
  scanned?: number;
  /**
   * The rebuild was still going when the runtime answered: the counts are
   * progress so far, and the sidebar refreshes when it finishes.
   */
  running?: boolean;
  /** This request joined a rebuild that was already running. */
  alreadyRunning?: boolean;
  stats?: SessionIndexStats;
  error?: string;
};

export type SearchQueryParams = {
  q: string;
  type?: string;
  filter?: string;
  limit?: number;
  offset?: number;
  sort?: string[];
  projectId?: string;
};

export type SearchHit = {
  id: string;
  type: string;
  source_id: string;
  title: string;
  body: string;
  created_at?: string;
  updated_at?: string;
  job_id?: string;
  run_id?: string;
  task_id?: string;
  agent_id?: string;
  workspace_id?: string;
  workspace_path?: string;
  skill_key?: string;
  session_key?: string;
  session_title?: string;
  lineage?: string | null;
  seq?: number;
  entry_id?: string | null;
  entry_ts?: number | null;
  turn_no?: number | null;
  chunk_no?: number;
  chunk_count?: number;
  message_role?: string;
  message_created_at?: string;
  tags?: string[];
  created_at_ts?: number;
  updated_at_ts?: number;
  _formatted?: Record<string, string>;
  /** Chat hits: who said it, as the runtime decides it from the chat and the
   *  role (`runtime/src/sessions/chat-row-speaker.ts`). Absent on an older
   *  runtime, where the page falls back to the raw role. */
  speaker?: SearchHitSpeaker;
  /** Chat hits: the chat is a public sandboxed agent's (visitors' words). */
  public_chat?: boolean;
};

export type SearchHitSpeaker = {
  kind: string;
  label: string;
  agent_id: string;
  channel?: string;
  identity?: string;
  untrusted: boolean;
};

export type SearchQueryResult = {
  hits: SearchHit[];
  query: string;
  processingTimeMs: number;
  estimatedTotalHits?: number;
  offset?: number;
  limit?: number;
};

export function useJobsApi() {
  const gw = useGateway();

  return useMemo(
    () => ({
      ping: async () => {
        const res = await gw.request("job.ping");
        if (!res.ok) return null;
        return res.payload as {
          ok: boolean;
          jobCount: number;
          build?: { version?: string; commit: string; builtAt: string };
        };
      },

      /**
       * Live versions of the four platform components surfaced in the
       * Admin → Runtime page and the system prompt's `## Component
       * versions` block. Backed by the server-side cache in
       * `plugin/src/component-versions.ts` -- one source of truth for both
       * surfaces. `runtime` is the single platform version (runtime and the
       * orchestration plugin ship one repo at one tag). Any slot is
       * `undefined` if that source isn't reachable.
       */
      getComponentVersions: async (): Promise<{
        gateway?: string;
        fold?: string;
        voice?: string;
        search?: string;
      }> => {
        const res = await gw.request("platform.versions");
        if (!res.ok) return {};
        return res.payload as {
          gateway?: string;
          fold?: string;
          voice?: string;
          search?: string;
        };
      },

      /**
       * Example prompts for the homepage "try this" rotator. The runtime picks
       * the source (the agent's own example-prompts.md, else main's default, else
       * a builtin set) and returns a shuffled batch; the UI just rotates through
       * them. Returns an empty list on failure so the box quietly hides.
       */
      getExamplePrompts: (
        agentId?: string,
        limit = 20,
      ): Promise<{ agentId: string; source: "agent" | "default" | "builtin"; prompts: string[] }> =>
        gw
          .request("agent.examplePrompts", { agentId, limit })
          .then((r) =>
            r.ok
              ? (r.payload as {
                  agentId: string;
                  source: "agent" | "default" | "builtin";
                  prompts: string[];
                })
              : { agentId: agentId ?? "main", source: "builtin" as const, prompts: [] },
          ),

      // `summary: true` drops each job's full description/plan (loaded on demand
      // via job.get); the list/dashboard only ever render summary fields.
      listJobs: (): Promise<JobSummary[]> =>
        gw
          .request("job.list", { summary: true })
          .then((r) => (r.ok ? (r.payload as JobSummary[]) : [])),

      clearJobs: () =>
        gw.request("job.clear").then((r) => (r.ok ? (r.payload as ClearJobsResult) : null)),

      // #642: the RPC now refuses a job with a live run and requires a reason,
      // so this returns the server's message instead of a silent boolean-false
      // -- the same shape as closeJob and deleteRun, and for the same reason
      // recorded there: the operator clicked and saw nothing happen.
      deleteJob: (
        jobId: string,
        reason: string,
      ): Promise<{ ok: true } | { ok: false; error: string; message?: string }> =>
        gw.request("job.delete", { jobId, reason }).then((r) => {
          if (r.ok && (r.payload as { ok?: boolean })?.ok) return { ok: true } as const;
          const p = (r.payload ?? {}) as { error?: string; message?: string };
          return { ok: false, error: p.error ?? "delete_failed", message: p.message } as const;
        }),

      // Delete a single run (and its tasks/activity) from a job; the job + other runs stay.
      // Refused (ok:false, error:"run_busy") when the run still has a live task running.
      deleteRun: (
        jobId: string,
        runId: string,
      ): Promise<{ ok: true } | { ok: false; error: string; message?: string }> =>
        gw.request("job.runDelete", { jobId, runId }).then((r) => {
          if (r.ok && (r.payload as { ok?: boolean })?.ok) return { ok: true } as const;
          const p = (r.payload ?? {}) as { error?: string; message?: string };
          return { ok: false, error: p.error ?? "delete_failed", message: p.message } as const;
        }),

      closeJob: (
        jobId: string,
      ): Promise<{ ok: true } | { ok: false; error: string; message?: string }> =>
        gw.request("job.close", { jobId }).then((r) => {
          if (r.ok && (r.payload as { ok?: boolean })?.ok) return { ok: true } as const;
          // Surface the server's error so callers can show a useful message
          // instead of the previous silent boolean-false (operator clicked
          // Close and saw nothing happen because the rejection was swallowed).
          const p = (r.payload ?? {}) as { error?: string; message?: string };
          return { ok: false, error: p.error ?? "close_failed", message: p.message } as const;
        }),

      // START stopping a live job. Cancellation is cooperative and returns
      // BEFORE the workers have stopped: a coordinator mid-turn keeps its tools
      // and may take another turn after this resolves, so callers must report
      // "stopping", never "stopped". Nothing is destroyed -- runs, tasks,
      // sessions and the workspace survive, which is what makes resumeJob a
      // real undo. Same result shape as closeJob, and for the same reason: the
      // operator has to see why a refused action was refused.
      cancelJob: (
        jobId: string,
        reason: string,
      ): Promise<{ ok: true } | { ok: false; error: string; message?: string }> =>
        gw.request("job.cancel", { jobId, reason }).then((r) => {
          if (r.ok && (r.payload as { ok?: boolean })?.ok) return { ok: true } as const;
          const p = (r.payload ?? {}) as { error?: string; message?: string };
          return { ok: false, error: p.error ?? "cancel_failed", message: p.message } as const;
        }),

      // Re-arm a job for its coordinator: clears the needs-operator attention
      // flag and reactivates the job, bringing a cancelled one's runs, tasks and
      // workers back with their sessions and workspace intact. Refused for a job
      // awaiting an operator answer (`pending_review`) -- that one needs the
      // answer, not a resume -- which is why jobActionAvailability hides the
      // control there rather than letting the operator find out by clicking.
      resumeJob: (
        jobId: string,
        reason: string,
      ): Promise<{ ok: true } | { ok: false; error: string; message?: string }> =>
        gw.request("job.resume", { jobId, reason }).then((r) => {
          if (r.ok && (r.payload as { ok?: boolean })?.ok) return { ok: true } as const;
          const p = (r.payload ?? {}) as { error?: string; message?: string };
          return { ok: false, error: p.error ?? "resume_failed", message: p.message } as const;
        }),

      // Raw server-paged list (filter by raw status). summary:true so each row is
      // a lean JobSummary. Used by callers that just want N recent/active jobs.
      // A failed read rejects: an empty answer would read as "no jobs" (useJobList keeps what it showed).
      listJobsPaged: (params: ListJobsParams): Promise<ListJobsResult> =>
        gw.request("job.list", { ...params, summary: true }).then((r) => {
          if (!r.ok || !r.payload) {
            const payload = r.payload as { message?: string } | undefined;
            throw new Error(payload?.message || r.error?.message || "Failed to list jobs.");
          }
          // Handle both paged response and legacy plain-array response
          const payload = r.payload as ListJobsResult | JobSummary[];
          if (Array.isArray(payload)) {
            return {
              jobs: payload,
              total: payload.length,
              offset: params.offset ?? 0,
              limit: params.limit ?? 20,
            };
          }
          return {
            jobs: payload.jobs ?? [],
            total: typeof payload.total === "number" ? payload.total : (payload.jobs?.length ?? 0),
            offset: typeof payload.offset === "number" ? payload.offset : (params.offset ?? 0),
            limit: typeof payload.limit === "number" ? payload.limit : (params.limit ?? 20),
          };
        }),

      // Derived-state view: server filters by the view, paginates, and returns
      // per-tab counts in one round-trip (the dashboard path).
      listJobsView: (params: {
        view: JobView;
        search?: string;
        offset?: number;
        limit?: number;
        projectId?: string;
      }): Promise<JobListPage> =>
        gw.request("job.list", { ...params, summary: true }).then((r) => {
          const fallback: JobListPage = {
            jobs: [],
            total: 0,
            offset: params.offset ?? 0,
            limit: params.limit ?? 20,
          };
          if (!r.ok || !r.payload) return fallback;
          const p = r.payload as JobListPage;
          return {
            jobs: p.jobs ?? [],
            total: typeof p.total === "number" ? p.total : (p.jobs?.length ?? 0),
            offset: typeof p.offset === "number" ? p.offset : (params.offset ?? 0),
            limit: typeof p.limit === "number" ? p.limit : (params.limit ?? 20),
            counts: p.counts,
          };
        }),

      getJob: (jobId: string) =>
        gw
          .request("job.get", { jobId })
          .then((r) =>
            r.ok
              ? (r.payload as { job: Job; tasks: Task[]; messages: MailboxMessage[]; runs: Run[] })
              : null,
          ),

      updateJobWorkspaces: async (jobId: string, workspaces: WorkspaceRef[]) => {
        const res = await gw.request("job.workspaces.update", { jobId, workspaces });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to update job workspaces.",
          );
        }
        return res.payload as { ok: boolean; workspaces: WorkspaceRef[] };
      },

      getRuns: (jobId: string) =>
        gw.request("job.runs", { jobId }).then((r) => (r.ok ? (r.payload as Run[]) : [])),

      resolveSessionKey: async (key: string) => {
        const trimmed = key.trim();
        if (!trimmed) return null;
        const res = await gw.request("sessions.resolve", { key: trimmed });
        if (!res.ok || !res.payload) return null;
        const payload = res.payload as { key?: string };
        if (typeof payload.key === "string" && payload.key.trim().length > 0) {
          return payload.key.trim();
        }
        return null;
      },

      getChatHistory: async (sessionKey: string, limit = 500): Promise<RichChatMessage[]> => {
        const trimmed = sessionKey.trim();
        if (!trimmed) return [];
        const res = await gw.request("chat.history", { sessionKey: trimmed, limit });
        if (!res.ok || !res.payload) return [];
        const payload = res.payload as { messages?: ChatHistoryMessage[] };
        const raw = payload.messages ?? [];

        const messages: RichChatMessage[] = [];
        for (const msg of raw) {
          if (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "system") continue;
          const rawTs = msg.timestamp ?? msg.createdAt ?? msg.created_at;
          const createdAt = rawTs ? new Date(rawTs) : undefined;

          // Preserve full content blocks for assistant messages
          let content: string | ChatContentBlock[];
          if (Array.isArray(msg.content)) {
            content = msg.content;
          } else {
            const text = extractChatText(msg);
            if (!text) continue;
            if (
              msg.role === "user" &&
              (isForgeBootstrapMessage(text) || isHiddenKickoffMessage(text))
            )
              continue;
            content = text;
          }

          messages.push({
            role: msg.role,
            content,
            ...(createdAt ? { createdAt } : {}),
          });
        }
        return messages;
      },

      listWorkspace: async (
        jobId: string,
        path = "",
        includeHidden = false,
        selector?: WorkspaceSelector,
      ) => {
        const res = await gw.request("job.workspace.list", {
          jobId,
          path,
          includeHidden,
          ...selector,
        });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to list workspace directory.",
          );
        }
        return res.payload as WorkspaceListResult;
      },

      searchWorkspace: async (
        jobId: string,
        query: string,
        path = "",
        limit = 100,
        selector?: WorkspaceSelector,
      ) => {
        const res = await gw.request("job.workspace.search", {
          jobId,
          query,
          path,
          limit,
          ...selector,
        });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to search workspace.");
        }
        return res.payload as WorkspaceSearchResult;
      },

      downloadWorkspaceFile: async (jobId: string, path: string, selector?: WorkspaceSelector) => {
        const res = await gw.request("job.workspace.download", { jobId, path, ...selector });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to download workspace file.",
          );
        }
        return res.payload as WorkspaceDownloadResult;
      },

      uploadWorkspaceFile: async (
        jobId: string,
        path: string,
        contentBase64: string,
        overwrite = true,
        selector?: WorkspaceSelector,
      ) => {
        const res = await gw.request("job.workspace.upload", {
          jobId,
          path,
          contentBase64,
          overwrite,
          ...selector,
        });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to upload workspace file.",
          );
        }
        return res.payload as WorkspaceUploadResult;
      },

      // Named workspace file browser (workspace.files.* -- not job-scoped)
      listNamedWorkspaceFiles: async (workspaceId: string, path = "", includeHidden = false) => {
        const res = await gw.request("workspace.files.list", { workspaceId, path, includeHidden });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to list workspace directory.",
          );
        }
        return res.payload as WorkspaceListResult;
      },

      searchNamedWorkspaceFiles: async (
        workspaceId: string,
        query: string,
        path = "",
        limit = 100,
      ) => {
        const res = await gw.request("workspace.files.search", { workspaceId, query, path, limit });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to search workspace.");
        }
        return res.payload as WorkspaceSearchResult;
      },

      downloadNamedWorkspaceFile: async (workspaceId: string, path: string) => {
        const res = await gw.request("workspace.files.download", { workspaceId, path });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to download workspace file.",
          );
        }
        return res.payload as WorkspaceDownloadResult;
      },

      uploadNamedWorkspaceFile: async (
        workspaceId: string,
        path: string,
        contentBase64: string,
        overwrite = true,
      ) => {
        const res = await gw.request("workspace.files.upload", {
          workspaceId,
          path,
          contentBase64,
          overwrite,
        });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to upload workspace file.",
          );
        }
        return res.payload as WorkspaceUploadResult;
      },

      mkdirNamedWorkspace: async (workspaceId: string, path: string) => {
        const res = await gw.request("workspace.files.mkdir", { workspaceId, path });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to create folder.");
        }
        return res.payload as { root: string; path: string };
      },

      deleteNamedWorkspacePath: async (workspaceId: string, path: string) => {
        const res = await gw.request("workspace.files.delete", { workspaceId, path });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to delete.");
        }
      },

      renameNamedWorkspacePath: async (workspaceId: string, path: string, newName: string) => {
        const res = await gw.request("workspace.files.rename", { workspaceId, path, newName });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to rename.");
        }
        return res.payload as { path: string };
      },

      moveNamedWorkspacePath: async (workspaceId: string, path: string, destPath: string) => {
        const res = await gw.request("workspace.files.move", { workspaceId, path, destPath });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to move.");
        }
        return res.payload as { path: string };
      },

      copyWorkspacePath: async (
        srcWorkspaceId: string,
        srcPath: string,
        destWorkspaceId: string,
        destPath: string,
      ) => {
        const res = await gw.request("workspace.files.copy", {
          sourceWorkspaceId: srcWorkspaceId,
          sourcePath: srcPath,
          destWorkspaceId,
          destPath,
        });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to copy.");
        }
        return res.payload as { path: string };
      },

      crossMoveWorkspacePath: async (
        srcWorkspaceId: string,
        srcPath: string,
        destWorkspaceId: string,
        destPath: string,
      ) => {
        const res = await gw.request("workspace.files.crossMove", {
          sourceWorkspaceId: srcWorkspaceId,
          sourcePath: srcPath,
          destWorkspaceId,
          destPath,
        });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to move.");
        }
        return res.payload as { path: string };
      },

      downloadNamedWorkspaceDir: async (workspaceId: string, path?: string) => {
        const res = await gw.request("workspace.files.downloadDir", { workspaceId, path });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to zip directory.");
        }
        return res.payload as WorkspaceDownloadResult;
      },

      summarizeNamedWorkspaceDir: async (workspaceId: string, path?: string) => {
        const res = await gw.request("workspace.files.dirSummary", { workspaceId, path });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to summarise directory.",
          );
        }
        return res.payload as WorkspaceDirSummary;
      },

      connectCloudDrive: async (params: {
        provider: OAuthProvider;
        projectId: string;
        connectionId?: string;
        onPage?: boolean;
      }) => {
        const res = await gw.request("workspace.cloudDrive.connect", params);
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to connect the cloud drive.");
        }
        return res.payload as CloudDriveConnectResult;
      },

      listRemotes: async (jobId?: string, projectId?: string) => {
        const res = await gw.request("workspace.remotes.list", { jobId, projectId });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to list workspace remotes.",
          );
        }
        return res.payload as WorkspaceRemote[];
      },

      disconnectRemote: async (
        jobId: string | undefined,
        remoteId: string,
        removeConfig = true,
        projectId?: string,
      ) => {
        const res = await gw.request("workspace.remotes.disconnect", {
          jobId,
          remoteId,
          removeConfig,
          projectId,
        });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to disconnect workspace remote.",
          );
        }
        return res.payload as WorkspaceRemoteDisconnectResult;
      },

      syncWorkspace: async (
        jobId: string,
        remoteId: string,
        direction: WorkspaceSyncDirection,
        subPath?: string,
        projectId?: string,
      ) => {
        const res = await gw.request("workspace.sync", {
          jobId,
          remoteId,
          direction,
          subPath,
          projectId,
        });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to start workspace sync.",
          );
        }
        return res.payload as WorkspaceSyncResult;
      },

      getSyncStatus: async (operationId: string) => {
        const res = await gw.request("workspace.sync.status", { operationId });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to get workspace sync status.",
          );
        }
        return res.payload as WorkspaceSyncStatus;
      },

      getRcloneStatus: async () => {
        const res = await gw.request("workspace.rclone.status");
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to check rclone status.",
          );
        }
        return res.payload as WorkspaceRcloneStatus;
      },

      listWorkspaceProviders: async () => {
        const res = await gw.request("workspace.providers.list");
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to list workspace providers.",
          );
        }
        return res.payload as WorkspaceProviderStatus[];
      },

      /** Connect a credential-form storage provider (webdav/s3/sftp). Values stay in-memory only. */
      connectFormRemote: async (
        provider: FormProvider,
        values: Record<string, string>,
        label?: string,
        jobId?: string,
      ) => {
        const res = await gw.request("workspace.remote.connectForm", {
          provider,
          values,
          label,
          jobId,
        });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to connect storage.");
        }
        return res.payload as WorkspaceRemote;
      },

      createNamedWorkspace: async (name: string, description?: string, projectIds?: string[]) => {
        const res = await gw.request("workspace.create", { name, description, projectIds });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to create workspace.");
        }
        return res.payload as NamedWorkspace;
      },

      listNamedWorkspaces: async () => {
        const res = await gw.request("workspace.list");
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to list workspaces.");
        }
        return res.payload as NamedWorkspace[];
      },

      /** Lightweight exact lookup for always-mounted and home-route callers. */
      findWorkspace: (lookup: WorkspaceLookup) => findWorkspace(gw, lookup),

      getNamedWorkspace: async (id: string) => {
        const res = await gw.request("workspace.get", { id });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to get workspace.");
        }
        return res.payload as NamedWorkspaceDetail;
      },

      getDefaultWorkspace: async () => {
        const res = await gw.request("workspace.getDefault");
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to get default workspace.",
          );
        }
        return res.payload as NamedWorkspaceDetail;
      },

      setDefaultWorkspace: async (id: string) => {
        const res = await gw.request("workspace.setDefault", { id });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to set default workspace.",
          );
        }
        return res.payload as NamedWorkspace;
      },

      deleteNamedWorkspace: async (id: string) => {
        const res = await gw.request("workspace.delete", { id });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to delete workspace.");
        }
        return res.payload as { deleted: true; id: string };
      },

      pinWorkspace: async (id: string, pinned: boolean) => {
        const res = await gw.request("workspace.pin", { id, pinned });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to pin workspace.");
        }
        return res.payload as NamedWorkspace;
      },

      touchWorkspace: async (id: string) => {
        const res = await gw.request("workspace.touch", { id });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to touch workspace.");
        }
      },

      preflightMounts: async (params: {
        workspaceId: string;
        remoteId: string;
        remotePaths: string[];
        direction?: WorkspaceSyncDirection;
        projectId?: string;
      }) => {
        const res = await gw.request("workspace.mount.preflight", params);
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message ||
              res.error?.message ||
              "Could not check workspace storage. No sync was started.",
          );
        }
        return res.payload as WorkspaceMountCapacityPreflight;
      },

      addMountPoint: async (params: {
        workspaceId: string;
        remoteId: string;
        remotePath: string;
        localSubPath?: string;
        direction?: WorkspaceSyncDirection;
        label?: string;
        projectId?: string;
        capacityConfirmed?: boolean;
      }) => {
        const res = await gw.request("workspace.mount.add", params);
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to add mount point.");
        }
        return res.payload as WorkspaceMountPoint & { warnings?: string[] };
      },

      removeMountPoint: async (workspaceId: string, mountId: string) => {
        const res = await gw.request("workspace.mount.remove", { workspaceId, mountId });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to remove mount point.",
          );
        }
        return res.payload as { removed: true; mountId: string };
      },

      getMountHistory: async (workspaceId: string, mountId: string, limit = 10) => {
        const res = await gw.request("workspace.mount.history", { workspaceId, mountId, limit });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to read sync history.");
        }
        return (res.payload as { runs: MountSyncRun[] }).runs;
      },

      getMountProgress: async (workspaceId: string, mountId: string) => {
        const res = await gw.request("workspace.mount.progress", { workspaceId, mountId });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to read sync progress.",
          );
        }
        return res.payload as MountSyncProgress;
      },

      resyncMount: async (workspaceId: string, mountId: string) => {
        const res = await gw.request("workspace.mount.resync", { workspaceId, mountId });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to start full resync.");
        }
        return res.payload as { started: true; mountId: string };
      },

      listRemoteDir: async (remoteId: string, path?: string, projectId?: string) => {
        const res = await gw.request("workspace.remote.listDir", { remoteId, path, projectId });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to list remote directory.",
          );
        }
        return (res.payload as { entries: Array<{ name: string; path: string }> }).entries;
      },

      mkdirRemote: async (remoteId: string, path: string, projectId?: string) => {
        const res = await gw.request("workspace.remote.mkdir", { remoteId, path, projectId });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to create remote folder.",
          );
        }
      },

      listSharePointSites: async (remoteId: string, projectId: string, query?: string) => {
        const res = await gw.request("workspace.sharepoint.sites.list", { remoteId, projectId, query });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to list SharePoint sites.",
          );
        }
        return res.payload as SharePointSite[];
      },

      attachSharePointSite: async (remoteId: string, siteId: string, projectId: string) => {
        const res = await gw.request("workspace.sharepoint.attach", { remoteId, siteId, projectId });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(
            payload?.message || res.error?.message || "Failed to add SharePoint site.",
          );
        }
        return res.payload as WorkspaceRemote;
      },

      syncWorkspaceAll: async (workspaceId: string, jobId?: string, mountId?: string) => {
        const res = await gw.request("workspace.syncAll", { workspaceId, jobId, mountId });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          throw new Error(payload?.message || res.error?.message || "Failed to sync workspace.");
        }
        return res.payload as WorkspaceSyncAllResult;
      },

      // -- Job tasks ---

      getTasks: (jobId: string) =>
        gw.request("job.tasks", { jobId }).then((r) => (r.ok ? (r.payload as Task[]) : [])),

      getAgentTasks: (agentId: string, offset = 0, limit = 20) =>
        gw
          .request("agent.tasks", { agentId, offset, limit })
          .then((r) =>
            r.ok
              ? (r.payload as { tasks: Task[]; total: number; offset: number; limit: number })
              : { tasks: [] as Task[], total: 0, offset, limit },
          ),

      getMessages: (jobId: string, limit = 50) =>
        gw
          .request("job.messages", { jobId, limit })
          .then((r) => (r.ok ? (r.payload as MailboxMessage[]) : [])),

      getActivities: (jobId: string, taskId?: string, limit = 100) =>
        gw
          .request("job.activities", { jobId, taskId, limit })
          .then((r) => (r.ok ? (r.payload as TaskActivity[]) : [])),

      listJobSessions: (jobId: string, runId: string) =>
        gw
          .request("job.sessions", { jobId, runId })
          .then((r) => (r.ok ? (r.payload as JobSession[]) : [])),

      getTaskDetail: (jobId: string, taskId: string) =>
        gw
          .request("job.taskDetail", { jobId, taskId })
          .then((r) => (r.ok ? (r.payload as { task: Task; activities: TaskActivity[] }) : null)),

      runJob: async (jobId: string, task: string, strategy?: string) => {
        const res = await gw.request("job.run", { jobId, task, strategy });
        if (!res.ok) return res;

        const payload = res.payload as {
          coordinatorAgentId: string;
          prompt: string;
          sessionKey: string;
          runId: string;
        };
        gw.request("agent", {
          message: payload.prompt,
          agentId: payload.coordinatorAgentId,
          sessionKey: payload.sessionKey,
          idempotencyKey: crypto.randomUUID(),
        });

        return res;
      },

      startPlanning: async (jobId: string) => {
        // Planning is now handled by the coordinator. Start a run and let
        // the coordinator see the requirePlanning flag in its prompt.
        const res = await gw.request("job.run", { jobId, task: "Plan and execute this job." });
        if (!res.ok) return res;

        const payload = res.payload as {
          coordinatorAgentId: string;
          prompt: string;
          sessionKey: string;
        };
        gw.request("agent", {
          message: payload.prompt,
          agentId: payload.coordinatorAgentId,
          sessionKey: payload.sessionKey,
          idempotencyKey: crypto.randomUUID(),
        });

        return res;
      },

      startRun: async (jobId: string, runId: string, strategy?: string) => {
        const res = await gw.request("job.runStart", { jobId, runId, strategy });
        if (!res.ok) return res;

        const payload = res.payload as {
          coordinatorAgentId: string;
          prompt: string;
          sessionKey: string;
          runId: string;
        };
        gw.request("agent", {
          message: payload.prompt,
          agentId: payload.coordinatorAgentId,
          sessionKey: payload.sessionKey,
          idempotencyKey: crypto.randomUUID(),
        });

        return res;
      },

      // Add a task to an existing run (or the latest run if runId is omitted) and
      // continue the job in the SAME run -- re-opens a completed run + job and
      // resumes the coordinator. The operator's path to "revise / add more work"
      // without forcing a new run.
      addTaskToRun: async (jobId: string, title: string, description: string, runId?: string) => {
        const res = await gw.request("job.taskAdd", { jobId, runId, title, description });
        if (!res.ok) return res;

        const payload = res.payload as {
          task: unknown;
          runId: string | null;
          coordinatorAgentId?: string;
          resumePrompt?: string;
          sessionKey?: string;
        };

        if (payload.coordinatorAgentId && payload.resumePrompt) {
          gw.request("agent", {
            message: payload.resumePrompt,
            agentId: payload.coordinatorAgentId,
            sessionKey: payload.sessionKey,
            idempotencyKey: crypto.randomUUID(),
          });
        }

        return res;
      },

      approvePlan: (taskId: string, jobId: string, notes?: string) =>
        gw.request("job.approvePlan", { taskId, jobId, notes }),

      rejectPlan: (taskId: string, jobId: string, reason: string) =>
        gw.request("job.rejectPlan", { taskId, jobId, reason }),

      retryTask: async (taskId: string, jobId: string, reason?: string) => {
        const res = await gw.request("job.retryTask", { taskId, jobId, reason });
        if (!res.ok) return res;

        const payload = res.payload as {
          retried: boolean;
          taskId: string;
          newStatus: string;
          coordinatorAgentId?: string;
          resumePrompt?: string;
          sessionKey?: string;
        };

        if (payload.coordinatorAgentId && payload.resumePrompt) {
          gw.request("agent", {
            message: payload.resumePrompt,
            agentId: payload.coordinatorAgentId,
            sessionKey: payload.sessionKey,
            idempotencyKey: crypto.randomUUID(),
          });
        }

        return res;
      },

      getOperatorInbox: (query: OperatorInboxQuery = {}) =>
        gw.request("job.operatorInbox", query).then((r) => {
          const fallback: OperatorInboxResult = {
            messages: [],
            total: 0,
            offset: query.offset ?? 0,
            limit: query.limit ?? 50,
          };
          if (!r.ok || !r.payload) return fallback;

          const payload = r.payload as OperatorInboxResult | MailboxAlert[];
          if (Array.isArray(payload)) {
            return {
              messages: payload,
              total: payload.length,
              offset: query.offset ?? 0,
              limit: query.limit ?? 50,
            };
          }

          return {
            messages: payload.messages ?? [],
            total:
              typeof payload.total === "number" ? payload.total : (payload.messages?.length ?? 0),
            offset: typeof payload.offset === "number" ? payload.offset : (query.offset ?? 0),
            limit: typeof payload.limit === "number" ? payload.limit : (query.limit ?? 50),
          };
        }),

      markOperatorRead: (messageIds: string[]) =>
        gw.request("job.operatorMarkRead", { messageIds }),

      getOrchestrationEventsSince: async (
        cursor = 0,
        limit = 100,
        types?: OrchestrationEventType[],
      ) => {
        const res = await gw.request("orchestration.events.since", { cursor, limit, types });
        if (!res.ok || !res.payload) {
          return { events: [] as OrchestrationEvent[], nextCursor: cursor };
        }
        const payload = res.payload as { events?: OrchestrationEvent[]; nextCursor?: number };
        return {
          events: Array.isArray(payload.events) ? payload.events : [],
          nextCursor: typeof payload.nextCursor === "number" ? payload.nextCursor : cursor,
        };
      },

      getSearchIndexerStatus: async () => {
        const res = await gw.request("search.index.status");
        if (!res.ok || !res.payload) {
          return {
            configured: false,
            ok: false,
            error: res.error?.message || "Failed to load search index status.",
          } as SearchIndexerStatus;
        }
        return res.payload as SearchIndexerStatus;
      },

      reindexSearchFull: async () => {
        const res = await gw.request("search.index.reindexFull");
        if (!res.ok || !res.payload) {
          return {
            ok: false,
            error: res.error?.message || "Failed to run full search reindex.",
          } as SearchIndexerReindexResult;
        }
        return res.payload as SearchIndexerReindexResult;
      },

      searchQuery: async (params: SearchQueryParams): Promise<SearchQueryResult> => {
        const res = await gw.request("search.query", params);
        if (!res.ok || !res.payload) {
          throw new Error(res.error?.message || "Search query failed.");
        }
        return res.payload as SearchQueryResult;
      },

      listSessionIndex: async (
        params?: SessionIndexListParams,
      ): Promise<SessionIndexListResult> => {
        const res = await gw.request("session_index.list", params ?? {});
        if (!res.ok || !res.payload) return { sessions: [], total: 0 };
        return res.payload as SessionIndexListResult;
      },

      getSessionIndexEntry: async (sessionKey: string): Promise<SessionIndexRow | null> => {
        return loadSessionIndexEntry(gw, sessionKey);
      },

      searchSessionIndex: async (
        query: string,
        params?: Omit<SessionIndexListParams, "isPinned">,
      ): Promise<SessionIndexRow[]> => {
        const res = await gw.request("session_index.search", { query, ...params });
        if (!res.ok || !res.payload) return [];
        return (res.payload as { sessions: SessionIndexRow[] }).sessions;
      },

      setSessionIndexTitle: async (sessionKey: string, title: string | null): Promise<boolean> => {
        const res = await gw.request("sessions.title.set", { sessionKey, title });
        return res.ok === true;
      },

      deleteSessionIndex: async (
        sessionKey: string,
        mode: "trash" | "permanent" = "trash",
      ): Promise<boolean> => {
        if (mode === "permanent") {
          return (await permanentlyDeleteChat(gw, { sessionKey })) > 0;
        }
        await moveChatToTrash(gw, sessionKey);
        return true;
      },

      getSessionIndexStats: async (): Promise<SessionIndexStats | null> => {
        const res = await gw.request("session_index.stats");
        if (!res.ok || !res.payload) return null;
        return res.payload as SessionIndexStats;
      },

      reindexSessions: async (): Promise<SessionIndexReindexResult> => {
        // The runtime rebuilds the sidebar cache from its own session store,
        // a page at a time; no session list passes through the browser.
        const res = await gw.request("session_index.reindex", {});
        if (!res.ok || !res.payload) {
          return { ok: false, error: res.error?.message ?? "Failed to reindex sessions" };
        }
        return res.payload as SessionIndexReindexResult;
      },

      // ----- Operator channel --------------------------------------------------
      listOperatorRequests: async (
        params: {
          status?: OperatorRequest["status"];
          limit?: number;
          unreadNotices?: boolean;
          recipient?: OperatorRequestRecipientFilter;
          tags?: string | { all?: string[]; any?: string[]; exclude?: string[] };
          view?: InboxView;
          preset?: string;
          before?: OperatorRequestCursor;
          includeCounts?: boolean;
        } = {},
      ): Promise<OperatorRequest[]> => {
        const res = await gw.request("operator.listRequests", params);
        if (!res.ok || !res.payload) return [];
        return (res.payload as { requests?: OperatorRequest[] }).requests ?? [];
      },

      queryOperatorInboxView: async (params: {
        view: InboxView;
        preset?: string;
        recipient?: OperatorRequestRecipientFilter;
        limit?: number;
        before?: OperatorRequestCursor;
        includeCounts?: boolean;
      }): Promise<OperatorInboxViewPage> => {
        const res = await gw.request("operator.listRequests", params);
        if (!res.ok) {
          const errPayload = res.payload as { message?: string; error?: string } | undefined;
          return {
            ok: false,
            requests: [],
            hasMore: false,
            nextCursor: null,
            error:
              errPayload?.message ??
              (res.error as { message?: string } | undefined)?.message ??
              errPayload?.error ??
              "Could not reach the gateway.",
          };
        }
        const payload = (res.payload ?? {}) as {
          requests?: OperatorRequest[];
          hasMore?: boolean;
          nextCursor?: OperatorRequestCursor | null;
          counts?: InboxFacetCounts;
        };
        return {
          ok: true,
          requests: payload.requests ?? [],
          hasMore: payload.hasMore === true,
          nextCursor: payload.nextCursor ?? null,
          ...(payload.counts ? { counts: payload.counts } : {}),
        };
      },

      getOperatorRequest: async (requestId: string): Promise<OperatorRequest | null> => {
        const res = await gw.request("operator.getRequest", { requestId });
        if (!res.ok || !res.payload) return null;
        return (res.payload as { request?: OperatorRequest }).request ?? null;
      },

      respondToOperatorRequest: async (params: {
        requestId?: string;
        token?: string;
        answer: string;
        via?: string;
      }) => {
        const res = await gw.request("operator.respondToRequest", { via: "in-app", ...params });
        return res.ok;
      },

      /** "Explain more": the chat that asked is asked to explain. Not an answer. */
      explainOperatorRequest: (requestId: string): Promise<ExplainResult> =>
        explainRequest(requestId, (method, params) => gw.request(method, params)),

      cancelOperatorRequest: async (params: { requestId: string; reason?: string }) => {
        const res = await gw.request("operator.cancelRequest", {
          reason: "dismissed_by_operator",
          ...params,
        });
        return res.ok;
      },

      claimOperatorRequestAction: async (requestId: string): Promise<OperatorActionClaim> => {
        const res = await gw.request("operator.claimAction", { requestId });
        const payload = res.payload as { claim?: OperatorActionClaim; error?: string } | undefined;
        if (!res.ok || !payload?.claim) {
          throw new Error(payload?.error ?? res.error?.message ?? "Could not claim this action.");
        }
        return payload.claim;
      },

      finaliseOperatorRequestAction: async (
        requestId: string,
        claimToken: string,
      ): Promise<void> => {
        const res = await gw.request("operator.finaliseAction", { requestId, claimToken });
        const payload = res.payload as { error?: string } | undefined;
        if (!res.ok) {
          throw new Error(payload?.error ?? res.error?.message ?? "Could not finish this action.");
        }
      },

      /** The bell's "Restore my settings" button: the runtime restores, and answers in plain words. */
      restoreSwappedSettings: async (
        requestId: string,
      ): Promise<{ ok: boolean; message: string }> => {
        const res = await gw.request("config.restoreSwappedSettings", { requestId });
        const payload = res.payload as { ok?: boolean; message?: string } | undefined;
        if (!res.ok || !payload) {
          return { ok: false, message: res.error?.message ?? "Could not restore your settings." };
        }
        return {
          ok: payload.ok === true,
          message: payload.message ?? (payload.ok === true ? "Your settings are back." : "Nothing was restored."),
        };
      },

      /** The operator read or dismissed these notices in the bell (#880). */
      markOperatorNoticesRead: async (requestIds: string[]): Promise<boolean> => {
        if (requestIds.length === 0) return true;
        const res = await gw.request("operator.markNoticesRead", { requestIds });
        return res.ok;
      },

      releaseOperatorRequestAction: async (
        requestId: string,
        claimToken: string,
      ): Promise<void> => {
        const res = await gw.request("operator.releaseAction", { requestId, claimToken });
        const payload = res.payload as { error?: string } | undefined;
        if (!res.ok) {
          throw new Error(payload?.error ?? res.error?.message ?? "Could not release this action.");
        }
      },
    }),
    [gw],
  );
}

/**
 * Optional one-click action carried by a request. An action opens either a
 * fresh chat or Help and auto-sends `prompt`. Mirrors
 * OperatorRequestAction in the plugin.
 */
export type OperatorRequestAction =
  | {
      kind: "open_chat";
      agentId?: string;
      prompt: string;
      label?: string;
      projectId?: string;
      hidden?: boolean;
    }
  | {
      kind: "site_assist";
      prompt: string;
      label?: string;
    }
  | {
      kind: "open_path";
      path: string;
      label?: string;
    }
  | {
      /** Puts back the settings a boot swapped for a backup (config.restoreSwappedSettings). */
      kind: "restore_settings";
      label?: string;
    };

export type OperatorRequestSenderKind = "agent" | "flow" | "harness" | "contact" | "system";

export type OperatorRequestSender = {
  kind: OperatorRequestSenderKind;
  id: string;
  label: string;
  runId?: string;
  stepName?: string;
  sessionKey?: string;
};

export type OperatorRequestRecipientFilter = "mine" | "others" | "all" | (string & {});

export type InboxView = "bell" | "needs-you" | "org-popup" | "alerts-waiting" | "alerts-history";

export type OperatorRequestCursor = {
  createdAt: string;
  id: string;
};

export type InboxFacetCounts = {
  total: number;
  presets: Record<"all" | "questions" | "notices" | "flows" | "agents", number>;
  tags: Record<string, number>;
};

export type OperatorInboxViewPage = {
  ok: boolean;
  requests: OperatorRequest[];
  hasMore: boolean;
  nextCursor: OperatorRequestCursor | null;
  counts?: InboxFacetCounts;
  error?: string;
};

export type OperatorRequest = {
  id: string;
  token: string;
  question: string;
  context?: string;
  source: { kind: string; [k: string]: unknown };
  /** Normalized sender identity (N-13). */
  sender?: OperatorRequestSender;
  /** Target contact id (defaults to the primary operator contact). */
  recipientContactId?: string;
  /** Target contact display name (live from contacts or denormalized snapshot). */
  recipientDisplayName?: string;
  /** Fixed system tags plus free-form tags. */
  tags?: string[];
  urgency: NotificationLevel | "critical" | "fyi";
  /** One-line reason why an Urgent item needs the person now (D7, N-08). */
  reason?: string;
  channels: string[];
  status: "pending" | "answered" | "timed_out" | "cancelled";
  /** Authoritative server inbox classification (`question` | `notice` | `approval` | `action`, N-12). */
  inboxKind?: "question" | "notice" | "approval" | "action";
  /** Fixed system tags (`source:*`, `kind:*`, `recipient:*`, `channel:*`, `project:*`) + free-form tags. */
  tags?: string[];
  projectId?: string;
  action?: OperatorRequestAction;
  /** A question's choices: answering with one resolves it on every channel it went to. */
  options?: string[];
  /** The asker's recommended answer: one option's exact text, or a short line of its own. Shown first. */
  recommendation?: string;
  /** When the operator last pressed "Explain more" (ISO), since the asker last changed the question. */
  explainRequestedAt?: string;
  /** True when "Explain more" can reach someone: a question asked from a chat. */
  explainable?: boolean;
  /** False for a notice, which waits for no answer. Absent on old rows. */
  expectReply?: boolean;
  /** A notice the bell still shows (#880). */
  unread?: boolean;
  /** When the operator read or dismissed a notice. */
  readAt?: string;
  answer?: string;
  answeredAt?: string;
  answeredVia?: string;
  /** Who answered, when the channel knows: for a coding harness (`via: "mcp"`), its contact and name. */
  answeredFrom?: { conversationId?: string; senderId?: string; displayName?: string };
  createdAt: string;
  deadline?: string;
  timedOutAt?: string;
  cancelledAt?: string;
  cancelReason?: string;
};

export type OperatorActionClaim = {
  requestId: string;
  claimToken: string;
  claimedAt: string;
  leaseExpiresAt: string;
};

export function useOperatorRequests(
  options: {
    status?: OperatorRequest["status"] | null;
    limit?: number;
    poll?: boolean;
    pollIntervalMs?: number;
    /** Also fetch the unread notices the bell shows (#880). */
    includeUnreadNotices?: boolean;
    /** Recipient scope filter (`"mine"` default, `"others"`, `"all"`, or a contact id). */
    recipient?: OperatorRequestRecipientFilter;
    /** Unified server inbox view (`bell`, `alerts-waiting`, `alerts-history`, etc., N-12). */
    view?: InboxView;
    /** Named tag filter preset (`all`, `questions`, `notices`, `flows`, `agents`). */
    preset?: string;
    /** Request indexed facet counts alongside the list. */
    includeCounts?: boolean;
  } = {},
) {
  const api = useJobsApi();
  const { status: gwStatus } = useGatewayStatus();
  const [requests, setRequests] = useState<OperatorRequest[]>([]);
  const [notices, setNotices] = useState<OperatorRequest[]>([]);
  const [counts, setCounts] = useState<InboxFacetCounts | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<OperatorRequestCursor | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const connected = gwStatus === "connected";
  const {
    status = "pending",
    limit = 50,
    poll = true,
    pollIntervalMs = POLL_INTERVAL,
    includeUnreadNotices = false,
    recipient,
    view,
    preset,
    includeCounts = false,
  } = options;

  const refresh = useCallback(() => {
    if (!connected) return;
    const seq = ++seqRef.current;
    if (view) {
      api
        .queryOperatorInboxView({
          view,
          ...(preset ? { preset } : {}),
          ...(recipient !== undefined ? { recipient } : {}),
          limit,
          ...(includeCounts ? { includeCounts: true } : {}),
        })
        .then((page) => {
          if (seq !== seqRef.current) return;
          if (!page.ok) {
            setError(page.error ?? "Could not load alerts.");
            setLoading(false);
            return;
          }
          setError(null);
          if (view === "bell") {
            setRequests(page.requests.filter((r) => r.status === "pending"));
            setNotices(page.requests.filter((r) => r.status !== "pending"));
          } else {
            setRequests(page.requests);
          }
          setHasMore(page.hasMore);
          setNextCursor(page.nextCursor);
          if (page.counts) {
            setCounts(page.counts);
          }
          setLoading(false);
        })
        .catch((err) => {
          if (seq !== seqRef.current) return;
          setError(err instanceof Error ? err.message : "Could not load alerts.");
          setLoading(false);
        });
      return;
    }

    api
      .listOperatorRequests({
        ...(status !== null ? { status } : {}),
        limit,
        ...(recipient !== undefined ? { recipient } : {}),
      })
      .then((rs) => {
        if (seq !== seqRef.current) return;
        setRequests(rs);
        setError(null);
        setLoading(false);
      })
      .catch((err) => {
        if (seq !== seqRef.current) return;
        setError(err instanceof Error ? err.message : "Could not load alerts.");
        setLoading(false);
      });
    if (includeUnreadNotices) {
      api
        .listOperatorRequests({
          unreadNotices: true,
          limit,
          ...(recipient !== undefined ? { recipient } : {}),
        })
        .then((ns) => {
          if (seq !== seqRef.current) return;
          setNotices(ns);
        })
        .catch(() => {});
    }
  }, [api, connected, status, limit, includeUnreadNotices, recipient, view, preset, includeCounts]);

  const loadMore = useCallback(async () => {
    if (!connected || !view || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await api.queryOperatorInboxView({
        view,
        ...(preset ? { preset } : {}),
        ...(recipient !== undefined ? { recipient } : {}),
        limit,
        before: nextCursor,
      });
      if (!page.ok) {
        setError(page.error ?? "Could not load more items.");
        return;
      }
      setError(null);
      if (view === "bell") {
        const morePending = page.requests.filter((r) => r.status === "pending");
        const moreNotices = page.requests.filter((r) => r.status !== "pending");
        setRequests((prev) => {
          const seen = new Set(prev.map((r) => r.id));
          return [...prev, ...morePending.filter((r) => !seen.has(r.id))];
        });
        setNotices((prev) => {
          const seen = new Set(prev.map((r) => r.id));
          return [...prev, ...moreNotices.filter((r) => !seen.has(r.id))];
        });
      } else {
        setRequests((prev) => {
          const seen = new Set(prev.map((r) => r.id));
          return [...prev, ...page.requests.filter((r) => !seen.has(r.id))];
        });
      }
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load more items.");
    } finally {
      setLoadingMore(false);
    }
  }, [api, connected, view, preset, recipient, limit, nextCursor, loadingMore]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useVisiblePolling(refresh, connected && poll, pollIntervalMs);

  const respond = useCallback(
    async (requestId: string, answer: string) => {
      const ok = await api.respondToOperatorRequest({ requestId, answer, via: "in-app" });
      if (ok) refresh();
      return ok;
    },
    [api, refresh],
  );

  const explain = useCallback(
    async (requestId: string) => {
      const result = await api.explainOperatorRequest(requestId);
      if (result.ok) refresh();
      return result;
    },
    [api, refresh],
  );

  const cancel = useCallback(
    async (requestId: string, reason = "dismissed_by_operator") => {
      const ok = await api.cancelOperatorRequest({ requestId, reason });
      if (ok) refresh();
      return ok;
    },
    [api, refresh],
  );

  const markNoticesRead = useCallback(
    async (requestIds: string[]) => {
      if (requestIds.length === 0) return true;
      const ok = await api.markOperatorNoticesRead(requestIds);
      if (ok) refresh();
      return ok;
    },
    [api, refresh],
  );

  const claimAction = useCallback(
    (requestId: string) => api.claimOperatorRequestAction(requestId),
    [api],
  );

  const finaliseAction = useCallback(
    async (requestId: string, claimToken: string) => {
      await api.finaliseOperatorRequestAction(requestId, claimToken);
      refresh();
    },
    [api, refresh],
  );

  const releaseAction = useCallback(
    (requestId: string, claimToken: string) =>
      api.releaseOperatorRequestAction(requestId, claimToken),
    [api],
  );

  return {
    requests,
    notices,
    counts,
    hasMore,
    loadingMore,
    loadMore,
    error,
    retry: refresh,
    serverFiltered: Boolean(view),
    loading,
    refresh,
    respond,
    explain,
    cancel,
    markNoticesRead,
    claimAction,
    finaliseAction,
    releaseAction,
  };
}

const POLL_INTERVAL = 10_000;

// The job list refreshes off orchestration events (see useOrchestrationEvents
// below); this slow interval is only a safety net for a missed event or a
// reconnect gap, not the primary refresh. It used to be POLL_INTERVAL (10s),
// which re-fetched the entire job list on a blind timer regardless of whether
// anything had changed — the dominant source of the dashboard's repeated fat
// job.list traffic.
const LIST_SAFETY_POLL_INTERVAL = 60_000;
/** Job, task and run events read the list at most once per this window. */
const JOB_LIST_EVENT_WINDOW_MS = 1_000;

interface JobListSnapshot {
  key: string;
  jobs: JobSummary[];
  total: number;
  counts: JobTabCounts | undefined;
  /** The (search, projectId) scope the counts were computed under. Counts are
   *  view- and page-independent (the server computes them over the full
   *  derived set), so they stay valid across view/offset changes within the
   *  same scope. */
  countsScope: string;
  loading: boolean;
}

export function useJobList(params?: ListJobsParams) {
  const api = useJobsApi();
  const { status } = useGatewayStatus();
  const connected = status === "connected";

  // Server does the filtering, search, pagination, and (in view mode) the
  // per-tab counts. `view` => derived-state path with counts; otherwise the
  // raw-status paged path. Either way only one page crosses the wire, not the
  // whole list.
  const { view, search, status: statusFilter, offset = 0, limit = 20, projectId } = params ?? {};

  const queryKey = JSON.stringify([
    view ?? null,
    search ?? null,
    statusFilter ?? null,
    offset,
    limit,
    projectId ?? null,
  ]);
  const countsScope = JSON.stringify([search ?? null, projectId ?? null]);
  const [snapshot, setSnapshot] = useState<JobListSnapshot>(() => ({
    key: queryKey,
    jobs: [],
    total: 0,
    counts: undefined,
    countsScope,
    loading: true,
  }));
  const requestId = useRef(0);
  // A changed scope/query gets an empty snapshot during render. Waiting for an
  // effect to clear the prior rows would commit one cross-project frame first.
  //
  // Counts survive the reset when only the view or page changed: the server
  // computes them over the FULL derived set (search + project scoped, view
  // ignored), so the carried numbers are exactly what the in-flight response
  // will return. Dropping them to zero re-ran the tab strip's hide-empty-tabs
  // rule on every tab click, which removed and re-added whole tabs -- the
  // "jumping menu". A search or project change genuinely invalidates them.
  const carriedCounts = useCallback(
    (previous: JobListSnapshot) =>
      previous.countsScope === countsScope ? previous.counts : undefined,
    [countsScope],
  );
  const current =
    snapshot.key === queryKey
      ? snapshot
      : {
          key: queryKey,
          jobs: [],
          total: 0,
          counts: carriedCounts(snapshot),
          countsScope,
          loading: true,
        };

  const refresh = useCallback(async () => {
    if (!connected) return;
    const id = ++requestId.current;
    setSnapshot((previous) =>
      previous.key === queryKey
        ? { ...previous, loading: true }
        : {
            key: queryKey,
            jobs: [],
            total: 0,
            counts: carriedCounts(previous),
            countsScope,
            loading: true,
          },
    );
    // listJobsPaged returns a ListJobsResult (no counts) which widens to
    // JobListPage since counts is optional; the view path fills it in.
    const req: Promise<JobListPage> = view
      ? api.listJobsView({ view, search, offset, limit, projectId })
      : api.listJobsPaged({ status: statusFilter, search, offset, limit, projectId });
    try {
      const res = await req;
      if (requestId.current !== id) return;
      setSnapshot({
        key: queryKey,
        jobs: res.jobs ?? [],
        total: res.total ?? 0,
        counts: res.counts,
        countsScope,
        loading: false,
      });
    } catch {
      if (requestId.current !== id) return;
      setSnapshot((previous) =>
        previous.key === queryKey
          ? { ...previous, loading: false }
          : {
              key: queryKey,
              jobs: [],
              total: 0,
              counts: carriedCounts(previous),
              countsScope,
              loading: false,
            },
      );
    }
  }, [
    api,
    connected,
    view,
    search,
    statusFilter,
    offset,
    limit,
    projectId,
    queryKey,
    countsScope,
    carriedCounts,
  ]);

  useEffect(() => {
    void refresh();
    return () => {
      requestId.current += 1;
    };
  }, [refresh]);
  // The safety net runs only while the tab is shown, and once on its return:
  // a hidden dashboard read up to 1,000 jobs a minute for nobody.
  useVisiblePolling(() => void refresh(), true, LIST_SAFETY_POLL_INTERVAL);

  // A run's steps arrive as a burst of job, task and run events; the list is
  // read at most once per window for them (lib/throttledTask.ts), not once
  // per event.
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const eventRead = useMemo(
    () => createThrottledTask(() => void refreshRef.current(), { windowMs: JOB_LIST_EVENT_WINDOW_MS, leading: true }),
    [],
  );
  useEffect(() => () => eventRead.cancel(), [eventRead]);
  useOrchestrationEvents(
    useCallback(
      (event: OrchestrationEvent) => {
        if (
          event.type === "job.updated" ||
          event.type === "job.deleted" ||
          event.type === "tasks.updated" ||
          event.type === "runs.updated"
        ) {
          eventRead.request();
        }
      },
      [eventRead],
    ),
  );

  // `counts` is populated only in view mode (one figure per filter tab), so
  // JobSelector can label and mute tabs without pulling the whole list.
  return {
    jobs: current.jobs,
    total: current.total,
    counts: current.counts,
    loading: current.loading,
    refresh,
  };
}

export function useJobDetail(jobId: string | null) {
  const api = useJobsApi();
  const { status } = useGatewayStatus();
  const [job, setJob] = useState<Job | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [messages, setMessages] = useState<MailboxMessage[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [loading, setLoading] = useState(false);
  const connected = status === "connected";

  const refresh = useCallback(() => {
    if (!jobId || !connected) return;
    setLoading(true);
    api
      .getJob(jobId)
      .then((data) => {
        if (data) {
          setJob(data.job);
          setTasks(data.tasks);
          setMessages(data.messages);
          setRuns(data.runs);
        }
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, [api, jobId, connected]);

  useEffect(() => {
    if (!jobId) {
      setJob(null);
      setTasks([]);
      setMessages([]);
      setRuns([]);
      return;
    }

    refresh();
  }, [jobId, refresh]);

  useVisiblePolling(refresh, Boolean(jobId) && connected, POLL_INTERVAL);

  useOrchestrationEvents(
    useCallback(
      (event: OrchestrationEvent) => {
        if (!jobId) return;
        if (event.jobId !== jobId && event.entityId !== jobId) return;
        if (
          event.type === "job.updated" ||
          event.type === "job.deleted" ||
          event.type === "tasks.updated" ||
          event.type === "runs.updated" ||
          event.type === "mailbox.updated"
        ) {
          refresh();
        }
      },
      [jobId, refresh],
    ),
  );

  return { job, tasks, messages, runs, loading, refresh };
}

export function useJobActivities(jobId: string | null) {
  const api = useJobsApi();
  const { status } = useGatewayStatus();
  const [activities, setActivities] = useState<TaskActivity[]>([]);
  const connected = status === "connected";

  const refresh = useCallback(() => {
    if (!jobId || !connected) return;
    api
      .getActivities(jobId)
      .then(setActivities)
      .catch(() => {});
  }, [api, jobId, connected]);

  useEffect(() => {
    if (!jobId) {
      setActivities([]);
      return;
    }
    refresh();
  }, [jobId, refresh]);

  useVisiblePolling(refresh, Boolean(jobId) && connected, POLL_INTERVAL);

  useOrchestrationEvents(
    useCallback(
      (event: OrchestrationEvent) => {
        if (!jobId) return;
        if (event.jobId !== jobId && event.entityId !== jobId) return;
        if (
          event.type === "activity.updated" ||
          event.type === "tasks.updated" ||
          event.type === "job.deleted"
        ) {
          refresh();
        }
      },
      [jobId, refresh],
    ),
  );

  return { activities, refresh };
}

export type UseOperatorInboxOptions = OperatorInboxQuery & {
  enabled?: boolean;
  poll?: boolean;
  pollIntervalMs?: number;
};

export function useOperatorInbox(options: UseOperatorInboxOptions = {}) {
  const api = useJobsApi();
  const { status } = useGatewayStatus();
  const [messages, setMessages] = useState<MailboxAlert[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadedQueryKey, setLoadedQueryKey] = useState("");
  const connected = status === "connected";
  const {
    limit = 50,
    offset = 0,
    includeRead = false,
    onlyInputNeeded = true,
    toOperatorOnly = true,
    onlyTaskFailureAlerts = false,
    projectId,
    preview = true,
    enabled = true,
    poll = true,
    // Event-driven off mailbox.updated; the interval is just a slow safety net,
    // not a 10s blind re-fetch of the whole inbox (the bell is on every page).
    pollIntervalMs = LIST_SAFETY_POLL_INTERVAL,
  } = options;

  const requestQueryKey = JSON.stringify({
    limit,
    offset,
    includeRead,
    onlyInputNeeded,
    toOperatorOnly,
    onlyTaskFailureAlerts,
    projectId,
    preview,
  });
  const queryKey = `${enabled ? "enabled" : "disabled"}:${requestQueryKey}`;
  const activeQueryKeyRef = useRef(queryKey);
  const requestGenerationRef = useRef(0);
  if (activeQueryKeyRef.current !== queryKey) {
    activeQueryKeyRef.current = queryKey;
    requestGenerationRef.current += 1;
  }

  const refresh = useCallback(() => {
    if (!connected || !enabled) return;
    const requestGeneration = ++requestGenerationRef.current;
    const query = JSON.parse(requestQueryKey) as OperatorInboxQuery;
    api
      .getOperatorInbox(query)
      .then((result) => {
        if (
          requestGenerationRef.current !== requestGeneration
          || activeQueryKeyRef.current !== queryKey
        ) return;
        setMessages(result.messages);
        setTotal(result.total);
        setLoadedQueryKey(queryKey);
        setLoading(false);
      })
      .catch(() => {
        if (
          requestGenerationRef.current !== requestGeneration
          || activeQueryKeyRef.current !== queryKey
        ) return;
        setMessages([]);
        setTotal(0);
        setLoadedQueryKey(queryKey);
        setLoading(false);
      });
  }, [api, connected, enabled, queryKey, requestQueryKey]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useVisiblePolling(refresh, connected && enabled && poll, pollIntervalMs);

  useOrchestrationEvents(
    useCallback(
      (event: OrchestrationEvent) => {
        if (
          event.type === "mailbox.updated" ||
          event.type === "job.updated" ||
          event.type === "job.deleted"
        ) {
          refresh();
        }
      },
      [refresh],
    ),
  );

  const markRead = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return;
      await api.markOperatorRead(ids);
      refresh();
    },
    [api, refresh],
  );

  const markAllRead = useCallback(async () => {
    const ids = messages.filter((msg) => !msg.readBy.includes("operator")).map((msg) => msg.id);
    if (ids.length > 0) {
      await api.markOperatorRead(ids);
      refresh();
    }
  }, [api, messages, refresh]);

  const scopeReady = enabled && loadedQueryKey === queryKey;
  const scopedMessages = scopeReady ? messages : [];
  const scopedTotal = scopeReady ? total : 0;
  const unreadCount = includeRead
    ? scopedMessages.filter(
        (msg) => msg.toAgentId === "operator" && !msg.readBy.includes("operator"),
      ).length
    : scopedTotal;

  return {
    messages: scopedMessages,
    total: scopedTotal,
    loading: loading || !scopeReady,
    refresh,
    markRead,
    markAllRead,
    unreadCount,
    offset,
    limit,
  };
}

// ---------------------------------------------------------------------------
// Usage data (usage.summary -- indexed rollups, no transcript scan)
// ---------------------------------------------------------------------------

export type UsageTotals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  totalCost: number;
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  missingCostEntries: number;
};

export type UsageDayBucket = {
  date: string; // YYYY-MM-DD
  tokens: number;
  cost: number;
  messages: number;
  toolCalls: number;
};

export type UsageModelRow = {
  provider?: string;
  model?: string;
  count: number;
  totals: UsageTotals;
};

export type UsageAgentRow = {
  agentId: string;
  totals: UsageTotals;
};

export type UsageData = {
  startDate: string;
  endDate: string;
  totals: UsageTotals;
  daily: UsageDayBucket[];
  byModel: UsageModelRow[];
  byAgent: UsageAgentRow[];
  messages: {
    total: number;
    user: number;
    assistant: number;
    toolCalls: number;
    errors: number;
  };
  /** Epoch ms when this instance's metering changed (system calls became visible), or null. */
  meteringChangedAt: number | null;
};

function toDateString(isoOrMs: string | undefined): string | undefined {
  if (!isoOrMs) return undefined;
  // Accept ISO timestamps; return just the YYYY-MM-DD portion
  return isoOrMs.slice(0, 10);
}

function formatUtcOffset(): string {
  const offsetFromUtcMinutes = -new Date().getTimezoneOffset();
  const sign = offsetFromUtcMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetFromUtcMinutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return m === 0 ? `UTC${sign}${h}` : `UTC${sign}${h}:${String(m).padStart(2, "0")}`;
}

export function useUsageData(
  startDate?: string,
  endDate?: string,
  /** Skip the fetch entirely when the caller is not showing this data. */
  enabled = true,
): {
  data: UsageData | null;
  loading: boolean;
  error: string | null;
  refetch: () => void;
} {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [data, setData] = useState<UsageData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const fetchRef = useRef(0);

  const doFetch = useCallback(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    if (status !== "connected") {
      setData(null);
      setLoading(false);
      return;
    }

    const id = ++fetchRef.current;
    setLoading(true);
    setError(null);

    // usage.summary reads indexed daily rollups; the transcript-scanning
    // sessions.usage read this replaced took seconds on a large tenant.
    const params: Record<string, unknown> = {
      mode: "specific",
      utcOffset: formatUtcOffset(),
    };
    if (startDate) params.startDate = startDate;
    if (endDate) params.endDate = endDate;

    gw.request("usage.summary", params).then(
      (res) => {
        if (id !== fetchRef.current) return;
        if (!res.ok || !res.payload) {
          setError(res.error?.message ?? "usage.summary failed");
          setLoading(false);
          return;
        }
        setData(mapSummaryPayload(res.payload));
        setLoading(false);
      },
      (err) => {
        if (id !== fetchRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      },
    );
  }, [gw, status, startDate, endDate, enabled]);

  useEffect(() => {
    doFetch();
  }, [doFetch]);

  return { data, loading, error, refetch: doFetch };
}

// ---------------------------------------------------------------------------
// API key usage (usage.apiKeys -- durable per-key spend through the LLM endpoints)
// ---------------------------------------------------------------------------

/**
 * Per-key spend through the raw LLM endpoints. Pass a date range, or `days` for
 * a trailing window. Older runtimes have no `usage.apiKeys` method: that
 * resolves to an empty result rather than an error, so the surfaces that show
 * this alongside other data degrade to "nothing spent" instead of breaking.
 */
export function useApiKeyUsage(params: { startDate?: string; endDate?: string; days?: number }): {
  data: ApiKeyUsageResult | null;
  loading: boolean;
  error: string | null;
  refetch: () => void;
} {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [data, setData] = useState<ApiKeyUsageResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const fetchRef = useRef(0);
  const { startDate, endDate, days } = params;

  const doFetch = useCallback(() => {
    if (status !== "connected") {
      setData(null);
      setLoading(false);
      return;
    }
    const id = ++fetchRef.current;
    setLoading(true);
    setError(null);

    const request: Record<string, unknown> = {};
    if (startDate) request.startDate = startDate;
    if (endDate) request.endDate = endDate;
    if (days !== undefined) request.days = days;
    if (startDate || endDate) {
      request.mode = "specific";
      request.utcOffset = formatUtcOffset();
    }

    gw.request("usage.apiKeys", request).then(
      (res) => {
        if (id !== fetchRef.current) return;
        if (!res.ok || !res.payload) {
          const message = res.error?.message ?? "";
          if (/unknown method|method not found|unsupported/i.test(message)) {
            setData({ startMs: 0, endMs: 0, keys: [] });
          } else {
            setError(message || "usage.apiKeys failed");
          }
          setLoading(false);
          return;
        }
        setData(normaliseApiKeyUsage(res.payload));
        setLoading(false);
      },
      (err) => {
        if (id !== fetchRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      },
    );
  }, [gw, status, startDate, endDate, days]);

  useEffect(() => {
    doFetch();
  }, [doFetch]);

  return { data, loading, error, refetch: doFetch };
}

// ---------------------------------------------------------------------------
// Usage call log (usage.log -- one row per call, server-paged)
// ---------------------------------------------------------------------------

export type UsageLogFilters = {
  subjectId?: string;
  model?: string;
  outcome?: string;
  source?: string;
};

/**
 * Pages the per-call log, appending batches rather than replacing them.
 *
 * The table this feeds is unbounded, so paging stays server-side (`limit` /
 * `skip`) and a page is only ever requested when the operator asks for more.
 * Changing a filter starts a fresh sequence; stale responses are dropped by
 * fetch id so a slow first page cannot land on top of a newer filter.
 */
export function useUsageLog(
  filters: UsageLogFilters,
  pageSize = 50,
): {
  events: UsageLogEvent[];
  total: number;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  loadMore: () => void;
  refetch: () => void;
} {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [events, setEvents] = useState<UsageLogEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fetchRef = useRef(0);
  const { subjectId, model, outcome, source } = filters;

  const fetchPage = useCallback(
    (skip: number) => {
      if (status !== "connected") {
        setEvents([]);
        setLoading(false);
        return;
      }
      const id = ++fetchRef.current;
      if (skip === 0) {
        setLoading(true);
      } else {
        setLoadingMore(true);
      }
      setError(null);

      const request: Record<string, unknown> = { limit: pageSize, skip };
      if (subjectId) request.subjectId = subjectId;
      if (model) request.model = model;
      if (outcome) request.outcome = outcome;
      if (source) request.source = source;

      gw.request("usage.log", request).then(
        (res: { ok: boolean; payload?: unknown; error?: { message?: string } }) => {
          if (id !== fetchRef.current) return;
          if (!res.ok || !res.payload) {
            const message = res.error?.message ?? "";
            // An older runtime simply has no call log; that is an empty view,
            // not an error the operator can act on.
            if (/unknown method|method not found|unsupported/i.test(message)) {
              setEvents([]);
              setTotal(0);
            } else {
              setError(message || "usage.log failed");
            }
            setLoading(false);
            setLoadingMore(false);
            return;
          }
          const page: UsageLogResult = normaliseUsageLog(res.payload);
          setEvents((prev) => (skip === 0 ? page.events : [...prev, ...page.events]));
          setTotal(page.total);
          setLoading(false);
          setLoadingMore(false);
        },
        (err: unknown) => {
          if (id !== fetchRef.current) return;
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
          setLoadingMore(false);
        },
      );
    },
    [gw, status, subjectId, model, outcome, source, pageSize],
  );

  useEffect(() => {
    fetchPage(0);
  }, [fetchPage]);

  return {
    events,
    total,
    loading,
    loadingMore,
    error,
    hasMore: events.length < total,
    loadMore: () => {
      if (!loadingMore && events.length < total) fetchPage(events.length);
    },
    refetch: () => fetchPage(0),
  };
}

// ---------------------------------------------------------------------------
// Session usage (session_index.usage -- local token counts, instant)
// ---------------------------------------------------------------------------

export type SessionUsageWindow = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  sessionCount: number;
};

export type SessionUsageResult = {
  windowHours: number;
  since: string;
  total: { inputTokens: number; outputTokens: number; totalTokens: number };
  byModel: SessionUsageWindow[];
};

export function useSessionUsage(windowHours = 5): {
  data: SessionUsageResult | null;
  loading: boolean;
} {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [data, setData] = useState<SessionUsageResult | null>(null);
  const [loading, setLoading] = useState(true);
  const fetchRef = useRef(0);

  const doFetch = useCallback(() => {
    if (status !== "connected") {
      setData(null);
      setLoading(false);
      return;
    }

    const id = ++fetchRef.current;
    setLoading(true);

    // session_index.usage is a cheap SQLite read (not a transcript scan), so it
    // is safe to fetch fresh each time -- no module cache here.
    gw.request("session_index.usage", { windowHours }).then(
      (res) => {
        if (id !== fetchRef.current) return;
        if (res.ok && res.payload) {
          setData(res.payload as SessionUsageResult);
        }
        setLoading(false);
      },
      () => {
        if (id !== fetchRef.current) return;
        setLoading(false);
      },
    );
  }, [gw, status, windowHours]);

  useEffect(() => {
    doFetch();
  }, [doFetch]);

  useVisiblePolling(doFetch, status === "connected");

  return { data, loading };
}

// ---------------------------------------------------------------------------
// Provider usage (usage.status -- rate limit windows)
// ---------------------------------------------------------------------------

export function useProviderUsage(): {
  data: ProviderUsageSummary | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  refetch: () => void;
} {
  const gw = useGateway();
  const store = useMemo(() => getProviderUsageStore(gw), [gw]);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const refetch = useCallback(() => {
    void store.refresh(true);
  }, [store]);

  return { ...snapshot, refetch };
}

// ---------------------------------------------------------------------------
// Provider cooldowns (per-account, from the cooldowns.list RPC)
// ---------------------------------------------------------------------------

/** Active per-account cooldowns keyed by profileId (e.g. "anthropic:work"). */
export type ActiveProviderCooldowns = Record<string, ProviderAccountCooldown>;

const COOLDOWN_PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Claude",
  "openai-codex": "ChatGPT",
  openai: "ChatGPT",
};

function cooldownProviderLabel(provider: string): string {
  return COOLDOWN_PROVIDER_LABELS[provider] ?? provider;
}

/** Lift one account's cooldown (always by profileId -- never provider, which
 *  would clear every account of the provider). Re-exported for the header chip's
 *  "Clear cooldown" button. */
export { clearAccountCooldown };

const COOLDOWN_POLL_INTERVAL_MS = 30_000;

/**
 * Active per-account cooldowns for the header meter. Polls the cheap, local
 * `cooldowns.list` RPC (an auth-store read, never a provider-API call) on a
 * short visibility-gated cadence and keys the result by profileId, so a cooled
 * account greys ONLY its own chip. A toast fires when a NEW account cools,
 * detected by diffing successive snapshots. The `cooldowns.changed` push
 * triggers an immediate refresh; polling remains a safety net for dropped
 * advisory events. The first load is adopted silently so existing cooldowns
 * don't toast.
 */
export function useProviderCooldownState(): {
  data: ActiveProviderCooldowns;
  refetch: () => void;
} {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [map, setMap] = useState<ActiveProviderCooldowns>({});
  const fetchRef = useRef(0);
  // profileIds already announced; `null` until the first successful load so the
  // initial set of cooldowns is adopted without toasting.
  const knownRef = useRef<Set<string> | null>(null);

  const doFetch = useCallback(() => {
    if (status !== "connected") {
      setMap({});
      return;
    }
    const id = ++fetchRef.current;
    loadProviderCooldowns(gw).then(
      (list) => {
        if (id !== fetchRef.current) return;
        const next = indexAccountCooldowns(list);
        if (knownRef.current) {
          for (const c of Object.values(next)) {
            if (!knownRef.current.has(c.profileId)) {
              toast.warning(`${cooldownProviderLabel(c.provider)} (${c.label}) paused`, {
                description: `${describeCooldownReason(c.reason)}. Back around ${new Date(
                  c.until,
                ).toLocaleTimeString()}.`,
              });
            }
          }
        }
        knownRef.current = new Set(Object.keys(next));
        setMap(next);
      },
      () => {},
    );
  }, [gw, status]);

  useEffect(() => {
    doFetch();
  }, [doFetch]);

  useVisiblePolling(doFetch, status === "connected", COOLDOWN_POLL_INTERVAL_MS);

  // Cooldown set/clear operations are already persisted before this advisory
  // event is broadcast, so the cheap list read can reconcile immediately.
  useEffect(() => gw.on("cooldowns.changed", () => doFetch()), [doFetch, gw]);

  // A credential change can clear/alter cooldowns -- refresh on the same signal
  // the usage chips use.
  useEffect(
    () =>
      subscribeProviderUsageRefresh(() => {
        // Refetch, but do NOT clear first. Emptying the map publishes "this
        // account has no cooldown" to every consumer for one frame -- an answer
        // nobody measured, and one that is never true of a cooling account.
        //
        // The operator saw it on host.example.com: refreshing a cooling Claude account
        // flashed a red "usage limit reached" label for a frame. That label is
        // suppressed while a cooldown row covers the same rate limit, and the
        // suppression was not missing -- it was being fed a momentary lie.
        //
        // Clearing bought nothing: the map is replaced wholesale on success
        // below. `knownRef` stays reset, because that is change detection
        // rather than display state.
        knownRef.current = null;
        doFetch();
      }),
    [doFetch],
  );

  return { data: map, refetch: doFetch };
}

/** Backwards-compatible data-only view for existing settings consumers. */
export function useProviderCooldowns(): ActiveProviderCooldowns {
  return useProviderCooldownState().data;
}

// ---------------------------------------------------------------------------
// Provider health (canonical router-owned per-account failure state)
// ---------------------------------------------------------------------------

const PROVIDER_HEALTH_POLL_INTERVAL_MS = 30_000;

export function useProviderHealth(): {
  data: ProviderHealthSummary | null;
  loading: boolean;
  refetch: () => void;
} {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const cached = getCachedProviderHealth();
  const [data, setData] = useState<ProviderHealthSummary | null>(cached);
  const [loading, setLoading] = useState(!cached);
  const fetchRef = useRef(0);

  const doFetch = useCallback(
    (force?: boolean) => {
      if (status !== "connected") {
        setData(null);
        setLoading(false);
        return;
      }
      const id = ++fetchRef.current;
      setLoading(true);
      loadProviderHealth(gw, { force }).then(
        (payload) => {
          if (id !== fetchRef.current) return;
          if (payload) setData(payload);
          setLoading(false);
        },
        () => {
          if (id !== fetchRef.current) return;
          setLoading(false);
        },
      );
    },
    [gw, status],
  );

  useEffect(() => doFetch(), [doFetch]);
  useVisiblePolling(doFetch, status === "connected", PROVIDER_HEALTH_POLL_INTERVAL_MS);
  // Revalidate WITHOUT blanking. This signal fires on any credential change --
  // including a single account's Test -- and it is global, so blanking here
  // emptied every provider's issues on every surface at once: the account rows,
  // the dashboard's dead-provider alert and the header alerts all lost their
  // state and got it back a request later. On the providers page that read as a
  // card blinking and the list jumping, because an issue line vanishing makes
  // its card shorter and everything below it moves up.
  //
  // The truth being reported had not changed at all -- an exhausted balance is
  // still exhausted while we re-ask. Keep showing it: the fetch below replaces
  // the data on success, and `if (payload)` already keeps the previous value
  // when a refresh fails or is superseded.
  useEffect(
    () =>
      subscribeProviderUsageRefresh(() => {
        doFetch(true);
      }),
    [doFetch],
  );
  const refetch = useCallback(() => doFetch(true), [doFetch]);

  return { data, loading, refetch };
}

// ---------------------------------------------------------------------------
// Provider accounts (onboard.status -- who is signed in, per provider)
// ---------------------------------------------------------------------------

/** Map of provider id (e.g. "anthropic", "openai-codex") -> signed-in account.
 *  Backs the "signed in as ..." line in the header usage dropdowns. */
export function useProviderAccounts(): {
  data: ProviderAccountsMap | null;
  loading: boolean;
  refetch: () => void;
} {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const cached = getCachedProviderAccounts();
  const [data, setData] = useState<ProviderAccountsMap | null>(cached);
  const [loading, setLoading] = useState(!cached);
  const fetchRef = useRef(0);
  const prevStatusRef = useRef(status);

  const doFetch = useCallback(
    (force?: boolean) => {
      // Force on connect so boot/reconnect re-reads who is signed in rather
      // than serving the (up to 60s) account cache.
      const justConnected = prevStatusRef.current !== "connected" && status === "connected";
      prevStatusRef.current = status;

      if (status !== "connected") {
        setData(null);
        setLoading(false);
        return;
      }
      const id = ++fetchRef.current;
      setLoading(true);
      loadProviderAccounts(gw, { force: force || justConnected }).then(
        (payload) => {
          if (id !== fetchRef.current) return;
          setData(payload);
          setLoading(false);
        },
        () => {
          if (id !== fetchRef.current) return;
          setLoading(false);
        },
      );
    },
    [gw, status],
  );

  useEffect(() => {
    doFetch();
  }, [doFetch]);

  useVisiblePolling(doFetch, status === "connected");

  useEffect(() => subscribeProviderAccountsRefresh(() => doFetch(true)), [doFetch]);

  return { data, loading, refetch: () => doFetch(true) };
}

function mapSummaryPayload(payload: unknown): UsageData {
  const p = (payload ?? {}) as Partial<UsageData> & { startDate?: string; endDate?: string };
  return {
    startDate: p.startDate ?? "",
    endDate: p.endDate ?? "",
    totals: p.totals ?? zeroCostTotals(),
    daily: (p.daily ?? []).map((d) => ({
      date: d.date,
      tokens: d.tokens ?? 0,
      cost: d.cost ?? 0,
      messages: d.messages ?? 0,
      toolCalls: d.toolCalls ?? 0,
    })),
    byModel: p.byModel ?? [],
    byAgent: p.byAgent ?? [],
    messages: p.messages ?? { total: 0, user: 0, assistant: 0, toolCalls: 0, errors: 0 },
    meteringChangedAt:
      typeof p.meteringChangedAt === "number" && Number.isFinite(p.meteringChangedAt)
        ? p.meteringChangedAt
        : null,
  };
}

function zeroCostTotals(): UsageTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    totalCost: 0,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    missingCostEntries: 0,
  };
}

// ---------------------------------------------------------------------------
// Header stats -- lightweight aggregate for the layout header
// ---------------------------------------------------------------------------

export type HeaderStats = {
  runsActive: number;
  scheduledTasksEnabled: number;
  sessions: number;
  tokensToday: number;
};

export function useHeaderStats(agentIds: string[]): {
  stats: HeaderStats;
  loading: boolean;
} {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [stats, setStats] = useState<HeaderStats>({
    runsActive: 0,
    scheduledTasksEnabled: 0,
    sessions: 0,
    tokensToday: 0,
  });
  const [loading, setLoading] = useState(true);
  const connected = status === "connected";

  // Fetch jobs (cheap) -- only source of runsActive for the header.
  const fetchJobs = useCallback(async () => {
    if (!connected) return;
    try {
      // job.stats returns just the aggregate active-run count -- the only thing
      // the header badge needs -- instead of the whole job list (~118 KB) that
      // we then reduced to one integer.
      const statsRes = await gw.request("job.stats", {});
      const runsActive =
        statsRes.ok &&
        typeof (statsRes.payload as { runsActive?: number } | undefined)?.runsActive === "number"
          ? (statsRes.payload as { runsActive: number }).runsActive
          : 0;
      setStats((prev) => ({ ...prev, runsActive }));
      setLoading(false);
    } catch {
      setLoading(false);
    }
  }, [gw, connected]);

  // Count enabled scheduled tasks without pulling their full definitions. The
  // paged cron response carries the exact total even when only one row is read.
  const fetchScheduledTasks = useCallback(async () => {
    if (!connected) return;
    try {
      const res = await gw.request("cron.list", {
        enabled: "enabled",
        limit: 1,
        offset: 0,
      });
      if (!res.ok) return;
      const payload = res.payload as { total?: number } | unknown[] | undefined;
      const scheduledTasksEnabled = Array.isArray(payload)
        ? payload.length
        : typeof payload?.total === "number"
          ? payload.total
          : 0;
      setStats((prev) => ({ ...prev, scheduledTasksEnabled }));
    } catch {
      // Non-critical header summary. Keep the previous count on a transient error.
    }
  }, [gw, connected]);

  // Fetch once on connect -- no polling interval.
  // sessions.usage and sessions.list are extremely expensive runtime calls
  // that read every session transcript from disk. Polling them caused OOM
  // crashes on the NAS runtime. Token counts are available on the Usage page.
  useEffect(() => {
    void Promise.all([fetchJobs(), fetchScheduledTasks()]);
  }, [fetchJobs, fetchScheduledTasks]);

  // Cron has no orchestration event, so a light visibility-aware poll keeps the
  // enabled count current. job.stats remains event-driven below.
  useVisiblePolling(fetchScheduledTasks, connected, 30_000);

  // Orchestration events trigger a jobs refresh so runsActive stays current.
  const debouncedFetch = useRef<ReturnType<typeof setTimeout> | null>(null);
  useOrchestrationEvents(
    useCallback(
      (event) => {
        if (
          event.type === "job.updated" ||
          event.type === "runs.updated" ||
          event.type === "tasks.updated"
        ) {
          if (debouncedFetch.current) clearTimeout(debouncedFetch.current);
          debouncedFetch.current = setTimeout(fetchJobs, 2_000);
        }
      },
      [fetchJobs],
    ),
  );

  return { stats, loading };
}

const HEALTH_CHECK_INTERVAL = 15_000;

export function useJobHealthCheck() {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const connected = status === "connected";

  // The runtime does the work: `job.healthCheck` resumes a stalled coordinator
  // and sends a worker its restart nudge itself (runtime
  // jobs/orchestrator/task-resume-nudge.ts). This poll only makes both happen
  // sooner while a tab is open. The browser used to send the worker nudges; a
  // message the browser sends is recorded as a person writing in that chat.
  const poll = useCallback(() => {
    if (!connected) return;
    void gw.request("job.healthCheck").catch(() => {
      // Silently ignore when runtime is unavailable.
    });
  }, [gw, connected]);

  useEffect(() => {
    if (!connected) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    poll();
  }, [connected, poll]);

  useVisiblePolling(poll, connected, HEALTH_CHECK_INTERVAL);
}

// ---------------------------------------------------------------------------
// useSearch -- debounced Meili full-text search
// ---------------------------------------------------------------------------

/** What the last answered search holds: its hits, the query they answer and the request shape they answer it for. */
type SearchAnswer = { results: SearchQueryResult; query: string; scopeKey: string };

export function useSearch(params: {
  query: string;
  type?: string;
  filter?: string;
  sort?: string[];
  limit?: number;
  debounceMs?: number;
  projectId?: string;
}) {
  const api = useJobsApi();
  const { query, type, filter, sort, limit = 25, debounceMs = 200, projectId } = params;
  const [answer, setAnswer] = useState<SearchAnswer | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Stabilise sort array -- compare by value, not reference
  const sortKey = sort ? sort.join(",") : "";
  const projectScopeKey = projectId === undefined ? "all-projects" : `project:${projectId}`;
  // Everything that reshapes the request except the query text itself: a
  // scope tab (type), a chat filter, a sort order, or the project. A scope
  // tab click is a synchronous render-time boundary exactly like a project
  // switch, so it gets the same guard -- otherwise the previous scope's hits
  // get re-filtered under the new scope's rendering for one render (and
  // throughout the debounce) before the real request lands. Query text is
  // deliberately excluded so typing keeps showing the last results while the
  // debounce/round-trip runs, instead of flashing empty on every keystroke.
  const requestScopeKey = `${projectScopeKey}|${type ?? ""}|${filter ?? ""}|${sortKey}|${limit}`;
  const [errorScopeKey, setErrorScopeKey] = useState(requestScopeKey);
  const seqRef = useRef(0);

  useEffect(() => {
    const trimmed = query.trim();
    // Every run, an empty box included, retires the request still in flight: its answer is for a query that is gone.
    const seq = ++seqRef.current;
    if (!trimmed) {
      setAnswer(null);
      setLoading(false);
      setError(null);
      setErrorScopeKey(requestScopeKey);
      return;
    }

    const sortArr = sortKey ? sortKey.split(",") : undefined;

    setLoading(true);
    setError(null);
    setErrorScopeKey(requestScopeKey);
    const timer = setTimeout(() => {
      api
        .searchQuery({ q: trimmed, type, filter, sort: sortArr, limit, projectId })
        .then((r) => {
          if (seqRef.current === seq) {
            setAnswer({ results: r, query: trimmed, scopeKey: requestScopeKey });
            setLoading(false);
          }
        })
        .catch((err) => {
          if (seqRef.current === seq) {
            setLoading(false);
            // The hits held over from the last query do not answer this one: an error stands alone, not over them.
            setAnswer(null);
            const msg = err instanceof Error ? err.message : String(err);
            setError(
              msg.includes("timed out") ? "Search service is not responding" : "Search failed",
            );
            setErrorScopeKey(requestScopeKey);
          }
        });
    }, debounceMs);

    return () => clearTimeout(timer);
  }, [api, query, type, filter, sortKey, limit, debounceMs, projectId, requestScopeKey]);

  // Scope changes are synchronous render-time boundaries. Effects run after
  // paint, so clearing in the effect would expose the prior scope's hits for
  // one render (and throughout the debounce) under the newly-selected scope.
  const resultsAreCurrent = answer !== null && answer.scopeKey === requestScopeKey;
  const errorIsCurrent = errorScopeKey === requestScopeKey;
  const currentError = errorIsCurrent ? error : null;
  const waitingForCurrentScope = query.trim().length > 0
    && !resultsAreCurrent
    && currentError === null;

  return {
    results: resultsAreCurrent ? answer.results : null,
    // The query `results` answer: the one typed before it while a new one is in flight, which is the
    // page's cue that what it holds is not yet this query's.
    answeredQuery: resultsAreCurrent ? answer.query : null,
    loading: loading || waitingForCurrentScope,
    error: currentError,
  };
}
