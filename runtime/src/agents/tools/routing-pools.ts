/**
 * Unified Account Pool actions for the `routing` tool (`routing.ts`):
 * - `pools`: list all account pools (`pools.list`) plus the calling session's active pool and project's default/allowed pools.
 * - `assign_pool`: assign a pool to this chat/task (`scope: "session"`, default), an agent (`scope: "agent"`),
 *   or a project (`scope: "project"`).
 *   Enforces the cross-payer confirm guard (`active-pool.ts` `checkCrossPayerPoolAccess`):
 *   - Session scope: pools inside the project's `allowedPools` (or `"default"` when unset) apply immediately;
 *     pools outside `allowedPools` raise a `pool-assign` confirmation card naming the pool, who pays,
 *     and whether approval covers this task and its children.
 *   - Agent and project scopes: always raise a `pool-assign` confirmation card (gated on operator turns
 *     via `askForAccess` / `operatorDeviceTurn`), applying through the shared store writers on approval.
 * - `check_pool_capability`: check whether the active pool can serve a `(kind, modelRef)` via `evaluateAvailability`,
 *   returning the exact verdict reason and a concrete alternative pool (with payer) when unavailable.
 * - `set_pool_placement`: a pool's account placement. Every turn, the operator's own chat included, raises a
 *   `pool-assign` card (`targetKind: "placement"`), and only the operator's yes writes it.
 * - `set_placement_stop`: the install's placement stop (`auth.placement.stopPercentLeft`, D-1217), the operator's to
 *   set: every turn, the operator's own chat included, raises a `pool-assign` card (`targetKind: "placement-stop"`),
 *   as `harness_pools` does for the quota hold, and only the operator's yes writes it.
 */

import { authProfileDisplayName, PROVIDER_ACCOUNT_NAME_MAX_LENGTH } from "../../canon/account-name.js";
import { harnessDisplayName, ownSignInHarnessOfProvider } from "../../canon/harnesses/index.js";
import {
  MACHINE_SIGN_IN_METADATA,
  machineSignInHarnessOfProvider,
  parseMachineSignInRef,
} from "../../canon/machine-sign-in.js";
import {
  PLACEMENT_STOP_POOL_ID,
  PLACEMENT_STOP_TARGET_ID,
  type PoolAssignAddedSignInSummary,
  describePlacementStopChange,
  describePoolAssignChangeAsked,
} from "../../canon/permission-requests-pool-assign.js";
import {
  DEFAULT_PLACEMENT_STOP_PERCENT_LEFT,
  MAX_PLACEMENT_STOP_PERCENT_LEFT,
  normalizePlacementStopPercentLeft,
} from "../../canon/placement-stop.js";
import { isRoutingKind, ROUTING_KINDS } from "../../canon/routing-kinds.js";
import type { SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { listMachines } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import {
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  getProject,
  getSessionProjectId,
  listProjectIdsForEntities,
  listProjects,
  resolveProjectIdByIdOrName,
} from "../../projects/store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { type AgentHarnessRow, listAgentHarnesses } from "../agent-harness/store.js";
import { resolveMachineSignInRef } from "../auth-profiles/machine-sign-in-credential.js";
import { PLACEMENT_STRATEGIES, type PlacementStrategy } from "../auth-profiles/placer.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore, MachineSignInCredential } from "../auth-profiles/types.js";
import { ownSignInEmailWords } from "../harnesses/machine-sign-in-account.js";
import { resolveMachineSignInProjectIds } from "../harnesses/machine-sign-in-usage.js";
import {
  type ActivePoolResolutionDeps,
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
  listAccountPools,
  normalizeAccountPoolAllowedHarnesses,
  normalizeAccountPoolHarnessSignInRefs,
  normalizeAccountPoolId,
  normalizeAccountPoolPlacement,
  POOL_HARNESS_IDS,
  type PoolAllowedHarnessesPolicy,
  type PoolHarnessId,
  readAccountPool,
  resolvePoolAllowedHarnessesPolicy,
} from "../routing/pools-store.js";
import { askForAccess, type AskForAccessResult } from "./permission-request-tool.js";
import {
  describeOperatorDeviceDenial,
  type OperatorDeviceTurn,
  resolveOperatorDeviceDenial,
} from "./policy/operator-devices.js";

export const ROUTING_POOL_ACTIONS = [
  "pools",
  "assign_pool",
  "check_pool_capability",
  "set_pool_placement",
  "set_placement_stop",
  "set_pool_harness_sign_ins",
  "set_pool_allowed_harnesses",
] as const;
export type RoutingPoolAction = (typeof ROUTING_POOL_ACTIONS)[number];

export function isRoutingPoolAction(value: unknown): value is RoutingPoolAction {
  return typeof value === "string" && (ROUTING_POOL_ACTIONS as readonly string[]).includes(value);
}

export type RoutingPoolProjectSummary = {
  id: string;
  name?: string;
  allowedPools?: readonly string[];
  defaultPoolId?: string;
};

export type ProjectLookupResult =
  | { status: "found"; project: RoutingPoolProjectSummary }
  | { status: "ambiguous" }
  | { status: "not_found" };

export type RoutingPoolToolDeps = {
  sessionKey?: string;
  agentId?: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
  rpc?: <T>(method: string, params: Record<string, unknown>) => Promise<T>;
  askAccess?: typeof askForAccess;
  readPool?: (poolId: string) => AccountPool | undefined;
  readProjectDefaultPool?: (projectId: string) => string | undefined;
  readSessionProject?: (sessionKey: string) => RoutingPoolProjectSummary | null;
  readProjectByIdOrName?: (projectRef: string) => RoutingPoolProjectSummary | null | ProjectLookupResult;
  readSessionEntry?: (sessionKey: string) => { poolId?: string; poolAssignedBy?: SessionPoolAssignedBy } | undefined;
  readAuthStore?: () => AuthProfileStore | null;
  listPools?: () => AccountPool[];
  listProjects?: () => RoutingPoolProjectSummary[];
  listMachines?: () => MachineRecord[];
  listAgentHarnesses?: () => Array<Pick<AgentHarnessRow, "agentId" | "harness" | "machine" | "signInHome">>;
  listProjectIdsForAgents?: (agentIds: readonly string[]) => Map<string, string[]>;
};

function sanitizeSingleLineDisplay(raw: string | undefined, max: number): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const cleaned = raw
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) {
    return undefined;
  }
  return cleaned.length > max ? cleaned.slice(0, max).trim() || undefined : cleaned;
}

