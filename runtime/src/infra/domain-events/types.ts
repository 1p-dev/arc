export type DomainEventType =
  | "job.updated"
  | "job.deleted"
  | "tasks.updated"
  | "runs.updated"
  | "mailbox.updated"
  | "activity.updated"
  | "workspace.updated"
  | "workspace.deleted"
  | "workspace.files.updated"
  | "session_index.updated"
  | "session_index.read"
  // Read state cleared across a whole scope rather than for one chat. A type of
  // its own, not the per-entity event with a stand-in id: a consumer that only
  // understands single chats ignores an unknown type visibly, where a sentinel
  // id would have been mis-bucketed silently.
  | "session_index.read_scope"
  | "skills.updated"
  | "agents.updated"
  | "projects.updated"
  | "memory_systems.updated"
  | "context_connections.updated"
  | "flow.run.updated"
  | "flow.run.cancelled"
  // Unified compaction signal -- fires for BOTH manual /compact AND in-run
  // overflow auto-compaction, because both call sites go through the embedded
  // runner's before_compaction / after_compaction hooks. These are refresh
  // hints; the typed transcript lifecycle is authoritative display state.
  | "chat.compaction.start"
  | "chat.compaction.end"
  // A turn made no progress for the stuck threshold, and the pair that says
  // the notice is down again (progress resumed, or the run ended). The durable
  // record of a hung reply (#778) and a hint for the chat to re-read its
  // activity; `chat.activity` carries the notice itself.
  | "chat.reply.stuck"
  | "chat.reply.stuck.cleared";

export type DomainEntityType =
  | "job"
  | "taskset"
  | "runset"
  | "mailbox"
  | "activity"
  | "workspace"
  | "workspace_files"
  | "session_index"
  | "skills"
  | "agents"
  | "projects"
  | "memory_systems"
  | "context_connections"
  | "flow_run"
  | "chat_compaction"
  | "chat_reply";

export type DomainEvent = {
  type: DomainEventType;
  scopeKey: string;
  entityType: DomainEntityType;
  entityId: string;
  createdAt: string;
  jobId?: string;
  workspaceId?: string;
  taskId?: string;
  runId?: string;
  payload?: Record<string, unknown>;
};

export type DomainEventRecord = DomainEvent & {
  seq: number;
};

export type DomainEventSinkMode = "inline" | "background";

export type DomainEventSink = {
  name: string;
  mode?: DomainEventSinkMode;
  handle: (event: DomainEvent) => Promise<void> | void;
};

export type DomainEventQuery = {
  cursor?: number;
  limit?: number;
  types?: DomainEventType[];
};
