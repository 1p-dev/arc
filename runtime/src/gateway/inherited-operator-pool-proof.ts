/**
 * Older child chats and the pool the operator picked for their parent.
 *
 * Since the operator-cover mark (`poolInheritedFromOperator`) exists, a child
 * chat keeps an inherited pool its project doesn't allow only when its row
 * carries that mark. Rows written before the mark existed say only
 * `poolAssignedBy: "inherited"`, so after the update such a chat would quietly
 * pay from another pool. Nothing here walks the store: the proof runs on the
 * turn path, for the one row being read, from live rows only, through the row
 * helpers in `agents/routing/session-pool-rule.ts`.
 *
 * - The parent chain proves the operator's choice: the parent (or an ancestor,
 *   for a grandchild) has the same pool, it covers children, and the operator
 *   picked it there or that row carries the mark. Read as marked.
 * - A parent whose pool an agent picked, or that doesn't cover children, proves
 *   nothing to prove: the project's rule applies, as designed, with no notice.
 * - Nothing proves it (the parent is gone or now uses another pool): the mark
 *   is not guessed. When a turn is about to pay and the project sets the pool
 *   aside, the operator is told once (a warn line and an inbox notice, kept in
 *   `player_one_meta` so a dismissed notice doesn't come back).
 * - A row in the chain can't be read: no proof, no notice, nothing cached; the
 *   row helpers carry `sessionPoolProofUnreadable` and the rule stops that turn
 *   as for an unreadable project, rather than moving it to another payer.
 *
 * Nothing is written to a session row, so the helpers stay safe to call under
 * the session store's lock (`sessions-patch.ts`).
 */

import { readAccountPool } from "../agents/routing/pools-store.js";
import {
  effectiveAllowedPoolsForProject,
  normalizePoolRuleRef,
  setInheritedOperatorPoolProver,
  type InheritedOperatorPoolProof,
  type InheritedOperatorPoolProver,
  type SessionRowPoolFields,
} from "../agents/routing/session-pool-rule.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { readProjectName } from "../projects/ancestry.js";
import { DEFAULT_PROJECT_ID, readProjectPoolPolicyStrict, readSessionProjectIdStrict } from "../projects/pool-read.js";
import { isAcpSessionKey } from "../sessions/session-key-utils.js";
import { starterKeyOf } from "../sessions/session-lineage.js";
import { loadSessionEntry } from "./session-utils.lookup.js";

const log = createSubsystemLogger("gateway/inherited-operator-pool");

/** A child's chain is followed at most this far up (child, parent, grandparent...). */
export const INHERITED_POOL_PROOF_MAX_DEPTH = 8;
/** How long a proof is reused for the same row, pool and starter. */
export const INHERITED_POOL_PROOF_TTL_MS = 30_000;
const PROOF_CACHE_MAX = 2_000;

type ProofRow = Pick<
  SessionEntry,
  "poolId" | "poolAssignedBy" | "poolInheritedFromOperator" | "poolCoversChildren" | "spawnedBy" | "parentSessionKey"
>;

export type InheritedOperatorPoolProofDeps = {
  /** The live row of a session by key; `undefined` when it doesn't exist. Throws when it can't be read. */
  readRow: (sessionKey: string) => ProofRow | undefined;
  now?: () => number;
};

class ChainUnreadable extends Error {}

function proveFrom(
  row: ProofRow,
  poolId: string,
  deps: InheritedOperatorPoolProofDeps,
  depth: number,
): InheritedOperatorPoolProof {
  const parentKey = starterKeyOf(row);
  if (!parentKey) {
    return { kind: "unproven", cause: "no_parent" };
  }
  if (depth >= INHERITED_POOL_PROOF_MAX_DEPTH) {
    return { kind: "unproven", cause: "too_deep", parentKey };
  }
  let parent: ProofRow | undefined;
  try {
    parent = deps.readRow(parentKey);
  } catch {
    throw new ChainUnreadable(parentKey);
  }
  if (!parent) {
    return { kind: "unproven", cause: "parent_gone", parentKey };
  }
  if (normalizePoolRuleRef(parent.poolId) !== poolId) {
    return { kind: "unproven", cause: "parent_pool_changed", parentKey };
  }
  if (parent.poolCoversChildren === false) {
    return { kind: "not_operator" };
  }
  if (parent.poolAssignedBy === "operator" || parent.poolInheritedFromOperator === true) {
    return { kind: "proven" };
  }
  if (parent.poolAssignedBy === "inherited") {
    return proveFrom(parent, poolId, deps, depth + 1);
  }
  return { kind: "not_operator" };
}

