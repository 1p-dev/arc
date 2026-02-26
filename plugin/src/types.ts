export type WorkspaceRef = {
  provider: string;
  uri: string;
  mountPath?: string;
  label?: string;
};

export type OAuthProvider = "gdrive" | "dropbox";

export type OAuthSessionStatus = "pending" | "complete" | "failed";

export type OAuthSession = {
  id: string;
  provider: OAuthProvider;
  jobId?: string;
  returnUrl: string;
  status: OAuthSessionStatus;
  remoteName?: string;
  error?: string;
  createdAt: string;
  completedAt?: string;
};

export type WorkspaceRemote = {
  id: string;
  jobId?: string;
  remoteName: string;
  provider: OAuthProvider;
  label?: string;
  createdAt: string;
};

export type SyncDirection = "push" | "pull" | "bisync";

export type SyncOperationStatus = "running" | "done" | "failed";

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
};

export type TeamMember = {
  agentId: string;
  role: string;
  capabilities?: string[];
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
  };
};

export type OrchestratorState = {
  needsResume?: boolean;
  needsResumeReason?: string;
  needsResumeSince?: string;
  lastResumedAt?: string;
  resumeAttempts?: number;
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
  status: "active" | "completed" | "archived";
  createdAt: string;
  updatedAt: string;
  workspaces: WorkspaceRef[];
  team: JobTeam;
  orchestrator?: OrchestratorState;
  runs: string[];
  /** Agent that requested this job's creation. */
  createdByAgent?: string;
  /** Session key of the conversation where this job was created. */
  createdBySession?: string;
  /** Living plan document that can evolve as runs complete. */
  plan?: string;
  /** Last update timestamp for the living plan. */
  planUpdatedAt?: string;
};

export type Run = {
  id: string;
  jobId: string;
  instruction: string;
  createdAt: string;
  status: "planned" | "pending" | "active" | "done" | "failed";
  tasks: string[];
  dependsOn: string[];
  plan?: string;
  summary?: string;
  order: number;
  coordinatorSessionKey?: string;
};

export type Task = {
  id: string;
  jobId: string;
  runId: string;
  title: string;
  description: string;
  status: "pending" | "planning" | "approved" | "claimed" | "done" | "failed";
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

export type MailboxMessage = {
  id: string;
  jobId: string;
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
