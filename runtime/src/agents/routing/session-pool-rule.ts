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
 *      is used only when it is among the project's allowed pools (a project
 *      with no pool settings allows Default Pool alone, so another project's
 *      pool is never borrowed); otherwise it is ignored and reported via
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
import { isAcpSessionKey } from "../../sessions/session-key-utils.js";
import {
  type AgentPoolReadResult,
  DEFAULT_ACCOUNT_POOL_ID,
  normalizeAccountPoolId,
  UNREADABLE_ACCOUNT_POOL_ID,
} from "./pools-store.js";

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
  /** True when the pool store or project policy could not be read and Default Pool is fail-closed. */
  storeUnavailableFenced?: true;
};

/**
 * The pool id to hand on where only an id travels (a turn context, a run, a side call). Pools that could not be read
 * give `UNREADABLE_ACCOUNT_POOL_ID`, which refuses every stored account: the Default Pool they resolve to only stands
 * in for the chat's own, and its id alone would let it pay.
 */
export function payingPoolIdOf(resolved: Pick<ResolvedPoolRef, "poolId" | "storeUnavailableFenced">): string {
  return resolved.storeUnavailableFenced ? UNREADABLE_ACCOUNT_POOL_ID : resolved.poolId;
}

/** `payingPoolIdOf`, with none for a Default Pool nobody assigned, which a caller reads as no pool named. */
export function assignedPayingPoolIdOf(resolved: ResolvedPoolRef): string | undefined {
  return resolved.source === "default" && !resolved.storeUnavailableFenced ? undefined : payingPoolIdOf(resolved);
}

/** Build a `ResolvedPoolRef` from an already-resolved route (falling back to Default Pool when unseeded). */
export function resolvedPoolOfRoute(route: {
  poolId?: string;
  poolSource?: ResolvedPoolSource;
  poolStoreUnavailableFenced?: true;
}): ResolvedPoolRef {
  return {
    poolId: route.poolId ?? DEFAULT_ACCOUNT_POOL_ID,
    source: route.poolSource ?? "default",
    ...(route.poolStoreUnavailableFenced ? { storeUnavailableFenced: true as const } : {}),
  };
}

export type SessionRowPoolFields = {
  poolId?: string;
  poolAssignedBy?: SessionPoolAssignedBy;
  poolInheritedFromOperator?: true;
  /** Read only by the inherited-pool prover, for a row that predates the mark. */
  sessionId?: string;
  spawnedBy?: string;
  parentSessionKey?: string;
  /** Set when the chat was restored from a backup: its catalogue keeps an older creation time. */
  importedAt?: number;
  /** When this build wrote the inherited pool; such a row is never dated as older. */
  poolInheritedAt?: number;
  /** False when the parent's explicit pool isn't passed on to the chats it starts. */
  poolCoversChildren?: boolean;
  /** A coding-harness session's runtime meta; such a row reads its stored mark only. */
  acp?: unknown;
  /** Where the session runs; a harness target reads its stored mark only. */
  sessionTarget?: { kind?: string };
};

/** Is this a coding-harness session's row (ACP meta, or a harness execution target)? */
function isHarnessRow(row: SessionRowPoolFields): boolean {
  return row.acp !== undefined || row.sessionTarget?.kind === "harness";
}

/**
 * What the live rows say about an inherited pool on a row written before the
 * `poolInheritedFromOperator` mark existed:
 * - `proven`: the parent chain shows the operator picked this pool for it;
 * - `not_operator`: the parent has this pool but nobody proves the operator
 *   picked it (an agent did, or it doesn't cover children);
 * - `unproven`: nothing proves it either way (the parent is gone, now uses
 *   another pool or none on its own row, records no one as having picked it,
 *   or there is no parent on record), `cause` says which;
 * - `unreadable`: a row in the chain couldn't be read.
 */
export type InheritedOperatorPoolProof =
  | { kind: "proven" }
  | { kind: "not_operator" }
  | {
      kind: "unproven";
      cause:
        | "parent_gone"
        | "parent_pool_changed"
        | "parent_pool_not_on_row"
        | "parent_unattributed"
        | "no_parent"
        | "too_deep";
      parentKey?: string;
    }
  | { kind: "unreadable" };

/**
 * Why a paying turn's pool is reported: an inherited pool nothing proves, or a
 * pool set on the chat itself (`own_pool`) by an agent or with no record of who.
 */
export type ReportedPoolProof =
  | Extract<InheritedOperatorPoolProof, { kind: "unproven" | "not_operator" }>
  | { kind: "own_pool"; setBy: "agent" | "unrecorded" };

