import type {
  ContextProjectRelation as ResolverContextProjectRelation,
  ContextSourceProvenance,
  ContextSourceRejectionReason as ResolverContextSourceRejectionReason,
} from "../tools/context-source-resolver.js";

export const CONTEXT_CONNECTION_KINDS = [
  "agents",
  "memory_spaces",
  "workspaces",
  "sources",
] as const;

export const CONTEXT_CONNECTION_MEMBERSHIP_FILTERS = [
  "linked",
  "available",
  "all",
] as const;

export const CONTEXT_CONNECTION_ACCESS_PRESETS = [
  "use_for_context",
  "use_for_work",
  "read_only",
  "remove_access",
] as const;

export type ContextConnectionKind = (typeof CONTEXT_CONNECTION_KINDS)[number];
export type ContextConnectionMembershipFilter =
  (typeof CONTEXT_CONNECTION_MEMBERSHIP_FILTERS)[number];
export type ContextConnectionAccessPreset =
  (typeof CONTEXT_CONNECTION_ACCESS_PRESETS)[number];
export type ContextConnectionMembershipAction = "ensure" | "remove";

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
};

export type ContextConnectionMemoryAccess = {
  agentId: string;
  owner: boolean;
  via: "owner" | "named" | "wildcard";
  read: boolean;
  write: boolean;
  search: boolean;
};

export type ContextConnectionMemoryItem = {
  entityType: "memory";
  id: string;
  name: string;
  description: string | null;
  audience: "internal" | "public";
  owners: string[];
  linked: boolean;
  membership: "direct" | "inherited" | "available";
  membershipMutable: boolean;
  sourceId: string | null;
  binding: "bound" | "missing";
  access?: ContextConnectionMemoryAccess;
};

export type ContextConnectionWorkspaceItem = {
  entityType: "workspace";
  id: string;
  name: string;
  description: string | null;
  workspaceKind: "workspace" | "agent" | "files";
  agentId?: string;
  linked: boolean;
  membership: "direct" | "inherited" | "available";
  membershipMutable: boolean;
  sourceId: string | null;
  binding: "bound" | "missing";
};

export type ContextConnectionSourceItem = {
  entityType: "source";
  id: string;
  name: string;
  description: string | null;
  sourceType: "fold";
  linked: boolean;
  membership: "direct" | "inherited" | "available";
  membershipMutable: boolean;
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

export type ContextConnectionsInspectResult = {
  project: ContextConnectionProject;
  kind: ContextConnectionKind;
  membership: ContextConnectionMembershipFilter;
  query: string;
  items: ContextConnectionInspectItem[];
  total: number;
  nextCursor: string | null;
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
    | "trimmed_by_source_limit";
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
  accessPreset?: ContextConnectionAccessPreset;
  confirmPublicWrite?: boolean;
  confirmSandboxTargets?: boolean;
};

export type ContextConnectionBulkResult = {
  type: "project_membership" | "project_source" | "memory_access";
  entityType: "agent" | "memory" | "workspace" | "source";
  entityId: string;
  status: "updated" | "unchanged" | "failed";
  projectIds: string[];
  agentIds?: string[];
  changedAgentIds?: string[];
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

  constructor(
    code: string,
    message: string,
    issues: ContextConnectionsValidationIssue[] = [],
  ) {
    super(message);
    this.name = "ContextConnectionsError";
    this.code = code;
    this.issues = issues;
  }
}
