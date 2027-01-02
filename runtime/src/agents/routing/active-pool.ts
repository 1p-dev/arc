/**
 * Active account pool resolution hierarchy, child delegation inheritance,
 * cross-payer boundary checks, and missing-capability alternative suggestions.
 *
 * Delegates tier selection (Rules 1-4) to `resolveSessionPoolChoice` in
 * `session-pool-rule.ts` so ordinary chats and harness sessions follow one
 * shared rule:
 *   1. Operator-picked session pool (or child inherited from an operator-approved covering parent)
 *   2. Other session or parent pool only when inside the project's allowed pools (Default Pool alone with no pool settings)
 *   3. Agent's own pool when inside the project's allowed pools (or project has no pool settings)
 *   4. Project's default pool, or first entry in its allowed pools when no default is set
 *   5. Built-in Default Pool (`"default"`)
 *
 * Fail-closed invariant: a selected non-default pool ID that does not exist in
 * `account_pools` NEVER silently falls back to Default Pool (which would cross
 * a payer boundary). It resolves to an empty non-default pool view.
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
import {
  type ResolvedPoolRef,
  type ResolvedPoolSource,
  type SessionRowPoolFields,
  effectiveAllowedPoolsForProject,
  normalizePoolRuleRef,
  resolveSessionPoolChoice,
  resolvedPoolOfRoute,
  notePayingTurnPool,
  rowPoolChainUnreadable,
  sessionRowPoolInput,
  sessionRowRoutingPoolInput,
} from "./session-pool-rule.js";

export const UNREADABLE_ACTIVE_POOL_ID = UNREADABLE_ACCOUNT_POOL_ID;
export {
  notePayingTurnPool,
  effectiveAllowedPoolsForProject,
  resolvedPoolOfRoute,
  sessionRowPoolInput,
  sessionRowRoutingPoolInput,
  UNREADABLE_POOL_DISPLAY_NAME,
  type ResolvedPoolRef,
  type ResolvedPoolSource,
  type SessionRowPoolFields,
};

const log = createSubsystemLogger("agents/routing/active-pool");

/** What the operator can do, for the log lines of a chat stopped on settings that could not be read. */
const INHERITED_POOL_UNREAD_FIX = "start a new chat; if every chat is affected, restart Arc";
const PROJECT_POOLS_UNREAD_FIX =
  "restart Arc; if it goes on, choose the pools again on the project's Account pools card";

export type ActivePoolSource = "session_explicit" | "session_inherited" | "agent" | "project" | "default";