/**
 * What the shared rule does with an older chat's unmarked inherited pool:
 * - proven: kept, and the mark written on a paying turn;
 * - not proven, chat made before the mark existed (`isOldChat`): kept, as it
 *   always was, and the operator told once;
 * - not proven, chat not dated as old (an agent's pick included): the
 *   project's rule (the pool is set aside where the project doesn't allow it),
 *   and the chat and the operator told once;
 * - unreadable: an old chat keeps its pool for that turn; any other stops.
 */
export type InheritedPoolOutcome = "keep_proven" | "keep_old" | "project_rule" | "stop";

export type InheritedOperatorPoolProver = {
  prove: (row: SessionRowPoolFields, options?: { fresh?: boolean }) => InheritedOperatorPoolProof;
  /** Was this chat made before the mark existed? `sessionKey` when the caller holds it. */
  isOldChat?: (row: SessionRowPoolFields, sessionKey?: string) => boolean;
  /**
   * A turn of `sessionKey` is about to pay and its inherited pool was just
   * proven: write the mark on the row (in the background, outside any lock).
   */
  markProven?: (params: { sessionKey: string; row: SessionRowPoolFields }) => void;
  /**
   * A turn of `sessionKey` is about to pay from a pool nothing proves: tell the
   * chat and the operator once. `kept` says whether the chat keeps the pool
   * (made before the mark) or follows the project's rule.
   */
  reportUnproven?: (params: {
    sessionKey: string;
    row: SessionRowPoolFields;
    proof: ReportedPoolProof;
    kept: boolean;
  }) => void;
};

/**
 * Registered by the gateway at start (`gateway/inherited-operator-pool-proof.ts`)
 * so this module stays light. With none registered, a row reads as stored.
 */
let inheritedOperatorPoolProver: InheritedOperatorPoolProver | undefined;

/** Register (or with `undefined`, clear) the prover the row helpers below consult. */
export function setInheritedOperatorPoolProver(prover: InheritedOperatorPoolProver | undefined): void {
  inheritedOperatorPoolProver = prover;
}

/** A turn about to pay from this row, so a proof may be written or an unproven pool reported. */
export type SessionRowPoolTurn = { sessionKey: string };

/**
 * Rows a paying run holds, by the session key it holds them under. Every read
 * of such a row (the run's routing as well as its later steps) judges the chat
 * by that key with its parents read fresh, so one run gets one answer. Weak, so
 * a row is forgotten with the run.
 */
const payingRowKeys = new WeakMap<object, string>();

/** Bind a row a paying run holds to its session key (see `payingRowKeys`). */
export function bindPayingSessionRowKey(row: SessionRowPoolFields | null | undefined, sessionKey: string): void {
  if (row && typeof row === "object" && sessionKey.trim()) {
    payingRowKeys.set(row, sessionKey.trim());
  }
}

/**
 * `forOwnRuns`: the chat pays from its inherited pool for its own runs (proven,
 * or kept because the chat was made before the mark). `operatorChoice`: only a
 * stored mark or a real proof, which alone may be passed on to a child, stamped
 * as a mark, or stand in for the operator's card.
 */
type RowPoolProvenance = {
  forOwnRuns: boolean;
  operatorChoice: boolean;
  proofUnreadable: boolean;
  /** The parent chain couldn't be read, whatever the chat does for its own runs. */
  chainUnreadable: boolean;
};

/** The one place that decides an older chat's unmarked inherited pool (see `InheritedPoolOutcome`). */
export function inheritedPoolOutcome(proof: InheritedOperatorPoolProof, old: boolean): InheritedPoolOutcome {
  if (proof.kind === "proven") {
    return "keep_proven";
  }
  if (old) {
    return "keep_old";
  }
  return proof.kind === "unreadable" ? "stop" : "project_rule";
}

