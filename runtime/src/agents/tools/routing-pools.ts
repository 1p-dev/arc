/**
 * Unified Account Pool actions for the `routing` tool (`routing.ts`):
 * - `pools`: list all account pools (`pools.list`) plus the calling session's active pool and project's allowed pools.
 * - `assign_pool`: assign a pool to this chat/task (`scope: "session"`, default) or an agent (`scope: "agent"`).
 *   Enforces the cross-payer confirm guard (`active-pool.ts` `checkCrossPayerPoolAccess`):
 *   - Pools inside the project's `allowedPools` (or `"default"` when unset) apply immediately.
 *   - Pools outside `allowedPools` raise a `pool-assign` confirmation card naming the pool, who pays,
 *     and whether approval covers this task and its children (never silent cross-payer leak, never flat refusal).
 * - `check_pool_capability`: check whether the active pool can serve a `(kind, modelRef)` via `evaluateAvailability`,
 *   returning the exact verdict reason and a concrete alternative pool (with payer) when unavailable.
 */

import { isRoutingKind, ROUTING_KINDS } from "../../canon/routing-kinds.js";
import type { SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { getProject, getSessionProjectId } from "../../projects/store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import {
  checkCrossPayerPoolAccess,
  describePoolPayer,
  effectiveAllowedPoolsForProject,
  evaluatePoolCapabilityWithAlternative,
  resolveActivePoolForContext,
} from "../routing/active-pool.js";
import {
  type AccountPool,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  normalizeAccountPoolId,
  readAccountPool,
} from "../routing/pools-store.js";
import { askForAccess, type AskForAccessResult } from "./permission-request-tool.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";

export const ROUTING_POOL_ACTIONS = ["pools", "assign_pool", "check_pool_capability"] as const;
export type RoutingPoolAction = (typeof ROUTING_POOL_ACTIONS)[number];

export function isRoutingPoolAction(value: unknown): value is RoutingPoolAction {
  return typeof value === "string" && (ROUTING_POOL_ACTIONS as readonly string[]).includes(value);
}

export type RoutingPoolToolDeps = {
  sessionKey?: string;
  agentId?: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
  rpc?: <T>(method: string, params: Record<string, unknown>) => Promise<T>;
  askAccess?: typeof askForAccess;
  readPool?: (poolId: string) => AccountPool | undefined;
  readSessionProject?: (sessionKey: string) => {
    id: string;
    name?: string;
    allowedPools?: readonly string[];
    defaultPoolId?: string;
  } | null;
  readSessionEntry?: (
    sessionKey: string,
  ) => { poolId?: string; poolAssignedBy?: SessionPoolAssignedBy } | undefined;
};

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string, extra?: Record<string, unknown>) {
  return { status: "error", error: code, message, ...extra };
}

function defaultRpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
  return withLoopbackGateway((client) => client.request<T>(method, params));
}

function defaultReadSessionProject(sessionKey: string) {
  try {
    const projectId = getSessionProjectId(sessionKey);
    if (!projectId) {
      return null;
    }
    return getProject(projectId);
  } catch {
    return null;
  }
}

