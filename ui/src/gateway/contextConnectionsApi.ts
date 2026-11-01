import { useCallback, useEffect } from "react";
import type { AgentExecutionKind } from "@/lib/agentExecutionKind";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import type { GatewayClient } from "@/gateway/client";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";

export type ContextConnectionKind =
  | "agents"
  | "memory_spaces"
  | "workspaces"
  | "sources";

export type ContextConnectionMembershipFilter =
  | "linked"
  | "available"
  | "all";

export type ContextConnectionLinkPolicy = "use" | "manage";

/**
 * How a Memory Space, Workspace or Fold source sits in a project. `direct`: the
 * project's own link. `inherited`: Global or system-derived. `from_project`:
 * reached only from a project above (planning/projects/project-parents.md C7).
 * `available`: not connected. Agents never take `from_project`.
 */
export type ContextConnectionKnowledgeMembership =
  | "direct"
  | "inherited"
  | "from_project"
  | "available";

/** What a project takes of an item it gets from a project above. */
export type ContextConnectionInheritedAccess = "use" | "manage" | "none";

/**
 * How an item reaches the project from a level above: the origin (the nearest
 * level that connects it directly), what this project takes after its own
 * setting, and the most the level above allows, with the level that sets it.
 */
export type ContextConnectionFromProject = {
  projectId: string;
  projectName: string;
  /** 1 = parent, 2 = grandparent. */
  depth: number;
  access: ContextConnectionInheritedAccess;
  ceiling: ContextConnectionLinkPolicy;
  ceilingProjectId: string;
  ceilingProjectName: string;
  /** This project's own setting; null follows the level above. */
  setting: "use" | "none" | null;
};

/** The parent-side and child-side fields a knowledge row carries. */
type ContextConnectionKnowledgeFields = {
  membership: ContextConnectionKnowledgeMembership;
  /** Present when the item also reaches the project from a level above. */
  fromProject?: ContextConnectionFromProject;
  /** Present only on a project with sub-projects: whether it passes the item on. */
  passOn?: boolean;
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
   * What executes this agent's turns, as the runtime resolved it from the
   * agent's own entry. Absent when it named a kind this build cannot read.
   *
   * Undescribed is not local: ask `isRemoteAgent`, and take a false as "not
   * known to run elsewhere" rather than as "runs here".
   */
  executionKind?: AgentExecutionKind;
};

export type ContextConnectionMemoryItem = {
  entityType: "memory";
  id: string;
  name: string;
  description: string | null;
  audience: string;
  owners: string[];
  linked: boolean;
  membershipMutable: boolean;
  sourceId: string | null;
  binding: "bound" | "missing";
  linkPolicy?: ContextConnectionLinkPolicy;
  globalLinkPolicy?: ContextConnectionLinkPolicy | null;
  global?: boolean;
  access?: {
    agentId: string;
    owner: boolean;
    via: "owner" | "named" | "wildcard";
    read: boolean;
    write: boolean;
    search: boolean;
  };
} & ContextConnectionKnowledgeFields;

export type ContextConnectionWorkspaceItem = {
  entityType: "workspace";
  id: string;
  name: string;
  description: string | null;
  workspaceKind: string;
  agentId?: string;
  linked: boolean;
  membershipMutable: boolean;
  sourceId: string | null;
  binding: "bound" | "not_attached" | "source_unavailable";
  linkPolicy?: ContextConnectionLinkPolicy;
  globalLinkPolicy?: ContextConnectionLinkPolicy | null;
  global?: boolean;
} & ContextConnectionKnowledgeFields;

export type ContextConnectionSourceItem = {
  entityType: "source";
  id: string;
  name: string;
  description: string | null;
  sourceType: "fold";
  linked: boolean;
  membershipMutable: boolean;
} & ContextConnectionKnowledgeFields;

export type ContextConnectionInspectItem =
  | ContextConnectionAgentItem
  | ContextConnectionMemoryItem
  | ContextConnectionWorkspaceItem
  | ContextConnectionSourceItem;

export type ContextConnectionsProjectSummary = {
  id: string;
  name: string;
  description: string | null;
};