function rowPoolProvenance(row: SessionRowPoolFields, turn?: SessionRowPoolTurn): RowPoolProvenance {
  if (row.poolInheritedFromOperator) {
    return { forOwnRuns: true, operatorChoice: true, proofUnreadable: false, chainUnreadable: false };
  }
  const prover = inheritedOperatorPoolProver;
  const boundKey = payingRowKeys.get(row);
  const chatKey = turn?.sessionKey ?? boundKey;
  // A coding-harness session reads its stored mark only (`rowPoolMarkStored`),
  // known from its row (or from a key, for a row read without its meta).
  const harness = isHarnessRow(row) || (chatKey ? isAcpSessionKey(chatKey) : false);
  if (row.poolAssignedBy !== "inherited" || !row.poolId?.trim() || !prover || harness) {
    const ownPool = row.poolAssignedBy === "agent" || row.poolAssignedBy === undefined;
    if (turn?.sessionKey && ownPool && row.poolId?.trim() && !harness) {
      const setBy = row.poolAssignedBy === "agent" ? "agent" : "unrecorded";
      try {
        prover?.reportUnproven?.({ sessionKey: turn.sessionKey, row, proof: { kind: "own_pool", setBy }, kept: false });
      } catch {
        // A notice that can't be written never changes the payer.
      }
    }
    return { forOwnRuns: false, operatorChoice: false, proofUnreadable: false, chainUnreadable: false };
  }
  let proof: InheritedOperatorPoolProof;
  try {
    // A turn about to pay reads the parents fresh, so a pool the operator just
    // picked on a parent counts, and a stale proof never becomes a mark.
    proof = prover.prove(row, { fresh: Boolean(chatKey) });
  } catch {
    proof = { kind: "unreadable" };
  }
  let old = false;
  let dateUnreadable = false;
  if (proof.kind !== "proven") {
    try {
      old = prover.isOldChat?.(row, chatKey) === true;
    } catch {
      // A date that can't be read is no reason to move the chat: stop instead.
      dateUnreadable = true;
    }
  }
  const outcome: InheritedPoolOutcome = dateUnreadable ? "stop" : inheritedPoolOutcome(proof, old);
  try {
    if (outcome === "keep_proven" && turn?.sessionKey && prover.markProven) {
      prover.markProven({ sessionKey: turn.sessionKey, row });
    } else if (
      turn?.sessionKey &&
      prover.reportUnproven &&
      !dateUnreadable &&
      (proof.kind === "unproven" || proof.kind === "not_operator")
    ) {
      prover.reportUnproven({ sessionKey: turn.sessionKey, row, proof, kept: outcome === "keep_old" });
    }
  } catch {
    // A mark or notice that can't be written never changes the payer.
  }
  return {
    forOwnRuns: outcome === "keep_proven" || outcome === "keep_old",
    operatorChoice: outcome === "keep_proven",
    proofUnreadable: outcome === "stop",
    chainUnreadable: proof.kind === "unreadable",
  };
}

/**
 * Does this row carry the operator's choice for its inherited pool? The stored
 * mark, or, for an inherited row without one, what the registered prover finds
 * in the live rows. An unreadable chain reads as no proof here; the row helpers
 * below also carry it to the rule, which stops rather than move the chat.
 */
export function rowPoolInheritedFromOperator(row: SessionRowPoolFields | null | undefined): boolean {
  // Only a stored mark or a real proof: a pool an older chat keeps for its own
  // runs is never passed on to a child, stamped, or taken for the operator's card.
  return row ? rowPoolProvenance(row).operatorChoice : false;
}

/**
 * The stored mark only, with no proof from the parent chain: what every
 * coding-harness path reads. Before the mark existed a harness session already
 * set an inherited pool aside when its project didn't allow it, so a proof
 * would move a proven harness chat onto its parent's pool; those rows read
 * exactly as stored.
 */
export function rowPoolMarkStored(row: SessionRowPoolFields | null | undefined): boolean {
  return row?.poolInheritedFromOperator === true;
}

/** `sessionRowPoolInput` for coding-harness paths: the stored mark only (see `rowPoolMarkStored`). */
export function sessionRowPoolInputStored(row: SessionRowPoolFields | null | undefined): {
  sessionPoolId?: string;
  sessionPoolAssignedBy?: SessionPoolAssignedBy;
  sessionPoolInheritedFromOperator?: true;
} {
  const sessionPoolId = row?.poolId?.trim();
  if (!row || !sessionPoolId) {
    return {};
  }
  return {
    sessionPoolId,
    ...(row.poolAssignedBy ? { sessionPoolAssignedBy: row.poolAssignedBy } : {}),
    ...(rowPoolMarkStored(row) ? { sessionPoolInheritedFromOperator: true as const } : {}),
  };
}

/**
 * Does this chat pay from its inherited pool for its own runs (its turns, side
 * runs, speech, memory)? The stored mark, a real proof, or an older chat that
 * keeps its pool. Never for a child: see `rowPoolInheritedFromOperator`.
 */
