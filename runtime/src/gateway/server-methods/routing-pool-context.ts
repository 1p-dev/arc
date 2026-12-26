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
  checkCrossPayerPoolAccess,
  describePoolPayer,
  effectiveAllowedPoolsForProject,
  type ResolvedActivePool,
  resolveActivePoolForContext,
} from "../../agents/routing/active-pool.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  normalizeAccountPoolId,
} from "../../agents/routing/pools-store.js";
import type { RoutingContext } from "../../agents/routing/providers.js";
import type { ResolvedRoute } from "../../agents/routing/router.js";
import type { SessionEntry, SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { DEFAULT_PROJECT_ID } from "../../projects/pool-read.js";
import { getProject, listProjectsForEntity } from "../../projects/store.js";
import type { Project } from "../../projects/types.js";
import { isDirectOperatorChatConnection } from "../operator-chat-connection.js";
import type { GatewayClient } from "./types.js";

const log = createSubsystemLogger("gateway/routing");

type PoolRef = { id: string; name: string; source: ActivePoolSource };

export type ActivePoolReport = PoolRef & {
  /** False when the pool id in force is not in `account_pools` (fail-closed: it is never read as Default Pool). */
  exists: boolean;
  /** Who pays for the pool, in the words the cross-payer card uses (`describePoolPayer`). */
  payerSummary: string;
  /**
   * True when the pool in force could not be read: an empty Default Pool fence (`exists: true`), or a named pool that is
   * not known to be deleted (`exists: false`).
   */
  storeUnavailableFenced?: true;
  /** What the chat would be on with no pool of its own; present only when the chat has one. */
  inheritedFallback?: PoolRef;
  /**
   * Present on an operator-simulated pool outside the project's allowed pools: picking it for a chat in that project
   * asks the operator to confirm before switching payers. Absent when inside the project's allowed pools.
   */
  needsConfirmation?: true;
  /** Plain-word sentence paired with `needsConfirmation`, naming the project and its allowed pools. */
  confirmationNote?: string;
  /** Plain-word sentence noting a simulated picked pool is checked again when applied to a real chat. */
  simulationNote?: string;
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

type ProjectPoolFacts = Pick<Project, "id" | "name" | "allowedPools" | "allowedPoolsUnreadable" | "defaultPoolId">;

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
  // A list that cannot be read is no policy either, so the page doesn't take it for a project with no pool settings.
  if (!project || project.allowedPoolsUnreadable) {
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

const SIMULATED_POOL_CHECKED_AGAIN_NOTE =
  "Simulation only; picking this pool for a real chat checks project permissions again when applied.";

function simulatedPoolConfirmation(params: {
  poolId: string;
  poolName: string;
  exists: boolean;
  storeUnavailableFenced?: true;
  projectPoolPolicy: ProjectPoolPolicyReport | null;
}): { needsConfirmation: true; confirmationNote: string } | undefined {
  if (!params.exists || params.storeUnavailableFenced || !params.projectPoolPolicy) {
    return undefined;
  }
  const access = checkCrossPayerPoolAccess({
    requestedPool: {
      id: params.poolId,
      name: params.poolName,
      isDefault: params.poolId === DEFAULT_ACCOUNT_POOL_ID,
    },
    project: {
      id: params.projectPoolPolicy.projectId,
      name: params.projectPoolPolicy.projectName,
      allowedPools: params.projectPoolPolicy.allowedPools,
      defaultPoolId: params.projectPoolPolicy.defaultPoolId,
    },
  });
  if (access.allowed) {
    return undefined;
  }
  const projectLabel = access.projectName?.trim() || access.projectId || "this project";
  const allowedList = access.allowedPools.join(", ");
  return {
    needsConfirmation: true,
    confirmationNote: `Account pool "${access.requestedPoolName}" is outside ${projectLabel}'s allowed pools (${allowedList}); picking it for a chat in ${projectLabel} asks the operator to confirm first.`,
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
    /** True when `routing.test` applied an operator-simulated pool on a sessionless simulation. */
    simulatedPoolApplied?: boolean;
  },
  deps: RoutingTestPoolDeps = {},
): RoutingTestPools {
  const { route, context } = params;
  // A route carries no pool when the Default Pool row is not stored yet; resolution then said "default" itself.
  const id = route.poolId ?? DEFAULT_ACCOUNT_POOL_ID;
  const name = route.poolName ?? (id === DEFAULT_ACCOUNT_POOL_ID ? DEFAULT_ACCOUNT_POOL_NAME : id);
  const sessionPool = readSessionPool(params.chatEntry);
  const projectPoolPolicy = readProjectPolicy(context.projectId, deps.readProject ?? getProject);

  const inheritedFallback = sessionPool
    ? readInheritedFallback(context, deps.resolveFallbackPool ?? ((query) => resolveActivePoolForContext(query)))
    : undefined;
  const confirmation = params.simulatedPoolApplied
    ? simulatedPoolConfirmation({
        poolId: id,
        poolName: name,
        exists: route.poolExists ?? true,
        storeUnavailableFenced: route.poolStoreUnavailableFenced,
        projectPoolPolicy,
      })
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
      ...(confirmation ? confirmation : {}),
      ...(params.simulatedPoolApplied ? { simulationNote: SIMULATED_POOL_CHECKED_AGAIN_NOTE } : {}),
    },
    sessionPool,
    projectPoolPolicy,
  };
}

export type OperatorSimulatedPoolResult =
  | { ok: true; context: RoutingContext; applied: boolean }
  | { ok: false; error: string };

/**
 * Apply an operator-picked `poolId` to a pure `routing.test` simulation context after `sanitizeContext`.
 *
 * Only the operator's direct chat UI (`isDirectOperatorChatConnection`) on a sessionless simulation (neither
 * `chatSessionKey` nor `context.sessionId` present) may simulate a chosen pool. Sets only `poolId` and
 * `sessionPoolAssignedBy: "operator"` so resolution follows Rule 1 exactly like an operator pick on a chat without
 * widening `sanitizeContext` or accepting `resolvedPool`.
 */
export function withOperatorSimulatedPool(params: {
  context: RoutingContext;
  rawPoolId: unknown;
  hasChatSession: boolean;
  client: GatewayClient | null | undefined;
}): OperatorSimulatedPoolResult {
  if (params.hasChatSession || !isDirectOperatorChatConnection(params.client)) {
    return { ok: true, context: params.context, applied: false };
  }
  if (params.rawPoolId === undefined || params.rawPoolId === null) {
    return { ok: true, context: params.context, applied: false };
  }
  if (typeof params.rawPoolId === "string" && params.rawPoolId.trim() === "") {
    return { ok: true, context: params.context, applied: false };
  }
  let poolId: string;
  try {
    poolId = normalizeAccountPoolId(params.rawPoolId);
  } catch {
    return { ok: false, error: "invalid poolId" };
  }
  return {
    ok: true,
    context: {
      ...params.context,
      poolId,
      sessionPoolAssignedBy: "operator",
    },
    applied: true,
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