function defaultReadAuthStore(): AuthProfileStore | null {
  try {
    return ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  } catch {
    return null;
  }
}

function safeList<T>(fn: () => T[]): T[] {
  try {
    return fn();
  } catch {
    return [];
  }
}

function projectIdsServedByPool(poolId: string, projects: readonly RoutingPoolProjectSummary[]): Set<string> {
  const normalizedPoolId = poolId.trim().toLowerCase();
  const served = new Set<string>();
  for (const project of projects) {
    const defaultPool = project.defaultPoolId?.trim().toLowerCase();
    const allowed = Array.isArray(project.allowedPools)
      ? project.allowedPools.map((id) => id.trim().toLowerCase()).filter(Boolean)
      : [];
    const servesViaDefault = defaultPool === normalizedPoolId;
    const servesViaAllowed =
      allowed.length > 0 ? allowed.includes(normalizedPoolId) : normalizedPoolId === DEFAULT_ACCOUNT_POOL_ID;
    if (servesViaDefault || servesViaAllowed) {
      served.add(project.id);
    }
  }
  return served;
}

function resolveSignInDisplayFacts(params: {
  ref: string;
  cred: MachineSignInCredential;
  targetPoolId: string;
  allPools: readonly AccountPool[];
  projects: readonly RoutingPoolProjectSummary[];
  servedProjectIds: ReadonlySet<string>;
  poolServesNoProject: boolean;
  machinesByNodeId: ReadonlyMap<string, MachineRecord>;
  machinesByName: ReadonlyMap<string, MachineRecord>;
  agentHarnesses: readonly Pick<AgentHarnessRow, "agentId" | "harness" | "machine" | "signInHome">[];
  listProjectIdsForAgents?: (agentIds: readonly string[]) => Map<string, string[]>;
}): PoolAssignAddedSignInSummary {
  const parsed = parseMachineSignInRef(params.ref, { requireRegisteredProvider: false });
  const provider = params.cred.provider;
  const nodeId = params.cred.nodeId || parsed?.nodeId || "";
  const home = params.cred.home ?? parsed?.home;
  const harnessId = ownSignInHarnessOfProvider(provider) ?? machineSignInHarnessOfProvider(provider);
  const harnessName = sanitizeSingleLineDisplay(harnessId ? harnessDisplayName(harnessId) : provider, 64) ?? "Harness";

  const machine = params.machinesByNodeId.get(nodeId);
  const computerName =
    sanitizeSingleLineDisplay(
      machine?.name ?? params.cred.metadata?.[MACHINE_SIGN_IN_METADATA.computerName] ?? nodeId,
      80,
    ) ?? nodeId;

  const displayName = sanitizeSingleLineDisplay(authProfileDisplayName(params.cred), PROVIDER_ACCOUNT_NAME_MAX_LENGTH);
  const account = sanitizeSingleLineDisplay(ownSignInEmailWords(params.cred), 120);

  const otherPools = params.allPools
    .filter((pool) => pool.id !== params.targetPoolId && pool.harnessSignInRefs?.includes(params.ref))
    .map((pool) => sanitizeSingleLineDisplay(`${pool.name} (paid by ${describePoolPayer(pool)})`, 200))
    .filter((entry): entry is string => Boolean(entry));

  const projectNameById = new Map<string, string>();
  projectNameById.set(DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME);
  for (const project of params.projects) {
    if (project.name?.trim()) {
      projectNameById.set(project.id, project.name.trim());
    }
  }

  const usedProjectIds = harnessId
    ? resolveMachineSignInProjectIds(
        { harness: harnessId, nodeId, ...(home ? { home } : {}) },
        {
          agents: () => [...params.agentHarnesses],
          readMachine: (name) => params.machinesByName.get(name.trim().toLowerCase()),
          listProjectIdsForAgents:
            params.listProjectIdsForAgents ?? ((agentIds) => listProjectIdsForEntities("agent", agentIds)),
        },
      )
    : [];

  const usedByProjects = usedProjectIds
    .map((id) => sanitizeSingleLineDisplay(projectNameById.get(id) ?? id, 120))
    .filter((name): name is string => Boolean(name));

  const otherProjectsWarning = params.poolServesNoProject
    ? []
    : usedProjectIds
        .filter((id) => !params.servedProjectIds.has(id))
        .map((id) => sanitizeSingleLineDisplay(projectNameById.get(id) ?? id, 120))
        .filter((name): name is string => Boolean(name));

  return {
    profileId: params.ref,
    ...(displayName ? { displayName } : {}),
    harnessName,
    computerName,
    ...(home ? { home } : {}),
    ...(account ? { account } : {}),
    ...(otherPools.length > 0 ? { otherPools } : {}),
    ...(usedByProjects.length > 0 ? { usedByProjects } : {}),
    ...(otherProjectsWarning.length > 0 ? { otherProjectsWarning } : {}),
  };
}

