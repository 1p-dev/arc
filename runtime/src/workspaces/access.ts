import path from "node:path";
import { assertNotImportedAgent, IMPORTED_AGENT_LOCAL_RESOURCE_DENIAL } from "../agents/policy/imported-agents.js";
import {
  agentHasLocalResourcePrincipal,
  isAgentJailed,
  resolveAgentLocalResourcePrincipal,
} from "../agents/policy/local-resource-principal.js";
import { ENGRAM_AGENT_ID, isRequiredSystemAgentId, isSystemAgentTag } from "../agents/policy/system-agents.js";
import { getAgentTags } from "../agents/tags/store.js";
import { isSamePath, isWithin, relativeWithin } from "../canon/paths.js";
import { memorySystemScopePolicy, resolveMemorySystemScopePolicies } from "../knowledge/memory-system-access-store.js";
import { resolveMemorySystemAccess } from "../knowledge/memory-system-access.js";
import { listMemorySystems } from "../knowledge/memory-systems.js";
import type { Workspace } from "../orchestration/types.js";
import { getOrchestrationDb as getDb } from "../player-one-db/orchestration-store.js";
import { resolveProjectResourceAccess, type EffectiveProjectResourceAccess } from "../projects/resource-access.js";
import {
  getGlobalLink,
  getProject,
  getProjectLink,
  getSessionProjectId,
  listGlobalLinks,
  listProjectsForEntity,
  resolveEntityLinks,
  type ResolvedEntityLink,
} from "../projects/store.js";
import { isStandaloneProjectWorkspaceId, projectWorkspaceOwnershipById } from "../projects/workspace-scope.js";
import { confirmWorkspaceInAnotherProject, type WorkspaceCallConfirm } from "./cross-project-confirm.js";
import { workspaceGet, workspaceList } from "./manager.js";
export type WorkspaceAccessRequirement = "use" | "manage";

/**
 * Caller context for agent-facing Workspace tools. It carries no ancestor
 * project ids: knowledge a project inherits from the levels above it is
 * resolved by the project store from the project tree
 * (private-repo/1p/plans/projects/sections/07-project-parents.md), so no caller can widen access by
 * naming projects by hand.
 */
export type WorkspaceCallerContext = {
  agentId?: string;
  sessionKey?: string;
  /** Ephemeral conversation UUID, regenerated when the chat is reset. */
  sessionId?: string;
  /** Must be explicitly false before direct agent membership can grant access. */
  sandboxed?: boolean;
  projectId?: string;
  /** The run the tool serves: a confirm token is bound to it (A-1126-37). */
  runId?: string;
  /**
   * The tool call, when the tool lets a workspace in another project be reached by confirming (A-1126-37). With
   * none, that workspace is refused as before.
   */
  confirm?: WorkspaceCallConfirm;
};

export function workspaceCallerContext(ctx: any): WorkspaceCallerContext {
  return {
    agentId: typeof ctx?.agentId === "string" ? ctx.agentId : undefined,
    sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : undefined,
    sessionId: typeof ctx?.sessionId === "string" ? ctx.sessionId : undefined,
    sandboxed: typeof ctx?.sandboxed === "boolean" ? ctx.sandboxed : undefined,
    projectId: typeof ctx?.projectId === "string" ? ctx.projectId : undefined,
    runId: typeof ctx?.runId === "string" ? ctx.runId : undefined,
  };
}

export type AccessibleWorkspace = {
  workspace: Workspace;
  access: EffectiveProjectResourceAccess;
  basePath?: string;
  entitlement?: "workspace" | "job" | "memory";
};

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

export function resolveWorkspaceCallerProjectId(context: WorkspaceCallerContext): string | null {
  const explicit = clean(context.projectId);
  if (explicit) {
    return explicit;
  }
  const sessionKey = clean(context.sessionKey);
  return sessionKey ? getSessionProjectId(sessionKey) : null;
}

/**
 * Direct ordinary-agent membership is an explicit grant to shared standalone
 * Workspaces in that Project. Keep it local to Workspace-link resolution: it
 * must not become the chat's Project scope for jobs, Memory, skills, or search.
 */
function directAgentProjectIds(context: WorkspaceCallerContext): string[] {
  const agentId = clean(context.agentId);
  if (
    !agentId ||
    context.sandboxed !== false ||
    // An ORDINARY local agent, and nothing else: a jailed one is scoped to its
    // jail and a remote one holds nothing here at all.
    resolveAgentLocalResourcePrincipal(agentId, { sessionKey: context.sessionKey }) !== "local" ||
    agentId === "main" ||
    isRequiredSystemAgentId(agentId) ||
    getAgentTags(agentId).some(isSystemAgentTag)
  ) {
    return [];
  }
  return listProjectsForEntity("agent", agentId)
    .filter((project) => getProjectLink(project.id, "agent", agentId) !== null)
    .map((project) => project.id);
}

