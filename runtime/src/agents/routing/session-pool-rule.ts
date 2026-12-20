/**
 * Shared 5-step account pool resolution rule for ordinary chats and coding
 * harness sessions.
 *
 * Resolution order (highest first):
 *   1. A pool the operator picked or confirmed for this session (including a
 *      child carrying server-verified `poolInheritedFromOperator: true` from
 *      an operator-approved covering parent) holds.
 *   2. Any other pool the session carries (inherited, agent-assigned,
 *      unattributed, or a `parentPoolId` passed before the child row exists)
 *      is used when it is among the project's allowed pools, or (for callers
 *      that do not set `fenceUnconfiguredProjectSessionPool`) when the project
 *      has no pool settings at all; otherwise it is ignored and reported via
 *      `onPoolIgnored`.
 *   3. The agent's own pool (`agent_pools`), when it is among the project's
 *      allowed pools, or when the project has no pool settings at all.
 *   4. The project's pool: `defaultPoolId`, or if unset, the first entry in
 *      `allowedPools` (stored order, without walking further entries).
 *   5. With no project pool (`{ kind: "fallback" }`), each caller applies its
 *      own last resort (Default Pool for native Arc; harness fallback binding
 *      or legacy list for endpoint harnesses).
 *
 * A project's allowed pools are its non-empty `allowedPools` list; with no
 * list, its `defaultPoolId` alone; with neither, Default Pool (`"default"`)
 * alone. Unreadable project settings or unreadable agent bindings on a fenced
 * install stop and fail closed without falling through to another payer.
 */

import type { SessionPoolAssignedBy } from "../../config/sessions/types.js";
import type { ProjectPoolPolicyReadResult } from "../../projects/pool-read.js";
import { type AgentPoolReadResult, DEFAULT_ACCOUNT_POOL_ID, normalizeAccountPoolId } from "./pools-store.js";

export type ResolvedPoolSource = "session_explicit" | "session_inherited" | "agent" | "project" | "default";

/**
 * Internal-only carrier for a pool already settled by the shared rule for the
 * current turn or helper run. Downstream callers look this pool up without
 * re-judging it against the project's allowed pools while preserving `source`.
 * Never accepted from outside input or persisted to any store.
 */
export type ResolvedPoolRef = {
  poolId: string;
  source: ResolvedPoolSource;
};

/** Build a `ResolvedPoolRef` from an already-resolved route (falling back to Default Pool when unseeded). */
export function resolvedPoolOfRoute(route: { poolId?: string; poolSource?: ResolvedPoolSource }): ResolvedPoolRef {
  return {
    poolId: route.poolId ?? DEFAULT_ACCOUNT_POOL_ID,
    source: route.poolSource ?? "default",
  };
}

export type SessionRowPoolFields = {
  poolId?: string;
  poolAssignedBy?: SessionPoolAssignedBy;
  poolInheritedFromOperator?: true;
};

/** Extract a session row's pool and provenance for `resolveActivePoolForContext` / `HarnessPoolScope`. */
export function sessionRowPoolInput(row: SessionRowPoolFields | null | undefined): {
  sessionPoolId?: string;
  sessionPoolAssignedBy?: SessionPoolAssignedBy;
  sessionPoolInheritedFromOperator?: true;
} {
  const sessionPoolId = row?.poolId?.trim();
  if (!sessionPoolId) {
    return {};
  }
  return {
    sessionPoolId,
    ...(row?.poolAssignedBy ? { sessionPoolAssignedBy: row.poolAssignedBy } : {}),
    ...(row?.poolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
  };
}

/** Extract a session row's pool and provenance for `RoutingContext` / reply / cron helpers. */
export function sessionRowRoutingPoolInput(row: SessionRowPoolFields | null | undefined): {
  poolId?: string;
  sessionPoolAssignedBy?: SessionPoolAssignedBy;
  sessionPoolInheritedFromOperator?: true;
} {
  const poolId = row?.poolId?.trim();
  if (!poolId) {
    return {};
  }
  return {
    poolId,
    ...(row?.poolAssignedBy ? { sessionPoolAssignedBy: row.poolAssignedBy } : {}),
    ...(row?.poolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
  };
}

export function normalizePoolRuleRef(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  if (!trimmed) {
    return undefined;
  }
  try {
    return normalizeAccountPoolId(trimmed);
  } catch {
    return trimmed;
  }
}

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
    const normalized = normalizePoolRuleRef(id);
    if (normalized) {
      set.add(normalized);
    }
  }
  if (set.size === 0) {
    const projectDefault = normalizePoolRuleRef(project?.defaultPoolId);
    set.add(projectDefault ?? DEFAULT_ACCOUNT_POOL_ID);
  }
  return [...set];
}