export type ContextConnectionsInspectRequest = {
  project: string;
  kind: ContextConnectionKind;
  membership?: ContextConnectionMembershipFilter;
  query?: string;
  cursor?: string;
  limit?: number;
  agentId?: string;
};

export type ContextConnectionsInspectResponse = {
  project: ContextConnectionsProjectSummary;
  kind: ContextConnectionKind;
  membership: ContextConnectionMembershipFilter;
  query: string;
  items: ContextConnectionInspectItem[];
  total: number;
  nextCursor: string | null;
};

export type ContextConnectionEntityKind = Exclude<
  ContextConnectionKind,
  "sources"
>;

export type ContextConnectionsEntityProjectsRequest = {
  kind: ContextConnectionEntityKind;
  entityId: string;
};

export type ContextConnectionsEntityProjectsResponse = {
  kind: ContextConnectionEntityKind;
  entityId: string;
  projectIds: string[];
  lockedProjectIds: string[];
  membershipMutable: boolean;
  sandboxed?: boolean;
  owner: {
    reason:
      | "agent_memory_follows_agent"
      | "agent_workspace_follows_agent"
      | "workspace_contains_memory_spaces";
    agentId: string | null;
    memorySpaceId?: string;
  } | null;
};

export type ContextConnectionPreviewSource = {
  sourceId: string | null;
  name: string;
  description: string | null;
  via:
    | "project_connection"
    | "memory"
    | "workspace"
    | "management_catalogue"
    | "instance_catalogue";
  projectRelation: "direct" | "inherited" | null;
  resources: Array<{
    entityType: "memory" | "workspace";
    entityId: string;
  }>;
};

export type ContextConnectionPreviewUnavailable = {
  sourceId: string | null;
  name: string;
  description: string | null;
  via:
    | "project_connection"
    | "memory"
    | "workspace"
    | "management_catalogue"
    | "instance_catalogue";
  projectRelation: "direct" | "inherited" | null;
  resources: Array<{
    entityType: "memory" | "workspace";
    entityId: string;
  }>;
  reason: string;
  projectRelations: Array<"direct" | "inherited">;
};

export type ContextConnectionsPreviewResponse = {
  project: ContextConnectionsProjectSummary;
  agentId: string;
  agentLinkedToProject: boolean;
  automatic: ContextConnectionPreviewSource[];
  onDemand: ContextConnectionPreviewSource[];
  unavailable: ContextConnectionPreviewUnavailable[];
  resolver: {
    automatic: Record<string, unknown>;
    explicit: Record<string, unknown>;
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
    provider:
      | "fts5"
      | "skills"
      | "tools"
      | "flows"
      | "triggers"
      | "forge_templates"
      | "agents";
    label: string;
  }>;
};

export type ContextConnectionsBulkUpdateRequest = {
  project?: string;
  allCurrentProjects?: boolean;
  agentIds?: string[];
  memoryIds?: string[];
  workspaceIds?: string[];
  sourceIds?: string[];
  membershipAction?: "ensure" | "remove";
  linkPolicy?: ContextConnectionLinkPolicy;
  confirmPublicWrite?: boolean;
  confirmSandboxTargets?: boolean;
};

/** One project's pass-on switch, or its own access to an item it inherits. */
export type ContextConnectionsInheritanceUpdateRequest = {
  project: string;
  itemType: "memory" | "workspace" | "source";
  itemId: string;
  passOn?: boolean;
  /** `manage` follows the level above; the runtime refuses it above the ceiling. */
  access?: ContextConnectionInheritedAccess;
};

export type ContextConnectionsInheritanceUpdateResponse = {
  ok: true;
  projectId: string;
  itemType: "memory" | "workspace" | "source";
  itemId: string;
  passOn: boolean;
  /** The inherited access after the change; null when the item does not reach the project from above. */
  access: ContextConnectionInheritedAccess | null;
  /** The project and every project below it. */
  affectedProjectIds: string[];
};