/**
 * The current project, whose ancestors pass knowledge down, plus the #285
 * direct-member projects, whose own links count and whose ancestors are never
 * walked. With no current project the first member stands in as `projectId`
 * and nothing is inherited.
 */
function workspaceLinkProjectScope(context: WorkspaceCallerContext): {
  projectId: string;
  memberProjectIds: string[];
  inheritFromAncestors: boolean;
} | null {
  const currentProjectId = resolveWorkspaceCallerProjectId(context);
  const projectIds = [...new Set([...(currentProjectId ? [currentProjectId] : []), ...directAgentProjectIds(context)])];
  const projectId = projectIds[0];
  return projectId
    ? { projectId, memberProjectIds: projectIds.slice(1), inheritFromAncestors: currentProjectId !== null }
    : null;
}

function normaliseBasePath(value: string | undefined): string | undefined {
  if (value === undefined || !value.trim()) {
    return undefined;
  }
  const slashPath = value.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (slashPath.includes("\0") || /^[A-Za-z]:\//.test(slashPath)) {
    throw new Error("invalid_workspace_base_path");
  }
  const normalised = path.posix.normalize(slashPath);
  if (normalised === "." || normalised === ".." || normalised.startsWith("../") || path.posix.isAbsolute(normalised)) {
    throw new Error("invalid_workspace_base_path");
  }
  return normalised;
}

/**
 * Spelling-aware containment, through the canon comparison API.
 *
 * The root is a PERSISTED `workspaces.localPath` and the target is routinely
 * DERIVED (`resolvePlayerOneWorkspacesDir`, an agent's resolved workspace, a path
 * the caller built from the config home). Since the 2026-09-02 resolver ruling
 * the derived side spells the config home `~/.1p` while every row written
 * before it says `~/.1p`, for the same directory -- so a raw prefix test
 * answered "outside every Workspace" for a path that is inside one, and the
 * whole file-tool surface failed closed.
 *
 * Callers that also need the remainder must not compute it separately: take it
 * from `relativeWithin` or `findContaining`, because the remainder is only
 * meaningful against the spelling that actually matched.
 */
function pathIsWithin(rootValue: string, targetValue: string): boolean {
  return isWithin(rootValue, targetValue);
}

function workspaceConnectionMap(context: WorkspaceCallerContext): Map<string, ResolvedEntityLink> {
  const ownershipById = projectWorkspaceOwnershipById();
  const projectScope = workspaceLinkProjectScope(context);
  if (projectScope) {
    return new Map(
      resolveEntityLinks({
        entityType: "workspace",
        ...projectScope,
      })
        .filter((connection) => ownershipById.get(connection.entityId)?.standalone === true)
        .map((connection) => [connection.entityId, connection]),
    );
  }

  // With no current project, project-only Workspaces fail closed. Explicitly
  // global Workspaces remain available, as does the caller's own Workspace.
  return new Map(
    listGlobalLinks("workspace")
      .filter((link) => ownershipById.get(link.entityId)?.standalone === true)
      .map((link) => [
        link.entityId,
        {
          entityType: "workspace" as const,
          entityId: link.entityId,
          access: link.access,
          projectAccess: null,
          globalAccess: link.access,
          projectIds: [],
          global: true,
          inherited: null,
        },
      ]),
  );
}

/**
 * Whether this caller may confirm its way into a workspace in another project: an ordinary, unsandboxed agent of this
 * installation. A sandboxed, jailed or remote agent never may (the one real boundary inside an instance).
 */
function confirmableCaller(context: WorkspaceCallerContext): boolean {
  const agentId = clean(context.agentId);
  return (
    context.sandboxed === false &&
    Boolean(agentId) &&
    resolveAgentLocalResourcePrincipal(agentId as string, { sessionKey: context.sessionKey }) === "local"
  );
}

function isCanonicalOwner(workspace: Workspace, context: WorkspaceCallerContext): boolean {
  const agentId = clean(context.agentId);
  return Boolean(agentId && workspace.kind === "agent" && workspace.agentId === agentId);
}

