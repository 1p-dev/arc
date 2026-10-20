export type SearchDocumentType =
  | "job"
  | "task"
  | "workspace_file"
  | "agent"
  | "skill"
  | "session"
  | "session_message"
  | "compaction_report";

export type SearchDocument = {
  id: string;
  type: SearchDocumentType;
  source_id: string;
  title: string;
  body: string;
  scope_key?: string;
  staleness_key?: string;
  /**
   * Pre-computed content hash override. Workspace-file enrichment sets this to the hash of
   * the UNenriched base document before appending file content to the body, so a later
   * path-only payload from the plugin hashes to the same value and the staleness skip
   * holds. When unset, the upsert hashes the document as-is.
   */
  content_hash?: string;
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
  entry_id?: string;
  /** Epoch milliseconds, matching the session locator wire contract. */
  entry_ts?: number;
  turn_no?: number;
  chunk_no?: number;
  chunk_count?: number;
  message_role?: string;
  /**
   * Who wrote a message row, as the runtime read it off the message's
   * provenance (`__playerOne.speaker`: operator, owner, teammate, agent_send,
   * other_agent, remote_peer, app, flow, agent, system, tool). Absent from a
   * runtime built before the field existed.
   */
  message_speaker?: string;
  /** 1 on every row of a chat the runtime called public (a public sandboxed agent's, now or ever). */
  public_chat?: 0 | 1;
  message_created_at?: string;
  tags?: string[];
  /** Unix epoch seconds -- enables numeric date range filtering. */
  created_at_ts?: number;
  updated_at_ts?: number;
};

export type SearchRunSource =
  | "all"
  | "jobs"
  | "tasks"
  | "workspaces"
  | "agents"
  | "skills"
  | "sessions"
  | "session"
  | "replace";

export type SearchRunStats = {
  processed: number;
  upserted: number;
  deleted: number;
  errors: number;
  /** Sessions held back by an earlier failure's backoff. Not errors. */
  heldBack?: number;
};
