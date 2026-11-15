/**
 * The Search page's scopes: what each tab searches. `?scope=` picks one (none is All). The strip of tabs is drawn by
 * the shell's Layout, which offers All, Chats, Jobs and Files; Agents is reached by address alone, and the page
 * answers all five the same way.
 */
export type SearchScope = "all" | "jobs" | "agents" | "sessions" | "files";

/** A scope's name and the index type it asks for (All asks for every type). */
export const SEARCH_SCOPES: Record<SearchScope, { label: string; meiliType?: string }> = {
  all: { label: "All" },
  agents: { label: "Agents", meiliType: "agent" },
  jobs: { label: "Jobs", meiliType: "job" },
  sessions: { label: "Chats", meiliType: "session" },
  files: { label: "Files", meiliType: "workspace_file" },
};