/**
 * IMPORTED CLAMP. An agent registered with the `a2a` execution kind runs on
 * another instance and is not a local resource principal: no Workspace, not
 * through a Project it was assigned to, not through a global link, and not as
 * the canonical owner of a Workspace carrying its id. `docs/access.md` states
 * this as a product boundary and `docs/architecture.md` requires it at the
 * canonical access boundary rather than in a prompt or a hidden UI, which is
 * why it sits above the owner check rather than beside it.
 *
 * The verdict form matters: every other path in this module derives `use` and
 * `manage` from here, so a future caller that only asks for a verdict is
 * covered without remembering to add a guard.
 */
const NO_LOCAL_PRINCIPAL_NO_WORKSPACE_ACCESS: EffectiveProjectResourceAccess = {
  use: false,
  manage: false,
  scope: "none",
};

export function resolveWorkspaceCallerAccess(input: {
  workspace: Workspace;
  context: WorkspaceCallerContext;
  connection?: ResolvedEntityLink | null;
}): EffectiveProjectResourceAccess {
  if (!agentHasLocalResourcePrincipal(input.context.agentId)) {
    return NO_LOCAL_PRINCIPAL_NO_WORKSPACE_ACCESS;
  }
  return resolveProjectResourceAccess({
    owner: isCanonicalOwner(input.workspace, input.context),
    connection: input.connection,
  });
}

export async function listAccessibleWorkspaces(context: WorkspaceCallerContext): Promise<AccessibleWorkspace[]> {
  if (!agentHasLocalResourcePrincipal(context.agentId)) {
    return [];
  }
  const workspaces = await workspaceList();
  const connections = workspaceConnectionMap(context);
  return workspaces.flatMap((workspace) => {
    const access = resolveWorkspaceCallerAccess({
      workspace,
      context,
      connection: connections.get(workspace.id),
    });
    return access.use ? [{ workspace, access }] : [];
  });
}

/**
 * Explain a refusal in terms the caller can act on. A flat
 * `workspace_not_found_or_inaccessible` cannot distinguish "no such Workspace"
 * from "it exists, but it is scoped to a Project you are not in", and the
 * second reads exactly like a broken create or delete. That ambiguity sent two
 * separate investigations chasing a non-existent create/delete defect before
 * the real cause showed up on 2026-08-16: a Workspace created in mai's test
 * Project and then deleted from sessions in another one. The access decision
 * is unchanged here; only the wording is.
 *
 * A Workspace that holds Memory Spaces is never reached as a whole: a file in
 * it is reached through the Space whose root contains it, and the Workspace
 * itself refuses a project link. Answering "linked to no project" there sent a
 * customer to link it, which the platform then refused, and read as a gate
 * that only non-main agents hit (#762) -- when the write had simply landed
 * outside every Space root. Name the route that works instead.
 */
function describeInaccessibleWorkspace(workspace: Workspace, context: WorkspaceCallerContext): string {
  const label = workspace.name || workspace.slug || workspace.id;
  if (workspace.kind === "agent" && workspace.agentId) {
    return `workspace_owned_by_another_agent: '${label}' is agent ${workspace.agentId}'s private workspace`;
  }
  if ((projectWorkspaceOwnershipById().get(workspace.id)?.memorySpaceIds.length ?? 0) > 0) {
    return `workspace_holds_memory_spaces: '${label}' holds Memory Spaces, so it is reached through one Space at a time, never as a whole or by linking it to a project. Call save_memory with the Space's target_slug and pass the memorySpace slug it returns (no workspaceId or basePath needed)`;
  }
  const callerProjectId = resolveWorkspaceCallerProjectId(context);
  const callerProject = callerProjectId ? getProject(callerProjectId) : null;
  const here = callerProject ? `this chat is in project ${callerProject.name}` : "this caller has no project context";
  const owners = listProjectsForEntity("workspace", workspace.id);
  if (owners.length === 0) {
    return `workspace_in_another_project: '${label}' is linked to no project, and ${here}`;
  }
  return `workspace_in_another_project: '${label}' belongs to project ${owners
    .map((project) => project.name)
    .join(", ")}; ${here}`;
}

/**
 * The inverse of `describeInaccessibleWorkspace`: split a refusal this module
 * composed back into its code and its sentence.
 *
 * Tools answer an access failure by passing the caught error's `message`
 * straight to the agent reading them, which printed the machine code in front
 * of the sentence -- "workspace_owned_by_another_agent: 'Wanda' is agent
 * wanda's private workspace". A tool refusal is a routing decision because a
 * model is reading it (dev-skills/router-coding), so the code belongs in a
 * field and the message belongs to the prose.
 *
 * It lives HERE, with the composer, and not in each tool: the `<code>:
 * <sentence>` form is this module's, and a regex for it copied into every
 * caller is a thing to keep in step with a form only one module owns.
 *
 * A refusal that is nothing but a code keeps it as both, and one that is prose
 * with no code is reported under the generic `workspace_access_failed`. Neither
 * gets a sentence invented for it here.
 */