export function rowPoolKeptForOwnRuns(row: SessionRowPoolFields | null | undefined): boolean {
  return row ? rowPoolProvenance(row).forOwnRuns : false;
}

/**
 * Can't this chat's inherited pool be confirmed right now (its parent chain
 * couldn't be read)? Even an older chat that keeps the pool for its own runs
 * mustn't start a child then: the child's pool would be a guess.
 */
export function rowPoolChainUnreadable(row: SessionRowPoolFields | null | undefined): boolean {
  return row ? rowPoolProvenance(row).chainUnreadable : false;
}

/**
 * A turn of `turn.sessionKey` is about to pay from this row: write a proven
 * inherited pool's mark, or raise an unproven one's notice, as the row helpers
 * do when given the turn. For a caller whose routing input was built earlier.
 */
export function notePayingTurnPool(row: SessionRowPoolFields | null | undefined, turn: SessionRowPoolTurn): void {
  if (row?.poolId?.trim()) {
    rowPoolProvenance(row, turn);
  }
}

/** Extract a session row's pool and provenance for `resolveActivePoolForContext` / `HarnessPoolScope`. */
export function sessionRowPoolInput(
  row: SessionRowPoolFields | null | undefined,
  turn?: SessionRowPoolTurn,
): {
  sessionPoolId?: string;
  sessionPoolAssignedBy?: SessionPoolAssignedBy;
  sessionPoolInheritedFromOperator?: true;
  sessionPoolProofUnreadable?: true;
} {
  const sessionPoolId = row?.poolId?.trim();
  if (!row || !sessionPoolId) {
    return {};
  }
  const provenance = rowPoolProvenance(row, turn);
  return {
    sessionPoolId,
    ...(row.poolAssignedBy ? { sessionPoolAssignedBy: row.poolAssignedBy } : {}),
    ...(provenance.forOwnRuns ? { sessionPoolInheritedFromOperator: true as const } : {}),
    ...(provenance.proofUnreadable ? { sessionPoolProofUnreadable: true as const } : {}),
  };
}

/** Extract a session row's pool and provenance for `RoutingContext` / reply / cron helpers. */
export function sessionRowRoutingPoolInput(
  row: SessionRowPoolFields | null | undefined,
  turn?: SessionRowPoolTurn,
): {
  poolId?: string;
  sessionPoolAssignedBy?: SessionPoolAssignedBy;
  sessionPoolInheritedFromOperator?: true;
  sessionPoolProofUnreadable?: true;
} {
  const { sessionPoolId, ...rest } = sessionRowPoolInput(row, turn);
  return sessionPoolId ? { poolId: sessionPoolId, ...rest } : {};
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
  /** The stored list cannot be read: no pool may be used without asking (`Project.allowedPoolsUnreadable`). */
  allowedPoolsUnreadable?: true;
  defaultPoolId?: string;
}): string[] {
  if (project?.allowedPoolsUnreadable) {
    return [];
  }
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
  /**
   * The live rows that would prove an inherited session pool came from the
   * operator couldn't be read (`sessionRowPoolInput`). If the project would
   * otherwise set that pool aside, the rule stops as for an unreadable project
   * instead of moving the chat to another payer.
   */
  sessionPoolProofUnreadable?: true;
  /** Parent pool passed before a child session row exists. */
  parentPoolId?: string;
  agentId?: string;
  /**
   * Project ID to read policy from. When omitted (`undefined`), no project
   * policy is read (e.g. sessionless Admin/startup harness reads).
   */
  projectId?: string;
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
      /** The chain proving an inherited pool couldn't be read (`sessionPoolProofUnreadable`). */
      inheritedProofUnreadable?: true;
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
  // or pre-creation parentPoolId is used only when inside the project's allowed pools.
  if (sessionPoolId) {
    const policy = getProjectPolicy();
    if (policy.status === "unavailable") {
      return { kind: "unreadable", source: "project", ...(policy.error ? { error: policy.error } : {}) };
    }
    if (policy.allowedPools.includes(sessionPoolId)) {
      return {
        kind: "selected",
        poolId: sessionPoolId,
        source: input.sessionPoolAssignedBy === "inherited" ? "session_inherited" : "session_explicit",
      };
    }
    if (input.sessionPoolProofUnreadable && input.sessionPoolAssignedBy === "inherited") {
      return {
        kind: "unreadable",
        source: "project",
        inheritedProofUnreadable: true,
        error: "the chat that started this one couldn't be read to confirm its inherited pool",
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
    if (policy.allowedPools.includes(parentPoolId)) {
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