export type SessionPoolChoiceInput = {
  sessionPoolId?: string;
  sessionPoolAssignedBy?: SessionPoolAssignedBy;
  sessionPoolInheritedFromOperator?: true;
  /** Parent pool passed before a child session row exists. */
  parentPoolId?: string;
  agentId?: string;
  /**
   * Project ID to read policy from. When omitted (`undefined`), no project
   * policy is read (e.g. sessionless Admin/startup harness reads).
   */
  projectId?: string;
  /**
   * When true (endpoint harness sessions), a project with no pool settings
   * still checks Rule 2 against its effective allowed pools (`["default"]`)
   * instead of accepting arbitrary non-operator session/parent pools.
   */
  fenceUnconfiguredProjectSessionPool?: boolean;
};

export type SessionPoolIgnoredEvent = {
  tier: "session" | "parent" | "agent";
  poolId: string;
  projectId: string;
  allowedPools: readonly string[];
  assignedBy?: SessionPoolAssignedBy;
};

export type SessionPoolChoiceDeps = {
  readProjectPoolPolicyStrict: (projectId: string) => ProjectPoolPolicyReadResult;
  readAgentPoolStrict: (agentId: string) => AgentPoolReadResult;
  isPoolFenceSeen: () => boolean;
  onPoolIgnored?: (event: SessionPoolIgnoredEvent) => void;
};

export type SessionPoolChoice =
  | {
      kind: "selected";
      poolId: string;
      source: "session_explicit" | "session_inherited" | "agent" | "project";
    }
  | {
      kind: "fallback";
    }
  | {
      kind: "unreadable";
      source: "project" | "agent";
      error?: string;
    };

type EvaluatedProjectPolicy =
  | { status: "unavailable"; error?: string }
  | {
      status: "ready";
      hasSettings: boolean;
      allowedPools: string[];
      projectPoolId?: string;
    };