export function splitWorkspaceRefusal(error: unknown): { code: string; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  const coded = /^([a-z][a-z0-9_]*): (.+)$/s.exec(message);
  if (coded) {
    return { code: coded[1], message: coded[2] };
  }
  if (/^[a-z][a-z0-9_]*$/.test(message)) {
    return { code: message, message };
  }
  return { code: "workspace_access_failed", message };
}

/**
 * Every deliberate access or scope refusal raised by this module.
 *
 * Workspace tools return these through `toolRefusalResult` (`refuse(...)`) so
 * an access denial or mistyped workspace id is classified as a refusal rather
 * than a subsystem fault (`workspace_*_failed`) that triggers the save-memory
 * nudge. `tool-refusal.platform-codes.test.ts` pins this set against
 * `PLATFORM_REFUSAL_CODES` so the two never drift.
 */
export const WORKSPACE_ACCESS_REFUSAL_CODES: ReadonlySet<string> = new Set([
  IMPORTED_AGENT_LOCAL_RESOURCE_DENIAL,
  "workspace_not_found_or_inaccessible",
  "workspace_owned_by_another_agent",
  "workspace_holds_memory_spaces",
  "workspace_in_another_project",
  "workspace_manage_access_required",
  "protected_system_agent",
  "memory_read_access_required",
  "memory_write_access_required",
  "invalid_workspace_base_path",
]);

/**
 * If `error` is a deliberate workspace access refusal from this module, return
 * its `{ code, message }` pair; otherwise `null` so the caller treats genuine
 * filesystem or subsystem errors as faults.
 */
export function workspaceAccessRefusal(error: unknown): { code: string; message: string } | null {
  const split = splitWorkspaceRefusal(error);
  return WORKSPACE_ACCESS_REFUSAL_CODES.has(split.code) ? split : null;
}

const MAX_REACHABLE_WORKSPACES_IN_REFUSAL = 10;

type MissingWorkspaceHintOptions = {
  basePath?: string;
  requirement?: WorkspaceAccessRequirement;
};

type MemorySpaceContainerCandidate = {
  workspace: Workspace;
  spaces: Array<{ slug: string; basePath: string }>;
};

const UUID_LIKE_GROUP_RE = /^[0-9a-f]{1,14}$/;

/**
 * Split a UUID-like input into its 5 hyphen-separated hex groups, or null when
 * it does not have that shape. Accepts a group whose length drifted by a few
 * characters (for example a dropped hex pair), while rejecting arbitrary slugs
 * or prose.
 */
function uuidLikeGroups(value: string): string[] | null {
  const groups = value.toLowerCase().split("-");
  if (groups.length !== 5) {
    return null;
  }
  return groups.every((group) => UUID_LIKE_GROUP_RE.test(group)) ? groups : null;
}

/** Number of differing hyphen groups between two 5-group UUID strings, or null. */
function uuidGroupDifference(requested: string, candidateId: string): number | null {
  const left = uuidLikeGroups(requested);
  const right = uuidLikeGroups(candidateId);
  if (!left || !right) {
    return null;
  }
  let diff = 0;
  for (let i = 0; i < 5; i += 1) {
    if (left[i] !== right[i]) {
      diff += 1;
    }
  }
  return diff;
}

/**
 * Whether a requested UUID shares the opening 48 bits (first two hyphen groups)
 * with a candidate UUID — used only alongside an exact accessible-Space
 * `basePath` match so a tail-corrupted Memory Space UUID is recognised without
 * guessing on unrelated ids.
 */
function sharesLeadingUuidPrefix(requested: string, candidateId: string): boolean {
  const left = uuidLikeGroups(requested);
  const right = uuidLikeGroups(candidateId);
  return Boolean(left && right && left[0] === right[0] && left[1] === right[1]);
}

/**
 * Memory Space container workspaces that hold at least one Space this caller
 * may access at `requirement` (`write` for `manage`, `read || write` for `use`).
 * Jailed and imported callers get nothing so no container id is ever revealed.
 */