function resolveRemovedSignInLabel(
  ref: string,
  authStore: AuthProfileStore | null,
  machinesByNodeId: ReadonlyMap<string, MachineRecord>,
): string | undefined {
  const parsed = parseMachineSignInRef(ref, { requireRegisteredProvider: false });
  if (!parsed) {
    return undefined;
  }
  const cred = resolveMachineSignInRef(ref, authStore);
  const harnessId = ownSignInHarnessOfProvider(parsed.provider) ?? machineSignInHarnessOfProvider(parsed.provider);
  const harnessName = harnessId ? harnessDisplayName(harnessId) : parsed.provider;
  const computerName =
    machinesByNodeId.get(parsed.nodeId)?.name ??
    cred?.metadata?.[MACHINE_SIGN_IN_METADATA.computerName] ??
    parsed.nodeId;
  const homeWords = parsed.home ? `home ${parsed.home}` : "default home";
  const displayName = sanitizeSingleLineDisplay(authProfileDisplayName(cred), PROVIDER_ACCOUNT_NAME_MAX_LENGTH);
  const location = `${harnessName} on ${computerName}, ${homeWords}`;
  return sanitizeSingleLineDisplay(displayName ? `${displayName} (${location})` : location, 160);
}

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string, extra?: Record<string, unknown>) {
  return { status: "error", error: code, message, ...extra };
}

function defaultRpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
  return withLoopbackGateway((client) => client.request<T>(method, params));
}

