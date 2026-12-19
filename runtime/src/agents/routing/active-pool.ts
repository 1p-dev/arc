/**
 * Active account pool resolution hierarchy, child delegation inheritance,
 * cross-payer boundary checks, and missing-capability alternative suggestions
 * (D-1203; plan 03-pools-and-harnesses.md §2).
 *
 * Hierarchy (highest first):
 *   1. Explicit chat / task pool assignment (`session.poolId` with `poolAssignedBy !== "inherited"`)
 *   2. Delegated parent's pool (`session.poolId` with `poolAssignedBy === "inherited"`, or `parentPoolId`)
 *   3. Agent's assigned pool (`agent_pools` in `routing.db`)
 *   4. Project's default pool (`ProjectRecord.defaultPoolId` in `1p.db`)
 *   5. Built-in Default Pool (`"default"`)
 *
 * Fail-closed invariant: an explicit or inherited non-default pool ID that does
 * not exist in `account_pools` NEVER silently falls back to Default Pool (which
 * would cross a payer boundary). It resolves to an empty non-default pool view.
 */

import type {
  AvailabilityCaller,
  AvailabilityModelRef,
  AvailabilityVerdict,
} from "../../canon/availability-verdict.js";
import type { RoutingKind } from "../../canon/routing-kinds.js";
import type { SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  DEFAULT_PROJECT_ID,
  readProjectDefaultPoolId,
  readProjectPoolPolicyStrict,
  type ProjectPoolPolicyReadResult,
  type ProjectPoolReadResult,
} from "../../projects/pool-read.js";
import { evaluateAvailability, type EvaluateAvailabilityDeps } from "../availability/evaluate.js";
import {
  isPoolFenceSeen,
  isRoutingStoreAvailable,
  UNREADABLE_POOL_DISPLAY_NAME,
  warnRoutingDbDegraded,
} from "./pool-fence-seen.js";
import {
  type AccountPool,
  type AgentPoolReadResult,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  UNREADABLE_ACCOUNT_POOL_ID,
  listAccountPools,
  readAccountPool,
  readAgentPool,
  readAgentPoolStrict,
  readDefaultAccountPool,
} from "./pools-store.js";

export const UNREADABLE_ACTIVE_POOL_ID = UNREADABLE_ACCOUNT_POOL_ID;
export { UNREADABLE_POOL_DISPLAY_NAME };

const log = createSubsystemLogger("agents/routing/active-pool");

export type ActivePoolSource = "session_explicit" | "session_inherited" | "agent" | "project" | "default";

export type ResolvedActivePool = {
  poolId: string;
  pool: AccountPool | undefined;
  source: ActivePoolSource;
  /** False when a non-default pool ID was requested/configured but missing in `account_pools`. */
  exists: boolean;
  /**
   * True when `routing.db` (or `1p.db`) could not be read on a fenced install
   * and resolution fell back to an empty-list Default Pool fence so stored
   * accounts fail closed while keyless/env sources remain available.
   */
  storeUnavailableFenced?: true;
};

export type ActivePoolResolutionDeps = {
  readPool?: (poolId: string) => AccountPool | undefined;
  readDefaultPool?: () => AccountPool | undefined;
  readAgentPool?: (agentId: string) => string | undefined;
  readAgentPoolStrict?: (agentId: string) => AgentPoolReadResult;
  readProjectDefaultPool?: (projectId: string) => string | undefined;
  readProjectDefaultPoolStrict?: (projectId: string) => ProjectPoolReadResult;
  readProjectPoolPolicyStrict?: (projectId: string) => ProjectPoolPolicyReadResult;
  isPoolFenceSeen?: () => boolean;
  isRoutingStoreAvailable?: () => boolean;
};

function defaultReadProjectDefaultPool(projectId: string): string | undefined {
  return readProjectDefaultPoolId(projectId);
}

export function emptyDefaultFailClosedPool(): AccountPool {
  return {
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: DEFAULT_ACCOUNT_POOL_NAME,
    isDefault: true,
    accountOrder: [],
    strategy: { kind: "inherit" },
  };
}

export function emptyFailClosedPool(id: string): AccountPool {
  return {
    id,
    name: id === UNREADABLE_ACTIVE_POOL_ID ? UNREADABLE_POOL_DISPLAY_NAME : id,
    isDefault: false,
    accountOrder: [],
    strategy: { kind: "inherit" },
  };
}

function normalizePoolRef(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed || undefined;
}

/**
 * Resolve the active account pool following the 5-level hierarchy:
 *   explicit session/task -> inherited parent -> agent_pools -> project defaultPoolId -> Default Pool.
 */
