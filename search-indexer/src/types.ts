export type SearchDocumentType =
  | "job"
  | "task"
  | "workspace_file"
  | "agent"
  | "skill"
  | "session"
  | "session_message";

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
  message_index?: number;
  message_role?: string;
  message_created_at?: string;
  tags?: string[];
  /** Unix epoch seconds -- enables MeiliSearch numeric date range filtering. */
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