function defaultReadSessionProject(sessionKey: string): RoutingPoolProjectSummary | null {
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

export function lookupProjectByIdOrName(projectRef: string): ProjectLookupResult {
  return defaultReadProjectByIdOrName(projectRef);
}

function defaultReadProjectByIdOrName(projectRef: string): ProjectLookupResult {
  const trimmed = projectRef.trim();
  if (!trimmed) {
    return { status: "not_found" };
  }
  try {
    const direct = getProject(trimmed);
    if (direct) {
      return { status: "found", project: direct };
    }
    const resolvedId = resolveProjectIdByIdOrName(trimmed);
    const project = getProject(resolvedId);
    return project ? { status: "found", project } : { status: "not_found" };
  } catch (error) {
    if (error instanceof Error && error.message === "project_name_ambiguous") {
      return { status: "ambiguous" };
    }
    return { status: "not_found" };
  }
}

function normalizeProjectLookup(raw: RoutingPoolProjectSummary | null | ProjectLookupResult): ProjectLookupResult {
  if (!raw) {
    return { status: "not_found" };
  }
  if ("status" in raw) {
    return raw;
  }
  return { status: "found", project: raw };
}

function resolvePoolSummary(
  poolId: string,
  readPool: (poolId: string) => AccountPool | undefined,
): AccountPool | undefined {
  if (poolId === DEFAULT_ACCOUNT_POOL_ID) {
    return (
      readPool(DEFAULT_ACCOUNT_POOL_ID) ?? {
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: [],
        strategy: { kind: "inherit" },
      }
    );
  }
  return readPool(poolId);
}

function formatProjectPoolFields(project: RoutingPoolProjectSummary | null): Record<string, unknown> {
  if (!project) {
    return {};
  }
  const defaultPoolId = project.defaultPoolId ?? null;
  const allowedPools = project.allowedPools ? [...project.allowedPools] : null;
  return {
    projectId: project.id,
    projectName: project.name,
    projectDefaultPoolId: defaultPoolId,
    projectAllowedPools: allowedPools,
    project: {
      id: project.id,
      ...(project.name !== undefined ? { name: project.name } : {}),
      defaultPoolId,
      allowedPools,
    },
  };
}

/** Pool and payer words on a `placement-stop` card: it is about every pool, each account paid as it already is. */
const PLACEMENT_STOP_POOL_NAME = "Every account pool";
const PLACEMENT_STOP_PAYER = "each account's own payer, as now";

/**
 * `set_placement_stop`: how much is left on an account when it takes no new session, for the whole install. Every
 * turn raises a card, the operator's own chat included: an agent steered inside that chat could otherwise set it with
 * no yes, where `site_admin` and the config RPCs refuse it (`auth-profiles/placement-stop-guard.ts`). Only the
 * operator's Approve writes it (`applyPoolAssignRequest`).
 */
async function setPlacementStop(
  params: Record<string, unknown>,
  deps: RoutingPoolToolDeps,
  caller: { sessionKey: string; requesterAgentId: string },
): Promise<Record<string, unknown>> {
  const { sessionKey, requesterAgentId } = caller;
  const turn: OperatorDeviceTurn = {
    ...deps.operatorDeviceTurn,
    ...(sessionKey && !deps.operatorDeviceTurn?.sessionKey ? { sessionKey } : {}),
    ...(requesterAgentId && !deps.operatorDeviceTurn?.agentId ? { agentId: requesterAgentId } : {}),
    turnAct: true,
  };
  const denial = resolveOperatorDeviceDenial(turn);
  if (denial) {
    return err(
      "operator_only",
      `Refused: the placement stop can only be changed from an operator or inside agent turn, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
    );
  }
  if (!("stopPercentLeft" in params) || params.stopPercentLeft === undefined) {
    return err(
      "invalid_params",
      `set_placement_stop requires stopPercentLeft: a whole number from 0 to ${MAX_PLACEMENT_STOP_PERCENT_LEFT}, or null for the default (${DEFAULT_PLACEMENT_STOP_PERCENT_LEFT}).`,
    );
  }
  let stopPercentLeft: number | null;
  if (params.stopPercentLeft === null) {
    stopPercentLeft = null;
  } else {
    const parsed = normalizePlacementStopPercentLeft(params.stopPercentLeft);
    if (parsed === undefined) {
      return err(
        "invalid_params",
        `Invalid stopPercentLeft: use a whole number from 0 to ${MAX_PLACEMENT_STOP_PERCENT_LEFT}, or null for the default (${DEFAULT_PLACEMENT_STOP_PERCENT_LEFT}).`,
      );
    }
    stopPercentLeft = parsed;
  }
  const change = {
    kind: "pool-assign" as const,
    poolId: PLACEMENT_STOP_POOL_ID,
    poolName: PLACEMENT_STOP_POOL_NAME,
    payerSummary: PLACEMENT_STOP_PAYER,
    targetKind: "placement-stop" as const,
    targetId: PLACEMENT_STOP_TARGET_ID,
    coversChildren: true,
    stopPercentLeft,
  };

  const words = describePlacementStopChange(change);
  const reason =
    typeof params.reason === "string" && params.reason.trim()
      ? params.reason.trim()
      : `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;
  const ask = deps.askAccess ?? askForAccess;
  const asked: AskForAccessResult = await ask({
    requesterId: requesterAgentId,
    change,
    reason,
    sessionKey: sessionKey || undefined,
    operatorDeviceTurn: turn,
  });
  if (!asked.ok) {
    return err("confirmation_refused", asked.message, { requiresConfirmation: true, stopPercentLeft });
  }
  return {
    status: "pending",
    requiresConfirmation: true,
    requestId: asked.requestId,
    question: asked.question,
    stopPercentLeft,
  };
}

export async function runRoutingPoolAction(
  action: RoutingPoolAction,
  params: Record<string, unknown>,
  deps: RoutingPoolToolDeps,
): Promise<Record<string, unknown>> {
  const rpc = deps.rpc ?? defaultRpc;
  const readPool = deps.readPool ?? readAccountPool;
  const readSessionProject = deps.readSessionProject ?? defaultReadSessionProject;
  const lookupProject = (ref: string): ProjectLookupResult =>
    deps.readProjectByIdOrName
      ? normalizeProjectLookup(deps.readProjectByIdOrName(ref))
      : defaultReadProjectByIdOrName(ref);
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
  const sessionProject = sessionKey ? readSessionProject(sessionKey) : null;

  if (action === "pools") {
    const requestedProjectRef = typeof params.projectId === "string" ? params.projectId.trim() : "";
    let inspectedProject = sessionProject;
    if (requestedProjectRef) {
      const lookup = lookupProject(requestedProjectRef);
      if (lookup.status === "ambiguous") {
        return err(
          "ambiguous_project",
          `Project name "${requestedProjectRef}" is ambiguous; pass the project id instead.`,
        );
      }
      if (lookup.status === "not_found") {
        return err("not_found", `Project "${requestedProjectRef}" does not exist.`);
      }
      inspectedProject = lookup.project;
    }
    const allowedPools = effectiveAllowedPoolsForProject(inspectedProject ?? undefined);
    const payload = await rpc<{
      pools?: Array<
        AccountPool & {
          readyCount?: number;
          accountCount: number;
          allowedHarnessesPolicy?: PoolAllowedHarnessesPolicy;
        }
      >;
      defaultPoolId?: string;
    }>("pools.list", {});

    const normalizedPools = (payload.pools ?? []).map((pool) => {
      const allowedHarnessesPolicy = pool.allowedHarnessesPolicy ?? resolvePoolAllowedHarnessesPolicy(pool);
      const { allowedHarnesses: _rawAllowed, ...rest } = pool;
      return {
        ...rest,
        ...(allowedHarnessesPolicy.mode === "restricted"
          ? { allowedHarnesses: [...allowedHarnessesPolicy.harnesses] }
          : {}),
        allowedHarnessesPolicy,
      };
    });

    const inspectingDifferentProject = Boolean(requestedProjectRef) && inspectedProject?.id !== sessionProject?.id;
    const activeDeps: ActivePoolResolutionDeps | undefined =
      deps.readPool || deps.readProjectDefaultPool
        ? {
            ...(deps.readPool ? { readPool: deps.readPool } : {}),
            ...(deps.readProjectDefaultPool ? { readProjectDefaultPool: deps.readProjectDefaultPool } : {}),
          }
        : undefined;
    const active = resolveActivePoolForContext(
      inspectingDifferentProject
        ? { projectId: inspectedProject?.id }
        : {
            sessionPoolId: callerSession?.poolId,
            sessionPoolAssignedBy: callerSession?.poolAssignedBy,
            agentId: requesterAgentId,
            projectId: inspectedProject?.id,
          },
      activeDeps,
    );
    return ok({
      pools: normalizedPools,
      defaultPoolId: payload.defaultPoolId ?? DEFAULT_ACCOUNT_POOL_ID,
      activePoolId: active.poolId,
      activePoolSource: active.source,
      allowedPools,
      ...formatProjectPoolFields(inspectedProject),
    });
  }

  if (action === "set_pool_placement") {
    const turn: OperatorDeviceTurn = {
      ...deps.operatorDeviceTurn,
      ...(sessionKey && !deps.operatorDeviceTurn?.sessionKey ? { sessionKey } : {}),
      ...(requesterAgentId && !deps.operatorDeviceTurn?.agentId ? { agentId: requesterAgentId } : {}),
      turnAct: true,
    };
    const denial = resolveOperatorDeviceDenial(turn);
    if (denial) {
      return err(
        "operator_only",
        `Refused: pool placement can only be changed from an operator or inside agent turn, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
      );
    }
    let poolId: string;
    try {
      poolId = normalizeAccountPoolId(params.poolId);
    } catch {
      return err("invalid_params", "set_pool_placement requires a valid poolId (e.g. 'default', 'g1').");
    }
    if (!("placement" in params) || params.placement === undefined) {
      return err(
        "invalid_params",
        `set_pool_placement requires placement: one of ${PLACEMENT_STRATEGIES.join(", ")}, 'inherit', or null.`,
      );
    }
    let nextPlacement: PlacementStrategy | null;
    if (params.placement === null || params.placement === "" || params.placement === "inherit") {
      nextPlacement = null;
    } else {
      try {
        nextPlacement = normalizeAccountPoolPlacement(params.placement) ?? null;
      } catch {
        const rendered = typeof params.placement === "string" ? params.placement : JSON.stringify(params.placement);
        return err(
          "invalid_params",
          `Invalid placement "${rendered}": use ${PLACEMENT_STRATEGIES.join(", ")}, 'inherit', or null.`,
        );
      }
    }

    // Every turn raises a `pool-assign` card, the operator's own chat included: an agent steered inside that chat
    // must not change how a pool's accounts are used with no yes. Only the operator's Approve writes it
    // (`applyPoolAssignRequest`).
    const targetPool = resolvePoolSummary(poolId, readPool);
    if (!targetPool) {
      return err("not_found", `Account pool "${poolId}" does not exist. Use action='pools' to list pools.`);
    }
    const payerSummary = describePoolPayer(targetPool);
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : nextPlacement
          ? `Set account placement for ${targetPool.name} (${payerSummary}) to ${nextPlacement}.`
          : `Reset account placement for ${targetPool.name} (${payerSummary}) to inherit the install setting.`;
    const ask = deps.askAccess ?? askForAccess;
    const asked: AskForAccessResult = await ask({
      requesterId: requesterAgentId,
      change: {
        kind: "pool-assign",
        poolId: targetPool.id,
        poolName: targetPool.name,
        payerSummary,
        targetKind: "placement",
        targetId: targetPool.id,
        coversChildren: true,
        placement: nextPlacement,
      },
      reason,
      sessionKey: sessionKey || undefined,
      operatorDeviceTurn: turn,
    });
    if (!asked.ok) {
      return err("confirmation_refused", asked.message, {
        requiresConfirmation: true,
        poolId: targetPool.id,
        poolName: targetPool.name,
        payerSummary,
        placement: nextPlacement,
      });
    }
    return {
      status: "pending",
      requiresConfirmation: true,
      requestId: asked.requestId,
      question: asked.question,
      poolId: targetPool.id,
      poolName: targetPool.name,
      payerSummary,
      placement: nextPlacement,
    };
  }

  if (action === "set_placement_stop") {
    return await setPlacementStop(params, deps, { sessionKey, requesterAgentId });
  }

  if (action === "set_pool_harness_sign_ins") {
    const turn: OperatorDeviceTurn = {
      ...deps.operatorDeviceTurn,
      ...(sessionKey && !deps.operatorDeviceTurn?.sessionKey ? { sessionKey } : {}),
      ...(requesterAgentId && !deps.operatorDeviceTurn?.agentId ? { agentId: requesterAgentId } : {}),
      turnAct: true,
    };
    const denial = resolveOperatorDeviceDenial(turn);
    if (denial) {
      return err(
        "operator_only",
        `Refused: pool harness sign-in references can only be changed from an operator or inside agent turn, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
      );
    }
    let poolId: string;
    try {
      poolId = normalizeAccountPoolId(params.poolId);
    } catch {
      return err("invalid_params", "set_pool_harness_sign_ins requires a valid poolId (e.g. 'default', 'g1').");
    }
    if (!("harnessSignInRefs" in params) || params.harnessSignInRefs === undefined) {
      return err(
        "invalid_params",
        "set_pool_harness_sign_ins requires harnessSignInRefs: an array of machine sign-in account ids (<provider>:<nodeId>[~<home>]), or null to clear.",
      );
    }
    let nextRefs: string[] | null;
    try {
      nextRefs = normalizeAccountPoolHarnessSignInRefs(params.harnessSignInRefs) ?? null;
    } catch (error) {
      return err("invalid_params", error instanceof Error ? error.message : String(error));
    }
    const targetPool = resolvePoolSummary(poolId, readPool);
    if (!targetPool) {
      return err("not_found", `Account pool "${poolId}" does not exist. Use action='pools' to list pools.`);
    }
    const authStore = deps.readAuthStore ? deps.readAuthStore() : defaultReadAuthStore();
    const resolvedByRef = new Map<string, MachineSignInCredential>();
    if (nextRefs) {
      for (const ref of nextRefs) {
        const cred = resolveMachineSignInRef(ref, authStore);
        if (!cred) {
          return err(
            "not_found",
            `Harness sign-in "${ref}" does not exist or is not an active machine sign-in. Connect it on its computer first.`,
          );
        }
        resolvedByRef.set(ref, cred);
      }
    }
    const previousHarnessSignInRefs =
      targetPool.harnessSignInRefs && targetPool.harnessSignInRefs.length > 0
        ? [...targetPool.harnessSignInRefs]
        : null;
    const previousHarnessSignInRefsInvalid = Boolean(targetPool.harnessSignInRefsError);
    const prevSet = new Set(previousHarnessSignInRefs ?? []);
    const nextSet = new Set(nextRefs ?? []);
    const addedRefs = (nextRefs ?? []).filter((ref) => !prevSet.has(ref));
    const removedRefs = (previousHarnessSignInRefs ?? []).filter((ref) => !nextSet.has(ref));

    const machines = safeList(deps.listMachines ?? listMachines);
    const machinesByNodeId = new Map<string, MachineRecord>();
    const machinesByName = new Map<string, MachineRecord>();
    for (const machine of machines) {
      machinesByName.set(machine.name.trim().toLowerCase(), machine);
      if (machine.kind === "sidekick") {
        machinesByNodeId.set(machine.nodeId, machine);
      }
    }

    let addedHarnessSignIns: PoolAssignAddedSignInSummary[] | undefined;
    let poolServesNoProject = false;
    if (addedRefs.length > 0) {
      const allPools = safeList(deps.listPools ?? listAccountPools);
      const projects = safeList(deps.listProjects ?? listProjects);
      const agentHarnesses = safeList(deps.listAgentHarnesses ?? listAgentHarnesses);
      const servedProjectIds = projectIdsServedByPool(targetPool.id, projects);
      poolServesNoProject = servedProjectIds.size === 0;
      addedHarnessSignIns = addedRefs.map((ref) =>
        resolveSignInDisplayFacts({
          ref,
          cred: resolvedByRef.get(ref)!,
          targetPoolId: targetPool.id,
          allPools,
          projects,
          servedProjectIds,
          poolServesNoProject,
          machinesByNodeId,
          machinesByName,
          agentHarnesses,
          listProjectIdsForAgents: deps.listProjectIdsForAgents,
        }),
      );
    }

    let removedHarnessSignInLabels: Record<string, string> | undefined;
    if (removedRefs.length > 0) {
      const labels: Record<string, string> = {};
      for (const ref of removedRefs) {
        const label = resolveRemovedSignInLabel(ref, authStore, machinesByNodeId);
        if (label) {
          labels[ref] = label;
        }
      }
      if (Object.keys(labels).length > 0) {
        removedHarnessSignInLabels = labels;
      }
    }

    const payerSummary = describePoolPayer(targetPool);
    const change = {
      kind: "pool-assign" as const,
      poolId: targetPool.id,
      poolName: targetPool.name,
      payerSummary,
      targetKind: "harness-sign-ins" as const,
      targetId: targetPool.id,
      coversChildren: true,
      harnessSignInRefs: nextRefs,
      previousHarnessSignInRefs,
      ...(previousHarnessSignInRefsInvalid ? { previousHarnessSignInRefsInvalid: true as const } : {}),
      ...(addedHarnessSignIns ? { addedHarnessSignIns } : {}),
      ...(removedHarnessSignInLabels ? { removedHarnessSignInLabels } : {}),
      ...(poolServesNoProject ? { poolServesNoProject: true as const } : {}),
    };
    const defaultWords = describePoolAssignChangeAsked(change);
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : `${defaultWords.charAt(0).toUpperCase()}${defaultWords.slice(1)}.`;
    const ask = deps.askAccess ?? askForAccess;
    const asked: AskForAccessResult = await ask({
      requesterId: requesterAgentId,
      change,
      reason,
      sessionKey: sessionKey || undefined,
      operatorDeviceTurn: turn,
    });
    if (!asked.ok) {
      return err("confirmation_refused", asked.message, {
        requiresConfirmation: true,
        poolId: targetPool.id,
        poolName: targetPool.name,
        payerSummary,
        harnessSignInRefs: nextRefs,
      });
    }
    return {
      status: "pending",
      requiresConfirmation: true,
      requestId: asked.requestId,
      question: asked.question,
      poolId: targetPool.id,
      poolName: targetPool.name,
      payerSummary,
      harnessSignInRefs: nextRefs,
      message: asked.message,
      ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    };
  }

  if (action === "set_pool_allowed_harnesses") {
    const turn: OperatorDeviceTurn = {
      ...deps.operatorDeviceTurn,
      ...(sessionKey && !deps.operatorDeviceTurn?.sessionKey ? { sessionKey } : {}),
      ...(requesterAgentId && !deps.operatorDeviceTurn?.agentId ? { agentId: requesterAgentId } : {}),
      turnAct: true,
    };
    const denial = resolveOperatorDeviceDenial(turn);
    if (denial) {
      return err(
        "operator_only",
        `Refused: pool allowed harnesses can only be changed from an operator or inside agent turn, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
      );
    }
    let poolId: string;
    try {
      poolId = normalizeAccountPoolId(params.poolId);
    } catch {
      return err("invalid_params", "set_pool_allowed_harnesses requires a valid poolId (e.g. 'default', 'g1').");
    }
    if (!("allowedHarnesses" in params) || params.allowedHarnesses === undefined) {
      return err(
        "invalid_params",
        `set_pool_allowed_harnesses requires allowedHarnesses: a non-empty array from ${POOL_HARNESS_IDS.join(", ")}, or null for all compatible.`,
      );
    }
    let nextAllowed: PoolHarnessId[] | null;
    try {
      nextAllowed = normalizeAccountPoolAllowedHarnesses(params.allowedHarnesses) ?? null;
    } catch (error) {
      return err("invalid_params", error instanceof Error ? error.message : String(error));
    }
    const targetPool = resolvePoolSummary(poolId, readPool);
    if (!targetPool) {
      return err("not_found", `Account pool "${poolId}" does not exist. Use action='pools' to list pools.`);
    }
    const previousAllowedHarnessesInvalid = Boolean(targetPool.allowedHarnessesError);
    const previousAllowedHarnesses =
      !previousAllowedHarnessesInvalid && targetPool.allowedHarnesses && targetPool.allowedHarnesses.length > 0
        ? [...targetPool.allowedHarnesses]
        : null;
    const payerSummary = describePoolPayer(targetPool);
    const change = {
      kind: "pool-assign" as const,
      poolId: targetPool.id,
      poolName: targetPool.name,
      payerSummary,
      targetKind: "allowed-harnesses" as const,
      targetId: targetPool.id,
      coversChildren: true,
      allowedHarnesses: nextAllowed,
      previousAllowedHarnesses,
      ...(previousAllowedHarnessesInvalid ? { previousAllowedHarnessesInvalid: true as const } : {}),
    };
    const defaultWords = describePoolAssignChangeAsked(change);
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : `${defaultWords.charAt(0).toUpperCase()}${defaultWords.slice(1)}.`;
    const ask = deps.askAccess ?? askForAccess;
    const asked: AskForAccessResult = await ask({
      requesterId: requesterAgentId,
      change,
      reason,
      sessionKey: sessionKey || undefined,
      operatorDeviceTurn: turn,
    });
    if (!asked.ok) {
      return err("confirmation_refused", asked.message, {
        requiresConfirmation: true,
        poolId: targetPool.id,
        poolName: targetPool.name,
        payerSummary,
        allowedHarnesses: nextAllowed,
      });
    }
    return {
      status: "pending",
      requiresConfirmation: true,
      requestId: asked.requestId,
      question: asked.question,
      poolId: targetPool.id,
      poolName: targetPool.name,
      payerSummary,
      allowedHarnesses: nextAllowed,
      message: asked.message,
      ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    };
  }

  const project = sessionProject;
  const allowedPools = effectiveAllowedPoolsForProject(project ?? undefined);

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
  const rawScope = params.scope;
  if (rawScope !== undefined && rawScope !== "session" && rawScope !== "agent" && rawScope !== "project") {
    return err("invalid_params", 'assign_pool scope must be "session", "agent", or "project".');
  }
  const scope: "session" | "agent" | "project" = rawScope ?? "session";

  if (scope === "project") {
    const requestedProjectRef = typeof params.projectId === "string" ? params.projectId.trim() : "";
    let targetProject = project;
    if (requestedProjectRef) {
      const lookup = lookupProject(requestedProjectRef);
      if (lookup.status === "ambiguous") {
        return err(
          "ambiguous_project",
          `Project name "${requestedProjectRef}" is ambiguous; pass the project id instead.`,
        );
      }
      if (lookup.status === "not_found") {
        return err("not_found", `Project "${requestedProjectRef}" does not exist.`);
      }
      targetProject = lookup.project;
    }
    if (!targetProject) {
      return err(
        "invalid_params",
        "assign_pool with scope='project' needs projectId (or a session assigned to a project).",
      );
    }

    let nextDefaultPoolId: string | null | undefined;
    let defaultPoolSummary: Pick<AccountPool, "id" | "name" | "isDefault"> | undefined;
    if ("poolId" in params && params.poolId !== undefined) {
      if (params.poolId === null || params.poolId === "") {
        nextDefaultPoolId = null;
      } else if (typeof params.poolId !== "string") {
        return err("invalid_params", "poolId must be an account pool id string or null.");
      } else {
        let normalized: string;
        try {
          normalized = normalizeAccountPoolId(params.poolId);
        } catch {
          return err("invalid_params", `Invalid poolId: "${params.poolId}".`);
        }
        const resolved = resolvePoolSummary(normalized, readPool);
        if (!resolved) {
          return err("not_found", `Account pool "${normalized}" does not exist. Use action='pools' to list pools.`);
        }
        nextDefaultPoolId = resolved.id;
        defaultPoolSummary = resolved;
      }
    }

    let nextAllowedPools: string[] | null | undefined;
    const allowedPoolNames: Record<string, string> = {};
    const allowedPoolPayers: Record<string, string> = {};
    let firstAllowedPoolSummary: Pick<AccountPool, "id" | "name" | "isDefault"> | undefined;
    if ("allowedPools" in params && params.allowedPools !== undefined) {
      if (params.allowedPools === null) {
        nextAllowedPools = null;
      } else if (!Array.isArray(params.allowedPools)) {
        return err("invalid_params", "allowedPools must be an array of account pool ids or null.");
      } else {
        const normalizedList: string[] = [];
        for (const rawId of params.allowedPools) {
          let normalized: string;
          try {
            normalized = normalizeAccountPoolId(rawId);
          } catch {
            return err("invalid_params", `Invalid pool ID in allowedPools: "${String(rawId)}".`);
          }
          const resolved = resolvePoolSummary(normalized, readPool);
          if (!resolved) {
            return err("not_found", `Account pool "${normalized}" does not exist. Use action='pools' to list pools.`);
          }
          if (!normalizedList.includes(resolved.id)) {
            normalizedList.push(resolved.id);
          }
          allowedPoolNames[resolved.id] = resolved.name;
          allowedPoolPayers[resolved.id] = describePoolPayer(resolved);
          if (!firstAllowedPoolSummary) {
            firstAllowedPoolSummary = resolved;
          }
        }
        nextAllowedPools = normalizedList.length > 0 ? normalizedList : null;
      }
    }

    if (nextDefaultPoolId === undefined && nextAllowedPools === undefined) {
      return err("invalid_params", "assign_pool with scope='project' needs poolId (default pool) and/or allowedPools.");
    }

    const previousAllowedPools = effectiveAllowedPoolsForProject(targetProject);
    const primaryPool = defaultPoolSummary ??
      firstAllowedPoolSummary ??
      resolvePoolSummary(DEFAULT_ACCOUNT_POOL_ID, readPool) ?? {
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
      };
    const payerSummary = describePoolPayer(primaryPool);
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : `Update account pool settings for project ${targetProject.name ?? targetProject.id} (${payerSummary}).`;
    const ask = deps.askAccess ?? askForAccess;
    const asked: AskForAccessResult = await ask({
      requesterId: requesterAgentId,
      change: {
        kind: "pool-assign",
        poolId: primaryPool.id,
        poolName: primaryPool.name,
        payerSummary,
        targetKind: "project",
        targetId: targetProject.id,
        coversChildren: true,
        projectId: targetProject.id,
        ...(targetProject.name ? { projectName: targetProject.name } : {}),
        ...(nextDefaultPoolId !== undefined ? { defaultPoolId: nextDefaultPoolId } : {}),
        ...(nextAllowedPools !== undefined ? { allowedPools: nextAllowedPools } : {}),
        ...(Object.keys(allowedPoolNames).length > 0 ? { allowedPoolNames } : {}),
        ...(Object.keys(allowedPoolPayers).length > 0 ? { allowedPoolPayers } : {}),
        ...(nextAllowedPools !== undefined && previousAllowedPools.length > 0 ? { previousAllowedPools } : {}),
      },
      reason,
      sessionKey: sessionKey || undefined,
      operatorDeviceTurn: deps.operatorDeviceTurn,
    });
    if (!asked.ok) {
      return err("confirmation_refused", asked.message, {
        requiresConfirmation: true,
        scope: "project",
        projectId: targetProject.id,
        poolId: primaryPool.id,
        poolName: primaryPool.name,
        payerSummary,
        ...(nextDefaultPoolId !== undefined ? { defaultPoolId: nextDefaultPoolId } : {}),
        ...(nextAllowedPools !== undefined ? { allowedPools: nextAllowedPools } : {}),
      });
    }
    return {
      status: "pending",
      requiresConfirmation: true,
      requestId: asked.requestId,
      question: asked.question,
      scope: "project",
      projectId: targetProject.id,
      ...(targetProject.name ? { projectName: targetProject.name } : {}),
      poolId: primaryPool.id,
      poolName: primaryPool.name,
      payerSummary,
      ...(nextDefaultPoolId !== undefined ? { defaultPoolId: nextDefaultPoolId } : {}),
      ...(nextAllowedPools !== undefined ? { allowedPools: nextAllowedPools } : {}),
      message: asked.message,
      ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    };
  }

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

  const targetAgentId =
    scope === "agent"
      ? typeof params.agentId === "string" && params.agentId.trim()
        ? params.agentId.trim()
        : requesterAgentId
      : requesterAgentId;
  if (scope === "session" && !sessionKey) {
    return err("no_session", "No calling session to assign a pool to; pass scope='agent' or scope='project' instead.");
  }

  const targetPool = resolvePoolSummary(normalizedPoolId, readPool);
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
