import { Buffer } from "node:buffer";
import type { AgentExecutionKind } from "../canon/agent-execution-kind.js";
import type { KeptMissingSource } from "../context-sources/kept-source.js";
import { sourceKindManageableAsProjectConnection } from "../knowledge/context-source-resolver.js";
import { resolveMemorySystemAccess } from "../knowledge/memory-system-access.js";
import { unreachableResourceIssues } from "./caller-reach.js";
import {
  inheritedCovers,
  knowledgeMembershipMatches,
  knowledgeRowState,
  knowledgeTotals,
  parseInheritanceUpdate,
  passOnField,
  sortKnowledgeItems,
  type ConnectionInheritanceUpdate,
  type ConnectionInheritanceUpdateResult,
  type ConnectionInheritedItem,
  type KnowledgeItemKind,
  type KnowledgeRowState,
  toConnectionsError,
} from "./inheritance.js";
import {
  CONTEXT_CONNECTION_ENTITY_KINDS,
  CONTEXT_CONNECTION_KINDS,
  CONTEXT_CONNECTION_MEMBERSHIP_FILTERS,
  ContextConnectionsError,
  type ContextConnectionBulkResult,
  type ContextConnectionBulkSummary,
  type ContextConnectionInspectItem,
  type ContextConnectionLinkPolicy,
  type ContextConnectionProject,
  type ContextConnectionsBulkUpdateInput,
  type ContextConnectionsBulkUpdateResult,
  type ContextConnectionsCallContext,
  type ContextConnectionsEntityProjectsInput,
  type ContextConnectionsEntityProjectsResult,
  type ContextConnectionsInheritanceUpdateInput,
  type ContextConnectionsInheritanceUpdateResult,
  type ContextConnectionsInspectInput,
  type ContextConnectionsInspectResult,
  type ContextConnectionsPreviewInput,
  type ContextConnectionsPreviewResult,
  type ContextConnectionsValidationIssue,
  type ContextPreviewResource,
  type ContextPreviewSourceItem,
  type ContextPreviewUnavailableItem,
  type ContextSourceResolution,
} from "./types.js";

type Awaitable<T> = T | Promise<T>;

export type ConnectionAccessEntry = { r: boolean; w: boolean; s: boolean };
export type ConnectionAccessJson = {
  audience: "internal" | "public";
  owners: string[];
  agents: Record<string, ConnectionAccessEntry>;
};

export type ConnectionProjectRecord = ContextConnectionProject;
export type ConnectionProjectLink = {
  entityId: string;
  access: ContextConnectionLinkPolicy;
  projectAccess?: ContextConnectionLinkPolicy | null;
  globalAccess?: ContextConnectionLinkPolicy | null;
  mutable?: boolean;
  relation?: "direct" | "inherited";
  global?: boolean;
};
export type ConnectionProjectSourceLink = {
  sourceId: string;
  mutable?: boolean;
  relation?: "direct" | "inherited";
};
export type ConnectionAgentRecord = {
  id: string;
  name: string;
  description: string | null;
  /**
   * What executes this agent's turns, as the canon resolved it from its entry.
   *
   * Absent when the entry names a kind this build cannot read. A reader must
   * not take the absence as "runs here": undescribed is a third answer.
   */
  executionKind?: AgentExecutionKind;
};
export type ConnectionMemoryRecord = {
  /** The registry id (`memory-space-registry/registry.ts`). */
  id: string;
  /** The instance's own, connected from an account, or a repository space (connected from an account too). */
  kind?: "instance" | "connected" | "repository";
  slug?: string;
  /** Its memory space ref (`memory-space-registry/ref.ts`), the name every output gives it; absent when it has none here. */
  ref?: string;
  /** The repository indexed by a repository space, when known. */
  repository?: { owner: string; repo: string; branch?: string };
  name: string;
  description: string | null;
  spaceKind: "agent" | "shared";
  ownerAgentId: string | null;
  audience: "internal" | "public";
  access: ConnectionAccessJson;
  sourceId: string | null;
};
export type ConnectionWorkspaceRecord = {
  id: string;
  name: string;
  description: string | null;
  kind: "workspace" | "agent" | "files";
  agentId?: string;
  memorySpaceIds: string[];
  foldAttached: boolean;
  sourceId: string | null;
};
export type ConnectionSourceRecord = {
  id: string;
  type: "fold";
  name: string;
  description: string | null;
  custom: boolean;
  resourceDerived: boolean;
  /** The source sits on a Fold endpoint this instance registers, so it is
   *  connectable with the instance's own credential and no capture. */
  instanceEndpoint: boolean;
  /** Whether its Fold project still exists, as the availability sweep last
   *  found it (#700). Absent reads as `ok`, the same convention the source
   *  policy uses, so a port that does not classify availability behaves as it
   *  did before the column existed. */
  availability?: "ok" | "missing" | "unreachable";
  availabilityCheckedAt?: string | null;
  availabilityReason?: string | null;
};
export type ConnectionProjectSkillRecord = {
  name: string;
  library: "skills" | "skill-data";
  visibility: "force" | "hint" | "search" | "routed";
};

export type ContextSourceSelection = { kind: "automatic" } | { kind: "explicit"; sourceIds: readonly string[] };

export type ContextConnectionsServiceDependencies = {
  defaultProjectId: string;
  primaryAgentId: string;
  passthroughAgentId: string;
  sourceLimit: number;
  resolveProject(value: string): Awaitable<string>;
  listProjects(): Awaitable<ConnectionProjectRecord[]>;
  listProjectLinks(projectId: string, entityType: "agent" | "memory" | "workspace"): Awaitable<ConnectionProjectLink[]>;
  listProjectsForEntity(
    entityType: "agent" | "memory" | "workspace",
    entityId: string,
  ): Awaitable<ConnectionProjectRecord[]>;
  /**
   * Why a member may not change what a project holds, or undefined: the
   * harness rules' answer (`agents/harness-permissions`,
   * `harnessProjectChangeRefusal`), which holds a harness agent to a `manage`
   * link. Asked for every changing action.
   */
  projectChangeRefusal(agentId: string, projectId: string): Awaitable<string | undefined>;
  setEntityProjects(
    entityType: "agent" | "memory" | "workspace",
    entityId: string,
    projectIds: string[],
  ): Awaitable<void>;
  setProjectResourceLink(
    entityType: "memory" | "workspace",
    entityId: string,
    projectId: string,
    linkPolicy: ContextConnectionLinkPolicy,
  ): Awaitable<void>;
  deleteProjectResourceLink(
    entityType: "memory" | "workspace",
    entityId: string,
    projectId: string,
  ): Awaitable<boolean>;
  setGlobalResourceLink(
    entityType: "memory" | "workspace",
    entityId: string,
    enabled: boolean,
    linkPolicy: ContextConnectionLinkPolicy,
    confirmGlobalWrite: boolean,
  ): Awaitable<void>;
  getGlobalResourceLink(
    entityType: "memory" | "workspace",
    entityId: string,
  ): Awaitable<{
    enabled: boolean;
    linkPolicy: ContextConnectionLinkPolicy;
  }>;
  listAgents(): Awaitable<ConnectionAgentRecord[]>;
  isAgentJailed(agentId: string): Awaitable<boolean>;
  listMemories(): Awaitable<ConnectionMemoryRecord[]>;
  /**
   * The registry id of the memory space a caller names: by that id, or in an
   * older form the registry accepts (a slug, a connected space's Fold source
   * id). Null names nothing. Absent in a port with one id per space.
   */
  resolveMemoryId?(value: string): Awaitable<string | null>;
  listWorkspaces(): Awaitable<ConnectionWorkspaceRecord[]>;
  listSources(): Awaitable<ConnectionSourceRecord[]>;
  listProjectSkills(projectId: string): Awaitable<ConnectionProjectSkillRecord[]>;
  listProjectSourceLinks(projectId: string): Awaitable<ConnectionProjectSourceLink[]>;
  getProjectDirectSourceIds(projectId: string): Awaitable<string[]>;
  setProjectSourceIds(projectId: string, sourceIds: string[]): Awaitable<void>;
  resolveSources(
    agentId: string,
    projectId: string,
    sources: readonly ConnectionSourceRecord[],
    selection: ContextSourceSelection,
  ): Awaitable<ContextSourceResolution>;
  emitUpdated(projectIds: string[], payload: Record<string, unknown>): Awaitable<void>;
  /** Delete every source row the availability sweep has found missing, and the
   *  project links that go with it (#700). Returns what it removed. */
  removeStaleSources(): Awaitable<ContextConnectionsRemovedSource[]>;
  /** The missing sources that stay, with the Workspace or Memory Space each is the index of. */
  listKeptMissingSources?(): Awaitable<KeptMissingSource[]>;
  /**
   * Project parents (private-repo/1p/plans/projects/sections/07-project-parents.md). Every item that
   * reaches the project from above, removed ones included, nearest first.
   * Absent in a port that predates parents: nothing is inherited.
   */
  listInheritedKnowledge?(projectId: string, itemType: KnowledgeItemKind): Awaitable<ConnectionInheritedItem[]>;
  /** Whether the project has sub-projects, which is when rows carry `passOn`. */
  hasSubProjects?(projectId: string): Awaitable<boolean>;
  /** The items this project does not pass on to its sub-projects. */
  listPassOnOff?(projectId: string, itemType: KnowledgeItemKind): Awaitable<string[]>;
  /** The items this project's searches reach only when a call names them (its setting or a level above's). */
  listNamedOnly?(projectId: string, itemType: KnowledgeItemKind): Awaitable<string[]>;
  /** The items a level above sets to be searched only when named, each with the nearest such project. */
  listNamedAbove?(
    projectId: string,
    itemType: KnowledgeItemKind,
  ): Awaitable<Array<{ itemId: string; projectId: string; projectName: string }>>;
  /** Write one project's pass-on or inherited-access setting; throws the project refusal codes. */
  updateInheritance?(input: ConnectionInheritanceUpdate): Awaitable<ConnectionInheritanceUpdateResult>;
};

