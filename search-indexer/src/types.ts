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
};
