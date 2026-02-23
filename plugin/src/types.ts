export type Team = {
  id: string;
  name: string;
  createdAt: string;
  coordinator: {
    agentId: string;
    role: string;
    mode: "normal" | "delegate";
  };
  members: TeamMember[];
  config: {
    maxSpawnDepth?: number;
    planApproval: boolean;
    maxPingPongTurns?: number;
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