async function accessibleMemorySpaceContainers(
  context: WorkspaceCallerContext,
  requirement: WorkspaceAccessRequirement,
): Promise<MemorySpaceContainerCandidate[]> {
  if (
    !agentHasLocalResourcePrincipal(context.agentId) ||
    context.sandboxed === true ||
    isAgentJailed(context.agentId, { sessionKey: context.sessionKey })
  ) {
    return [];
  }
  const agentId = clean(context.agentId);
  if (!agentId) {
    return [];
  }
  let systems: ReturnType<typeof listMemorySystems>;
  let workspaces: Workspace[];
  try {
    systems = listMemorySystems();
    if (systems.length === 0) {
      return [];
    }
    workspaces = await workspaceList();
  } catch {
    return [];
  }
  let policies: ReturnType<typeof resolveMemorySystemScopePolicies> | undefined;
  try {
    policies = resolveMemorySystemScopePolicies(resolveWorkspaceCallerProjectId(context) ?? undefined);
  } catch {
    policies = undefined;
  }

  const byContainer = new Map<string, MemorySpaceContainerCandidate>();
  for (const row of systems) {
    const access = resolveMemorySystemAccess({
      agentId,
      spaceKind: row.space_kind,
      ownerAgentId: row.owner_agent_id,
      access: row.access_json,
      policy: memorySystemScopePolicy(policies, row.memory_id),
    });
    const allowed = requirement === "manage" ? access.write : access.read || access.write;
    if (!allowed) {
      continue;
    }
    const container = workspaces.find((ws) => ws.localPath && isSamePath(ws.localPath, row.workspace_path));
    if (!container) {
      continue;
    }
    const rel = relativeWithin(container.localPath, row.system_root);
    const spaceBasePath = rel ? rel.split(path.sep).join("/") : "";
    let entry = byContainer.get(container.id);
    if (!entry) {
      entry = { workspace: container, spaces: [] };
      byContainer.set(container.id, entry);
    }
    entry.spaces.push({ slug: row.slug, basePath: spaceBasePath });
  }
  return [...byContainer.values()];
}

/**
 * Return a unique, certain Memory Space container id when the caller's mistyped
 * UUID is 1–2 hyphen groups away from an accessible container, or shares the
 * container's leading two UUID groups alongside an exact accessible-Space
 * `basePath`. Returns null whenever anything is ambiguous.
 */
function findNearestAccessibleMemoryContainer(
  requested: string,
  basePath: string | undefined,
  containers: readonly MemorySpaceContainerCandidate[],
): { workspaceId: string; matchedSlug?: string } | null {
  if (!requested || containers.length === 0) {
    return null;
  }
  const byGroups = containers.filter((candidate) => {
    const diff = uuidGroupDifference(requested, candidate.workspace.id);
    return diff !== null && diff >= 1 && diff <= 2;
  });
  if (byGroups.length === 1) {
    const only = byGroups[0];
    const matchingSpaces = basePath ? only.spaces.filter((space) => space.basePath === basePath) : [];
    return {
      workspaceId: only.workspace.id,
      ...(matchingSpaces.length === 1 ? { matchedSlug: matchingSpaces[0].slug } : {}),
    };
  }
  if (basePath) {
    const byPrefixAndBasePath = containers.flatMap((candidate) => {
      if (!sharesLeadingUuidPrefix(requested, candidate.workspace.id)) {
        return [];
      }
      const matchingSpaces = candidate.spaces.filter((space) => space.basePath === basePath);
      return matchingSpaces.length === 1
        ? [{ workspaceId: candidate.workspace.id, matchedSlug: matchingSpaces[0].slug }]
        : [];
    });
    if (byPrefixAndBasePath.length === 1) {
      return byPrefixAndBasePath[0];
    }
  }
  return null;
}

/**
 * Explain a missing-workspace refusal with the id the caller passed and, when
 * cheap and permission-safe, the workspaces this caller can actually reach.
 *
 * Uses `listAccessibleWorkspaces(context)` — the same permission boundary as
 * `workspace_list` — so it never reveals another agent's private workspace,
 * another project's workspace, or the Memory Spaces container. When the caller
 * has accessible Memory Spaces, notes that Memory Spaces are omitted from
 * "Workspaces you can reach" and points back to `save_memory({ target_slug })`
 * (naming a unique near-match container id only when certain).
 */
