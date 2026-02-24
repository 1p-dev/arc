export type Team = {
  id: string;
  name: string;
  createdAt: string;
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
  };
  orchestrator?: {
    needsResume?: boolean;
    needsResumeReason?: string;
    needsResumeSince?: string;
    lastResumedAt?: string;
    resumeAttempts?: number;
  };
};

export type TeamMember = {
  agentId: string;
  role: string;
  capabilities?: string[];
};

export type Task = {
  id: string;
  teamId: string;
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
  teamId: string;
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
  teamId: string;
  fromAgentId: string;
  toAgentId?: string;
  subject?: string;
  body: string;
  sentAt: string;
  readBy: string[];
};