export function resolveActivePoolForContext(
  params: {
    sessionPoolId?: string;
    sessionPoolAssignedBy?: SessionPoolAssignedBy;
    sessionPoolInheritedFromOperator?: true;
    parentPoolId?: string;
    agentId?: string;
    projectId?: string;
  },
  deps?: ActivePoolResolutionDeps,
): ResolvedActivePool {
  const readPool = deps?.readPool ?? readAccountPool;
  const readDefault = deps?.readDefaultPool ?? readDefaultAccountPool;
  const readAgent = deps?.readAgentPool ?? readAgentPool;
  const readProjectDefault = deps?.readProjectDefaultPool ?? defaultReadProjectDefaultPool;
  const checkPoolFenceSeen = deps?.isPoolFenceSeen ?? isPoolFenceSeen;
  const isStoreUnavailable = (usingRealReader: boolean): boolean =>
    deps?.isRoutingStoreAvailable ? !deps.isRoutingStoreAvailable() : usingRealReader && !isRoutingStoreAvailable();

  const projectId = params.projectId?.trim() || DEFAULT_PROJECT_ID;
  let projectPolicyCache: ProjectPoolPolicyReadResult | undefined;
  const readProjectPolicy = (): ProjectPoolPolicyReadResult => {
    if (projectPolicyCache) {
      return projectPolicyCache;
    }
    if (deps?.readProjectPoolPolicyStrict) {
      projectPolicyCache = deps.readProjectPoolPolicyStrict(projectId);
      return projectPolicyCache;
    }
    if (deps?.readProjectDefaultPoolStrict) {
      const legacy = deps.readProjectDefaultPoolStrict(projectId);
      projectPolicyCache =
        legacy.status === "present"
          ? { status: "present", defaultPoolId: legacy.poolId }
          : legacy.status === "unavailable"
            ? { status: "unavailable", error: legacy.error }
            : { status: "absent" };
      return projectPolicyCache;
    }
    if (deps?.readProjectDefaultPool) {
      try {
        const legacyPoolId = normalizePoolRef(readProjectDefault(projectId));
        projectPolicyCache = legacyPoolId ? { status: "present", defaultPoolId: legacyPoolId } : { status: "absent" };
      } catch (error) {
        projectPolicyCache = { status: "unavailable", error: error instanceof Error ? error.message : String(error) };
      }
      return projectPolicyCache;
    }
    projectPolicyCache = readProjectPoolPolicyStrict(projectId);
    return projectPolicyCache;
  };

  const failClosedProjectUnavailable = (): ResolvedActivePool => ({
    poolId: DEFAULT_ACCOUNT_POOL_ID,
    pool: emptyDefaultFailClosedPool(),
    source: "default",
    exists: true,
    storeUnavailableFenced: true,
  });

  const resolveUnavailableDefault = (source: ActivePoolSource): ResolvedActivePool => {
    if (checkPoolFenceSeen()) {
      return {
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        pool: emptyDefaultFailClosedPool(),
        source,
        exists: true,
        storeUnavailableFenced: true,
      };
    }
    warnRoutingDbDegraded();
    return {
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      pool: undefined,
      source,
      exists: true,
    };
  };

  const lookupPool = (poolId: string, source: ActivePoolSource): ResolvedActivePool => {
    let found: AccountPool | undefined;
    try {
      found = readPool(poolId);
    } catch {
      if (poolId === DEFAULT_ACCOUNT_POOL_ID) {
        return resolveUnavailableDefault(source);
      }
      return {
        poolId: UNREADABLE_ACTIVE_POOL_ID,
        pool: emptyFailClosedPool(UNREADABLE_ACTIVE_POOL_ID),
        source,
        exists: false,
      };
    }
    if (found) {
      return { poolId: found.id, pool: found, source, exists: true };
    }
    if (poolId === DEFAULT_ACCOUNT_POOL_ID) {
      if (isStoreUnavailable(readPool === readAccountPool)) {
        return resolveUnavailableDefault(source);
      }
      return { poolId: DEFAULT_ACCOUNT_POOL_ID, pool: undefined, source, exists: true };
    }
    return { poolId, pool: emptyFailClosedPool(poolId), source, exists: false };
  };

  // Tier 1: operator-picked session pool (or child inherited from an operator-approved covering parent) holds.
  // Tier 2: any other session pool (inherited, agent-assigned, unattributed) or parentPoolId is honoured
  // only when inside the project's effective allowed pools; otherwise ignored with a log line.
  const sessionPoolId = normalizePoolRef(params.sessionPoolId);
  if (sessionPoolId) {
    const source: ActivePoolSource =
      params.sessionPoolAssignedBy === "inherited" ? "session_inherited" : "session_explicit";
    if (params.sessionPoolAssignedBy === "operator" || params.sessionPoolInheritedFromOperator === true) {
      return lookupPool(sessionPoolId, source);
    }
    const policy = readProjectPolicy();
    if (policy.status === "unavailable") {
      log.warn(`evt=active-pool-project-unread project=${projectId}${policy.error ? ` error=${policy.error}` : ""}`);
      return failClosedProjectUnavailable();
    }
    const allowedPools = effectiveAllowedPoolsForProject(
      policy.status === "present"
        ? { defaultPoolId: policy.defaultPoolId, allowedPools: policy.allowedPools }
        : undefined,
    );
    if (allowedPools.includes(sessionPoolId)) {
      return lookupPool(sessionPoolId, source);
    }
    log.warn(
      `evt=active-pool-session-pool-outside-project project=${projectId} sessionPool=${sessionPoolId} assignedBy=${params.sessionPoolAssignedBy ?? "unknown"} allowed=${allowedPools.join(",")}`,
    );
  }

  // Tier 2b: parentPoolId passed directly before child session creation.
  const parentPoolId = normalizePoolRef(params.parentPoolId);
  if (parentPoolId) {
    const policy = readProjectPolicy();
    if (policy.status === "unavailable") {
      log.warn(`evt=active-pool-project-unread project=${projectId}${policy.error ? ` error=${policy.error}` : ""}`);
      return failClosedProjectUnavailable();
    }
    const allowedPools = effectiveAllowedPoolsForProject(
      policy.status === "present"
        ? { defaultPoolId: policy.defaultPoolId, allowedPools: policy.allowedPools }
        : undefined,
    );
    if (allowedPools.includes(parentPoolId)) {
      return lookupPool(parentPoolId, "session_inherited");
    }
    log.warn(
      `evt=active-pool-parent-pool-outside-project project=${projectId} parentPool=${parentPoolId} allowed=${allowedPools.join(",")}`,
    );
  }

  // Tier 3: agent's assigned pool (`agent_pools`).
  const agentId = params.agentId?.trim();
  if (agentId) {
    let agentPoolId: string | undefined;
    let agentUnavailable = false;
    if (deps?.readAgentPoolStrict || !deps?.readAgentPool) {
      const strict = (deps?.readAgentPoolStrict ?? readAgentPoolStrict)(agentId);
      if (strict.status === "unavailable") {
        agentUnavailable = true;
      } else {
        agentPoolId = strict.status === "present" ? normalizePoolRef(strict.poolId) : undefined;
      }
    } else {
      try {
        agentPoolId = normalizePoolRef(readAgent(agentId));
      } catch {
        agentUnavailable = true;
      }
    }
    if (agentUnavailable) {
      if (checkPoolFenceSeen()) {
        return resolveUnavailableDefault("default");
      }
      // Unfenced install (only ever had Default, T-1204): continue to project/Default so
      // chats carrying an agent degrade cleanly instead of pausing.
    }
    if (agentPoolId) {
      return lookupPool(agentPoolId, "agent");
    }
  }

  // Tier 4: project's default pool (`ProjectRecord.defaultPoolId`).
  // Sessions without an explicit project belong to Default Project (matching `getSessionProjectId`),
  // so preview (`chatRoutingContext`) and turns (`commands/agent.ts`) resolve identically when
  // Default Project has a configured `defaultPoolId`.
  const policy = readProjectPolicy();
  if (policy.status === "unavailable") {
    return failClosedProjectUnavailable();
  }
  const projectPoolId = policy.status === "present" ? normalizePoolRef(policy.defaultPoolId) : undefined;
  if (projectPoolId) {
    return lookupPool(projectPoolId, "project");
  }

  // Tier 5: built-in Default Pool.
  let defaultPool: AccountPool | undefined;
  try {
    defaultPool = readDefault();
  } catch {
    return resolveUnavailableDefault("default");
  }
  if (!defaultPool && isStoreUnavailable(readDefault === readDefaultAccountPool)) {
    return resolveUnavailableDefault("default");
  }
  return {
    poolId: DEFAULT_ACCOUNT_POOL_ID,
    pool: defaultPool,
    source: "default",
    exists: true,
  };
}