async function describeMissingWorkspace(
  workspaceIdOrSlug: string,
  context: WorkspaceCallerContext,
  options: MissingWorkspaceHintOptions = {},
): Promise<string> {
  const requested = workspaceIdOrSlug.trim();
  const lead = requested
    ? `No workspace '${requested}' you can reach; check the id.`
    : "No workspace id was given; check the id.";
  let reachable: AccessibleWorkspace[] = [];
  try {
    const listed = await listAccessibleWorkspaces(context);
    if (Array.isArray(listed)) {
      reachable = listed;
    }
  } catch {
    // Callers or unit tests that cannot enumerate workspaces still get the
    // requested id in the refusal.
  }
  const memoryContainers = await accessibleMemorySpaceContainers(context, options.requirement ?? "use");
  const nearest = findNearestAccessibleMemoryContainer(requested, options.basePath, memoryContainers);
  const memoryNote =
    memoryContainers.length > 0
      ? nearest
        ? `${reachable.length > 0 ? 'Memory Spaces are not in "Workspaces you can reach"' : "Memory Spaces are not listed as reachable workspaces"}; if you meant workspaceId '${nearest.workspaceId}', verify the exact workspaceId and basePath with save_memory({ target_slug${nearest.matchedSlug ? `: "${nearest.matchedSlug}"` : ""} }).`
        : `${reachable.length > 0 ? 'Memory Spaces are not in "Workspaces you can reach"' : "Memory Spaces are not listed as reachable workspaces"}; use the exact workspaceId and basePath from save_memory({ target_slug }).`
      : "";

  if (reachable.length === 0) {
    return memoryNote
      ? `workspace_not_found_or_inaccessible: ${lead} ${memoryNote}`
      : `workspace_not_found_or_inaccessible: ${lead}`;
  }
  const shown = reachable.slice(0, MAX_REACHABLE_WORKSPACES_IN_REFUSAL).map(({ workspace }) => {
    const label = workspace.name || workspace.slug;
    return label && label !== workspace.id ? `${label} (${workspace.id})` : workspace.id;
  });
  const overflow =
    reachable.length > MAX_REACHABLE_WORKSPACES_IN_REFUSAL
      ? `, and ${reachable.length - MAX_REACHABLE_WORKSPACES_IN_REFUSAL} more (use workspace_list)`
      : "";
  const reachableSentence = `Workspaces you can reach: ${shown.join(", ")}${overflow}.`;
  return memoryNote
    ? `workspace_not_found_or_inaccessible: ${lead} ${reachableSentence} ${memoryNote}`
    : `workspace_not_found_or_inaccessible: ${lead} ${reachableSentence}`;
}

export async function requireWorkspaceAccess(
  workspaceIdOrSlug: string,
  context: WorkspaceCallerContext,
  requirement: WorkspaceAccessRequirement,
): Promise<AccessibleWorkspace> {
  assertNotImportedAgent(context.agentId);
  const workspace = await workspaceGet(workspaceIdOrSlug.trim());
  if (!workspace) {
    throw new Error(await describeMissingWorkspace(workspaceIdOrSlug, context, { requirement }));
  }
  if (requirement === "manage" && workspace.agentId === ENGRAM_AGENT_ID) {
    throw new Error("protected_system_agent: Engram's agent workspace is fixed");
  }

  // The canonical agent Workspace follows its owner across projects and also
  // works in project-less execution contexts. Avoid consulting project state
  // before applying that invariant.
  if (isCanonicalOwner(workspace, context)) {
    return {
      workspace,
      access: resolveWorkspaceCallerAccess({ workspace, context }),
    };
  }

  const projectScope = workspaceLinkProjectScope(context);
  const connection = !isStandaloneProjectWorkspaceId(workspace.id)
    ? null
    : projectScope
      ? resolveEntityLinks({
          entityType: "workspace",
          ...projectScope,
        }).find((candidate) => candidate.entityId === workspace.id)
      : (() => {
          const globalLink = getGlobalLink("workspace", workspace.id);
          return globalLink
            ? {
                entityType: "workspace" as const,
                entityId: workspace.id,
                access: globalLink.access,
                projectAccess: null,
                globalAccess: globalLink.access,
                projectIds: [],
                global: true,
                inherited: null,
              }
            : null;
        })();
  const access = resolveWorkspaceCallerAccess({ workspace, context, connection });
  if (!access.use) {
    const refusal = describeInaccessibleWorkspace(workspace, context);
    const sessionKey = clean(context.sessionKey);
    // A trusted agent's own tool call to a workspace in another project is confirmed, not refused (A-1126-37). The
    // other refusals composed above (another agent's private workspace, Memory Spaces) stand whatever is sent.
    if (
      !refusal.startsWith("workspace_in_another_project:") ||
      !sessionKey ||
      !context.confirm ||
      !confirmableCaller(context)
    ) {
      throw new Error(refusal);
    }
    confirmWorkspaceInAnotherProject({
      workspace,
      callerProjectId: resolveWorkspaceCallerProjectId(context),
      sessionKey,
      runId: clean(context.runId),
      confirm: context.confirm,
    });
    return { workspace, access: { ...access, use: true, manage: true } };
  }
  if (requirement === "manage" && !access.manage) {
    throw new Error("workspace_manage_access_required");
  }
  return { workspace, access };
}

