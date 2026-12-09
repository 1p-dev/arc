/**
 * The pool half of a `routing.test` answer (T-1208, the unified account pool chooser): which pool a chat or run is
 * on and why, what the chat itself stored, and the project policy that says which other pools are free to pick.
 *
 * The runtime owns these rules, so the UI reads them here instead of recomputing the hierarchy. `routing.test` runs
 * on every chat open: this module reads only what the route already resolved (`ResolvedRoute.poolSource`), the chat's
 * stored row, one fallback resolution and one project by key. It lists and scans nothing.
 */

import {
  type ActivePoolSource,
  describePoolPayer,
  effectiveAllowedPoolsForProject,
  type ResolvedActivePool,
  resolveActivePoolForContext,
} from "../../agents/routing/active-pool.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME } from "../../agents/routing/pools-store.js";
import type { RoutingContext } from "../../agents/routing/providers.js";
import type { ResolvedRoute } from "../../agents/routing/router.js";
import type { SessionEntry, SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { DEFAULT_PROJECT_ID } from "../../projects/pool-read.js";
import { getProject, listProjectsForEntity } from "../../projects/store.js";
import type { Project } from "../../projects/types.js";

const log = createSubsystemLogger("gateway/routing");

type PoolRef = { id: string; name: string; source: ActivePoolSource };

export type ActivePoolReport = PoolRef & {
  /** False when the pool id in force is not in `account_pools` (fail-closed: it is never read as Default Pool). */
  exists: boolean;
  /** Who pays for the pool, in the words the cross-payer card uses (`describePoolPayer`). */
  payerSummary: string;
  /** True when a store was unreadable on a fenced install and the pool is an empty Default Pool fence. */
  storeUnavailableFenced?: true;
  /** What the chat would be on with no pool of its own; present only when the chat has one. */
  inheritedFallback?: PoolRef;
};

export type SessionPoolReport = {
  poolId: string;
  assignedBy?: SessionPoolAssignedBy;
  /** Whether helpers started from this chat inherit its pool: true unless the stored flag is `false`. */
  coversChildren: boolean;
};

export type ProjectPoolPolicyReport = {
  projectId: string;
  projectName?: string;
  defaultPoolId?: string;
  /** The stored list; empty when the project sets none. */
  allowedPools: string[];
  /** The pools the project's chats may use without confirmation (`effectiveAllowedPoolsForProject`). */
  effectiveAllowedPools: string[];
};

export type RoutingTestPools = {
  activePool: ActivePoolReport;
  sessionPool: SessionPoolReport | null;
  projectPoolPolicy: ProjectPoolPolicyReport | null;
};

/** What of the resolved route this report reads. `resolveRoute` always sets the source and the existence flag. */
type RoutePoolFacts = Pick<
  ResolvedRoute,
  "poolId" | "poolName" | "poolSource" | "poolExists" | "poolStoreUnavailableFenced"
>;

type ProjectPoolFacts = Pick<Project, "id" | "name" | "allowedPools" | "defaultPoolId">;

/** The pool fields of a chat's stored row. */
type ChatPoolFields = Pick<SessionEntry, "poolId" | "poolAssignedBy" | "poolCoversChildren">;

export type RoutingTestPoolDeps = {
  /** The pool the chat would resolve to with no session pool. */
  resolveFallbackPool?: (params: { agentId?: string; projectId?: string }) => ResolvedActivePool;
  readProject?: (projectId: string) => ProjectPoolFacts | null;
};

function nameOfResolved(resolved: Pick<ResolvedActivePool, "poolId" | "pool">): string {
  if (resolved.pool) {
    return resolved.pool.name;
  }
  return resolved.poolId === DEFAULT_ACCOUNT_POOL_ID ? DEFAULT_ACCOUNT_POOL_NAME : resolved.poolId;
}

function readSessionPool(entry: ChatPoolFields | undefined): SessionPoolReport | null {
  const poolId = entry?.poolId?.trim();
  if (!poolId) {
    return null;
  }
  return {
    poolId,
    ...(entry?.poolAssignedBy ? { assignedBy: entry.poolAssignedBy } : {}),
    coversChildren: entry?.poolCoversChildren !== false,
  };
}

function readInheritedFallback(
  context: Pick<RoutingContext, "agentId" | "projectId">,
  resolveFallback: NonNullable<RoutingTestPoolDeps["resolveFallbackPool"]>,
): PoolRef | undefined {
  try {
    const fallback = resolveFallback({ agentId: context.agentId, projectId: context.projectId });
    return { id: fallback.poolId, name: nameOfResolved(fallback), source: fallback.source };
  } catch (err) {
    // The route already resolved the pool in force; a fallback that cannot be read leaves only the "inherit" label bare.
    log.warn(`evt=routing-test-fallback-unreadable error=${String(err)}`);
    return undefined;
  }
}

function readProjectPolicy(
  projectIdValue: string | undefined,
  readProject: (projectId: string) => ProjectPoolFacts | null,
): ProjectPoolPolicyReport | null {
  // The project the pool resolution reads: a context with none is in Default Project (`resolveActivePoolForContext`).
  const projectId = projectIdValue?.trim() || DEFAULT_PROJECT_ID;
  let project: ProjectPoolFacts | null;
  try {
    project = readProject(projectId);
  } catch (err) {
    // A project that cannot be read has no policy to show; the chat's pool itself does not depend on this read.
    log.warn(`evt=routing-test-project-unreadable project=${projectId} error=${String(err)}`);
    return null;
  }
  if (!project) {
    return null;
  }
  return {
    projectId: project.id,
    projectName: project.name,
    ...(project.defaultPoolId ? { defaultPoolId: project.defaultPoolId } : {}),
    allowedPools: [...(project.allowedPools ?? [])],
    effectiveAllowedPools: effectiveAllowedPoolsForProject(project),
  };
}

/**
 * The pool report for one `routing.test` answer. `route` is the route the same call resolved, so the report cannot
 * disagree with it; `chatEntry` is the chat's stored row when the caller asked about a chat.
 */
export function describeRoutingTestPools(
  params: {
    route: RoutePoolFacts;
    context: Pick<RoutingContext, "agentId" | "projectId">;
    chatEntry?: ChatPoolFields;
  },
  deps: RoutingTestPoolDeps = {},
): RoutingTestPools {
  const { route, context } = params;
  // A route carries no pool when the Default Pool row is not stored yet; resolution then said "default" itself.
  const id = route.poolId ?? DEFAULT_ACCOUNT_POOL_ID;
  const name = route.poolName ?? (id === DEFAULT_ACCOUNT_POOL_ID ? DEFAULT_ACCOUNT_POOL_NAME : id);
  const sessionPool = readSessionPool(params.chatEntry);

  const inheritedFallback = sessionPool
    ? readInheritedFallback(context, deps.resolveFallbackPool ?? ((query) => resolveActivePoolForContext(query)))
    : undefined;

  return {
    activePool: {
      id,
      name,
      source: route.poolSource ?? "default",
      exists: route.poolExists ?? true,
      payerSummary: describePoolPayer({ id, name, isDefault: id === DEFAULT_ACCOUNT_POOL_ID }),
      ...(route.poolStoreUnavailableFenced ? { storeUnavailableFenced: true as const } : {}),
      ...(inheritedFallback ? { inheritedFallback } : {}),
    },
    sessionPool,
    projectPoolPolicy: readProjectPolicy(context.projectId, deps.readProject ?? getProject),
  };
}

/**
 * The project a simulated chat is asked about. A stored chat's own project always wins (`chatRoutingContext` read
 * it); a chat with no stored row yet, as a blank new chat has none, takes the project the caller names, because the
 * runtime cannot know it from the chat.
 */
export function withNamedProject(
  context: RoutingContext,
  named: { chatStored: boolean; projectId?: string },
): RoutingContext {
  if (named.chatStored || context.projectId || !named.projectId) {
    return context;
  }
  return { ...context, projectId: named.projectId };
}

/**
 * When a simulation names an agent without a chat or project (for example
 * `routing simulate agentId=local-lead`), derive its project if the agent
 * belongs to exactly one project. Multi-project agents (such as `main`) keep
 * `projectId` unset so the simulator never guesses between projects.
 */
export function withSimulatedAgentProject(
  context: RoutingContext,
  deps: { listAgentProjects?: (agentId: string) => ReadonlyArray<{ id: string }> } = {},
): RoutingContext {
  if (context.projectId || !context.agentId) {
    return context;
  }
  try {
    const projects = (deps.listAgentProjects ?? ((agentId) => listProjectsForEntity("agent", agentId)))(
      context.agentId,
    );
    if (projects.length === 1 && projects[0]?.id) {
      return { ...context, projectId: projects[0].id };
    }
  } catch (err) {
    log.warn(`evt=routing-test-agent-project-unreadable agent=${context.agentId} error=${String(err)}`);
  }
  return context;
}