export function resolveSessionPoolChoice(
  input: SessionPoolChoiceInput,
  deps: SessionPoolChoiceDeps,
): SessionPoolChoice {
  const sessionPoolId = normalizePoolRuleRef(input.sessionPoolId);
  const parentPoolId = normalizePoolRuleRef(input.parentPoolId);
  const agentId = input.agentId?.trim() || undefined;
  const projectId = input.projectId?.trim() || undefined;

  // Rule 1: operator-picked session pool (or server-verified inheritance from an
  // operator-approved covering parent) always holds without reading project policy.
  if (
    sessionPoolId &&
    (input.sessionPoolAssignedBy === "operator" || input.sessionPoolInheritedFromOperator === true)
  ) {
    return {
      kind: "selected",
      poolId: sessionPoolId,
      source: input.sessionPoolAssignedBy === "inherited" ? "session_inherited" : "session_explicit",
    };
  }

  let evaluatedPolicyCache: EvaluatedProjectPolicy | undefined;
  const getProjectPolicy = (): EvaluatedProjectPolicy => {
    if (evaluatedPolicyCache) {
      return evaluatedPolicyCache;
    }
    if (!projectId) {
      evaluatedPolicyCache = {
        status: "ready",
        hasSettings: false,
        allowedPools: [DEFAULT_ACCOUNT_POOL_ID],
      };
      return evaluatedPolicyCache;
    }
    const raw = deps.readProjectPoolPolicyStrict(projectId);
    if (raw.status === "unavailable") {
      evaluatedPolicyCache = { status: "unavailable", ...(raw.error ? { error: raw.error } : {}) };
      return evaluatedPolicyCache;
    }
    if (raw.status === "absent") {
      evaluatedPolicyCache = {
        status: "ready",
        hasSettings: false,
        allowedPools: [DEFAULT_ACCOUNT_POOL_ID],
      };
      return evaluatedPolicyCache;
    }
    const defaultPoolId = normalizePoolRuleRef(raw.defaultPoolId);
    const normalizedAllowed: string[] = [];
    for (const entry of raw.allowedPools ?? []) {
      const normalized = normalizePoolRuleRef(entry);
      if (normalized && !normalizedAllowed.includes(normalized)) {
        normalizedAllowed.push(normalized);
      }
    }
    const hasSettings = Boolean(defaultPoolId || normalizedAllowed.length > 0);
    const allowedPools = effectiveAllowedPoolsForProject({
      defaultPoolId,
      allowedPools: normalizedAllowed,
    });
    // Rule 4: project's default pool, or if unset, the first entry in its allowed list.
    const projectPoolId = defaultPoolId ?? normalizedAllowed[0];
    evaluatedPolicyCache = {
      status: "ready",
      hasSettings,
      allowedPools,
      ...(projectPoolId ? { projectPoolId } : {}),
    };
    return evaluatedPolicyCache;
  };

  // Rule 2: any non-operator session pool (inherited, agent-assigned, unattributed)
  // or pre-creation parentPoolId is used when inside the project's allowed pools,
  // or when the project has no pool settings at all (unless fenced for harnesses).
  if (sessionPoolId) {
    const policy = getProjectPolicy();
    if (policy.status === "unavailable") {
      return { kind: "unreadable", source: "project", ...(policy.error ? { error: policy.error } : {}) };
    }
    const allowUnconfigured = !input.fenceUnconfiguredProjectSessionPool && !policy.hasSettings;
    if (allowUnconfigured || policy.allowedPools.includes(sessionPoolId)) {
      return {
        kind: "selected",
        poolId: sessionPoolId,
        source: input.sessionPoolAssignedBy === "inherited" ? "session_inherited" : "session_explicit",
      };
    }
    deps.onPoolIgnored?.({
      tier: "session",
      poolId: sessionPoolId,
      projectId: projectId ?? "",
      allowedPools: policy.allowedPools,
      ...(input.sessionPoolAssignedBy ? { assignedBy: input.sessionPoolAssignedBy } : {}),
    });
  }

  if (parentPoolId) {
    const policy = getProjectPolicy();
    if (policy.status === "unavailable") {
      return { kind: "unreadable", source: "project", ...(policy.error ? { error: policy.error } : {}) };
    }
    const allowUnconfigured = !input.fenceUnconfiguredProjectSessionPool && !policy.hasSettings;
    if (allowUnconfigured || policy.allowedPools.includes(parentPoolId)) {
      return { kind: "selected", poolId: parentPoolId, source: "session_inherited" };
    }
    deps.onPoolIgnored?.({
      tier: "parent",
      poolId: parentPoolId,
      projectId: projectId ?? "",
      allowedPools: policy.allowedPools,
    });
  }

  // Rule 3: agent's own pool when inside the project's allowed pools, or when the
  // project has no pool settings at all.
  if (agentId) {
    const policy = getProjectPolicy();
    if (policy.status === "unavailable") {
      return { kind: "unreadable", source: "project", ...(policy.error ? { error: policy.error } : {}) };
    }
    const agentRes = deps.readAgentPoolStrict(agentId);
    if (agentRes.status === "unavailable") {
      if (deps.isPoolFenceSeen()) {
        return { kind: "unreadable", source: "agent", ...(agentRes.error ? { error: agentRes.error } : {}) };
      }
      // Unfenced install (only ever had Default): continue to project/fallback so
      // sessions carrying an agent degrade cleanly instead of pausing.
    } else if (agentRes.status === "present") {
      const agentPoolId = normalizePoolRuleRef(agentRes.poolId);
      if (agentPoolId) {
        if (!policy.hasSettings || policy.allowedPools.includes(agentPoolId)) {
          return { kind: "selected", poolId: agentPoolId, source: "agent" };
        }
        deps.onPoolIgnored?.({
          tier: "agent",
          poolId: agentPoolId,
          projectId: projectId ?? "",
          allowedPools: policy.allowedPools,
        });
      }
    }
  }

  // Rule 4: project's default pool, or first listed allowed pool when defaultPoolId is unset.
  if (projectId) {
    const policy = getProjectPolicy();
    if (policy.status === "unavailable") {
      return { kind: "unreadable", source: "project", ...(policy.error ? { error: policy.error } : {}) };
    }
    if (policy.projectPoolId) {
      return { kind: "selected", poolId: policy.projectPoolId, source: "project" };
    }
  }

  // Rule 5: caller applies its own fallback (Default Pool for native Arc;
  // harness binding or legacy list for endpoint harnesses).
  return { kind: "fallback" };
}