export async function runRoutingPoolAction(
  action: RoutingPoolAction,
  params: Record<string, unknown>,
  deps: RoutingPoolToolDeps,
): Promise<Record<string, unknown>> {
  const rpc = deps.rpc ?? defaultRpc;
  const readPool = deps.readPool ?? readAccountPool;
  const readProject = deps.readSessionProject ?? defaultReadSessionProject;
  const readSessionEntry =
    deps.readSessionEntry ??
    ((key: string) => {
      try {
        return loadSessionEntry(key).entry;
      } catch {
        return undefined;
      }
    });
  const sessionKey = deps.sessionKey?.trim() || "";
  const requesterAgentId = deps.agentId?.trim() || (sessionKey ? resolveAgentIdFromSessionKey(sessionKey) : "main");
  const callerSession = sessionKey ? readSessionEntry(sessionKey) : undefined;
  const project = sessionKey ? readProject(sessionKey) : null;
  const allowedPools = effectiveAllowedPoolsForProject(project ?? undefined);

  if (action === "pools") {
    const payload = await rpc<{
      pools?: Array<AccountPool & { readyCount?: number; accountCount: number }>;
      defaultPoolId?: string;
    }>("pools.list", {});
    const active = resolveActivePoolForContext({
      sessionPoolId: callerSession?.poolId,
      sessionPoolAssignedBy: callerSession?.poolAssignedBy,
      agentId: requesterAgentId,
      projectId: project?.id,
    });
    return ok({
      pools: payload.pools ?? [],
      defaultPoolId: payload.defaultPoolId ?? DEFAULT_ACCOUNT_POOL_ID,
      activePoolId: active.poolId,
      activePoolSource: active.source,
      allowedPools,
      ...(project ? { projectId: project.id, projectName: project.name } : {}),
    });
  }

  if (action === "check_pool_capability") {
    const rawKind = typeof params.kind === "string" ? params.kind.trim() : "";
    if (!isRoutingKind(rawKind)) {
      return err("invalid_params", `check_pool_capability needs kind: one of ${ROUTING_KINDS.join(", ")}.`);
    }
    const modelRef = typeof params.modelRef === "string" ? params.modelRef.trim() : "";
    if (!modelRef) {
      return err("invalid_params", "check_pool_capability needs modelRef (e.g. 'openai/gpt-image-2').");
    }
    const requestedPoolId =
      typeof params.poolId === "string" && params.poolId.trim()
        ? params.poolId.trim().toLowerCase()
        : resolveActivePoolForContext({
            sessionPoolId: callerSession?.poolId,
            sessionPoolAssignedBy: callerSession?.poolAssignedBy,
            agentId: requesterAgentId,
            projectId: project?.id,
          }).poolId;

    const checked = evaluatePoolCapabilityWithAlternative({
      kind: rawKind,
      modelRef,
      activePoolId: requestedPoolId,
      allowedPools,
    });
    return ok({
      poolId: requestedPoolId,
      kind: rawKind,
      modelRef,
      usable: checked.activeVerdict.automatic,
      automatic: checked.activeVerdict.automatic,
      pickable: checked.activeVerdict.pickable,
      enabled: checked.activeVerdict.enabled,
      reason: checked.activeVerdict.reason,
      explanation: checked.activeVerdict.explanation,
      canBill: checked.activeVerdict.canBill,
      billingPhrase: checked.activeVerdict.billingPhrase,
      readyProfiles: checked.activeVerdict.readyProfiles,
      ...(checked.alternative
        ? {
            alternativePool: {
              poolId: checked.alternative.poolId,
              poolName: checked.alternative.poolName,
              payerSummary: checked.alternative.payerSummary,
              withinProjectAllowedPools: checked.alternative.withinProjectAllowedPools,
              automatic: checked.alternative.verdict.automatic,
              pickable: checked.alternative.verdict.pickable,
              readyProfiles: checked.alternative.verdict.readyProfiles,
            },
          }
        : {}),
    });
  }

  // action === "assign_pool"
  const rawPoolId = typeof params.poolId === "string" ? params.poolId.trim() : "";
  if (!rawPoolId) {
    return err("invalid_params", "assign_pool needs poolId: the target account pool id (or 'default').");
  }
  let normalizedPoolId: string;
  try {
    normalizedPoolId = normalizeAccountPoolId(rawPoolId);
  } catch {
    return err("invalid_params", `Invalid poolId: "${rawPoolId}".`);
  }

  const scope = params.scope === "agent" ? "agent" : "session";
  const targetAgentId =
    scope === "agent"
      ? typeof params.agentId === "string" && params.agentId.trim()
        ? params.agentId.trim()
        : requesterAgentId
      : requesterAgentId;
  if (scope === "session" && !sessionKey) {
    return err("no_session", "No calling session to assign a pool to; pass scope='agent' with agentId instead.");
  }

  const targetPool =
    normalizedPoolId === DEFAULT_ACCOUNT_POOL_ID
      ? (readPool(DEFAULT_ACCOUNT_POOL_ID) ?? {
          id: DEFAULT_ACCOUNT_POOL_ID,
          name: DEFAULT_ACCOUNT_POOL_NAME,
          isDefault: true,
        })
      : readPool(normalizedPoolId);
  if (!targetPool) {
    return err("not_found", `Account pool "${normalizedPoolId}" does not exist. Use action='pools' to list pools.`);
  }

  const decision = checkCrossPayerPoolAccess({
    requestedPool: targetPool,
    project,
  });

  // Agent-level pool bindings (`agent_pools`) are global across projects and take precedence
  // over `project.defaultPoolId` (Tier 3 > Tier 4), so agents always require operator confirmation
  // via a `pool-assign` card rather than silently mutating global agent bindings over loopback.
  if (scope === "agent" || !decision.allowed) {
    const payerSummary = !decision.allowed ? decision.payerSummary : describePoolPayer(targetPool);
    const coversChildren = params.coversChildren !== false;
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : scope === "agent"
          ? `Set default account pool for agent ${targetAgentId} to ${decision.requestedPoolName} (${payerSummary}).`
          : `Use account pool ${decision.requestedPoolName} (${payerSummary}) for this work.`;
    const ask = deps.askAccess ?? askForAccess;
    const asked: AskForAccessResult = await ask({
      requesterId: requesterAgentId,
      change: {
        kind: "pool-assign",
        poolId: decision.requestedPoolId,
        poolName: decision.requestedPoolName,
        payerSummary,
        targetKind: scope,
        targetId: scope === "session" ? sessionKey : targetAgentId,
        coversChildren,
        ...(project?.id ? { projectId: project.id } : {}),
        ...(project?.name ? { projectName: project.name } : {}),
      },
      reason,
      sessionKey: sessionKey || undefined,
      operatorDeviceTurn: deps.operatorDeviceTurn,
    });
    if (!asked.ok) {
      return err("confirmation_refused", asked.message, {
        requiresConfirmation: true,
        poolId: decision.requestedPoolId,
        poolName: decision.requestedPoolName,
        payerSummary,
        allowedPools: decision.allowedPools,
      });
    }
    return {
      status: "pending",
      requiresConfirmation: true,
      requestId: asked.requestId,
      question: asked.question,
      poolId: decision.requestedPoolId,
      poolName: decision.requestedPoolName,
      payerSummary,
      coversChildren,
      allowedPools: decision.allowedPools,
      message: asked.message,
      ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    };
  }

  await rpc("sessions.patch", {
    key: sessionKey,
    poolId: decision.requestedPoolId,
    poolAssignedBy: "agent",
    initiatedBy: "agent",
  });
  return ok({
    scope: "session",
    sessionKey,
    poolId: decision.requestedPoolId,
    poolName: decision.requestedPoolName,
    note: `This session now runs in pool "${decision.requestedPoolName}" (within project allowedPools).`,
  });
}