/** Prove one row's inherited pool from its live parent chain. Pure apart from `deps.readRow`. */
export function proveInheritedOperatorPool(
  row: SessionRowPoolFields,
  deps: InheritedOperatorPoolProofDeps,
): InheritedOperatorPoolProof {
  const poolId = normalizePoolRuleRef(row.poolId);
  if (!poolId || row.poolAssignedBy !== "inherited") {
    return { kind: "not_operator" };
  }
  if (row.poolInheritedFromOperator) {
    return { kind: "proven" };
  }
  try {
    return proveFrom(row, poolId, deps, 0);
  } catch (error) {
    if (error instanceof ChainUnreadable) {
      return { kind: "unreadable" };
    }
    throw error;
  }
}

export type UnprovenPoolReport = {
  sessionKey: string;
  poolId: string;
  proof: Extract<InheritedOperatorPoolProof, { kind: "unproven" }>;
};

export type UnprovenPoolReportDeps = {
  readSessionProjectId: (sessionKey: string) => string | undefined;
  readProjectPolicy: typeof readProjectPoolPolicyStrict;
  /** True the first time this chat and pool are claimed, ever (persisted). */
  claimOnce: (key: string) => boolean;
  warn: (line: string) => void;
  notify: (notice: { message: string; dedupeKey: string; sessionKey: string }) => void;
  poolName: (poolId: string) => string;
  projectName: (projectId: string) => string;
};

/**
 * Would the shared rule set this inherited pool aside for this chat? A project
 * with pool settings sets aside a pool outside its list; one without settings
 * keeps it for an ordinary chat and sets it aside for a coding harness.
 */
function poolSetAside(
  sessionKey: string,
  poolId: string,
  deps: UnprovenPoolReportDeps,
): { projectId: string } | undefined {
  const projectId = deps.readSessionProjectId(sessionKey) ?? DEFAULT_PROJECT_ID;
  const policy = deps.readProjectPolicy(projectId);
  if (policy.status === "unavailable") {
    return undefined;
  }
  const settings = policy.status === "present" ? policy : undefined;
  const hasSettings = Boolean(settings?.defaultPoolId?.trim() || settings?.allowedPools?.length);
  if (!hasSettings && !isAcpSessionKey(sessionKey)) {
    return undefined;
  }
  const allowed = effectiveAllowedPoolsForProject(settings);
  return allowed.includes(poolId) ? undefined : { projectId };
}

const CAUSE_TEXT: Record<UnprovenPoolReport["proof"]["cause"], string> = {
  parent_gone: "the chat that started it no longer exists",
  parent_pool_changed: "the chat that started it now uses another pool",
  no_parent: "there is no record of the chat that started it",
  too_deep: "the chain of chats that started it is too long to follow",
};

/** Tell the operator, once per chat and pool, that an unproven inherited pool is set aside. */
export function reportUnprovenInheritedPool(report: UnprovenPoolReport, deps: UnprovenPoolReportDeps): void {
  const aside = poolSetAside(report.sessionKey, report.poolId, deps);
  if (!aside) {
    return;
  }
  const onceKey = `pool-set-aside:${report.sessionKey}:${report.poolId}`;
  if (!deps.claimOnce(onceKey)) {
    return;
  }
  deps.warn(
    `evt=inherited-pool-set-aside session=${report.sessionKey} pool=${report.poolId} project=${aside.projectId} cause=${report.proof.cause}${report.proof.parentKey ? ` parent=${report.proof.parentKey}` : ""}`,
  );
  const pool = deps.poolName(report.poolId);
  const project = deps.projectName(aside.projectId);
  deps.notify({
    sessionKey: report.sessionKey,
    dedupeKey: onceKey,
    message:
      `The chat ${report.sessionKey} inherited pool ${pool} from the chat that started it, but Arc can't confirm you chose that pool: ${CAUSE_TEXT[report.proof.cause]}. ` +
      `${pool} isn't allowed in project ${project}, so this chat now pays from the project's pools. ` +
      `If ${pool} was your choice, set it on the chat again; otherwise nothing needs doing.`,
  });
}