function jobBasePathConnection(input: {
  workspace: Workspace;
  basePath: string;
  context: WorkspaceCallerContext;
}): ResolvedEntityLink | null {
  const projectId = resolveWorkspaceCallerProjectId(input.context);
  if (!projectId) {
    return null;
  }
  // A job's base-path grant is its own project's jobs, and nothing else:
  // entity type `job` never inherits from a parent project, and no member or
  // ancestor project is consulted.
  const connections = resolveEntityLinks({
    entityType: "job",
    projectId,
  }).filter((connection) => connection.projectIds.length > 0);
  if (connections.length === 0) {
    return null;
  }
  const getJob = getDb().prepare("SELECT id, workspaces FROM jobs WHERE id = ?");
  const workspaceRoot = path.resolve(input.workspace.localPath);

  for (const connection of connections) {
    const row = getJob.get(connection.entityId) as { id: string; workspaces: string } | undefined;
    if (!row) {
      continue;
    }
    let refs: Array<{ workspaceId?: string; uri?: string; path?: string }>;
    try {
      const parsed = JSON.parse(row.workspaces) as unknown;
      if (!Array.isArray(parsed)) {
        continue;
      }
      refs = parsed as Array<{
        workspaceId?: string;
        uri?: string;
        path?: string;
      }>;
    } catch {
      continue;
    }
    for (const ref of refs) {
      let jobBasePath: string | undefined;
      try {
        jobBasePath = normaliseBasePath(ref.path);
      } catch {
        continue;
      }
      if (!jobBasePath) {
        continue;
      }
      const sameWorkspace = ref.workspaceId
        ? ref.workspaceId === input.workspace.id
        : // A ref that names no workspace id is matched by its uri, which the
          // job row persisted when it was created and the Workspace record
          // derives now. Two routes to one directory, so the question is where
          // each lands and not how it is spelled.
          typeof ref.uri === "string" && isSamePath(ref.uri, workspaceRoot);
      if (!sameWorkspace) {
        continue;
      }
      // path-comparison-allow: two workspace-RELATIVE basePaths, both already
      // measured against the same workspace root. No absolute path here.
      if (
        input.basePath === jobBasePath ||
        // path-comparison-allow: two workspace-RELATIVE basePaths, both already
        // measured against the same workspace root.
        input.basePath.startsWith(`${jobBasePath}/`)
      ) {
        return connection;
      }
    }
  }
  return null;
}

/**
 * Resolve Workspace access for a scoped subdirectory. A project job grants
 * read/write access only to its own recorded `workspaceId + basePath` subtree;
 * it never grants access to the shared Workspace root or sibling job folders.
 */
export async function requireWorkspaceBasePathAccess(
  workspaceIdOrSlug: string,
  basePathValue: string | undefined,
  context: WorkspaceCallerContext,
  requirement: WorkspaceAccessRequirement,
): Promise<AccessibleWorkspace> {
  assertNotImportedAgent(context.agentId);
  const basePath = normaliseBasePath(basePathValue);
  try {
    const workspaceAccess = await requireWorkspaceAccess(workspaceIdOrSlug, context, requirement);
    return { ...workspaceAccess, basePath, entitlement: "workspace" };
  } catch (workspaceError) {
    if (!basePath) {
      throw workspaceError;
    }
    const workspace = await workspaceGet(workspaceIdOrSlug.trim());
    if (!workspace) {
      throw new Error(await describeMissingWorkspace(workspaceIdOrSlug, context, { basePath, requirement }), {
        cause: workspaceError,
      });
    }
    const jobConnection = jobBasePathConnection({ workspace, basePath, context });
    if (!jobConnection) {
      throw workspaceError;
    }
    return {
      workspace,
      basePath,
      entitlement: "job",
      access: resolveProjectResourceAccess({
        owner: false,
        connection: {
          access: "manage",
          projectIds: jobConnection.projectIds,
          global: false,
        },
      }),
    };
  }
}