export type ContextConnectionsBulkResult = {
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

export type ContextConnectionsBulkUpdateResponse = {
  ok: boolean;
  projectIds: string[];
  results: ContextConnectionsBulkResult[];
  summary: {
    total: number;
    updated: number;
    unchanged: number;
    failed: number;
  };
};

export type ContextConnectionsIssue = {
  code: string;
  message: string;
  entityType?: "project" | "agent" | "memory" | "workspace" | "source";
  entityId?: string;
  projectId?: string;
  agentId?: string;
  memoryId?: string;
  [key: string]: unknown;
};

export class ContextConnectionsRequestError extends Error {
  readonly issues: ContextConnectionsIssue[];

  constructor(message: string, issues: ContextConnectionsIssue[] = []) {
    super(message);
    this.name = "ContextConnectionsRequestError";
    this.issues = issues;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIssues(value: unknown): ContextConnectionsIssue[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (issue): issue is ContextConnectionsIssue =>
      isRecord(issue) &&
      typeof issue.code === "string" &&
      typeof issue.message === "string",
  );
}

async function requestPayload<T>(
  gateway: GatewayClient,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  const response = await gateway.request(method, params);
  if (response.ok && response.payload !== undefined) {
    return response.payload as T;
  }

  const payload = isRecord(response.payload) ? response.payload : undefined;
  throw new ContextConnectionsRequestError(
    (typeof payload?.message === "string" ? payload.message : undefined) ??
      response.error?.message ??
      `Request ${method} failed`,
    parseIssues(payload?.issues),
  );
}

export function inspectContextConnections(
  gateway: GatewayClient,
  request: ContextConnectionsInspectRequest,
): Promise<ContextConnectionsInspectResponse> {
  return requestPayload(
    gateway,
    "context_connections.inspect",
    request as Record<string, unknown>,
  );
}

export function inspectContextConnectionEntityProjects(
  gateway: GatewayClient,
  request: ContextConnectionsEntityProjectsRequest,
): Promise<ContextConnectionsEntityProjectsResponse> {
  return requestPayload(
    gateway,
    "context_connections.entity_projects",
    request,
  );
}

export function previewContextConnections(
  gateway: GatewayClient,
  request: { project: string; agentId: string },
): Promise<ContextConnectionsPreviewResponse> {
  return requestPayload(
    gateway,
    "context_connections.preview",
    request,
  );
}

export function bulkUpdateContextConnections(
  gateway: GatewayClient,
  request: ContextConnectionsBulkUpdateRequest,
): Promise<ContextConnectionsBulkUpdateResponse> {
  return requestPayload(
    gateway,
    "context_connections.bulk_update",
    request as Record<string, unknown>,
  );
}

export function updateKnowledgeInheritance(
  gateway: GatewayClient,
  request: ContextConnectionsInheritanceUpdateRequest,
): Promise<ContextConnectionsInheritanceUpdateResponse> {
  return requestPayload(
    gateway,
    "context_connections.inheritance_update",
    request as Record<string, unknown>,
  );
}

const contextConnectionsKeys = {
  all: ["context-connections"] as const,
  project: (project: string) =>
    ["context-connections", project] as const,
  inspect: (request: Omit<ContextConnectionsInspectRequest, "cursor">) =>
    [
      "context-connections",
      request.project,
      "inspect",
      request.kind,
      request.membership ?? "all",
      request.query ?? "",
      request.agentId ?? "",
      request.limit ?? 50,
    ] as const,
  preview: (project: string, agentId: string) =>
    ["context-connections", project, "preview", agentId] as const,
};

export function useContextConnectionsInspect(
  request: Omit<ContextConnectionsInspectRequest, "cursor">,
  options: { enabled?: boolean } = {},
) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();

  return useInfiniteQuery({
    queryKey: contextConnectionsKeys.inspect(request),
    initialPageParam: "",
    queryFn: ({ pageParam }) =>
      inspectContextConnections(gateway, {
        ...request,
        cursor: pageParam || undefined,
      }),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: options.enabled !== false && status === "connected",
    staleTime: 5_000,
    retry: 1,
  });
}

export function useContextConnectionsPreview(
  project: string,
  agentId: string | null,
) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();

  return useQuery({
    queryKey: contextConnectionsKeys.preview(project, agentId ?? ""),
    queryFn: () =>
      previewContextConnections(gateway, {
        project,
        agentId: agentId!,
      }),
    enabled: status === "connected" && Boolean(agentId),
    staleTime: 5_000,
    retry: 1,
  });
}

