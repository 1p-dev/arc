import type { MessageOrigin } from "../sessions/message-origin.js";
import type { ScheduledJobMakers } from "../sessions/turn-scheduled-jobs.js";

export type WorkspaceRef = {
  provider: string;
  uri: string;
  mountPath?: string;
  label?: string;
  workspaceId?: string;
  /** Relative path within the workspace for this job (e.g. "jobs/2026/Mar/slug"). */
  path?: string;
};

/**
 * Is this thing a WorkspaceRef a writer may store? `provider` and `uri` are
 * required by the type and by every schema that takes one, but a tool's
 * parameters are not validated against that schema at the boundary, so an
 * entry like `{ workspaceId }` used to be written into the job verbatim. The
 * job then looked created and every later reader -- the plan file, the
 * before_prompt_build hook, the Flowdown build gate -- failed on it minutes
 * afterwards, with nothing pointing back at the call that caused it.
 *
 * An empty `uri` is legal ONLY for the local provider, where it is the
 * platform's way of saying "use the Project's default Workspace".
 *
 * Returns one problem per offending entry (index + sentence), empty when the
 * list is fine, so a caller can refuse by name before writing anything.
 */
export function findWorkspaceRefInputProblems(refs: readonly unknown[]): Array<{ index: number; message: string }> {
  const problems: Array<{ index: number; message: string }> = [];
  for (const [index, raw] of refs.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      problems.push({ index, message: "must be an object with `provider` and `uri`" });
      continue;
    }
    const ref = raw as Record<string, unknown>;
    const provider = typeof ref.provider === "string" ? ref.provider.trim() : "";
    const uri = typeof ref.uri === "string" ? ref.uri.trim() : "";
    if (!provider) {
      problems.push({
        index,
        message: ref.workspaceId
          ? "has a `workspaceId` but no `provider`/`uri`; a Workspace id alone is not a Workspace reference. Pass `{ provider: \"local\", uri: <the Workspace's local path> }`, or omit `workspaces` to use the Project's default Workspace"
          : 'is missing `provider` (e.g. "local")',
      });
      continue;
    }
    if (!uri && provider !== "local") {
      problems.push({ index, message: `is missing \`uri\` for provider "${provider}"` });
    }
  }
  return problems;
}

export const OAUTH_PROVIDERS = ["gdrive", "dropbox", "onedrive", "box"] as const;

export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];

export function isOAuthProvider(value: unknown): value is OAuthProvider {
  return typeof value === "string" && (OAUTH_PROVIDERS as readonly string[]).includes(value);
}

/** Credential-form storage providers: connected via a credentials form, no OAuth. */
export const FORM_PROVIDERS = ["webdav", "s3", "sftp"] as const;

export type FormProvider = (typeof FORM_PROVIDERS)[number];

export function isFormProvider(value: unknown): value is FormProvider {
  return typeof value === "string" && (FORM_PROVIDERS as readonly string[]).includes(value);
}

export type StorageProvider = OAuthProvider | FormProvider;

export type WorkspaceRemote = {
  id: string;
  jobId?: string;
  remoteName: string;
  provider: StorageProvider;
  label?: string;
  /** Opaque Vault item ID of the connected account behind a cloud drive remote. */
  connectionRefId?: string;
  /** Project whose Vault grant is rechecked whenever this remote is used. */
  connectionProjectId?: string;
  /** Non-secret rclone backend options (a OneDrive drive ID, a Dropbox team namespace), allow-listed per provider. */
  connectionOptions?: Record<string, string>;
  createdAt: string;
};