/**
 * Resolve which pool ID a delegated child session / teammate should inherit from
 * its parent (`poolAssignedBy: "inherited"`).
 *
 * Returns a pool ID whenever the parent has an explicit session pool, an
 * inherited pool, an agent pool binding, or a project default pool. Returns
 * `undefined` only when the parent had no pool assignment at all (plain implicit
 * Default Pool), so a child agent with its own pool binding is not shadowed.
 */
export function resolveInheritedPoolIdForChild(
  params: {
    parentSessionPoolId?: string;
    parentSessionPoolAssignedBy?: SessionPoolAssignedBy;
    parentSessionPoolInheritedFromOperator?: true;
    /** When `false`, the parent's explicit session pool applies only to that chat/task and does not propagate. */
    parentSessionPoolCoversChildren?: boolean;
    parentAgentId?: string;
    parentProjectId?: string;
  },
  deps?: ActivePoolResolutionDeps,
): string | undefined {
  const inheritParentSession = params.parentSessionPoolCoversChildren !== false;
  const resolved = resolveActivePoolForContext(
    {
      ...(inheritParentSession
        ? {
            sessionPoolId: params.parentSessionPoolId,
            sessionPoolAssignedBy: params.parentSessionPoolAssignedBy,
            ...(params.parentSessionPoolInheritedFromOperator
              ? { sessionPoolInheritedFromOperator: true as const }
              : {}),
          }
        : {}),
      agentId: params.parentAgentId,
      projectId: params.parentProjectId,
    },
    deps,
  );
  if (resolved.source === "default") {
    return undefined;
  }
  return resolved.poolId;
}