export function useContextConnectionsBulkMutation(project: string) {
  const gateway = useGateway();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (request: ContextConnectionsBulkUpdateRequest) =>
      bulkUpdateContextConnections(gateway, request),
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: contextConnectionsKeys.project(project),
      }),
  });
}

/**
 * The inheritance write. A change at one level is a change for every project
 * below it, so it refreshes the project and each one the runtime names.
 */
export function useKnowledgeInheritanceMutation(project: string) {
  const gateway = useGateway();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (request: Omit<ContextConnectionsInheritanceUpdateRequest, "project">) =>
      updateKnowledgeInheritance(gateway, { ...request, project }),
    onSuccess: (result) =>
      Promise.all(
        [...new Set([project, ...result.affectedProjectIds])].map((projectId) =>
          queryClient.invalidateQueries({
            queryKey: contextConnectionsKeys.project(projectId),
          }),
        ),
      ),
  });
}

/**
 * A move in the project tree can change what any project gets from above and
 * which projects have sub-projects, so every page refreshes on one.
 */
function isParentMove(payload: unknown): boolean {
  return isRecord(payload) && payload.action === "parent_set";
}

export function useContextConnectionsEventRefresh(project: string): void {
  const gateway = useGateway();
  const queryClient = useQueryClient();
  const invalidateProject = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: contextConnectionsKeys.project(project),
    });
  }, [project, queryClient]);

  useEffect(
    () =>
      gateway.on("projects.updated", (payload) => {
        if (isParentMove(payload)) {
          invalidateProject();
          return;
        }
        const event = isRecord(payload) ? payload : {};
        const directProjectId =
          typeof event.projectId === "string" ? event.projectId : null;
        const linkedProjectIds =
          event.action === "link" && Array.isArray(event.projectIds)
            ? event.projectIds.filter(
                (projectId): projectId is string => typeof projectId === "string",
              )
            : [];
        const scopedProjectIds = [
          ...(directProjectId ? [directProjectId] : []),
          ...linkedProjectIds,
        ];
        if (
          scopedProjectIds.length > 0 &&
          !scopedProjectIds.includes(project)
        ) {
          return;
        }
        invalidateProject();
      }),
    [gateway, invalidateProject, project],
  );

  useOrchestrationEvents(
    useCallback(
      (event) => {
        if (event.type === "context_connections.updated") {
          const projectIds = Array.isArray(event.payload?.projectIds)
            ? event.payload.projectIds.filter(
                (projectId): projectId is string => typeof projectId === "string",
              )
            : [];
          if (projectIds.length > 0 && !projectIds.includes(project)) return;
        } else if (event.type === "projects.updated") {
          if (isParentMove(event.payload)) {
            invalidateProject();
            return;
          }
          const payloadProjectIds = Array.isArray(event.payload?.projectIds)
            ? event.payload.projectIds.filter(
                (projectId): projectId is string => typeof projectId === "string",
              )
            : [];
          const payloadProjectId =
            typeof event.payload?.projectId === "string"
              ? event.payload.projectId
              : null;
          const scopedProjectIds = [
            ...(event.entityId && event.entityId !== "all" && event.entityId !== "*"
              ? [event.entityId]
              : []),
            ...(payloadProjectId ? [payloadProjectId] : []),
            ...payloadProjectIds,
          ];
          if (
            scopedProjectIds.length > 0 &&
            !scopedProjectIds.includes(project)
          ) {
            return;
          }
        } else if (
          event.type !== "memory_systems.updated" &&
          event.type !== "agents.updated" &&
          event.type !== "workspace.updated" &&
          event.type !== "workspace.deleted" &&
          event.type !== "skills.updated"
        ) {
          return;
        }
        invalidateProject();
      },
      [invalidateProject, project],
    ),
  );
}
