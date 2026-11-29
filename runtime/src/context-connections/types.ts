import type { AgentExecutionKind } from "../canon/agent-execution-kind.js";
import type {
  ContextProjectRelation as ResolverContextProjectRelation,
  ContextSourceProvenance,
  ContextSourceRejectionReason as ResolverContextSourceRejectionReason,
} from "../knowledge/context-source-resolver.js";

export const CONTEXT_CONNECTION_KINDS = ["agents", "memory_spaces", "workspaces", "sources"] as const;

export const CONTEXT_CONNECTION_ENTITY_KINDS = ["agents", "memory_spaces", "workspaces"] as const;

export const CONTEXT_CONNECTION_MEMBERSHIP_FILTERS = ["linked", "available", "all"] as const;

export type ContextConnectionKind = (typeof CONTEXT_CONNECTION_KINDS)[number];
export type ContextConnectionEntityKind = (typeof CONTEXT_CONNECTION_ENTITY_KINDS)[number];
export type ContextConnectionMembershipFilter = (typeof CONTEXT_CONNECTION_MEMBERSHIP_FILTERS)[number];
export type ContextConnectionMembershipAction = "ensure" | "remove";
export type ContextConnectionLinkPolicy = "use" | "manage";
export type ContextConnectionScope = "project" | "global";

export type ContextConnectionProject = {
  id: string;
  name: string;
  description: string | null;
};

export type ContextConnectionAgentItem = {
  entityType: "agent";
  id: string;
  name: string;
  description: string | null;
  linked: boolean;
  membership: "direct" | "inherited" | "available";
  membershipMutable: boolean;
  sandboxed: boolean;
  /**
   * What executes this agent's turns. Absent when the entry names a kind this
   * build cannot read, which is undescribed rather than local.
   *
   * Here because the one thing a person may change about an imported agent is
   * which projects it belongs to, and a picker that cannot tell an import from
   * one of ours lets them file somebody else's agent thinking it is theirs.
   */
  executionKind?: AgentExecutionKind;
};

/**
 * How a Memory Space, Workspace or Fold source reaches a project from a level
 * above it (private-repo/1p/plans/projects/sections/07-project-parents.md C7). Never used for Global
 * links, which keep the `inherited` membership they always had.
 */
export type ContextConnectionFromProject = {
  /** The origin: the nearest level that connects the item directly. */
  projectId: string;
  projectName: string;
  /** 1 = parent, 2 = grandparent. */
  depth: number;
  /** What this project gets from above after its own setting. */
  access: "use" | "manage" | "none";
  /** The most the level above allows. */
  ceiling: "use" | "manage";
  /** The level that sets the ceiling; the UI names it. */
  ceilingProjectId: string;
  ceilingProjectName: string;
  /** This project's own setting; null follows the level above. */
  setting: "use" | "none" | null;
};

/**
 * `direct`: the project's own link. `inherited`: Global or system-derived, as
 * always. `from_project`: reached only from a project above. `available`: not
 * connected.
 */
export type ContextConnectionKnowledgeMembership = "direct" | "inherited" | "from_project" | "available";

export type ContextConnectionMemoryAccess = {
  agentId: string;
  owner: boolean;
  via: "owner" | "named" | "legacy_owner" | "project" | "global" | "none";
  read: boolean;
  write: boolean;
  search: boolean;
};

/** The project above that set a row to be searched only when named. */
export type ContextConnectionSearchModeFrom = { projectId: string; projectName: string };

export type ContextConnectionMemoryItem = {
  entityType: "memory";
  /** The space's registry id, the id every link names it by. */
  id: string;
  /** Made on the instance, connected from a memory account, or a repository space: a Fold Community project that indexes a git repository, connected from its account. */
  kind?: "instance" | "connected" | "repository";
  /** The instance's own space's slug, which its own page and `memory_systems.*` take. */
  slug?: string;
  /** Its memory space ref (`memory-space-registry/ref.ts`), usable in `sources`; absent when it has none here. */
  ref?: string;
  name: string;
  description: string | null;
  audience: "internal" | "public";
  owners: string[];
  linked: boolean;
  membership: ContextConnectionKnowledgeMembership;
  membershipMutable: boolean;
  linkPolicy: ContextConnectionLinkPolicy;
  globalLinkPolicy: ContextConnectionLinkPolicy | null;
  global: boolean;
  sourceId: string | null;
  binding: "bound" | "missing";
  access?: ContextConnectionMemoryAccess;
  /** Present when the Space also reaches the project from a level above. */
  fromProject?: ContextConnectionFromProject;
  /** Present only when the project has sub-projects: whether it passes the Space on. */
  passOn?: boolean;
  /** On a connected row: `auto`, searched on every call, or `named`, only when a call names it. */
  searchMode?: "auto" | "named";
  /** On a named row, the nearest project above that set it named, which this project cannot make automatic. */
  searchModeFrom?: ContextConnectionSearchModeFrom;
};