function claimOnceInMeta(key: string): boolean {
  const result = getPlayerOneDb()
    .prepare("INSERT OR IGNORE INTO player_one_meta (key, value) VALUES (?, ?)")
    .run(key, new Date().toISOString());
  return Number(result.changes) > 0;
}

function notifyInBackground(notice: { message: string; dedupeKey: string; sessionKey: string }): void {
  void (async () => {
    try {
      const { notifyOperator } = await import("../channels/operator/registry.js");
      await notifyOperator({
        message: notice.message,
        source: { kind: "system", id: "account-pools", label: "Account pools" },
        urgency: "normal",
        dedupeKey: notice.dedupeKey,
        context: notice.sessionKey,
      });
    } catch (error) {
      log.warn(
        `evt=inherited-pool-notice-failed session=${notice.sessionKey} error=${error instanceof Error ? error.message : String(error)}`,
      );
    }
  })();
}

const DEFAULT_REPORT_DEPS: UnprovenPoolReportDeps = {
  readSessionProjectId: (sessionKey) => readSessionProjectIdStrict(sessionKey),
  readProjectPolicy: readProjectPoolPolicyStrict,
  claimOnce: claimOnceInMeta,
  warn: (line) => log.warn(line),
  notify: notifyInBackground,
  poolName: (poolId) => {
    try {
      return readAccountPool(poolId)?.name?.trim() || poolId;
    } catch {
      return poolId;
    }
  },
  projectName: (projectId) => {
    try {
      return readProjectName(getPlayerOneDb(), projectId) ?? projectId;
    } catch {
      return projectId;
    }
  },
};

/**
 * The prover the gateway registers: proofs are reused for a short while per
 * row, pool and starter (never an unreadable one), and a report never throws.
 */
export function createInheritedOperatorPoolProver(
  deps: InheritedOperatorPoolProofDeps,
  reportDeps: UnprovenPoolReportDeps = DEFAULT_REPORT_DEPS,
): InheritedOperatorPoolProver {
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { proof: InheritedOperatorPoolProof; at: number }>();
  return {
    prove: (row) => {
      const poolId = normalizePoolRuleRef(row.poolId);
      const starter = starterKeyOf(row);
      const cacheKey = row.sessionId && poolId ? `${row.sessionId}\u0000${poolId}\u0000${starter ?? ""}` : undefined;
      const at = now();
      const cached = cacheKey ? cache.get(cacheKey) : undefined;
      if (cached && at - cached.at < INHERITED_POOL_PROOF_TTL_MS) {
        return cached.proof;
      }
      const proof = proveInheritedOperatorPool(row, deps);
      if (cacheKey && proof.kind !== "unreadable") {
        if (cache.size >= PROOF_CACHE_MAX) {
          cache.clear();
        }
        cache.set(cacheKey, { proof, at });
      }
      return proof;
    },
    reportUnproven: ({ sessionKey, row, proof }) => {
      const poolId = normalizePoolRuleRef(row.poolId);
      if (!poolId) {
        return;
      }
      try {
        reportUnprovenInheritedPool({ sessionKey, poolId, proof }, reportDeps);
      } catch (error) {
        log.warn(
          `evt=inherited-pool-report-failed session=${sessionKey} error=${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}

/** Register the prover for this gateway process (called once at start). */
export function registerInheritedOperatorPoolProver(): void {
  setInheritedOperatorPoolProver(
    createInheritedOperatorPoolProver({
      readRow: (sessionKey) => loadSessionEntry(sessionKey).entry,
    }),
  );
}