// ── Cross-payer boundary policy (pure) ───────────────────────────────────────

export type CrossPayerCheckDecision =
  | {
      allowed: true;
      requestedPoolId: string;
      requestedPoolName: string;
      allowedPools: readonly string[];
    }
  | {
      allowed: false;
      requiresConfirmation: true;
      requestedPoolId: string;
      requestedPoolName: string;
      payerSummary: string;
      projectId?: string;
      projectName?: string;
      allowedPools: readonly string[];
    };

/**
 * Resolve the effective set of pool IDs a project's agents may use freely.
 * Uses the project's `allowedPools` list when non-empty; otherwise its own
 * `defaultPoolId` alone when configured; otherwise Default Pool (`"default"`)
 * alone. Never unions `defaultPoolId` with `"default"`.
 */
export function effectiveAllowedPoolsForProject(project?: {
  allowedPools?: readonly string[];
  defaultPoolId?: string;
}): string[] {
  const set = new Set<string>();
  const raw = project?.allowedPools ?? [];
  for (const id of raw) {
    const normalized = normalizePoolRef(id);
    if (normalized) {
      set.add(normalized);
    }
  }
  if (set.size === 0) {
    const projectDefault = normalizePoolRef(project?.defaultPoolId);
    set.add(projectDefault ?? DEFAULT_ACCOUNT_POOL_ID);
  }
  return [...set];
}

/**
 * Describe who pays for a pool in plain words for confirmation cards and refusal
 * hints. Never fabricates a billing owner when none is set: names the pool and
 * its project/default ownership.
 */
export function describePoolPayer(pool: Pick<AccountPool, "id" | "name" | "isDefault">): string {
  if (pool.isDefault || pool.id === DEFAULT_ACCOUNT_POOL_ID) {
    return `${DEFAULT_ACCOUNT_POOL_NAME} (instance default accounts)`;
  }
  return `${pool.name} (${pool.id})`;
}

/**
 * Pure cross-payer guard: decides whether an agent working in a project may
 * freely select/assign `requestedPoolId`, or whether crossing outside the
 * project's `allowedPools` requires operator confirmation.
 *
 * Security invariant:
 * - Missing/unset project `allowedPools` defaults strictly to `project.defaultPoolId`
 *   alone when configured, or `["default"]` alone when neither is configured.
 * - Any requested pool outside `allowedPools` ALWAYS returns
 *   `{ allowed: false, requiresConfirmation: true, ... }` — never a silent
 *   cross-payer leak, and never a flat refusal of trusted agents.
 */