export type ContextConnectionWorkspaceItem = {
  entityType: "workspace";
  id: string;
  name: string;
  description: string | null;
  workspaceKind: "workspace" | "agent" | "files";
  agentId?: string;
  linked: boolean;
  membership: ContextConnectionKnowledgeMembership;
  membershipMutable: boolean;
  linkPolicy: ContextConnectionLinkPolicy;
  globalLinkPolicy: ContextConnectionLinkPolicy | null;
  global: boolean;
  sourceId: string | null;
  binding: "bound" | "not_attached" | "source_unavailable";
  /** Present when the Workspace also reaches the project from a level above. */
  fromProject?: ContextConnectionFromProject;
  /** Present only when the project has sub-projects: whether it passes the Workspace on. */
  passOn?: boolean;
  /** On a connected row: `auto`, searched on every call, or `named`, only when a call names it. */
  searchMode?: "auto" | "named";
  /** On a named row, the nearest project above that set it named, which this project cannot make automatic. */
  searchModeFrom?: ContextConnectionSearchModeFrom;
};

export type ContextConnectionSourceItem = {
  entityType: "source";
  id: string;
  name: string;
  description: string | null;
  sourceType: "fold";
  linked: boolean;
  membership: ContextConnectionKnowledgeMembership;
  membershipMutable: boolean;
  /** Present when the source also reaches the project from a level above. */
  fromProject?: ContextConnectionFromProject;
  /** Present only when the project has sub-projects: whether it passes the source on. */
  passOn?: boolean;
  /** On a connected row: `auto`, searched on every call, or `named`, only when a call names it. */
  searchMode?: "auto" | "named";
  /** On a named row, the nearest project above that set it named, which this project cannot make automatic. */
  searchModeFrom?: ContextConnectionSearchModeFrom;
  /** Whether the source's Fold project still exists, as the availability sweep
   *  last found it. `missing` is not connectable and is skipped by search;
   *  `unreachable` means the endpoint could not be asked (#700). */
  availability: "ok" | "missing" | "unreachable";
  /** The endpoint's answer, when it is not `ok`. */
  availabilityReason?: string;
  /** When the source entered that state. */
  availabilitySince?: string;
};

export type ContextConnectionInspectItem =
  | ContextConnectionAgentItem
  | ContextConnectionMemoryItem
  | ContextConnectionWorkspaceItem
  | ContextConnectionSourceItem;

export type ContextConnectionsInspectInput = {
  project?: string;
  kind: ContextConnectionKind;
  membership?: ContextConnectionMembershipFilter;
  query?: string;
  cursor?: string;
  limit?: number;
  /** Adds the effective access row to Memory Space items. */
  agentId?: string;
};

/**
 * How many rows the project has and how many there are, whatever filter and
 * search the page of `items` was asked with, so a header can read "3 of 7 in
 * project" and keep reading it while the list narrows. `linked` is the rows
 * the `linked` filter lists and `all` every row the kind offers. Neither
 * counts a row the project stopped getting from above: those fold into one
 * removed line instead of being listed.
 */
export type ContextConnectionInspectTotals = {
  linked: number;
  all: number;
};

export type ContextConnectionsInspectResult = {
  project: ContextConnectionProject;
  kind: ContextConnectionKind;
  membership: ContextConnectionMembershipFilter;
  query: string;
  items: ContextConnectionInspectItem[];
  /** The rows matching this filter and search, which `nextCursor` pages through. */
  total: number;
  totals: ContextConnectionInspectTotals;
  nextCursor: string | null;
};

export type ContextConnectionEntityOwner = {
  reason: "agent_memory_follows_agent" | "agent_workspace_follows_agent" | "workspace_contains_memory_spaces";
  agentId: string | null;
  memorySpaceId?: string;
};

export type ContextConnectionsEntityProjectsInput = {
  kind: ContextConnectionEntityKind;
  entityId: string;
};

export type ContextConnectionsEntityProjectsResult = {
  kind: ContextConnectionEntityKind;
  entityId: string;
  /** Effective project assignments, including inherited Global links. */
  projectIds: string[];
  /** Assigned projects whose effective membership cannot be changed directly. */
  lockedProjectIds: string[];
  /** Whether direct project membership may be changed for this entity. */
  membershipMutable: boolean;
  /** Present only for agents. */
  sandboxed?: boolean;
  /** Owner-managed resources follow their owner instead of exposing project rows. */
  owner: ContextConnectionEntityOwner | null;
};

export type ContextProjectRelation = ResolverContextProjectRelation;
export type ContextSourceRejectionReason = ResolverContextSourceRejectionReason;

export type ContextSourceResolution = {
  allowedSourceIds: string[];
  provenance: Record<
    string,
    {
      via: ContextSourceProvenance["via"];
      projectRelation: ContextProjectRelation | null;
      /** The project above an inherited source connection comes from. */
      fromProjectId?: string;
    }
  >;
  rejected: Array<{
    sourceId: string;
    reason: ContextSourceRejectionReason;
    projectRelations: ContextProjectRelation[];
  }>;
  usableDynamicSource: boolean;
  diagnostics: {
    candidateCount: number;
    memoryScopedCandidateCount: number;
    workspaceScopedCandidateCount: number;
  };
};

