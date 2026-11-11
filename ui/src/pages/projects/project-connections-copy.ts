import type {
  ContextConnectionKind,
  ContextConnectionMembershipFilter,
} from "@/gateway/contextConnectionsApi";

export type ProjectConnectionCopy = {
  /** What the table is, as its heading. */
  title: string;
  /** The one line under it. */
  description: string;
  singular: string;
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
    singular: "agent",
    plural: "agents",
  },
  memory_spaces: {
    title: "Shared Memory Spaces this project can use",
    description: "Agent-owned Memory Spaces follow their agents and are not listed here.",
    singular: "Memory Space",
    plural: "Memory Spaces",
  },
  workspaces: {
    title: "Workspaces this project can use",
    description: "Standalone file areas. Agent-owned and Memory Space Workspaces follow their owners.",
    singular: "Workspace",
    plural: "Workspaces",
  },
  sources: {
    title: "Fold Sources this project can search",
    description: "Projects indexed on this instance are ready to connect. Another server's Fold is added below.",
    singular: "Fold Source",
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

const FILTER_SUFFIX: Record<ContextConnectionMembershipFilter, string> = {
  all: "",
  linked: " in project",
  available: " available",
};

/**
 * The count beside a table's heading, as the words after its number. The
 * server counts the list as it is asked for, so the count follows the filter
 * and the search: "7 Memory Spaces", "3 Memory Spaces in project", "2 Memory
 * Spaces in project matching "res"".
 */
export function connectionCountText(
  copy: ProjectConnectionCopy,
  total: number,
  membership: ContextConnectionMembershipFilter,
  query: string,
): string {
  const noun = total === 1 ? copy.singular : copy.plural;
  const matching = query ? ` matching "${query}"` : "";
  return `${noun}${FILTER_SUFFIX[membership]}${matching}`;
}