export function checkCrossPayerPoolAccess(params: {
  requestedPool: Pick<AccountPool, "id" | "name" | "isDefault">;
  project?: { id: string; name?: string; allowedPools?: readonly string[]; defaultPoolId?: string } | null;
}): CrossPayerCheckDecision {
  const requestedPoolId = normalizePoolRef(params.requestedPool.id) ?? params.requestedPool.id;
  const allowedPools = effectiveAllowedPoolsForProject(params.project ?? undefined);
  if (allowedPools.includes(requestedPoolId)) {
    return {
      allowed: true,
      requestedPoolId,
      requestedPoolName: params.requestedPool.name,
      allowedPools,
    };
  }
  return {
    allowed: false,
    requiresConfirmation: true,
    requestedPoolId,
    requestedPoolName: params.requestedPool.name,
    payerSummary: describePoolPayer(params.requestedPool),
    ...(params.project?.id ? { projectId: params.project.id } : {}),
    ...(params.project?.name ? { projectName: params.project.name } : {}),
    allowedPools,
  };
}

// ── Missing capability -> concrete alternative pool suggestion ───────────────

export type PoolCapabilityAlternative = {
  poolId: string;
  poolName: string;
  payerSummary: string;
  withinProjectAllowedPools: boolean;
  verdict: AvailabilityVerdict;
};

export type PoolCapabilityCheckResult = {
  activeVerdict: AvailabilityVerdict;
  alternative?: PoolCapabilityAlternative;
};

function toAvailabilityModelRef(modelRef: string | AvailabilityModelRef): AvailabilityModelRef {
  if (typeof modelRef !== "string") {
    return modelRef;
  }
  const slash = modelRef.indexOf("/");
  if (slash <= 0 || slash === modelRef.length - 1) {
    return { provider: "", model: modelRef.trim() };
  }
  return {
    provider: modelRef.slice(0, slash).trim(),
    model: modelRef.slice(slash + 1).trim(),
  };
}

function isVerdictUsableForCaller(verdict: AvailabilityVerdict, caller: AvailabilityCaller): boolean {
  return caller === "automatic" ? verdict.automatic : verdict.pickable;
}

/**
 * Evaluate a requested `(kind, modelRef)` inside `activePoolId`. When the active
 * pool cannot serve it (`disabledKinds` or no account in the pool serves `kind`),
 * find a concrete alternative pool that CAN serve it (preferring pools inside
 * `allowedPools` first), naming the alternative pool and its payer.
 */
export function evaluatePoolCapabilityWithAlternative(params: {
  kind: RoutingKind;
  modelRef: string | AvailabilityModelRef;
  activePoolId: string;
  caller?: AvailabilityCaller;
  allowedPools?: readonly string[];
  now?: number;
  evalDeps?: EvaluateAvailabilityDeps;
  listPools?: () => AccountPool[];
}): PoolCapabilityCheckResult {
  const caller: AvailabilityCaller = params.caller ?? "automatic";
  const modelRef = toAvailabilityModelRef(params.modelRef);
  const activeVerdict = evaluateAvailability(
    {
      kind: params.kind,
      modelRef,
      poolId: params.activePoolId,
      caller,
      ...(params.now !== undefined ? { now: params.now } : {}),
    },
    params.evalDeps,
  );
  if (isVerdictUsableForCaller(activeVerdict, caller)) {
    return { activeVerdict };
  }

  // Only suggest an alternative pool when the active pool itself lacks the
  // capability or has no eligible account for it (not when the model is globally
  // switched off everywhere).
  const poolScopedFailure =
    activeVerdict.reason === "disabled_capability_for_pool" ||
    activeVerdict.reason === "not_in_pool" ||
    activeVerdict.reason === "model_not_served_by_account" ||
    activeVerdict.reason === "not_connected";
  if (!poolScopedFailure) {
    return { activeVerdict };
  }

  const pools = (params.listPools ?? listAccountPools)();
  const allowedSet = new Set((params.allowedPools ?? [DEFAULT_ACCOUNT_POOL_ID]).map((id) => id.trim().toLowerCase()));
  const candidates = pools
    .filter((pool) => pool.id !== params.activePoolId)
    .toSorted((a, b) => {
      const aAllowed = allowedSet.has(a.id) ? 0 : 1;
      const bAllowed = allowedSet.has(b.id) ? 0 : 1;
      return aAllowed - bAllowed;
    });

  for (const candidate of candidates) {
    const verdict = evaluateAvailability(
      {
        kind: params.kind,
        modelRef,
        poolId: candidate.id,
        caller,
        ...(params.now !== undefined ? { now: params.now } : {}),
      },
      params.evalDeps,
    );
    if (isVerdictUsableForCaller(verdict, caller)) {
      return {
        activeVerdict,
        alternative: {
          poolId: candidate.id,
          poolName: candidate.name,
          payerSummary: describePoolPayer(candidate),
          withinProjectAllowedPools: allowedSet.has(candidate.id),
          verdict,
        },
      };
    }
  }

  return { activeVerdict };
}