export type ResolvedActivePool = {
  poolId: string;
  pool: AccountPool | undefined;
  source: ActivePoolSource;
  /** False when a non-default pool ID was requested/configured but missing in `account_pools`. */
  exists: boolean;
  /**
   * True when the pool in force could not be read from `routing.db` (or `1p.db`):
   * - with `exists: true`, an empty-list Default Pool fence on a fenced install:
   *   stored accounts fail closed while keyless/env sources remain available;
   * - with `exists: false`, a named pool that could not be read: nothing serves,
   *   and the pool is not known to be deleted. A deleted pool carries no flag.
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
  return normalizePoolRuleRef(value);
}

/**
 * Resolve the active account pool via the shared 5-step rule (`resolveSessionPoolChoice`),
 * mapping Rule 5 fallback to the built-in Default Pool while preserving every fail-closed branch.
 */
export function resolveActivePoolForContext(
  params: {
    /** Internal-only already-resolved pool for this turn/run; looked up directly without re-judging. */
    resolvedPool?: ResolvedPoolRef;
    sessionPoolId?: string;
    sessionPoolAssignedBy?: SessionPoolAssignedBy;
    sessionPoolInheritedFromOperator?: true;
    /** See `SessionPoolChoiceInput.sessionPoolProofUnreadable`. */
    sessionPoolProofUnreadable?: true;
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
  const readProjectPolicyStrict = (id: string): ProjectPoolPolicyReadResult => {
    if (deps?.readProjectPoolPolicyStrict) {
      return deps.readProjectPoolPolicyStrict(id);
    }
    if (deps?.readProjectDefaultPoolStrict) {
      const legacy = deps.readProjectDefaultPoolStrict(id);
      return legacy.status === "present"
        ? { status: "present", defaultPoolId: legacy.poolId }
        : legacy.status === "unavailable"
          ? { status: "unavailable", error: legacy.error }
          : { status: "absent" };
    }
    if (deps?.readProjectDefaultPool) {
      try {
        const legacyPoolId = normalizePoolRef(readProjectDefault(id));
        return legacyPoolId ? { status: "present", defaultPoolId: legacyPoolId } : { status: "absent" };
      } catch (error) {
        return { status: "unavailable", error: error instanceof Error ? error.message : String(error) };
      }
    }
    return readProjectPoolPolicyStrict(id);
  };

  const readAgentStrict = (id: string): AgentPoolReadResult => {
    if (deps?.readAgentPoolStrict || !deps?.readAgentPool) {
      return (deps?.readAgentPoolStrict ?? readAgentPoolStrict)(id);
    }
    try {
      const poolId = normalizePoolRef(readAgent(id));
      return poolId ? { status: "present", poolId } : { status: "absent" };
    } catch (error) {
      return { status: "unavailable", error: error instanceof Error ? error.message : String(error) };
    }
  };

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
        storeUnavailableFenced: true,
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
    return {
      poolId,
      pool: emptyFailClosedPool(poolId),
      source,
      exists: false,
      // `readAccountPool` answers nothing both for a deleted pool and for a store that can't be opened.
      ...(isStoreUnavailable(readPool === readAccountPool) ? { storeUnavailableFenced: true as const } : {}),
    };
  };

  const resolvedInputPoolId = normalizePoolRef(params.resolvedPool?.poolId);
  if (resolvedInputPoolId && params.resolvedPool) {
    if (params.resolvedPool.storeUnavailableFenced) {
      return {
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        pool: emptyDefaultFailClosedPool(),
        source: params.resolvedPool.source,
        exists: true,
        storeUnavailableFenced: true,
      };
    }
    return lookupPool(resolvedInputPoolId, params.resolvedPool.source);
  }

  const choice = resolveSessionPoolChoice(
    {
      ...(params.sessionPoolId ? { sessionPoolId: params.sessionPoolId } : {}),
      ...(params.sessionPoolAssignedBy ? { sessionPoolAssignedBy: params.sessionPoolAssignedBy } : {}),
      ...(params.sessionPoolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
      ...(params.sessionPoolProofUnreadable ? { sessionPoolProofUnreadable: true as const } : {}),
      ...(params.parentPoolId ? { parentPoolId: params.parentPoolId } : {}),
      ...(params.agentId ? { agentId: params.agentId } : {}),
      projectId,
    },
    {
      readProjectPoolPolicyStrict: readProjectPolicyStrict,
      readAgentPoolStrict: readAgentStrict,
      isPoolFenceSeen: checkPoolFenceSeen,
      onPoolIgnored: (event) => {
        log.debug(
          `evt=active-pool-${event.tier}-pool-outside-project project=${event.projectId} pool=${event.poolId}${event.assignedBy ? ` assignedBy=${event.assignedBy}` : ""} allowed=${event.allowedPools.join(",")}`,
        );
      },
    },
  );

  if (choice.kind === "unreadable") {
    const unmarkedInherited =
      Boolean(params.sessionPoolId?.trim()) &&
      params.sessionPoolAssignedBy === "inherited" &&
      !params.sessionPoolInheritedFromOperator;
    if (choice.inheritedProofUnreadable || (choice.source === "project" && unmarkedInherited)) {
      // The chain proving the chat's inherited pool, or its project's pools,
      // couldn't be read: no pool at all, not Default, so nothing later (a
      // pinned model, a follow-up, a side run, a new child) can read a real pool
      // by its id and pay from it. Other chats keep the fenced Default below.
      const fix = choice.inheritedProofUnreadable ? INHERITED_POOL_UNREAD_FIX : PROJECT_POOLS_UNREAD_FIX;
      log.warn(
        `evt=active-pool-inherited-proof-unread project=${projectId}${choice.error ? ` error=${choice.error}` : ""} fix=${fix}`,
      );
      return {
        poolId: UNREADABLE_ACTIVE_POOL_ID,
        pool: emptyFailClosedPool(UNREADABLE_ACTIVE_POOL_ID),
        source: "session_inherited",
        exists: false,
        storeUnavailableFenced: true,
      };
    }
    if (choice.source === "project") {
      log.warn(
        `evt=active-pool-project-unread project=${projectId}${choice.error ? ` error=${choice.error}` : ""} fix=${PROJECT_POOLS_UNREAD_FIX}`,
      );
      // An unreadable project database always reads as fenced.
      return {
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        pool: emptyDefaultFailClosedPool(),
        source: "default",
        exists: true,
        storeUnavailableFenced: true,
      };
    }
    return resolveUnavailableDefault("default");
  }

  if (choice.kind === "selected") {
    return lookupPool(choice.poolId, choice.source);
  }

  // Rule 5: built-in Default Pool.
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

function normalizeProjectScopeId(projectId: string | null | undefined): string {
  return projectId?.trim() || DEFAULT_PROJECT_ID;
}

/**
 * Whether a child session in `childProjectId` is covered by its parent's
 * operator-approved (or transitively operator-inherited) pool for `poolId`.
 *
 * Operator cover holds only within the parent's own project and fails closed
 * when either project could not be read.
 */
export function isChildCoveredByParentOperatorPool(params: {
  poolId: string | undefined;
  parentSessionPoolId: string | undefined;
  parentSessionPoolAssignedBy: SessionPoolAssignedBy | undefined;
  parentSessionPoolInheritedFromOperator: true | undefined;
  parentSessionPoolCoversChildren: boolean | undefined;
  parentProjectId: string | undefined;
  childProjectId: string | undefined;
  /** True when the caller could not read the parent's project (fail closed). */
  parentProjectUnreadable?: boolean;
  /** True when the caller could not read the child's project (fail closed). */
  childProjectUnreadable?: boolean;
}): boolean {
  if (params.parentProjectUnreadable || params.childProjectUnreadable) {
    return false;
  }
  const normalizedPool = normalizePoolRef(params.poolId);
  const normalizedParentPool = normalizePoolRef(params.parentSessionPoolId);
  if (!normalizedPool || normalizedParentPool !== normalizedPool) {
    return false;
  }
  if (params.parentSessionPoolAssignedBy !== "operator" && params.parentSessionPoolInheritedFromOperator !== true) {
    return false;
  }
  if (params.parentSessionPoolCoversChildren === false) {
    return false;
  }
  return normalizeProjectScopeId(params.parentProjectId) === normalizeProjectScopeId(params.childProjectId);
}

/**
 * May this chat start a child now? Not when its inherited pool can't be
 * confirmed (its parent chain couldn't be read) and its project would set that
 * pool aside: the child's pool would be a guess. A project that allows the
 * pool, or a chain that reads, lets the start through. An unreadable project
 * refuses too.
 */
export function childStartBlockedByUnconfirmedPool(
  parentRow: SessionRowPoolFields | null | undefined,
  projectId: string | undefined,
  deps?: Pick<ActivePoolResolutionDeps, "readProjectPoolPolicyStrict" | "readAgentPoolStrict" | "isPoolFenceSeen">,
): boolean {
  // A pool that doesn't cover children isn't the child's to take, so its pool
  // is no guess either.
  if (!parentRow?.poolId?.trim() || parentRow.poolCoversChildren === false || !rowPoolChainUnreadable(parentRow)) {
    return false;
  }
  let setAside = false;
  const choice = resolveSessionPoolChoice(
    {
      sessionPoolId: parentRow.poolId,
      sessionPoolAssignedBy: "inherited",
      projectId: projectId?.trim() || DEFAULT_PROJECT_ID,
    },
    {
      readProjectPoolPolicyStrict: deps?.readProjectPoolPolicyStrict ?? readProjectPoolPolicyStrict,
      readAgentPoolStrict: deps?.readAgentPoolStrict ?? readAgentPoolStrict,
      isPoolFenceSeen: deps?.isPoolFenceSeen ?? isPoolFenceSeen,
      onPoolIgnored: (event) => {
        if (event.tier === "session") {
          setAside = true;
        }
      },
    },
  );
  return setAside || (choice.kind === "unreadable" && choice.source === "project");
}

/**
 * Resolve which pool ID a delegated child session / teammate should inherit from
 * its parent (`poolAssignedBy: "inherited"`).
 *
 * Returns a pool ID whenever the parent has an explicit session pool, an
 * inherited pool, an agent pool binding, or a project default pool inside the
 * same project. Returns `undefined` when the child is started in a different
 * project (so it resolves on its own project's pools without borrowing from
 * its starter), when either project could not be read, or when the parent had
 * no pool assignment at all (plain implicit Default Pool) so a child agent
 * with its own pool binding is not shadowed.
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
    /** Child's target project; when it differs from `parentProjectId`, nothing is inherited across projects. */
    childProjectId?: string;
    /** Fail closed (return `undefined`) when the parent's project could not be read. */
    parentProjectUnreadable?: boolean;
    /** Fail closed (return `undefined`) when the child's project could not be read. */
    childProjectUnreadable?: boolean;
  },
  deps?: ActivePoolResolutionDeps,
): string | undefined {
  if (params.parentProjectUnreadable || params.childProjectUnreadable) {
    return undefined;
  }
  const parentProject = normalizeProjectScopeId(params.parentProjectId);
  const childProject =
    params.childProjectId !== undefined ? normalizeProjectScopeId(params.childProjectId) : parentProject;
  if (childProject !== parentProject) {
    return undefined;
  }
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

/**
 * The inherited pool a new chat's row stores: what its parent passes on, if the
 * new chat pays from it by the shared rule. One it wouldn't pay from is left off
 * the row, because a stored pool that is set aside is told as a move. A pool
 * that can't be judged now (its project or agent can't be read) is stored.
 */
export function resolveInheritedPoolIdToStore(
  params: Parameters<typeof resolveInheritedPoolIdForChild>[0] & { childAgentId: string; childProjectId?: string },
  deps?: ActivePoolResolutionDeps,
): string | undefined {
  const poolId = resolveInheritedPoolIdForChild(params, deps);
  if (!poolId || poolId === UNREADABLE_ACTIVE_POOL_ID || !params.childProjectId) {
    return poolId;
  }
  const coveredByOperator =
    params.parentSessionPoolCoversChildren !== false &&
    normalizePoolRef(params.parentSessionPoolId) === poolId &&
    (params.parentSessionPoolAssignedBy === "operator" || params.parentSessionPoolInheritedFromOperator === true);
  const paysFrom = resolveActivePoolForContext(
    {
      sessionPoolId: poolId,
      sessionPoolAssignedBy: "inherited",
      ...(coveredByOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
      agentId: params.childAgentId,
      projectId: params.childProjectId,
    },
    deps,
  );
  // A named pool that can't be read is still the one the rule chose, so it is compared by id like any other.
  const unreadable =
    (paysFrom.storeUnavailableFenced && paysFrom.exists) || paysFrom.poolId === UNREADABLE_ACTIVE_POOL_ID;
  return unreadable || paysFrom.poolId === poolId ? poolId : undefined;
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
 * Describe who pays for a pool in plain words for confirmation cards and refusal
 * hints. Never fabricates a billing owner when none is set: names the pool and
 * its project/default ownership.
 */
export function describePoolPayer(pool: Pick<AccountPool, "id" | "name" | "isDefault">): string {
  if (pool.id === UNREADABLE_ACTIVE_POOL_ID) {
    return "an account pool that can't be read right now";
  }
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
  project?: {
    id: string;
    name?: string;
    allowedPools?: readonly string[];
    allowedPoolsUnreadable?: true;
    defaultPoolId?: string;
  } | null;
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
