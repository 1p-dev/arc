import type {
  ContextConnectionKind,
  ContextConnectionMembershipFilter,
} from "@/gateway/contextConnectionsApi";

export type ProjectConnectionCopy = {
  /** What the table is, as its heading. */
  title: string;
  /** The one line under it. */
  description: string;
  plural: string;
};

/**
 * What each table of the project's Agents and Knowledge tabs is called and
 * says about itself. The explanation is one sentence: what is in the table,
 * and what is deliberately not.
 */
export const PROJECT_CONNECTION_COPY: Record<ContextConnectionKind, ProjectConnectionCopy> = {
  agents: {
    title: "Agents in this project",
    description: "Adding an agent also brings its primary Memory Space and own Workspace.",
    plural: "agents",
  },
  memory_spaces: {
    title: "Shared Memory Spaces this project can use",
    description: "Agent-owned Memory Spaces follow their agents and are not listed here.",
    plural: "Memory Spaces",
  },
  workspaces: {
    title: "Workspaces this project can use",
    description: "Standalone file areas. Agent-owned and Memory Space Workspaces follow their owners.",
    plural: "Workspaces",
  },
  sources: {
    title: "Fold Sources this project can search",
    description: "Projects indexed on this instance are ready to connect. Another server's Fold is added below.",
    plural: "Fold Sources",
  },
};

export const PROJECT_CONNECTION_FILTERS: ReadonlyArray<{
  value: ContextConnectionMembershipFilter;
  label: string;
}> = [
  { value: "all", label: "All" },
  { value: "linked", label: "In project" },
  { value: "available", label: "Available" },
];