export type ContextConnectionsRemovedSource = {
  id: string;
  name: string;
  reason: string | null;
  since: string | null;
  projectIds: string[];
};

export type ContextConnectionsRemoveStaleResult = {
  removed: ContextConnectionsRemovedSource[];
  kept: KeptMissingSource[];
};

export type ContextConnectionsService = {
  entityProjects(
    input: ContextConnectionsEntityProjectsInput,
    context: ContextConnectionsCallContext,
  ): Promise<ContextConnectionsEntityProjectsResult>;
  inspect(
    input: ContextConnectionsInspectInput,
    context: ContextConnectionsCallContext,
  ): Promise<ContextConnectionsInspectResult>;
  preview(
    input: ContextConnectionsPreviewInput,
    context: ContextConnectionsCallContext,
  ): Promise<ContextConnectionsPreviewResult>;
  bulkUpdate(
    input: ContextConnectionsBulkUpdateInput,
    context: ContextConnectionsCallContext,
  ): Promise<ContextConnectionsBulkUpdateResult>;
  removeStaleSources(context: ContextConnectionsCallContext): Promise<ContextConnectionsRemoveStaleResult>;
  inheritanceUpdate(
    input: ContextConnectionsInheritanceUpdateInput,
    context: ContextConnectionsCallContext,
  ): Promise<ContextConnectionsInheritanceUpdateResult>;
};

const DEFAULT_PAGE_SIZE = 30;
const MAX_PAGE_SIZE = 100;
const MAX_SELECTED_ENTITIES = 500;

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The code a refusal from the attach path or a store carries, passed through rather than replaced by a generic one. */
function errorCode(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[a-z][a-z0-9_]{2,}$/.test(code) ? code : fallback;
}

/**
 * A connected memory's places (where it is attached, its access there, every
 * project, how a project searches it) change only on the operator's pages and
 * through the main agent's owner-only `memory_accounts` (operator ruling for
 * the memory space registry lane, 2026-11-20): this service's page calls come
 * as `ui`, and an agent's `context_connections` call names its agent.
 */
function operatorCall(context: ContextConnectionsCallContext): boolean {
  return context.actor === "ui" && !context.callerAgentId;
}

function connectedMemoryRefusal(memory: { id: string; name: string }): string {
  return `${memory.name} (${JSON.stringify(memory.id)}) is a memory connected from a memory account, so where it is used, its access and how it is searched change only on the Memories page, or through memory_accounts action=update source=${JSON.stringify(memory.id)} (the main agent's tool). Ask the operator, or main, to change it.`;
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const id = value.trim();
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    out.push(id);
  }
  return out;
}

function normalizeIds(value: unknown, field: string, issues: ContextConnectionsValidationIssue[]): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    issues.push({ code: "invalid_selection", message: `${field} must be an array.` });
    return [];
  }
  const strings: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) {
      issues.push({ code: "invalid_selection_id", message: `${field} contains an invalid id.` });
      continue;
    }
    strings.push(item);
  }
  return uniqueStrings(strings);
}

function dedupeIssues(issues: ContextConnectionsValidationIssue[]): ContextConnectionsValidationIssue[] {
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const key = JSON.stringify(issue);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function throwValidation(issues: ContextConnectionsValidationIssue[]): never {
  const deduped = dedupeIssues(issues);
  throw new ContextConnectionsError(
    "validation_failed",
    deduped[0]?.message ?? "The context connection request is invalid.",
    deduped,
  );
}

function appendValidationError(
  issues: ContextConnectionsValidationIssue[],
  error: ContextConnectionsError,
  projectId?: string,
): void {
  if (error.issues.length > 0) {
    issues.push(...error.issues);
    return;
  }
  issues.push({
    code: error.code,
    message: error.message,
    ...(projectId ? { projectId } : {}),
  });
}

function linkMembership(
  link:
    | {
        mutable?: boolean;
        relation?: "direct" | "inherited";
        access?: ContextConnectionLinkPolicy;
        projectAccess?: ContextConnectionLinkPolicy | null;
        globalAccess?: ContextConnectionLinkPolicy | null;
        global?: boolean;
      }
    | undefined,
): {
  linked: boolean;
  membership: "direct" | "inherited" | "available";
  mutable: boolean;
  linkPolicy: ContextConnectionLinkPolicy;
  projectLinkPolicy: ContextConnectionLinkPolicy | null;
  globalLinkPolicy: ContextConnectionLinkPolicy | null;
  global: boolean;
} {
  if (!link) {
    return {
      linked: false,
      membership: "available",
      mutable: true,
      linkPolicy: "use",
      projectLinkPolicy: null,
      globalLinkPolicy: null,
      global: false,
    };
  }
  const membership = link.relation ?? (link.mutable === false ? "inherited" : "direct");
  const projectLinkPolicy = link.projectAccess ?? (membership === "direct" ? (link.access ?? "use") : null);
  const globalLinkPolicy = link.globalAccess ?? (link.global === true ? (link.access ?? "use") : null);
  return {
    linked: true,
    membership,
    mutable: link.mutable !== false && membership !== "inherited",
    linkPolicy: projectLinkPolicy ?? globalLinkPolicy ?? link.access ?? "use",
    projectLinkPolicy,
    globalLinkPolicy,
    global: link.global === true,
  };
}

const ALWAYS_AVAILABLE = [
  { provider: "fts5" as const, label: "Local keyword index" },
  { provider: "skills" as const, label: "Skills" },
  { provider: "tools" as const, label: "Tools" },
  { provider: "flows" as const, label: "Flows" },
  { provider: "triggers" as const, label: "Triggers" },
  { provider: "forge_templates" as const, label: "Agent templates" },
  { provider: "agents" as const, label: "Agents" },
];

function searchable(item: ContextConnectionInspectItem, query: string): boolean {
  if (!query) {
    return true;
  }
  const haystack = [item.id, item.name, item.description ?? ""];
  if (item.entityType === "memory") {
    haystack.push(item.audience, ...item.owners);
  }
  if (item.entityType === "workspace") {
    haystack.push(item.workspaceKind ?? "", item.agentId ?? "");
  }
  return haystack.join("\n").toLocaleLowerCase().includes(query);
}

function isStandaloneWorkspace(workspace: ConnectionWorkspaceRecord): boolean {
  return workspace.kind === "workspace" && !workspace.agentId && workspace.memorySpaceIds.length === 0;
}

type CursorPayload = { v: 1; offset: number; signature: string };

function encodeCursor(offset: number, signature: string): string {
  const payload: CursorPayload = { v: 1, offset, signature };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | undefined, signature: string): number {
  if (!cursor) {
    return 0;
  }
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<CursorPayload>;
    if (parsed.v !== 1 || !Number.isInteger(parsed.offset) || (parsed.offset ?? -1) < 0) {
      throw new Error("invalid");
    }
    if (parsed.signature !== signature) {
      throw new ContextConnectionsError("cursor_scope_mismatch", "This cursor belongs to a different connection list.");
    }
    return parsed.offset!;
  } catch (error) {
    if (error instanceof ContextConnectionsError) {
      throw error;
    }
    throw new ContextConnectionsError("invalid_cursor", "The connection-list cursor is invalid.");
  }
}

function effectiveAccess(
  memory: ConnectionMemoryRecord,
  agentId: string,
  state: Pick<KnowledgeRowState, "projectLinkPolicy" | "globalLinkPolicy">,
): {
  agentId: string;
  owner: boolean;
  via: "owner" | "named" | "legacy_owner" | "project" | "global" | "none";
  read: boolean;
  write: boolean;
  search: boolean;
} {
  const access = resolveMemorySystemAccess({
    agentId,
    spaceKind: memory.spaceKind,
    ownerAgentId: memory.ownerAgentId,
    access: memory.access,
    policy: {
      projectLinked: state.projectLinkPolicy !== null,
      projectWrite: state.projectLinkPolicy === "manage",
      global: state.globalLinkPolicy !== null,
      globalWrite: state.globalLinkPolicy === "manage",
    },
  });
  const via = access.primaryOwner
    ? "owner"
    : access.legacyNamedOverlay
      ? "named"
      : access.legacyOwnerOverlay
        ? "legacy_owner"
        : state.projectLinkPolicy !== null
          ? "project"
          : state.globalLinkPolicy !== null
            ? "global"
            : "none";
  return {
    agentId,
    owner: access.primaryOwner,
    via,
    read: access.read,
    write: access.write,
    search: access.search,
  };
}

function sameIdSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id) => right.includes(id));
}