export type Workspace = {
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
  /** Fold project ID if semantic indexing is attached to this workspace. */
  foldProjectId?: string;
  /**
   * Subdirectory within `localPath` that Fold indexes (relative path, no leading slash).
   * When set, Fold's `root_path` is `<localPath>/<foldSubdir>` instead of `<localPath>` and
   * the workspace watcher only notifies Fold for changes inside that subdirectory.
   * `null`/undefined means legacy behaviour: index the whole workspace.
   * Default for new `kind === 'agent'` workspaces is `"fold"`.
   */
  foldSubdir?: string;
  /** Whether the workspace is pinned to the top of the list. */
  isPinned: boolean;
  /** ISO timestamp of last user interaction (navigation, file access, etc.). */
  lastUsedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type WorkspaceMountPoint = {
  id: string;
  workspaceId: string;
  remoteId: string;
  remotePath: string;
  localSubPath: string;
  direction: SyncDirection;
  label?: string;
  createdAt: string;
  /** Most recent sync operation for this mount, if any (populated on list reads). */
  lastSync?: {
    status: SyncOperationStatus;
    startedAt: string;
    completedAt?: string;
    /** Raw (ANSI-stripped) error detail -- debug material, not headline display. */
    error?: string;
    /** Client-facing sentence derived from the raw error. */
    friendlyError?: string;
    /** Failure classification ("collision" = benign duplicate-run skip, not a real failure). */
    errorKind?: string;
    bytesTransferred?: number;
    /** The pass was a re-baseline, so it deleted nothing whatever it reports (#492). */
    resync?: boolean;
  };
  /**
   * Set when this two-way mount has never established a baseline, so every
   * pass re-baselines and deletions cannot propagate in either direction.
   * The mirror keeps growing and each pass still reports success (#492).
   */
  mirrorWarning?: MountMirrorWarning;
  /**
   * "walk" when a recursive listing of this cloud folder was stopped at the
   * sync memory ceiling, so its passes list folder by folder instead. Absent
   * means the ordinary recursive listing. Per mount: a mark never applies to
   * another folder on the same account.
   */
  listing?: string;
  /**
   * Set while a pass has been postponed for lack of memory in the container.
   * Not a failure and not a pass: the numbers say what the sync needs and what
   * the instance has, and the next pass tries again.
   */
  waitingForMemory?: {
    at: string;
    requiredBytes: number;
    availableBytes: number | null;
    message: string;
  };
};

/** A two-way mount whose recent passes were all re-baselines: additive, silently. */
export type MountMirrorWarning = {
  kind: "never_baselined";
  /** Consecutive settled passes that re-baselined, newest first. */
  resyncPasses: number;
  /** Plain sentence for an operator or the customer's agent to repeat. */
  message: string;
};

export type SyncDirection = "push" | "pull" | "bisync";

export type SyncOperationStatus = "running" | "done" | "failed" | "unknown";

export type SyncOperation = {
  id: string;
  jobId: string;
  remoteId: string;
  direction: SyncDirection;
  status: SyncOperationStatus;
  startedAt: string;
  completedAt?: string;
  error?: string;
  bytesTransferred?: number;
  rcloneJobId?: number;
  /**
   * This pass ran as a re-baseline (`bisync --resync`), which copies files
   * missing from either side to the other and deletes NOTHING. A run that
   * succeeded with this set has not propagated any deletion (#492).
   */
  resync?: boolean;
};

export type TeamMember = {
  agentId: string;
  role: string;
  capabilities?: string[];
  /**
   * Set on the members `job_create` was given: the agents the job was created
   * to use. A task assigned to anyone else needs a recorded reason
   * (`jobs/model/task-assignment.ts`, #641). Members a claim registers later
   * never carry it, so a job's first assignment cannot make itself the rule.
   */
  named?: boolean;
};

/**
 * Linux-native sandbox configuration for job execution.
 *
 * When enabled, task workers are restricted to a dedicated workspace
 * directory and optionally run under a separate OS user. This uses
 * Linux permissions, chroot, or systemd-run -- no Docker required.
 */
export type SandboxConfig = {
  /** Master switch: enable sandboxed execution for this job's agents. */
  enabled: boolean;
  /**
   * Execution strategy for sandboxed commands.
   *
   * - "sudo":        Run commands via `sudo -u <runAsUser>`.
   * - "systemd-run": Run commands via `systemd-run --user` with DynamicUser
   *                  and ProtectHome/ProtectSystem hardening.
   * - "chroot":      Run commands inside a chroot jail at `chrootPath`.
   * - "runtime":     Delegate to the runtime's built-in sandbox mechanism
   *                  (agents.list[].sandbox config). Requires no extra
   *                  OS-level setup; relies on runtime Docker sandbox or
   *                  tool policy.
   *
   * Default: "runtime"
   */
  strategy?: "sudo" | "systemd-run" | "chroot" | "gateway";
  /** OS user to execute commands as (for "sudo" and "chroot" strategies). */
  runAsUser?: string;
  /** Chroot jail path (for "chroot" strategy). */
  chrootPath?: string;
  /** Restrict the agent's filesystem access to these workspace paths only. */
  allowedPaths?: string[];
  /** Deny list of commands the agent must not run (glob patterns). */
  deniedCommands?: string[];
  /** Whether to deny network access (where supported by strategy). */
  denyNetwork?: boolean;
  /**
   * Runtime sandbox overrides to inject into agent config.
   * Only used with strategy "runtime". Passed to the runtime's
   * `agents.list[].sandbox` when spawning the agent session.
   */
  gatewayOverrides?: Record<string, unknown>;
};

export type FlowdownOperatorPreflightPermit = {
  version: 1;
  sourceHash: string;
  reviewHash: string;
  token: string;
};

export type FlowdownPrebuildReadinessRecord = {
  version: 1;
  reportId: string;
  sourceHash: string;
  ingressContractDigest: string;
  readyForBuild: boolean;
  generatedAt: string;
};

export type FlowdownJobDispatchPermit = {
  version: 1;
  sourceHash: string;
  reviewHash: string;
  capabilityReportDigest: string;
  capabilitiesReady: true;
  externalIngress: boolean;
  readinessReportId: string | null;
  token: string;
};

export type FlowdownCompileOperation = "compile" | "revise";

/**
 * The identity a compiled artifact binds a credential by.
 *
 * Two shapes, exactly as `flowdown-compiler-credentials` requires of the
 * manifest: a catalogue connection, or an opaque broker binding. Both carry an
 * identifier -- which is the whole point. A declaration with a capability and
 * no identifier is what `flow_build` refuses, and it is what a compiler worker
 * writes when the seal told it "authorised" without telling it what to bind to.
 */
export type FlowdownCredentialIdentity =
  | {
      name: string;
      connectionRef: { source: "connection"; provider: string; adapter: string; id: string };
      capability: string;
      access?: string;
    }
  | { name: string; bindingId: string; consumer: string; purpose: string };

export type FlowdownCompileWorkflowRequest = {
  kind: "flowdown-compile";
  /** Defaults to compile. Revise edits and re-accepts one existing accepted build. */
  operation?: FlowdownCompileOperation;
  /** Required for revise; the current accepted build this correction changes. */
  baseBuildId?: string;
  /** FLOW.md path resolved and access-checked at job creation. */
  flowPath: string;
  /** Workspace used to resolve flowPath. */
  workspaceId?: string;
  /** Content-bound permit issued by flowdown_check_capabilities in the build chat. */
  operatorPreflight: FlowdownOperatorPreflightPermit;
  /** Source-bound prebuild result issued by flowdown_check_readiness in the build chat. */
  readiness?: FlowdownPrebuildReadinessRecord;
  /** Final dispatch permit issued only after capability and readiness gates pass together. */
  dispatchPermit: FlowdownJobDispatchPermit;
  /**
   * Credential identities resolved in the operator-present build chat, where
   * the catalogue is visible and the operator approves. The worker reads these
   * from the durable snapshot instead of the restricted `connections` surface,
   * which it cannot call and must not be given.
   */
  credentials?: FlowdownCredentialIdentity[];
};

export type FlowdownCompileVerification = {
  version: 1;
  operation: FlowdownCompileOperation;
  baseBuildId: string | null;
  verifiedAt: string;
  sourceHash: string;
  reviewHash: string;
  capabilityReportDigest: string;
  externalIngress: boolean;
  readinessRequired: boolean;
  readinessReportId: string | null;
  ingressContractDigest: string | null;
  flowPath: string;
  workspaceId: string;
  complexity: FlowdownCompileComplexity;
};

export type FlowdownCompileComplexity = {
  version: 1;
  mode: "simple" | "complex";
  /** First failed simple-path condition, suitable for a concise job log. */
  reason: string | null;
  /** Every deterministic structural signal found in the current source. */
  signals: string[];
};

export type FlowdownCompileWorkflow = FlowdownCompileWorkflowRequest & {
  /** Server-created snapshot. Caller-supplied values are never copied here. */
  verification: FlowdownCompileVerification;
};

export type FlowdownEmergentInputEvidence = {
  /** Persisted task_log activity that records the post-preflight discovery. */
  activityId: string;
  /** Server-resolved active run containing the evidence task. */
  runId: string;
  /** Server-resolved task whose timeline contains the evidence. */
  taskId: string;
  /** Timestamp copied from the verified activity row. */
  recordedAt: string;
};

export type JobTeam = {
  coordinator: {
    agentId: string;
    role: string;
    mode: "normal" | "delegate";
    sessionKey?: string;
  };
  members: TeamMember[];
  config: {
    maxSpawnDepth?: number;
    planApproval: boolean;
    maxPingPongTurns?: number;
    requirePlanning?: boolean;
    /**
     * Hard cap on automatic coordinator resume attempts after a runtime
     * interruption or stuck-task recovery (#29). 0 = never auto-resume (a
     * safety-stopped job stays put until the operator acts). Undefined falls
     * back to the platform default (MAX_RESUME_ATTEMPTS). Enforced in the
     * orchestrator, not just coordinator prompt text.
     */
    maxResumeAttempts?: number;
    /** Linux-native sandbox configuration for this job's task agents. */
    sandbox?: SandboxConfig;
    /**
     * Opt-in escape hatch for jobs that genuinely need multiple runs in
     * flight at once. Default (false) enforces a single active/planned run
     * per job so pipeline jobs can't be accidentally duplicated by a second
     * `job_run` call from the parent agent.
     */
    allowConcurrentRuns?: boolean;
    /** Typed workflow metadata enforced at orchestration boundaries. */
    workflow?: FlowdownCompileWorkflow;
  };
};

export type OrchestratorState = {
  needsResume?: boolean;
  needsResumeReason?: string;
  needsResumeSince?: string;
  lastResumedAt?: string;
  resumeAttempts?: number;
  /**
   * ISO timestamp when provider capacity is expected back, set while auto-resume
   * is held because every configured account is rate-limited. Its purpose is to
   * make the wait legible: without it a held job reads as "active, no tasks,
   * nothing happening", which is indistinguishable from a stalled coordinator
   * and sent an operator digging through session transcripts to find out why.
   * Cleared on the next successful resume dispatch.
   */
  waitingOnProviderUntil?: string;
  /**
   * The `lastResumedAt` whose attempt has already been refunded, so a long
   * outage refunds it once rather than once per 30-second tick:
   * an attempt spent discovering that a chain is still throttled bought no
   * work, so it is given back when the very next capacity question says the
   * chain is exhausted. An attempt that died on the work leaves the chain
   * healthy, no hold is taken, and nothing is refunded.
   */
  refundedResumeAt?: string;
  /** Set when the originating session has been notified of job completion. */
  completionNotifiedAt?: string;
  /** Set when the originating session has been notified that the job was cancelled. */
  cancellationNotifiedAt?: string;
  /** Durable reason used when a cancelled-job notification needs retrying. */
  cancellationReason?: string;
  /**
   * Set when the completion callback can never be delivered -- the originating
   * chat no longer exists, so there is nothing left to notify. Terminal: it
   * stops the 30s orchestrator sweep from re-attempting a hopeless delivery
   * forever. Distinct from `completionNotifiedAt`, which means the callback
   * really did reach the chat.
   */
  completionNotifyAbandonedAt?: string;
  /** Cancellation-side counterpart of `completionNotifyAbandonedAt`. */
  cancellationNotifyAbandonedAt?: string;
  /** Why the callback was abandoned, for operator-facing diagnosis. */
  notifyAbandonedReason?: string;
  /**
   * Lifecycle counter, incremented every time the job is reactivated. It scopes
   * the callback idempotency key so a resumed job's second completion is not
   * deduplicated against the first one's delivery receipt.
   *
   * The key must stay STABLE within a lifecycle (that is what makes delivery
   * retries idempotent) but must DIFFER across lifecycles. Absent/0 keeps the
   * original unsuffixed key, so existing jobs and receipts are unaffected.
   */
  notifyGeneration?: number;
  /**
   * Set when the orchestrator has alerted the operator about resume-attempt
   * exhaustion for this job. Prevents the same alert firing on every 30s
   * poll. Cleared by `startupRecovery` (runtime restart re-arms the bell).
   */
  operatorAlertedAt?: string;
  /**
   * Set when the orchestrator has already dispatched a "Needs attention"
   * bubble into the job's calling session (`createdBySession`) via
   * `subagentRun`. Distinct from `operatorAlertedAt` (which only writes
   * to the in-job message tray) -- this gates the chat-side notification
   * so main doesn't get re-prodded every 30s tick once it knows the job
   * is parked. Cleared by `job_resume` / `job_cancel` / `job_close` so a
   * future re-bail is announced again.
   */
  operatorBubbleAt?: string;
  /**
   * Set when the orchestrator has given up retrying this job after
   * `MAX_RESUME_ATTEMPTS` failures and the operator has been alerted.
   * While set, `checkJob` returns immediately so no further coordinator
   * runs are spawned and no tokens are burned. Sticky across runtime
   * restarts -- operator must clear it explicitly (e.g. by closing the
   * job or invoking a manual resume) to re-arm the loop.
   */
  bailedOutAt?: string;
  /**
   * Set when a job closed "dirty" -- terminal but with failed/dropped work --
   * so the orchestrator surfaces it for operator attention instead of marking
   * it cleanly `completed` (#29). Like bailedOutAt, it stops further automatic
   * work; the operator clears it by acting on the job.
   */
  needsOperatorAt?: string;
  needsOperatorReason?: string;
  /**
   * The `needsOperatorAt` this job's dirty-terminal parking has already been
   * warned about in the log. The warning is one line per parking, and the
   * parking is not always the orchestrator's own discovery: `run_complete`
   * stamps `needsOperatorAt` itself when the board closes dirty, so the tick
   * that follows is looking at an already-parked job. Keyed on the parking
   * time rather than on a boolean, a re-parking after a resume warns again
   * (new timestamp) while a restart inside one parking does not.
   */
  dirtyTerminalWarnedAt?: string;
  /**
   * Worker tasks that were in-flight when the runtime died. Each entry
   * preserves the task's original session key so the UI can ping the
   * existing worker session ("the runtime restarted, continue") instead
   * of resetting the task and re-spawning a fresh worker. Entries are
   * removed once the UI has delivered the nudge.
   */
  taskResumeNudges?: TaskResumeNudge[];
  /**
   * Set when the coordinator hit a decision only the operator can make (an
   * external dependency that cannot be safely defaulted -- a roster/contact
   * list, an account, a source that does not exist). The coordinator calls
   * `job_request_input`, which sets this, reports the question back to the
   * calling thread, and ends its turn. While set:
   *   - checkJob skips the job entirely (no auto-complete, no stale-active
   *     resume, no reap) -- it is parked AWAITING the operator, by design,
   *     and must read as "pending review", never "completed"/"failed".
   *   - the UI / monitors surface it as a distinct, resumable state.
   * Cleared by `job_provide_input` when the operator answers, which also
   * arms a resume carrying the answer.
   */
  pendingReview?: {
    /** One-line summary of why the job is blocked. */
    summary: string;
    /** The specific questions/choices the operator must answer. */
    questions: string[];
    /** ISO timestamp the block was raised. */
    requestedAt: string;
    /** The thread that created the job -- where the report was delivered. */
    callingSession?: string;
    /** Operator's answer once provided (set by job_provide_input). */
    answer?: string;
    /** Verified audit reference when a Flowdown compile discovers a genuinely new decision after pre-flight. */
    emergentEvidence?: FlowdownEmergentInputEvidence;
  };
};

export type TaskResumeNudge = {
  taskId: string;
  taskTitle: string;
  sessionKey: string;
  /** What triggered the nudge -- runtime restart, stuck claimed, etc. */
  reason: string;
  /** When the nudge was queued. */
  queuedAt: string;
  /** Set once the UI has fired the agent message; kept briefly for dedupe. */
  deliveredAt?: string;
};

export type Job = {
  id: string;
  /** Stable machine-friendly identifier for links/search (kebab-case). */
  slug?: string;
  /** Human-readable title shown in the UI. */
  title: string;
  /** Short one-line summary for job cards/lists. */
  shortDescription?: string;
  /** Full job description and objective. */
  description: string;
  status: "active" | "completed" | "cancelled" | "archived";
  createdAt: string;
  updatedAt: string;
  workspaces: WorkspaceRef[];
  team: JobTeam;
  orchestrator?: OrchestratorState;
  runs: string[];
  /** Agent that requested this job's creation. */
  createdByAgent?: string;
  /**
   * Session key of the conversation where this job was created. Provenance:
   * written once at creation and never moved, which is what the audit trail
   * and the job-visibility validation rule depend on. For "where do I talk to
   * the operator about this job", read {@link Job.operatorSession} through
   * `resolveJobOperatorSession` instead.
   */
  createdBySession?: string;
  /**
   * Where the turn that created this job came from (`sessions/message-origin.ts`).
   * Written once and never cleared: when it is outside, the job's coordinator
   * and every worker are judged by it, whoever runs the job later
   * (`jobs/store/job-origin.ts`).
   */
  origin?: MessageOrigin;
  /**
   * The scheduled jobs the turn that created this job descends from
   * (`sessions/turn-scheduled-jobs.ts`). Written once with `origin` and never
   * cleared: every turn of the job's coordinator and workers carries them,
   * whoever runs the job later, so a coding harness's door judges each job's
   * maker (`jobs/store/job-origin.ts`; the review of lane G).
   */
  scheduledJobs?: string[];
  /** And by id, the maker the runtime stamped on each as it fired, written with them. */
  scheduledJobMakers?: ScheduledJobMakers;
  /**
   * Whether the turn that created this job had owner authority withheld (for
   * example, a waking harness-notice turn). Written once and never cleared, so
   * callbacks and notices for the job never regain owner authority
   * (`sessions/message-origin.ts`).
   */
  ownerAuthorityWithheld?: true;
  /**
   * Written by an older build when the turn that created this job could not
   * reach the operator's paired devices, with that turn's reason. No longer
   * written; read as an outside origin (`jobs/store/job-origin.ts`).
   */
  operatorDeviceDenial?: string;
  /**
   * Session key of the chat that most recently took operator action on this
   * job -- resumed it, or answered its pending-review question. The address the
   * platform writes back to, so a job picked up in a newer chat stops asking
   * the chat it was born in (#525). Set only by those operator-facing tools;
   * the orchestrator's own timer resume leaves it alone, because nobody is
   * behind it.
   */
  operatorSession?: string;
  /** Living plan document that can evolve as runs complete. */
  plan?: string;
  /** Last update timestamp for the living plan. */
  planUpdatedAt?: string;
  /** Summary counts for list views (populated by listJobs, not persisted). */
  counts?: {
    tasks: number;
    tasksDone: number;
    tasksFailed: number;
    runs: number;
    runsActive: number;
    runsDone: number;
    runsFailed: number;
  };
  /** Distinct worker agent IDs that participated in this job (populated by listJobs, not persisted). */
  agents?: string[];
};

/**
 * Lightweight job shape for list/dashboard views, requested with
 * `job.list { summary: true }`. The full {@link Job} minus the fields list
 * rendering never reads, so `job.list` stays small even with many jobs:
 *
 * - `description` / `plan` — multi-KB free-text blobs (loaded on demand via
 *   `job.get`); `description` alone dominates a full-fat list payload.
 * - `team.members[].capabilities` — capability lists are never rendered in
 *   the list; only the coordinator, member count, and config flags are.
 * - `orchestrator` is reduced to the fields the list derives state from
 *   (`deriveJobState` / `isActuallyRunning`): `pendingReview` keeps only its
 *   `summary` (the hover title); `questions` / `callingSession` / `answer` and
 *   the resume bookkeeping are dropped.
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

export type WorkerRunStatus =
  | "spawning"
  | "running"
  | "done"
  | "failed"
  /** Paused by an operator-initiated `job_cancel`. Reversible: `job_resume` revives these. */
  | "cancelled"
  /**
   * Superseded by a structural change the worker cannot survive -- currently
   * only a Flowdown re-seal clearing the compile stage this session held.
   * Distinct from `cancelled` because a revive must NOT resurrect it: the
   * reservation it depended on is gone, so it can never accept a build.
   */
  | "retired"
  | "stale_unknown";

export type WorkerRun = {
  id: string;
  jobId: string;
  runId: string;
  taskId: string;
  agentId: string;
  workerSessionKey: string;
  subagentRunId?: string;
  parentSessionKey?: string;
  coordinatorSessionKey?: string;
  spawnedAt: string;
  linkedAt?: string;
  lastSeenAt?: string;
  endedAt?: string;
  status: WorkerRunStatus;
  spawnIdempotencyKey?: string;
  error?: string;
};

export type Task = {
  id: string;
  jobId: string;
  runId: string;
  title: string;
  description: string;
  /**
   * Terminal: done | failed | dropped | cancelled.
   * - `done`: worker completed successfully (task_complete).
   * - `failed`: worker tried and could not finish (task_fail). The
   *   orchestrator's unhandled-failure detector surfaces these.
   * - `dropped`: coordinator decided the task is no longer needed
   *   (replanned, superseded by another task, trivial-gate kicked in).
   *   Treated as terminal but NOT surfaced as a failure -- see task_drop.
   * - `cancelled`: operator/system stop. Terminal and explicit; late worker
   *   mutations must not convert it to done/failed.
   */
  status: "pending" | "planning" | "approved" | "claimed" | "done" | "failed" | "dropped" | "cancelled";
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
  /**
   * Number of times the orchestrator has auto-recovered this task.
   * The coordinator reads this to decide whether to retry as-is, decompose,
   * or escalate. See job-coordinator/SKILL.md → Recovery ladder.
   */
  recoveryAttempts?: number;
  /**
   * Why the current assignee got this task, when the claim had to say so:
   * the job named other agents, or the generic worker took work a specialist
   * on the roster declares as its domain. Written by the claim, shown on the
   * operator's task view, and read back only while the task has an assignee.
   */
  assignment?: TaskAssignmentNote;
};

/**
 * The record a claim leaves when the assignee is not the obvious one (#641).
 * Every field is optional and only the ones that applied are written.
 */
export type TaskAssignmentNote = {
  /** The claiming agent's own reason, as it passed it in `assignmentReason`. */
  reason?: string;
  /** Agents the job named for its work, none of which got this task. */
  namedAgents?: string[];
  /** Specialists on the job's roster whose declared domain is this task's type, passed over for the generic worker. */
  matchingSpecialists?: string[];
};

// --- Activity log ---

export type TaskActivityKind =
  | "created"
  | "plan_submitted"
  | "plan_approved"
  | "plan_rejected"
  | "claimed"
  | "completed"
  | "failed"
  | "dropped"
  | "cancelled"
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

// --- Artifacts ---

export type TaskArtifactKind = "file_diff" | "test_result" | "generated_file" | "reference" | "text";

export type TaskArtifact = {
  id: string;
  kind: TaskArtifactKind;
  title: string;
  content: string;
  mimeType?: string;
  createdAt: string;
  createdBy: string;
};

export type MailboxMessage = {
  id: string;
  jobId: string;
  /**
   * Optional task this message is about. Set on task lifecycle alerts
   * (task_failure, plan submitted/approved/rejected, retry, etc.) so the
   * UI can deep-link the message to that task's session in the Team tab.
   */
  taskId?: string;
  fromAgentId: string;
  toAgentId?: string;
  /** True when operator action/response is required. */
  inputNeeded?: boolean;
  /** Optional alert category for notification filtering. */
  alertKind?: "task_failure";
  subject?: string;
  body: string;
  sentAt: string;
  readBy: string[];
};