export type ContextPreviewResource = {
  entityType: "memory" | "workspace";
  entityId: string;
};

export type ContextPreviewSourceItem = {
  sourceId: string;
  name: string;
  description: string | null;
  via: ContextSourceProvenance["via"];
  projectRelation: ContextProjectRelation | null;
  /** The project above an inherited source connection comes from. */
  fromProjectId?: string;
  resources: ContextPreviewResource[];
};

export type ContextPreviewUnavailableItem = {
  sourceId: string | null;
  name: string;
  description: string | null;
  resources: ContextPreviewResource[];
  via: ContextSourceProvenance["via"];
  projectRelation: ContextProjectRelation | null;
  reason:
    | ContextSourceRejectionReason
    | "missing_fold_binding"
    | "fold_source_unavailable"
    | "trimmed_by_source_limit"
    // A sandboxed agent has no project scope. The source is real and connected
    // to the project; there is simply no tool in the jail that can reach it.
    | "outside_sandbox";
  projectRelations: ContextProjectRelation[];
};

export type ContextConnectionsPreviewInput = {
  project?: string;
  agentId: string;
};

export type ContextConnectionsPreviewResult = {
  project: ContextConnectionProject;
  agentId: string;
  agentLinkedToProject: boolean;
  automatic: ContextPreviewSourceItem[];
  onDemand: ContextPreviewSourceItem[];
  unavailable: ContextPreviewUnavailableItem[];
  resolver: {
    automatic: ContextSourceResolution;
    explicit: ContextSourceResolution;
  };
  runtimeSourceLimit: {
    cap: number;
    applied: boolean;
    searchedSourceIds: string[];
    trimmedSourceIds: string[];
  };
  projectSkills: Array<{
    name: string;
    library: "skills" | "skill-data";
    visibility: "force" | "hint" | "search" | "routed";
  }>;
  alwaysAvailable: Array<{
    provider: "fts5" | "skills" | "tools" | "flows" | "triggers" | "forge_templates" | "agents";
    label: string;
  }>;
};

export type ContextConnectionsBulkUpdateInput = {
  project?: string;
  allCurrentProjects?: boolean;
  agentIds?: string[];
  memoryIds?: string[];
  workspaceIds?: string[];
  sourceIds?: string[];
  membershipAction?: ContextConnectionMembershipAction;
  /** Required when ensuring Memory Space or Workspace membership. */
  linkPolicy?: ContextConnectionLinkPolicy;
  /** Global is supported for shared Memory Spaces and shared Workspaces. */
  connectionScope?: ContextConnectionScope;
  confirmSandboxTargets?: boolean;
  confirmGlobalWrite?: boolean;
};

export type ContextConnectionsInheritanceUpdateInput = {
  project?: string;
  itemType: "memory" | "workspace" | "source";
  itemId: string;
  /** Pass the item on to sub-projects. */
  passOn?: boolean;
  /** What this project takes of an inherited item; `manage` follows the level above. */
  access?: "use" | "manage" | "none";
  /** `named`: connected, but searched only when a call names it; `auto`: searched automatically. */
  searchMode?: "auto" | "named";
};

export type ContextConnectionsInheritanceUpdateResult = {
  ok: true;
  projectId: string;
  itemType: "memory" | "workspace" | "source";
  itemId: string;
  passOn: boolean;
  /** How this project's searches use the item after the change. */
  searchMode: "auto" | "named";
  /** The inherited access after the change; null when the item does not reach the project from above. */
  access: "use" | "manage" | "none" | null;
  /** The project and every project below it. */
  affectedProjectIds: string[];
};

export type ContextConnectionBulkResult = {
  type: "project_membership" | "project_source";
  entityType: "agent" | "memory" | "workspace" | "source";
  entityId: string;
  status: "updated" | "unchanged" | "failed";
  projectIds: string[];
  agentIds?: string[];
  changedAgentIds?: string[];
  linkPolicy?: ContextConnectionLinkPolicy;
  global?: boolean;
  code?: string;
  message?: string;
};

export type ContextConnectionBulkSummary = {
  total: number;
  updated: number;
  unchanged: number;
  failed: number;
};

export type ContextConnectionsBulkUpdateResult = {
  ok: boolean;
  projectIds: string[];
  results: ContextConnectionBulkResult[];
  summary: ContextConnectionBulkSummary;
};

export type ContextConnectionsValidationIssue = {
  code: string;
  message: string;
  entityType?: "agent" | "memory" | "workspace" | "source" | "project";
  entityId?: string;
  projectId?: string;
  agentId?: string;
  memoryId?: string;
};

export type ContextConnectionsCallContext = {
  actor: string;
  currentProjectId?: string;
  callerAgentId?: string;
  requireProjectAccess?: boolean;
};

export class ContextConnectionsError extends Error {
  readonly code: string;
  readonly issues: ContextConnectionsValidationIssue[];

  constructor(code: string, message: string, issues: ContextConnectionsValidationIssue[] = []) {
    super(message);
    this.name = "ContextConnectionsError";
    this.code = code;
    this.issues = issues;
  }
}