function summarize(results: readonly ContextConnectionBulkResult[]): ContextConnectionBulkSummary {
  return {
    total: results.length,
    updated: results.filter((result) => result.status === "updated").length,
    unchanged: results.filter((result) => result.status === "unchanged").length,
    failed: results.filter((result) => result.status === "failed").length,
  };
}

export function createContextConnectionsService(
  dependencies: ContextConnectionsServiceDependencies,
): ContextConnectionsService {
  const deps = dependencies;

  /** A memory space as the caller named it, as its registry id; a name the registry does not know stays as given, and is refused as not found. */
  async function canonicalMemoryIds(ids: readonly string[]): Promise<string[]> {
    if (!deps.resolveMemoryId) {
      return [...ids];
    }
    return uniqueStrings(await Promise.all(ids.map(async (id) => (await deps.resolveMemoryId?.(id)) ?? id)));
  }

  async function requireProjectAccess(
    projectId: string,
    context: ContextConnectionsCallContext,
    intent: "read" | "change",
  ): Promise<void> {
    if (!context.requireProjectAccess) {
      return;
    }
    if (!context.callerAgentId) {
      throw new ContextConnectionsError(
        "caller_identity_required",
        "A caller agent identity is required to manage context connections.",
      );
    }
    if (context.callerAgentId === deps.passthroughAgentId) {
      throw new ContextConnectionsError(
        "passthrough_agent_not_manageable",
        "The passthrough agent cannot manage context connections.",
      );
    }
    const memberships = await deps.listProjectsForEntity("agent", context.callerAgentId);
    if (!memberships.some((project) => project.id === projectId)) {
      throw new ContextConnectionsError(
        "project_access_denied",
        `Agent ${context.callerAgentId} cannot manage this project.`,
        [
          {
            code: "project_access_denied",
            message: `Agent ${context.callerAgentId} cannot manage this project.`,
            entityType: "project",
            entityId: projectId,
            projectId,
            agentId: context.callerAgentId,
          },
        ],
      );
    }
    // Membership is enough to read; to change, a harness agent needs a manage link (security review of lane H, H1).
    const refusal = intent === "change" ? await deps.projectChangeRefusal(context.callerAgentId, projectId) : undefined;
    if (refusal) {
      const message = refusal;
      throw new ContextConnectionsError("project_access_denied", message, [
        {
          code: "project_access_denied",
          message,
          entityType: "project",
          entityId: projectId,
          projectId,
          agentId: context.callerAgentId,
        },
      ]);
    }
  }

  async function resolveSingleProject(
    value: string | undefined,
    context: ContextConnectionsCallContext,
    intent: "read" | "change",
  ): Promise<ConnectionProjectRecord> {
    const requested = cleanString(value) || cleanString(context.currentProjectId);
    if (!requested) {
      throw new ContextConnectionsError("project_required", "A project is required.");
    }
    let projectId: string;
    try {
      projectId = await deps.resolveProject(requested);
    } catch (error) {
      throw new ContextConnectionsError("project_not_found", errorMessage(error));
    }
    const project = (await deps.listProjects()).find((candidate) => candidate.id === projectId);
    if (!project) {
      throw new ContextConnectionsError("project_not_found", "Project not found.");
    }
    await requireProjectAccess(projectId, context, intent);
    return project;
  }

  /** What reaches the project from above, and its pass-on switches when it has sub-projects. */
  async function inheritanceFor(
    projectId: string,
    itemType: KnowledgeItemKind,
  ): Promise<{
    inherited: Map<string, ConnectionInheritedItem>;
    passOnOff: Set<string> | null;
    namedOnly: Set<string>;
    namedAbove: Map<string, { projectId: string; projectName: string }>;
  }> {
    const [inherited, hasSubProjects, namedOnly, namedAbove] = await Promise.all([
      deps.listInheritedKnowledge ? deps.listInheritedKnowledge(projectId, itemType) : [],
      deps.hasSubProjects ? deps.hasSubProjects(projectId) : false,
      deps.listNamedOnly ? deps.listNamedOnly(projectId, itemType) : [],
      deps.listNamedAbove ? deps.listNamedAbove(projectId, itemType) : [],
    ]);
    const passOnOff =
      hasSubProjects && deps.listPassOnOff ? new Set(await deps.listPassOnOff(projectId, itemType)) : null;
    return {
      inherited: new Map(inherited.map((item) => [item.itemId, item])),
      passOnOff,
      namedOnly: new Set(namedOnly),
      namedAbove: new Map(
        namedAbove.map((entry) => [entry.itemId, { projectId: entry.projectId, projectName: entry.projectName }]),
      ),
    };
  }

  /**
   * How searches use a reachable row: on every call, or only when named, and
   * the project above that set it named when one did, since this project
   * cannot make it automatic then. Absent on an unconnected row.
   */
  function searchModeField(
    state: { linked: boolean },
    itemId: string,
    inheritance: {
      namedOnly: ReadonlySet<string>;
      namedAbove: ReadonlyMap<string, { projectId: string; projectName: string }>;
    },
  ) {
    if (!state.linked) {
      return {};
    }
    const from = inheritance.namedAbove.get(itemId);
    if (from) {
      return { searchMode: "named" as const, searchModeFrom: from };
    }
    return { searchMode: inheritance.namedOnly.has(itemId) ? ("named" as const) : ("auto" as const) };
  }

  async function inspect(
    input: ContextConnectionsInspectInput,
    context: ContextConnectionsCallContext,
  ): Promise<ContextConnectionsInspectResult> {
    if (!(CONTEXT_CONNECTION_KINDS as readonly string[]).includes(input.kind)) {
      throw new ContextConnectionsError("invalid_kind", "Unknown connection-list kind.");
    }
    const membership = input.membership ?? "all";
    if (!(CONTEXT_CONNECTION_MEMBERSHIP_FILTERS as readonly string[]).includes(membership)) {
      throw new ContextConnectionsError("invalid_membership_filter", "Unknown membership filter.");
    }
    const project = await resolveSingleProject(input.project, context, "read");
    const query = cleanString(input.query).toLocaleLowerCase();
    const requestedLimit = input.limit ?? DEFAULT_PAGE_SIZE;
    if (!Number.isInteger(requestedLimit) || requestedLimit < 1) {
      throw new ContextConnectionsError("invalid_limit", "limit must be a positive integer.");
    }
    const limit = Math.min(requestedLimit, MAX_PAGE_SIZE);
    const signature = JSON.stringify([project.id, input.kind, membership, query, cleanString(input.agentId), limit]);
    const offset = decodeCursor(input.cursor, signature);
    let items: ContextConnectionInspectItem[];

    if (input.kind === "agents") {
      const [agents, links] = await Promise.all([deps.listAgents(), deps.listProjectLinks(project.id, "agent")]);
      const linksById = new Map(links.map((link) => [link.entityId, link]));
      items = await Promise.all(
        agents
          .filter((agent) => agent.id !== deps.passthroughAgentId)
          .map(async (agent) => {
            const link = linksById.get(agent.id);
            const state = linkMembership(link);
            return {
              entityType: "agent" as const,
              id: agent.id,
              name: agent.name,
              description: agent.description,
              linked: state.linked,
              membership: state.membership,
              membershipMutable: state.mutable,
              sandboxed: await deps.isAgentJailed(agent.id),
              ...(agent.executionKind ? { executionKind: agent.executionKind } : {}),
            };
          }),
      );
    } else if (input.kind === "memory_spaces") {
      const [memories, links, agents, inheritance] = await Promise.all([
        deps.listMemories(),
        deps.listProjectLinks(project.id, "memory"),
        input.agentId ? deps.listAgents() : Promise.resolve([]),
        inheritanceFor(project.id, "memory"),
      ]);
      const agentId = cleanString(input.agentId);
      if (agentId && (agentId === deps.passthroughAgentId || !agents.some((agent) => agent.id === agentId))) {
        throw new ContextConnectionsError("agent_not_found", `Agent ${agentId} was not found.`);
      }
      const linksById = new Map(links.map((link) => [link.entityId, link]));
      items = memories
        .filter((memory) => memory.spaceKind === "shared")
        .map((memory) => {
          const link = linksById.get(memory.id);
          const state = knowledgeRowState(linkMembership(link), inheritance.inherited.get(memory.id));
          return {
            entityType: "memory" as const,
            id: memory.id,
            ...(memory.kind ? { kind: memory.kind } : {}),
            ...(memory.slug ? { slug: memory.slug } : {}),
            ...(memory.ref ? { ref: memory.ref } : {}),
            name: memory.name,
            description: memory.description,
            audience: memory.audience,
            owners: [...memory.access.owners],
            linked: state.linked,
            membership: state.membership,
            membershipMutable: state.mutable,
            linkPolicy: state.linkPolicy,
            globalLinkPolicy: state.globalLinkPolicy,
            global: state.global,
            sourceId: memory.sourceId,
            binding: memory.sourceId ? ("bound" as const) : ("missing" as const),
            ...(agentId ? { access: effectiveAccess(memory, agentId, state) } : {}),
            ...(state.fromProject ? { fromProject: state.fromProject } : {}),
            ...passOnField(state, memory.id, inheritance.passOnOff),
            ...searchModeField(state, memory.id, inheritance),
          };
        });
    } else if (input.kind === "workspaces") {
      const [workspaces, links, inheritance] = await Promise.all([
        deps.listWorkspaces(),
        deps.listProjectLinks(project.id, "workspace"),
        inheritanceFor(project.id, "workspace"),
      ]);
      const linksById = new Map(links.map((link) => [link.entityId, link]));
      items = workspaces.filter(isStandaloneWorkspace).map((workspace) => {
        const link = linksById.get(workspace.id);
        const state = knowledgeRowState(linkMembership(link), inheritance.inherited.get(workspace.id));
        return {
          entityType: "workspace" as const,
          id: workspace.id,
          name: workspace.name,
          description: workspace.description,
          workspaceKind: workspace.kind,
          ...(workspace.agentId ? { agentId: workspace.agentId } : {}),
          linked: state.linked,
          membership: state.membership,
          membershipMutable: state.mutable,
          linkPolicy: state.linkPolicy,
          globalLinkPolicy: state.globalLinkPolicy,
          global: state.global,
          sourceId: workspace.sourceId,
          binding: workspace.sourceId
            ? ("bound" as const)
            : workspace.foldAttached
              ? ("source_unavailable" as const)
              : ("not_attached" as const),
          ...(state.fromProject ? { fromProject: state.fromProject } : {}),
          ...passOnField(state, workspace.id, inheritance.passOnOff),
          ...searchModeField(state, workspace.id, inheritance),
        };
      });
    } else {
      const [sources, , , sourceLinks, inheritance] = await Promise.all([
        deps.listSources(),
        deps.listMemories(),
        deps.listWorkspaces(),
        deps.listProjectSourceLinks(project.id),
        inheritanceFor(project.id, "source"),
      ]);
      const linksById = new Map(sourceLinks.map((link) => [link.sourceId, link]));
      items = sources
        // The same KIND predicate the source policy applies: added by hand, or
        // a project on one of this instance's own Fold endpoints. Availability
        // is reported per row rather than filtered on, so a stale source is
        // visible and removable instead of silently absent (#700).
        .filter((source) => sourceKindManageableAsProjectConnection(source) && !source.resourceDerived)
        .map((source) => {
          const state = knowledgeRowState(
            linkMembership(linksById.get(source.id)),
            inheritance.inherited.get(source.id),
          );
          return {
            entityType: "source" as const,
            id: source.id,
            name: source.name,
            description: source.description,
            sourceType: source.type,
            linked: state.linked,
            membership: state.membership,
            // A source whose project has gone stays listed and stays mutable:
            // seeing it and being able to unlink or remove it is the whole
            // point of showing the state rather than hiding the row (#700).
            membershipMutable: state.mutable,
            availability: source.availability ?? "ok",
            ...(source.availabilityReason ? { availabilityReason: source.availabilityReason } : {}),
            ...(source.availabilityCheckedAt ? { availabilitySince: source.availabilityCheckedAt } : {}),
            ...(state.fromProject ? { fromProject: state.fromProject } : {}),
            ...passOnField(state, source.id, inheritance.passOnOff),
            ...searchModeField(state, source.id, inheritance),
          };
        });
    }

    const filtered = sortKnowledgeItems(
      items.filter((item) => knowledgeMembershipMatches(item, membership)).filter((item) => searchable(item, query)),
    );
    const page = filtered.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    return {
      project,
      kind: input.kind,
      membership,
      query,
      items: page,
      total: filtered.length,
      totals: knowledgeTotals(items),
      nextCursor: nextOffset < filtered.length ? encodeCursor(nextOffset, signature) : null,
    };
  }

  async function entityProjects(
    input: ContextConnectionsEntityProjectsInput,
  ): Promise<ContextConnectionsEntityProjectsResult> {
    if (!(CONTEXT_CONNECTION_ENTITY_KINDS as readonly string[]).includes(input.kind)) {
      throw new ContextConnectionsError(
        "invalid_entity_kind",
        "Entity projects supports agents, memory_spaces, and workspaces.",
      );
    }
    const named = cleanString(input.entityId);
    if (!named) {
      throw new ContextConnectionsError("entity_id_required", "entityId is required.");
    }
    const entityId = input.kind === "memory_spaces" ? (await canonicalMemoryIds([named]))[0] : named;

    const ownerResult = (
      owner: ContextConnectionsEntityProjectsResult["owner"],
    ): ContextConnectionsEntityProjectsResult => ({
      kind: input.kind,
      entityId,
      projectIds: [],
      lockedProjectIds: [],
      membershipMutable: false,
      owner,
    });

    let entityType: "agent" | "memory" | "workspace";
    let sandboxed: boolean | undefined;
    if (input.kind === "agents") {
      const agents = await deps.listAgents();
      if (!agents.some((agent) => agent.id === entityId)) {
        throw new ContextConnectionsError("agent_not_found", `Agent ${entityId} was not found.`);
      }
      entityType = "agent";
      sandboxed = await deps.isAgentJailed(entityId);
    } else if (input.kind === "memory_spaces") {
      const memory = (await deps.listMemories()).find((candidate) => candidate.id === entityId);
      if (!memory) {
        throw new ContextConnectionsError("memory_not_found", `Memory Space ${entityId} was not found.`);
      }
      if (memory.spaceKind === "agent") {
        return ownerResult({
          reason: "agent_memory_follows_agent",
          agentId: memory.ownerAgentId,
        });
      }
      entityType = "memory";
    } else {
      const workspace = (await deps.listWorkspaces()).find((candidate) => candidate.id === entityId);
      if (!workspace) {
        throw new ContextConnectionsError("workspace_not_found", `Workspace ${entityId} was not found.`);
      }
      if (workspace.kind !== "workspace" || workspace.agentId) {
        return ownerResult({
          reason: "agent_workspace_follows_agent",
          agentId: workspace.agentId ?? null,
        });
      }
      if (workspace.memorySpaceIds.length > 0) {
        const memorySpaceId = workspace.memorySpaceIds[0];
        const memory = (await deps.listMemories()).find((candidate) => candidate.id === memorySpaceId);
        return ownerResult({
          reason: "workspace_contains_memory_spaces",
          agentId: memory?.ownerAgentId ?? null,
          memorySpaceId,
        });
      }
      entityType = "workspace";
    }

    const projects = await deps.listProjects();
    const memberships = await Promise.all(
      projects.map(async (project) => {
        const link = (await deps.listProjectLinks(project.id, entityType)).find(
          (candidate) => candidate.entityId === entityId,
        );
        return { projectId: project.id, state: linkMembership(link) };
      }),
    );
    if (entityType === "agent" && (entityId === deps.primaryAgentId || entityId === deps.passthroughAgentId)) {
      const linkedProjectIds = memberships.filter(({ state }) => state.linked).map(({ projectId }) => projectId);
      const projectIds =
        entityId === deps.passthroughAgentId && linkedProjectIds.length === 0
          ? projects.some((project) => project.id === deps.defaultProjectId)
            ? [deps.defaultProjectId]
            : []
          : linkedProjectIds;
      return {
        kind: input.kind,
        entityId,
        projectIds,
        lockedProjectIds: [...projectIds],
        membershipMutable: false,
        sandboxed,
        owner: null,
      };
    }
    const projectIds = memberships.filter(({ state }) => state.linked).map(({ projectId }) => projectId);
    const lockedProjectIds = memberships
      .filter(({ state }) => state.linked && !state.mutable)
      .map(({ projectId }) => projectId);
    return {
      kind: input.kind,
      entityId,
      projectIds,
      lockedProjectIds,
      membershipMutable: projectIds.length === 0 || lockedProjectIds.length < projectIds.length,
      ...(sandboxed !== undefined ? { sandboxed } : {}),
      owner: null,
    };
  }

  async function preview(
    input: ContextConnectionsPreviewInput,
    context: ContextConnectionsCallContext,
  ): Promise<ContextConnectionsPreviewResult> {
    const project = await resolveSingleProject(input.project, context, "read");
    const agentId = cleanString(input.agentId);
    const [
      agents,
      sources,
      memories,
      workspaces,
      agentLinks,
      memoryLinks,
      workspaceLinks,
      projectSourceLinks,
      projectSkills,
    ] = await Promise.all([
      deps.listAgents(),
      deps.listSources(),
      deps.listMemories(),
      deps.listWorkspaces(),
      deps.listProjectLinks(project.id, "agent"),
      deps.listProjectLinks(project.id, "memory"),
      deps.listProjectLinks(project.id, "workspace"),
      deps.listProjectSourceLinks(project.id),
      deps.listProjectSkills(project.id),
    ]);
    if (!agentId || agentId === deps.passthroughAgentId || !agents.some((agent) => agent.id === agentId)) {
      throw new ContextConnectionsError("agent_not_found", `Agent ${agentId || "(missing)"} was not found.`);
    }
    const linkedMemoryIds = new Set(memoryLinks.map((link) => link.entityId));
    for (const memory of memories) {
      if (memory.spaceKind === "agent" && memory.ownerAgentId === agentId) {
        linkedMemoryIds.add(memory.id);
      }
    }
    const linkedWorkspaceIds = new Set(workspaceLinks.map((link) => link.entityId));
    for (const workspace of workspaces) {
      if (workspace.kind === "agent" && workspace.agentId === agentId) {
        linkedWorkspaceIds.add(workspace.id);
      }
    }
    const previewCandidateIds = uniqueStrings([
      ...projectSourceLinks.map((link) => link.sourceId),
      ...memories
        .filter((memory) => linkedMemoryIds.has(memory.id))
        .map((memory) => memory.sourceId)
        .filter((sourceId): sourceId is string => Boolean(sourceId)),
      ...workspaces
        .filter((workspace) => linkedWorkspaceIds.has(workspace.id))
        .map((workspace) => workspace.sourceId)
        .filter((sourceId): sourceId is string => Boolean(sourceId)),
    ]);
    const [automaticResolution, explicitResolution] = await Promise.all([
      deps.resolveSources(agentId, project.id, sources, { kind: "automatic" }),
      deps.resolveSources(agentId, project.id, sources, {
        kind: "explicit",
        sourceIds: previewCandidateIds,
      }),
    ]);

    const sourceById = new Map(sources.map((source) => [source.id, source]));
    const memoryBySourceId = new Map<string, ConnectionMemoryRecord>();
    const resourcesBySource = new Map<string, ContextPreviewResource[]>();
    for (const memory of memories) {
      if (!memory.sourceId) {
        continue;
      }
      if (!memoryBySourceId.has(memory.sourceId)) {
        memoryBySourceId.set(memory.sourceId, memory);
      }
      const resources = resourcesBySource.get(memory.sourceId) ?? [];
      resources.push({ entityType: "memory", entityId: memory.id });
      resourcesBySource.set(memory.sourceId, resources);
    }
    for (const workspace of workspaces) {
      if (!workspace.sourceId) {
        continue;
      }
      const resources = resourcesBySource.get(workspace.sourceId) ?? [];
      resources.push({ entityType: "workspace", entityId: workspace.id });
      resourcesBySource.set(workspace.sourceId, resources);
    }

    const formatMemoryPreviewName = (memory: ConnectionMemoryRecord): string => {
      const repoSlug = memory.repository ? `${memory.repository.owner}/${memory.repository.repo}` : null;
      if (repoSlug && !memory.name.includes(repoSlug)) {
        return `${memory.name} (${repoSlug})`;
      }
      return memory.name;
    };

    const describePreviewSource = (sourceId: string): { name: string; description: string | null } => {
      const source = sourceById.get(sourceId);
      const memory = memoryBySourceId.get(sourceId);
      if (memory && (memory.kind === "connected" || memory.kind === "repository")) {
        const memoryName = formatMemoryPreviewName(memory).trim();
        return {
          name: memoryName || source?.name || sourceId,
          description: memory.description ?? source?.description ?? null,
        };
      }
      return {
        name: source?.name ?? memory?.name ?? sourceId,
        description: source?.description ?? memory?.description ?? null,
      };
    };

    const toPreviewItem = (sourceId: string, resolution: ContextSourceResolution): ContextPreviewSourceItem => {
      const { name, description } = describePreviewSource(sourceId);
      const provenance = resolution.provenance[sourceId];
      return {
        sourceId,
        name,
        description,
        via: provenance.via,
        projectRelation: provenance.projectRelation,
        ...(provenance.fromProjectId ? { fromProjectId: provenance.fromProjectId } : {}),
        resources: resourcesBySource.get(sourceId) ?? [],
      };
    };

    // A jailed agent has no project scope. Its reach is exactly what it was
    // granted: memory systems through jailReadAccess, workspaces through
    // sandbox_workspace_shares. A source the PROJECT connects is real and
    // completely unreachable from inside the jail -- there is no tool for it,
    // `context_search` is not on the floor -- so listing it as automatic
    // context describes an agent that does not exist. `inspect` already asks
    // this question; `preview` never did.
    const sandboxed = await deps.isAgentJailed(agentId);
    const reachableAutomaticIds = sandboxed ? [] : automaticResolution.allowedSourceIds;
    const outsideSandboxIds = sandboxed ? automaticResolution.allowedSourceIds : [];
    const searchedSourceIds = reachableAutomaticIds.slice(0, deps.sourceLimit);
    const trimmedSourceIds = reachableAutomaticIds.slice(deps.sourceLimit);
    const automaticIds = new Set(reachableAutomaticIds);
    const automatic = searchedSourceIds.map((sourceId) => toPreviewItem(sourceId, automaticResolution));
    const onDemand = explicitResolution.allowedSourceIds
      .filter((sourceId) => !automaticIds.has(sourceId))
      .map((sourceId) => toPreviewItem(sourceId, explicitResolution));
    const unavailable: ContextPreviewUnavailableItem[] = explicitResolution.rejected.map((rejection) => {
      const { name, description } = describePreviewSource(rejection.sourceId);
      return {
        sourceId: rejection.sourceId,
        name,
        description,
        resources: resourcesBySource.get(rejection.sourceId) ?? [],
        via:
          resourcesBySource.get(rejection.sourceId)?.[0]?.entityType === "memory"
            ? "memory"
            : resourcesBySource.get(rejection.sourceId)?.[0]?.entityType === "workspace"
              ? "workspace"
              : "project_connection",
        projectRelation: rejection.projectRelations[0] ?? null,
        reason: rejection.reason,
        projectRelations: rejection.projectRelations,
      };
    });
    for (const sourceId of outsideSandboxIds) {
      const { name, description } = describePreviewSource(sourceId);
      unavailable.push({
        sourceId,
        name,
        description,
        resources: resourcesBySource.get(sourceId) ?? [],
        via: automaticResolution.provenance[sourceId]?.via ?? "project_connection",
        projectRelation: automaticResolution.provenance[sourceId]?.projectRelation ?? null,
        reason: "outside_sandbox",
        projectRelations: automaticResolution.provenance[sourceId]?.projectRelation
          ? [automaticResolution.provenance[sourceId].projectRelation]
          : [],
      });
    }
    for (const sourceId of trimmedSourceIds) {
      const { name, description } = describePreviewSource(sourceId);
      unavailable.push({
        sourceId,
        name,
        description,
        resources: resourcesBySource.get(sourceId) ?? [],
        via: automaticResolution.provenance[sourceId]?.via ?? "project_connection",
        projectRelation: automaticResolution.provenance[sourceId]?.projectRelation ?? null,
        reason: "trimmed_by_source_limit",
        projectRelations: automaticResolution.provenance[sourceId]?.projectRelation
          ? [automaticResolution.provenance[sourceId].projectRelation]
          : [],
      });
    }
    const memoryLinksById = new Map(memoryLinks.map((link) => [link.entityId, link]));
    const workspaceLinksById = new Map(workspaceLinks.map((link) => [link.entityId, link]));
    for (const memory of memories) {
      if (!linkedMemoryIds.has(memory.id) || memory.sourceId) {
        continue;
      }
      const relation = linkMembership(memoryLinksById.get(memory.id)).membership;
      unavailable.push({
        sourceId: null,
        name: formatMemoryPreviewName(memory),
        description: memory.description,
        resources: [{ entityType: "memory", entityId: memory.id }],
        via: "memory",
        projectRelation: relation === "available" ? null : relation,
        reason: "missing_fold_binding",
        projectRelations: relation === "available" ? [] : [relation],
      });
    }
    for (const workspace of workspaces) {
      if (!linkedWorkspaceIds.has(workspace.id) || workspace.sourceId) {
        continue;
      }
      const reason = workspace.foldAttached
        ? ("fold_source_unavailable" as const)
        : workspace.kind === "agent"
          ? ("missing_fold_binding" as const)
          : null;
      if (!reason) {
        continue;
      }
      const relation = linkMembership(workspaceLinksById.get(workspace.id)).membership;
      unavailable.push({
        sourceId: null,
        name: workspace.name,
        description: workspace.description,
        resources: [{ entityType: "workspace", entityId: workspace.id }],
        via: "workspace",
        projectRelation: relation === "available" ? null : relation,
        reason,
        projectRelations: relation === "available" ? [] : [relation],
      });
    }

    return {
      project,
      agentId,
      agentLinkedToProject: agentLinks.some((link) => link.entityId === agentId),
      automatic,
      onDemand,
      unavailable,
      resolver: { automatic: automaticResolution, explicit: explicitResolution },
      runtimeSourceLimit: {
        cap: deps.sourceLimit,
        applied: trimmedSourceIds.length > 0,
        searchedSourceIds,
        trimmedSourceIds,
      },
      projectSkills,
      alwaysAvailable: ALWAYS_AVAILABLE.map((provider) => ({ ...provider })),
    };
  }

  /**
   * A global link reaches every project, so a harness agent needs a manage link
   * to each of them, not to the one project the call names (security re-read of
   * lane H, 22 Nov 2026). Every other agent keeps the membership rule.
   */
  async function requireHarnessChangeOfEveryProject(
    context: ContextConnectionsCallContext,
    issues: ContextConnectionsValidationIssue[],
  ): Promise<void> {
    if (!context.requireProjectAccess || !context.callerAgentId) {
      return;
    }
    for (const project of await deps.listProjects()) {
      const refusal = await deps.projectChangeRefusal(context.callerAgentId, project.id);
      if (refusal) {
        issues.push({
          code: "project_access_denied",
          message: refusal,
          entityType: "project",
          entityId: project.id,
          projectId: project.id,
          agentId: context.callerAgentId,
        });
      }
    }
  }

  async function resolveBulkProjects(
    input: ContextConnectionsBulkUpdateInput,
    context: ContextConnectionsCallContext,
    issues: ContextConnectionsValidationIssue[],
  ): Promise<ConnectionProjectRecord[]> {
    const projects = await deps.listProjects();
    if (input.allCurrentProjects) {
      if (cleanString(input.project)) {
        issues.push({
          code: "project_scope_conflict",
          message: "Use either project or allCurrentProjects, not both.",
        });
      }
      for (const project of projects) {
        try {
          await requireProjectAccess(project.id, context, "change");
        } catch (error) {
          if (error instanceof ContextConnectionsError) {
            appendValidationError(issues, error, project.id);
          } else {
            issues.push({ code: "project_access_denied", message: errorMessage(error), projectId: project.id });
          }
        }
      }
      return projects;
    }
    const requested = cleanString(input.project) || cleanString(context.currentProjectId);
    if (!requested) {
      issues.push({ code: "project_required", message: "A project is required." });
      return [];
    }
    try {
      const projectId = await deps.resolveProject(requested);
      const project = projects.find((candidate) => candidate.id === projectId);
      if (!project) {
        throw new Error("project_not_found");
      }
      try {
        await requireProjectAccess(projectId, context, "change");
      } catch (error) {
        if (error instanceof ContextConnectionsError) {
          appendValidationError(issues, error, projectId);
        } else {
          throw error;
        }
      }
      return [project];
    } catch (error) {
      issues.push({ code: "project_not_found", message: errorMessage(error), entityType: "project" });
      return [];
    }
  }

  async function bulkUpdate(
    input: ContextConnectionsBulkUpdateInput,
    context: ContextConnectionsCallContext,
  ): Promise<ContextConnectionsBulkUpdateResult> {
    const issues: ContextConnectionsValidationIssue[] = [];
    const agentIds = normalizeIds(input.agentIds, "agentIds", issues);
    const memoryIds = await canonicalMemoryIds(normalizeIds(input.memoryIds, "memoryIds", issues));
    const workspaceIds = normalizeIds(input.workspaceIds, "workspaceIds", issues);
    const sourceIds = normalizeIds(input.sourceIds, "sourceIds", issues);
    const membershipAction = input.membershipAction;
    const linkPolicy = input.linkPolicy;
    const connectionScope = input.connectionScope ?? "project";
    if (membershipAction !== undefined && membershipAction !== "ensure" && membershipAction !== "remove") {
      issues.push({ code: "invalid_membership_action", message: "Unknown membership action." });
    }
    if (linkPolicy !== undefined && linkPolicy !== "use" && linkPolicy !== "manage") {
      issues.push({ code: "invalid_link_policy", message: "linkPolicy must be use or manage." });
    }
    if (connectionScope !== "project" && connectionScope !== "global") {
      issues.push({ code: "invalid_connection_scope", message: "connectionScope must be project or global." });
    }
    if (!membershipAction) {
      issues.push({ code: "operation_required", message: "Choose a membership action." });
    }
    const selectionCount = agentIds.length + memoryIds.length + workspaceIds.length + sourceIds.length;
    if (selectionCount > MAX_SELECTED_ENTITIES) {
      issues.push({
        code: "selection_too_large",
        message: `Select at most ${MAX_SELECTED_ENTITIES} entities per update.`,
      });
    }
    if (membershipAction && selectionCount === 0) {
      issues.push({ code: "selection_required", message: "Select at least one entity." });
    }
    if (
      membershipAction === "ensure" &&
      (memoryIds.length > 0 || workspaceIds.length > 0) &&
      linkPolicy === undefined
    ) {
      issues.push({
        code: "link_policy_required",
        message: "Choose use or manage when connecting a Memory Space or Workspace.",
      });
    }
    if (connectionScope === "global") {
      if (
        agentIds.length > 0 ||
        sourceIds.length > 0 ||
        memoryIds.length + workspaceIds.length === 0 ||
        !membershipAction
      ) {
        issues.push({
          code: "global_shared_resources_only",
          message: "Global scope can only ensure or remove shared Memory Spaces and Workspaces.",
        });
      }
      if (membershipAction === "ensure" && linkPolicy === "manage" && input.confirmGlobalWrite !== true) {
        issues.push({
          code: "global_write_confirmation_required",
          message: "Confirm global write because every agent will be able to contribute.",
          entityType: memoryIds.length > 0 ? "memory" : "workspace",
        });
      }
    }

    const targetProjects = await resolveBulkProjects(input, context, issues);
    if (connectionScope === "global") {
      await requireHarnessChangeOfEveryProject(context, issues);
    }
    const [agents, memories, workspaces, sources] = await Promise.all([
      deps.listAgents(),
      deps.listMemories(),
      deps.listWorkspaces(),
      deps.listSources(),
    ]);
    const agentById = new Map(agents.map((agent) => [agent.id, agent]));
    const memoryById = new Map(memories.map((memory) => [memory.id, memory]));
    const workspaceById = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
    const sourceById = new Map(sources.map((source) => [source.id, source]));
    const derivedSourceIds = new Set(sources.filter((source) => source.resourceDerived).map((source) => source.id));

    /**
     * The connected sources a project write must carry forward, and the ones
     * the cap counts.
     *
     * `setProjectSourceIds` REPLACES a project's list, so every link that
     * should survive the call has to be in the set handed to it. This was
     * keyed on `custom`, which was the whole connectable universe until
     * projects on this instance's own Fold joined it: with those linked and
     * outside the set, a remove found nothing to remove and reported no
     * change, and an ensure rebuilt the list without them. Both were read live
     * on mai (shakedown f3152c231, rows 3c and 3d). The predicate is the
     * resolver's own, so this cannot drift from what management offers.
     *
     * Resource-derived links stay out on purpose: a replace is also where a
     * stale direct edge to a Memory Space's or a Workspace's index gets swept.
     */
    const connectableSourceIds = (candidateIds: readonly string[]): string[] =>
      uniqueStrings(
        candidateIds.filter((sourceId) => {
          const source = sourceById.get(sourceId);
          // The KIND predicate, so a link to a source whose Fold project has
          // gone is carried forward rather than swept away as a side effect of
          // an unrelated ensure. Removing it is a decision, not a by-product
          // (#700).
          return (
            source !== undefined && sourceKindManageableAsProjectConnection(source) && !derivedSourceIds.has(sourceId)
          );
        }),
      );

    for (const agentId of agentIds) {
      if (agentId === deps.passthroughAgentId) {
        issues.push({
          code: "passthrough_agent_not_manageable",
          message: "The passthrough agent cannot be managed.",
          entityType: "agent",
          entityId: agentId,
          agentId,
        });
      } else if (!agentById.has(agentId)) {
        issues.push({
          code: "agent_not_found",
          message: `Agent ${agentId} was not found.`,
          entityType: "agent",
          entityId: agentId,
          agentId,
        });
      }
    }
    for (const memoryId of memoryIds) {
      const memory = memoryById.get(memoryId);
      if (!memory) {
        issues.push({
          code: "memory_not_found",
          message: `No memory space is named ${JSON.stringify(memoryId)}. List them with context_connections action=inspect and name one by its id.`,
          entityType: "memory",
          entityId: memoryId,
          memoryId,
        });
      } else if (memory.spaceKind === "agent") {
        issues.push({
          code: "agent_memory_follows_agent",
          message: `Memory Space ${memoryId} follows its agent and cannot be managed separately.`,
          entityType: "memory",
          entityId: memoryId,
          memoryId,
          ...(memory.ownerAgentId ? { agentId: memory.ownerAgentId } : {}),
        });
      } else if ((memory.kind === "connected" || memory.kind === "repository") && !operatorCall(context)) {
        issues.push({
          code: "connected_memory_owner_only",
          message: connectedMemoryRefusal(memory),
          entityType: "memory",
          entityId: memoryId,
          memoryId,
        });
      }
    }
    for (const workspaceId of workspaceIds) {
      const workspace = workspaceById.get(workspaceId);
      if (!workspace) {
        issues.push({
          code: "workspace_not_found",
          message: `Workspace ${workspaceId} was not found.`,
          entityType: "workspace",
          entityId: workspaceId,
        });
      } else if (membershipAction !== "remove" && (workspace.kind !== "workspace" || workspace.agentId)) {
        issues.push({
          code: "agent_workspace_follows_agent",
          message: `Workspace ${workspaceId} follows its agent and cannot be managed separately.`,
          entityType: "workspace",
          entityId: workspaceId,
          ...(workspace.agentId ? { agentId: workspace.agentId } : {}),
        });
      } else if (membershipAction !== "remove" && workspace.memorySpaceIds.length > 0) {
        issues.push({
          code: "workspace_contains_memory_spaces",
          message: `Workspace ${workspaceId} belongs to a Memory Space and cannot be managed separately.`,
          entityType: "workspace",
          entityId: workspaceId,
          memoryId: workspace.memorySpaceIds[0],
        });
      }
    }
    // An agent links only a Memory Space or Workspace it already reaches, at no more than its own access (#159).
    if (membershipAction === "ensure" && linkPolicy && context.callerAgentId && !operatorCall(context)) {
      const callerAgentId = context.callerAgentId;
      // One refusal per resource: one already refused (not found, owner-managed, connected) is not asked again.
      const refused = new Set(issues.map((issue) => issue.entityId));
      issues.push(
        ...(await unreachableResourceIssues({
          deps,
          callerAgentId,
          entityType: "memory",
          entityIds: memoryIds.filter((id) => memoryById.has(id) && !refused.has(id)),
          linkPolicy,
        })),
        ...(await unreachableResourceIssues({
          deps,
          callerAgentId,
          entityType: "workspace",
          entityIds: workspaceIds.filter((id) => workspaceById.has(id) && !refused.has(id)),
          linkPolicy,
        })),
      );
    }
    for (const sourceId of sourceIds) {
      if (!sourceById.has(sourceId)) {
        issues.push({
          code: "source_not_found",
          message: `Source ${sourceId} was not found.`,
          entityType: "source",
          entityId: sourceId,
        });
      } else if (derivedSourceIds.has(sourceId)) {
        // A memory space's index is attached through the space, by the one
        // attach path, never as a source edge beside it (section 10).
        const memory = memories.find((candidate) => candidate.sourceId === sourceId);
        issues.push({
          code: "resource_source_derived",
          message: memory
            ? `Source ${sourceId} is the index of the memory space ${memory.name}, which is attached as a memory space: use kind memory_spaces with memoryIds ["${memory.id}"].`
            : `Source ${sourceId} is managed through its Memory Space or Workspace.`,
          entityType: "source",
          entityId: sourceId,
          ...(memory ? { memoryId: memory.id } : {}),
        });
      } else if (
        membershipAction === "ensure" &&
        sourceById.get(sourceId)!.availability === "missing" &&
        sourceKindManageableAsProjectConnection(sourceById.get(sourceId)!)
      ) {
        // Connecting it could only produce a 404 on every search. Removing it
        // stays allowed, which is how an operator clears one (#700).
        const source = sourceById.get(sourceId)!;
        issues.push({
          code: "source_unavailable",
          message:
            `Source ${sourceId} no longer exists on its Fold endpoint` +
            (source.availabilityReason ? ` (${source.availabilityReason})` : "") +
            `${source.availabilityCheckedAt ? `, since ${source.availabilityCheckedAt}` : ""}. ` +
            `Remove it with action remove_stale, or re-create the project in Fold.`,
          entityType: "source",
          entityId: sourceId,
        });
      } else if (!sourceKindManageableAsProjectConnection(sourceById.get(sourceId)!)) {
        issues.push({
          code: "source_not_custom",
          message:
            `Source ${sourceId} is not an explicitly added standalone Fold source, ` +
            `and is not a project on this instance's own Fold.`,
          entityType: "source",
          entityId: sourceId,
        });
      }
    }

    const linksByProject = new Map<string, Map<"agent" | "memory" | "workspace", ConnectionProjectLink[]>>();
    const sourceLinksByProject = new Map<string, ConnectionProjectSourceLink[]>();
    // What each target project gets from the projects above it. A bulk write
    // never copies it into the project's own rows: an ensure it already
    // satisfies changes nothing, and a remove of a row it only inherits is
    // refused in favour of `inheritance_update`.
    const inheritedByProject = new Map<string, Map<KnowledgeItemKind, Map<string, ConnectionInheritedItem>>>();
    const inheritedFor = (projectId: string, itemType: KnowledgeItemKind, itemId: string) =>
      inheritedByProject.get(projectId)?.get(itemType)?.get(itemId);
    const reachesFromAbove = (projectId: string, itemType: KnowledgeItemKind, itemId: string): boolean => {
      const item = inheritedFor(projectId, itemType, itemId);
      return item !== undefined && item.access !== "none";
    };
    if (membershipAction) {
      await Promise.all(
        targetProjects.map(async (project) => {
          const [agentLinks, memoryLinks, workspaceLinks, sourceLinks, ...inherited] = await Promise.all([
            deps.listProjectLinks(project.id, "agent"),
            deps.listProjectLinks(project.id, "memory"),
            deps.listProjectLinks(project.id, "workspace"),
            deps.listProjectSourceLinks(project.id),
            ...(["memory", "workspace", "source"] as const).map(async (itemType) => {
              const items = deps.listInheritedKnowledge ? await deps.listInheritedKnowledge(project.id, itemType) : [];
              return [itemType, new Map(items.map((item) => [item.itemId, item]))] as const;
            }),
          ]);
          inheritedByProject.set(project.id, new Map(inherited));
          linksByProject.set(
            project.id,
            new Map([
              ["agent", agentLinks],
              ["memory", memoryLinks],
              ["workspace", workspaceLinks],
            ]),
          );
          sourceLinksByProject.set(project.id, sourceLinks);
        }),
      );
    }

    if (membershipAction === "remove" && connectionScope === "project") {
      const selections = [
        ["agent", agentIds],
        ["memory", memoryIds],
        ["workspace", workspaceIds],
      ] as const;
      for (const project of targetProjects) {
        for (const [entityType, ids] of selections) {
          const links = linksByProject.get(project.id)?.get(entityType) ?? [];
          for (const entityId of ids) {
            const link = links.find((candidate) => candidate.entityId === entityId);
            if (!link && entityType !== "agent" && reachesFromAbove(project.id, entityType, entityId)) {
              issues.push({
                code: "project_knowledge_inherited_row",
                message: `${entityType === "memory" ? "Memory Space" : "Workspace"} ${entityId} comes from a project above ${project.name}. Use inheritance_update with access none to stop getting it here.`,
                entityType,
                entityId,
                projectId: project.id,
                ...(entityType === "memory" ? { memoryId: entityId } : {}),
              });
              continue;
            }
            if (link && !linkMembership(link).mutable) {
              issues.push({
                code: entityType === "agent" ? "system_agent_membership_immutable" : "inherited_membership_immutable",
                message: `${entityType} ${entityId} has inherited membership and cannot be removed.`,
                entityType,
                entityId,
                projectId: project.id,
                ...(entityType === "agent" ? { agentId: entityId } : {}),
                ...(entityType === "memory" ? { memoryId: entityId } : {}),
              });
            }
          }
        }
        const sourceLinks = sourceLinksByProject.get(project.id) ?? [];
        for (const sourceId of sourceIds) {
          const link = sourceLinks.find((candidate) => candidate.sourceId === sourceId);
          if (!link && reachesFromAbove(project.id, "source", sourceId)) {
            issues.push({
              code: "project_knowledge_inherited_row",
              message: `Source ${sourceId} comes from a project above ${project.name}. Use inheritance_update with access none to stop getting it here.`,
              entityType: "source",
              entityId: sourceId,
              projectId: project.id,
            });
            continue;
          }
          if (link && !linkMembership(link).mutable) {
            issues.push({
              code: "inherited_membership_immutable",
              message: `Source ${sourceId} has inherited membership and cannot be removed.`,
              entityType: "source",
              entityId: sourceId,
              projectId: project.id,
            });
          }
        }
      }
    }

    if (membershipAction === "ensure" && sourceIds.length > 0) {
      for (const project of targetProjects) {
        // The cap guards what every search runs. A source this project searches
        // only when named takes no place there, so it does not count; a new
        // connection is automatic unless a setting already names it.
        const named = new Set(deps.listNamedOnly ? await deps.listNamedOnly(project.id, "source") : []);
        const existing = connectableSourceIds(
          (sourceLinksByProject.get(project.id) ?? []).map((link) => link.sourceId),
        );
        const after = uniqueStrings([...existing, ...sourceIds]).filter((sourceId) => !named.has(sourceId));
        if (after.length > deps.sourceLimit) {
          issues.push({
            code: "source_limit_exceeded",
            message: `Project ${project.name} would search ${after.length} standalone sources automatically; the limit is ${deps.sourceLimit}. Set one to be searched only when named (inheritance_update search_mode named), or remove one.`,
            entityType: "project",
            entityId: project.id,
            projectId: project.id,
          });
        }
      }
    }

    const sandboxConfirmationAgents = new Set<string>();
    if (membershipAction === "ensure" && !input.confirmSandboxTargets) {
      for (const agentId of agentIds) {
        if (agentById.has(agentId) && (await deps.isAgentJailed(agentId))) {
          sandboxConfirmationAgents.add(agentId);
        }
      }
    }

    for (const agentId of sandboxConfirmationAgents) {
      issues.push({
        code: "sandbox_target_confirmation_required",
        message: `Confirm connecting sandboxed agent ${agentId}.`,
        entityType: "agent",
        entityId: agentId,
        agentId,
      });
    }

    if (issues.length > 0) {
      throwValidation(issues);
    }

    const projectIds = targetProjects.map((project) => project.id);
    const results: ContextConnectionBulkResult[] = [];
    const immutableAgents = new Set<string>();
    if (membershipAction === "ensure" && agentIds.length > 0) {
      for (const project of targetProjects) {
        const links = linksByProject.get(project.id)?.get("agent") ?? [];
        for (const link of links) {
          if (!linkMembership(link).mutable) {
            immutableAgents.add(link.entityId);
          }
        }
      }
    }

    async function applyMembership(entityType: "agent" | "memory" | "workspace", entityId: string): Promise<void> {
      if (!membershipAction) {
        return;
      }
      if (connectionScope === "global") {
        if (entityType === "agent") {
          return;
        }
        try {
          const current = await deps.getGlobalResourceLink(entityType, entityId);
          const desiredEnabled = membershipAction === "ensure";
          const desiredPolicy = linkPolicy ?? "use";
          const changed =
            current.enabled !== desiredEnabled || (desiredEnabled && current.linkPolicy !== desiredPolicy);
          if (changed) {
            await deps.setGlobalResourceLink(
              entityType,
              entityId,
              desiredEnabled,
              desiredPolicy,
              input.confirmGlobalWrite === true,
            );
          }
          results.push({
            type: "project_membership",
            entityType,
            entityId,
            status: changed ? "updated" : "unchanged",
            projectIds,
            linkPolicy: desiredEnabled ? desiredPolicy : current.linkPolicy,
            global: true,
          });
        } catch (error) {
          results.push({
            type: "project_membership",
            entityType,
            entityId,
            status: "failed",
            projectIds,
            linkPolicy: linkPolicy ?? "use",
            global: true,
            code: errorCode(error, "global_resource_update_failed"),
            message: errorMessage(error),
          });
        }
        return;
      }
      if (entityType === "agent" && immutableAgents.has(entityId)) {
        results.push({
          type: "project_membership",
          entityType,
          entityId,
          status: "unchanged",
          projectIds,
          code: "system_agent_membership_inherited",
          message: "System-agent membership is inherited.",
        });
        return;
      }
      try {
        if (entityType !== "agent") {
          const desiredPolicy = linkPolicy ?? "use";
          let changed = false;
          for (const projectId of projectIds) {
            const link = linksByProject
              .get(projectId)
              ?.get(entityType)
              ?.find((candidate) => candidate.entityId === entityId);
            const state = linkMembership(link);
            if (membershipAction === "ensure") {
              // "Already linked with something STRONGER" satisfies an ensure.
              // It used to require an exact match, and `desiredPolicy` falls
              // back to "use" when the caller named none -- so an ensure over a
              // project's default workspace, which is linked `manage`, called
              // the setter to weaken it and was refused by the guard that
              // exists to keep that link (`cannot_change_project_default_
              // workspace_link`). Creating a memory system and running
              // fold-repair both failed that way on mai.
              //
              // An ensure never downgrades: a caller that genuinely wants a
              // weaker link asks for it explicitly rather than through ensure.
              // An upgrade still happens -- skipping on "linked" alone would
              // silently stop every one of them.
              const satisfied =
                state.linkPolicy === desiredPolicy || (state.linkPolicy === "manage" && desiredPolicy === "use");
              if (state.linked && (!state.mutable || satisfied)) {
                continue;
              }
              // Already reached from above at this level or higher: nothing to
              // write, and a parent's link is never copied into the child.
              if (inheritedCovers(inheritedFor(projectId, entityType, entityId), desiredPolicy)) {
                continue;
              }
              await deps.setProjectResourceLink(entityType, entityId, projectId, desiredPolicy);
              changed = true;
            } else if (state.linked && state.mutable) {
              changed = (await deps.deleteProjectResourceLink(entityType, entityId, projectId)) || changed;
            }
          }
          results.push({
            type: "project_membership",
            entityType,
            entityId,
            status: changed ? "updated" : "unchanged",
            projectIds,
            linkPolicy: desiredPolicy,
            global: false,
          });
          return;
        }
        const current = (await deps.listProjectsForEntity(entityType, entityId)).map((project) => project.id);
        const next =
          membershipAction === "ensure"
            ? uniqueStrings([...current, ...projectIds])
            : current.filter((projectId) => !projectIds.includes(projectId));
        if (next.length === 0) {
          next.push(deps.defaultProjectId);
        }
        if (sameIdSet(current, next)) {
          results.push({ type: "project_membership", entityType, entityId, status: "unchanged", projectIds });
          return;
        }
        await deps.setEntityProjects(entityType, entityId, next);
        results.push({ type: "project_membership", entityType, entityId, status: "updated", projectIds });
      } catch (error) {
        results.push({
          type: "project_membership",
          entityType,
          entityId,
          status: "failed",
          projectIds,
          code: errorCode(error, "membership_update_failed"),
          message: errorMessage(error),
        });
      }
    }

    for (const agentId of agentIds) {
      await applyMembership("agent", agentId);
    }
    for (const memoryId of memoryIds) {
      await applyMembership("memory", memoryId);
    }
    for (const workspaceId of workspaceIds) {
      await applyMembership("workspace", workspaceId);
    }

    if (membershipAction && sourceIds.length > 0) {
      for (const projectId of projectIds) {
        try {
          const existingLinks = sourceLinksByProject.get(projectId) ?? [];
          const effectiveExisting = new Set([
            ...existingLinks.map((link) => link.sourceId),
            // A source the project already gets from above is satisfied: an
            // ensure must not write the parent's edge into this project.
            ...sourceIds.filter((sourceId) => reachesFromAbove(projectId, "source", sourceId)),
          ]);
          const current = connectableSourceIds(
            existingLinks.filter((link) => linkMembership(link).mutable).map((link) => link.sourceId),
          );
          const next =
            membershipAction === "ensure"
              ? uniqueStrings([...current, ...sourceIds.filter((sourceId) => !effectiveExisting.has(sourceId))])
              : current.filter((sourceId) => !sourceIds.includes(sourceId));
          if (!sameIdSet(current, next)) {
            await deps.setProjectSourceIds(projectId, next);
          }
          for (const sourceId of sourceIds) {
            const changed =
              membershipAction === "ensure" ? !effectiveExisting.has(sourceId) : current.includes(sourceId);
            results.push({
              type: "project_source",
              entityType: "source",
              entityId: sourceId,
              status: changed ? "updated" : "unchanged",
              projectIds: [projectId],
            });
          }
        } catch (error) {
          for (const sourceId of sourceIds) {
            results.push({
              type: "project_source",
              entityType: "source",
              entityId: sourceId,
              status: "failed",
              projectIds: [projectId],
              code: "source_membership_update_failed",
              message: errorMessage(error),
            });
          }
        }
      }
    }

    const summary = summarize(results);
    if (summary.updated > 0) {
      await deps.emitUpdated(projectIds, { projectIds, summary });
    }
    return { ok: summary.failed === 0, projectIds, results, summary };
  }

  /**
   * Remove every source whose Fold project the sweep found missing (#700).
   *
   * Instance-wide rather than per project, because the row itself is
   * instance-wide: leaving it in place for one project while removing it from
   * another is not a state the store can hold. `unreachable` rows are never
   * touched -- the endpoint could not be asked, which is not evidence of
   * anything. A missing one that is the index of a Workspace or a Memory Space
   * stays, and is listed with that reason.
   */
  async function removeStaleSources(
    context: ContextConnectionsCallContext,
  ): Promise<ContextConnectionsRemoveStaleResult> {
    // Instance-wide, so it changes every project: a harness agent needs a manage link to each (review H1).
    if (context.requireProjectAccess && context.callerAgentId) {
      for (const project of await deps.listProjects()) {
        const refusal = await deps.projectChangeRefusal(context.callerAgentId, project.id);
        if (refusal) {
          throw new ContextConnectionsError("project_access_denied", refusal);
        }
      }
    }
    const removed = await deps.removeStaleSources();
    const projectIds = uniqueStrings(removed.flatMap((source) => source.projectIds));
    if (removed.length > 0) {
      await deps.emitUpdated(projectIds, { projectIds, removedSourceIds: removed.map((source) => source.id) });
    }
    return { removed, kept: (await deps.listKeptMissingSources?.()) ?? [] };
  }

  /**
   * Change how this project passes an item on, or how much of an inherited
   * item it takes (private-repo/1p/plans/projects/sections/07-project-parents.md C7). The update and
   * the event cover the project and every project below it, because a
   * parent's change is a change for its sub-projects.
   */
  async function inheritanceUpdate(
    input: ContextConnectionsInheritanceUpdateInput,
    context: ContextConnectionsCallContext,
  ): Promise<ContextConnectionsInheritanceUpdateResult> {
    const parsed = parseInheritanceUpdate(input);
    const request =
      parsed.itemType === "memory" ? { ...parsed, itemId: (await canonicalMemoryIds([parsed.itemId]))[0] } : parsed;
    if (request.itemType === "memory" && !operatorCall(context)) {
      const memory = (await deps.listMemories()).find((candidate) => candidate.id === request.itemId);
      if (memory?.kind === "connected" || memory?.kind === "repository") {
        throw new ContextConnectionsError("connected_memory_owner_only", connectedMemoryRefusal(memory));
      }
    }
    const project = await resolveSingleProject(input.project, context, "change");
    if (!deps.updateInheritance) {
      throw new ContextConnectionsError("inheritance_unavailable", "Knowledge inheritance is not available here.");
    }
    let result: ConnectionInheritanceUpdateResult;
    try {
      result = await deps.updateInheritance({ projectId: project.id, ...request });
    } catch (error) {
      throw toConnectionsError(error);
    }
    await deps.emitUpdated([project.id], {
      action: "inheritance_update",
      itemType: result.itemType,
      itemId: result.itemId,
    });
    return { ok: true, ...result };
  }

  return { entityProjects, inspect, preview, bulkUpdate, removeStaleSources, inheritanceUpdate };
}