/** Resolve an absolute path to its most specific registered Workspace. */
export async function requireWorkspacePathAccess(
  targetPath: string,
  context: WorkspaceCallerContext,
  requirement: WorkspaceAccessRequirement,
): Promise<AccessibleWorkspace> {
  assertNotImportedAgent(context.agentId);
  const target = path.resolve(targetPath);
  // The match and the remainder come from ONE call, because the remainder is
  // only meaningful against the spelling that matched: testing containment
  // over both spellings and then measuring `path.relative` against the row's
  // own spelling gives a correct yes and a `../../.1p/...` remainder.
  const matches = (await workspaceList())
    .map((candidate) => ({ candidate, relative: relativeWithin(candidate.localPath, target) }))
    .filter((entry): entry is { candidate: Workspace; relative: string } => entry.relative !== null)
    .toSorted((left, right) => right.candidate.localPath.length - left.candidate.localPath.length);
  const match = matches[0];
  const workspace = match?.candidate;
  // Not an id that did not resolve: the path is inside no Workspace at all.
  // The code is kept for the callers that branch on it, and the sentence says
  // which of the two things actually happened -- reading the bare code, the
  // caller cannot tell a bad Workspace id from a path outside every Workspace.
  if (!workspace) {
    throw new Error(`workspace_not_found_or_inaccessible: '${target}' is not inside any Workspace`);
  }
  const relative = (match as { relative: string }).relative.replaceAll("\\", "/");
  return requireWorkspaceFileAccess(workspace.id, undefined, relative || ".", context, requirement);
}

function memoryAccessForPath(
  targetPath: string,
  context: WorkspaceCallerContext,
): {
  matched: boolean;
  read: boolean;
  write: boolean;
  scope?: EffectiveProjectResourceAccess["scope"];
} {
  const target = path.resolve(targetPath);
  const memory = listMemorySystems()
    .filter((candidate) => pathIsWithin(candidate.system_root, target))
    .toSorted((left, right) => right.system_root.length - left.system_root.length)[0];
  if (!memory) {
    return { matched: false, read: false, write: false };
  }
  const policies = resolveMemorySystemScopePolicies(resolveWorkspaceCallerProjectId(context) ?? undefined);
  const access = resolveMemorySystemAccess({
    agentId: clean(context.agentId),
    spaceKind: memory.space_kind,
    ownerAgentId: memory.owner_agent_id,
    access: memory.access_json,
    policy: memorySystemScopePolicy(policies, memory.memory_id),
  });
  return {
    matched: true,
    read: access.read,
    write: access.write,
    scope: access.scope === "primary" ? "owner" : access.scope === "global" ? "global" : "project",
  };
}

/**
 * File-level authority. A registered Memory root is a stricter resource
 * boundary than its containing Workspace: effective Memory read/write decides
 * both denial and allowance before generic Workspace policy is considered.
 */
export async function requireWorkspaceFileAccess(
  workspaceIdOrSlug: string,
  basePathValue: string | undefined,
  relativePathValue: string | undefined,
  context: WorkspaceCallerContext,
  requirement: WorkspaceAccessRequirement,
): Promise<AccessibleWorkspace> {
  assertNotImportedAgent(context.agentId);
  const workspace = await workspaceGet(workspaceIdOrSlug.trim());
  if (!workspace) {
    let basePath: string | undefined;
    try {
      basePath = normaliseBasePath(basePathValue);
    } catch {
      basePath = undefined;
    }
    throw new Error(await describeMissingWorkspace(workspaceIdOrSlug, context, { basePath, requirement }));
  }
  const basePath = normaliseBasePath(basePathValue);
  const root = basePath ? path.resolve(workspace.localPath, basePath) : path.resolve(workspace.localPath);
  const target = relativePathValue ? path.resolve(root, relativePathValue) : root;
  if (!pathIsWithin(root, target)) {
    throw new Error("invalid_workspace_path");
  }

  const memoryAccess = memoryAccessForPath(target, context);
  if (memoryAccess.matched) {
    if (requirement === "use" && !memoryAccess.read) {
      throw new Error("memory_read_access_required");
    }
    if (requirement === "manage" && !memoryAccess.write) {
      throw new Error("memory_write_access_required");
    }
    return {
      workspace,
      basePath,
      entitlement: "memory",
      access: {
        use: memoryAccess.read || memoryAccess.write,
        manage: memoryAccess.write,
        scope: memoryAccess.scope ?? "project",
      },
    };
  }
  return requireWorkspaceBasePathAccess(workspace.id, basePath, context, requirement);
}

export function isPathWithinWorkspace(root: string, target: string): boolean {
  return pathIsWithin(root, target);
}
