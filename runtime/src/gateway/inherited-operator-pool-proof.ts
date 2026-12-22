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
 *   picked it there or that row carries the mark. Read as marked, and on a turn
 *   about to pay the mark is written to the row in the background (outside any
 *   lock, only if the row is still the same unmarked inherited row), so the
 *   choice survives the parent being deleted or moved later.
 * - A parent whose pool an agent picked, or that doesn't cover children: no
 *   operator choice to keep, so the project's rule applies, with no notice.
 * - Nothing proves it (the parent is gone, now uses another pool, or records
 *   no one as having picked it): the mark is not guessed. When a turn is about
 *   to pay and the project sets the pool aside, the operator is told once (a
 *   warn line and an inbox entry with an "Open chat" button; the claim, kept in
 *   `player_one_meta`, is written only once the entry was raised).
 * - A row in the chain can't be read (store unavailable, or the row corrupt):
 *   no proof, no notice, nothing cached; the row helpers carry
 *   `sessionPoolProofUnreadable` and the rule stops that turn as for an
 *   unreadable project, rather than moving it to another payer.
 */

import { isPoolFenceSeen } from "../agents/routing/pool-fence-seen.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, readAgentPoolStrict } from "../agents/routing/pools-store.js";
import {
  effectiveAllowedPoolsForProject,
  normalizePoolRuleRef,
  resolveSessionPoolChoice,
  setInheritedOperatorPoolProver,
  type InheritedOperatorPoolProof,
  type InheritedOperatorPoolProver,
  type SessionRowPoolFields,
} from "../agents/routing/session-pool-rule.js";
import { SessionStore, updateSessionStoreEntry } from "../config/sessions.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { readProjectName } from "../projects/ancestry.js";
import { DEFAULT_PROJECT_ID, readProjectPoolPolicyStrict, readSessionProjectIdStrict } from "../projects/pool-read.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { starterKeyOf } from "../sessions/session-lineage.js";
import { loadSessionEntry } from "./session-utils.lookup.js";
import { appendSystemEntry } from "./system-entry.js";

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
  /**
   * The live row of a session by key; `undefined` only when it really has no
   * row. Throws when it can't be read (store unavailable, row corrupt).
   */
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
  if (parent.poolAssignedBy === "agent") {
    return { kind: "not_operator" };
  }
  // A pool with no record of who picked it (written before `poolAssignedBy`, or
  // after the operator cleared it): not an agent's pick, and not proof either.
  return { kind: "unproven", cause: "parent_unattributed", parentKey };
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

/**
 * The live row of a session, telling "no row" from "couldn't read it". The
 * lenient lookup keeps the main-chat alias and older key spellings; a miss
 * there is confirmed by a strict point read of the canonical key, so a locked
 * store or a corrupt row throws instead of reading as a parent that is gone.
 */
export type ReadRowStrictDeps = {
  lenient: (sessionKey: string) => { entry?: SessionEntry; storePath: string; canonicalKey: string };
  strict: (storePath: string, sessionKey: string) => ReturnType<typeof SessionStore.getStrict>;
};

const DEFAULT_READ_ROW_DEPS: ReadRowStrictDeps = {
  lenient: loadSessionEntry,
  strict: (storePath, sessionKey) => SessionStore.getStrict(storePath, sessionKey),
};

export function readRowStrict(
  sessionKey: string,
  deps: ReadRowStrictDeps = DEFAULT_READ_ROW_DEPS,
): ProofRow | undefined {
  const loaded = deps.lenient(sessionKey);
  if (loaded.entry) {
    return loaded.entry;
  }
  const strict = deps.strict(loaded.storePath, loaded.canonicalKey);
  if (strict.state === "found") {
    return strict.entry;
  }
  if (strict.state === "missing") {
    return undefined;
  }
  throw new Error(`session row ${strict.state}`);
}

export type MarkProvenDeps = {
  /** Write the mark if `still(row)` holds for the live row; true when written. */
  write: (sessionKey: string, still: (live: SessionEntry) => boolean) => Promise<boolean>;
};

/**
 * Write the operator-cover mark on a row just proven, in the background. Only
 * a row that is still the same session, on the same pool, still inherited and
 * still unmarked gets it; anything newer is left alone. A failure changes
 * nothing for the turn, and the next paying turn tries again.
 */
export function markProvenInBackground(
  params: { sessionKey: string; row: SessionRowPoolFields },
  deps: MarkProvenDeps,
  inFlight: Set<string>,
): void {
  const poolId = normalizePoolRuleRef(params.row.poolId);
  if (!poolId) {
    return;
  }
  const flightKey = `${params.sessionKey}\u0000${poolId}`;
  if (inFlight.has(flightKey)) {
    return;
  }
  inFlight.add(flightKey);
  const sessionId = params.row.sessionId;
  const still = (live: SessionEntry) =>
    (sessionId === undefined || live.sessionId === sessionId) &&
    normalizePoolRuleRef(live.poolId) === poolId &&
    live.poolAssignedBy === "inherited" &&
    live.poolInheritedFromOperator !== true;
  setImmediate(() => {
    void deps
      .write(params.sessionKey, still)
      .then((written) => {
        if (written) {
          log.info(`evt=inherited-pool-mark-written session=${params.sessionKey} pool=${poolId}`);
        }
      })
      .catch((error: unknown) => {
        log.warn(
          `evt=inherited-pool-mark-failed session=${params.sessionKey} pool=${poolId} error=${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        inFlight.delete(flightKey);
      });
  });
}

async function writeMarkToStore(sessionKey: string, still: (live: SessionEntry) => boolean): Promise<boolean> {
  const loaded = loadSessionEntry(sessionKey);
  let written = false;
  await updateSessionStoreEntry({
    storePath: loaded.storePath,
    sessionKey: loaded.canonicalKey,
    update: async (live) => {
      if (!still(live)) {
        return null;
      }
      written = true;
      return { poolInheritedFromOperator: true };
    },
  });
  return written;
}

export type UnprovenPoolReport = {
  sessionKey: string;
  poolId: string;
  proof: Extract<InheritedOperatorPoolProof, { kind: "unproven" }>;
  chatName?: string;
};

export type UnprovenPoolReportDeps = {
  readSessionProjectId: (sessionKey: string) => string | undefined;
  readProjectPolicy: typeof readProjectPoolPolicyStrict;
  /** The pool this chat pays from once the inherited one is set aside (the rule's later tiers). */
  newPoolOf: (sessionKey: string, projectId: string) => string;
  /** Was this chat and pool already reported, ever (persisted)? */
  isClaimed: (key: string) => boolean;
  /** Record that it was reported. */
  claim: (key: string) => void;
  warn: (line: string) => void;
  /** Say it in the chat itself, at most once per key; synchronous, so it lands before the turn's reply. */
  notifyChat: (notice: { sessionKey: string; text: string; idempotencyKey: string }) => void;
  /** Raise the inbox entry; resolves once it is raised, rejects when it wasn't. */
  notify: (notice: { message: string; dedupeKey: string; sessionKey: string }) => Promise<void>;
  poolName: (poolId: string) => string;
  projectName: (projectId: string) => string;
};

/**
 * Does the shared rule set this inherited pool aside for this chat? Only a
 * project with pool settings whose list doesn't hold the pool; a project with
 * none keeps it for an ordinary chat (coding-harness chats never reach here).
 */
function poolSetAside(
  sessionKey: string,
  poolId: string,
  deps: UnprovenPoolReportDeps,
): { projectId: string } | undefined {
  const projectId = deps.readSessionProjectId(sessionKey) ?? DEFAULT_PROJECT_ID;
  const policy = deps.readProjectPolicy(projectId);
  if (policy.status !== "present") {
    return undefined;
  }
  const hasSettings = Boolean(policy.defaultPoolId?.trim() || policy.allowedPools?.length);
  if (!hasSettings) {
    return undefined;
  }
  return effectiveAllowedPoolsForProject(policy).includes(poolId) ? undefined : { projectId };
}

const CAUSE_TEXT: Record<UnprovenPoolReport["proof"]["cause"], string> = {
  parent_gone: "the chat that started it no longer exists",
  parent_pool_changed: "the chat that started it now uses another pool",
  parent_unattributed: "the chat that started it has no record of who chose its pool",
  no_parent: "there is no record of the chat that started it",
  too_deep: "the chain of chats that started it is too long to follow",
};

type NoticeParts = {
  chatName: string;
  oldPool: string;
  newPool: string;
  project: string;
  cause: UnprovenPoolReport["proof"]["cause"];
};

/** The operator's inbox entry. What happens to an unproven pool is decided here and in Rule 2. */
export function unprovenPoolInboxText(p: NoticeParts): string {
  return (
    `The chat "${p.chatName}" moved from pool ${p.oldPool} to ${p.newPool}. ` +
    `It inherited ${p.oldPool} from the chat that started it, but Arc can't confirm you chose that pool (${CAUSE_TEXT[p.cause]}), and ${p.oldPool} isn't allowed in project ${p.project}. ` +
    `To put it back, open the chat and set its pool to ${p.oldPool}.`
  );
}

/** The notice in the chat itself, said once, before the turn's reply. */
export function unprovenPoolChatText(p: NoticeParts): string {
  return (
    `This chat now pays from pool ${p.newPool}, not ${p.oldPool}: ${p.oldPool} isn't allowed in project ${p.project}, ` +
    `and Arc can't confirm the operator chose it for this chat (${CAUSE_TEXT[p.cause]}). The operator has been told and can set it back.`
  );
}

/**
 * Tell the chat and the operator, once per chat and pool, that an unproven
 * inherited pool is set aside. The chat's notice is written first, before the
 * turn goes on (idempotent by key); the inbox entry follows, and the claim is
 * recorded only after it was raised, so a failed send is tried again on a later
 * paying turn. `inFlight` keeps two turns of one process from raising it twice.
 */
export async function reportUnprovenInheritedPool(
  report: UnprovenPoolReport,
  deps: UnprovenPoolReportDeps,
  inFlight: Set<string> = new Set(),
): Promise<void> {
  const onceKey = `pool-set-aside:${report.sessionKey}:${report.poolId}`;
  if (inFlight.has(onceKey) || deps.isClaimed(onceKey)) {
    return;
  }
  const aside = poolSetAside(report.sessionKey, report.poolId, deps);
  if (!aside) {
    return;
  }
  inFlight.add(onceKey);
  try {
    const parts: NoticeParts = {
      chatName: report.chatName?.trim() || report.sessionKey,
      oldPool: deps.poolName(report.poolId),
      newPool: deps.newPoolOf(report.sessionKey, aside.projectId),
      project: deps.projectName(aside.projectId),
      cause: report.proof.cause,
    };
    deps.notifyChat({ sessionKey: report.sessionKey, text: unprovenPoolChatText(parts), idempotencyKey: onceKey });
    await deps.notify({ sessionKey: report.sessionKey, dedupeKey: onceKey, message: unprovenPoolInboxText(parts) });
    deps.claim(onceKey);
    deps.warn(
      `evt=inherited-pool-set-aside session=${report.sessionKey} pool=${report.poolId} project=${aside.projectId} cause=${report.proof.cause}${report.proof.parentKey ? ` parent=${report.proof.parentKey}` : ""}`,
    );
  } finally {
    inFlight.delete(onceKey);
  }
}

function chatNameOf(row: SessionRowPoolFields & { title?: string | null; displayName?: string; label?: string }) {
  return row.title?.trim() || row.displayName?.trim() || row.label?.trim() || undefined;
}

/** The chat's page: its session key with the colons as path separators (as `sharing/bell.ts`). */
function chatAppPath(sessionKey: string): string {
  return `/chat/${sessionKey.split(":").map(encodeURIComponent).join("/")}`;
}

async function raiseInboxEntry(notice: { message: string; dedupeKey: string; sessionKey: string }): Promise<void> {
  const { askOperator, markOperatorNoticesRead } = await import("../channels/operator/registry.js");
  const asked = await askOperator({
    question: notice.message,
    context: JSON.stringify({ sessionKey: notice.sessionKey }),
    source: { kind: "system", id: "account-pools", label: "Account pools" },
    urgency: "normal",
    expectReply: false,
    action: { kind: "open_path", path: chatAppPath(notice.sessionKey), label: "Open chat" },
    dedupeKey: notice.dedupeKey,
  });
  if (!asked.deduplicated) {
    markOperatorNoticesRead([asked.requestId], { unread: true });
  }
}

const DEFAULT_REPORT_DEPS: UnprovenPoolReportDeps = {
  readSessionProjectId: (sessionKey) => readSessionProjectIdStrict(sessionKey),
  readProjectPolicy: readProjectPoolPolicyStrict,
  isClaimed: (key) =>
    getPlayerOneDb().prepare("SELECT 1 AS hit FROM player_one_meta WHERE key = ?").get(key) !== undefined,
  claim: (key) => {
    getPlayerOneDb()
      .prepare("INSERT OR IGNORE INTO player_one_meta (key, value) VALUES (?, ?)")
      .run(key, new Date().toISOString());
  },
  newPoolOf: (sessionKey, projectId) => {
    const agentId = resolveAgentIdFromSessionKey(sessionKey);
    const choice = resolveSessionPoolChoice(
      { ...(agentId ? { agentId } : {}), projectId },
      { readProjectPoolPolicyStrict, readAgentPoolStrict, isPoolFenceSeen },
    );
    const poolId = choice.kind === "selected" ? choice.poolId : DEFAULT_ACCOUNT_POOL_ID;
    return DEFAULT_REPORT_DEPS.poolName(poolId);
  },
  warn: (line) => log.warn(line),
  notifyChat: ({ sessionKey, text, idempotencyKey }) => {
    const written = appendSystemEntry({ sessionKey, type: "system-notice", severity: "warn", text, idempotencyKey });
    if (!written.ok) {
      log.warn(`evt=inherited-pool-chat-notice-failed session=${sessionKey} error=${written.error ?? "unknown"}`);
    }
  },
  notify: raiseInboxEntry,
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

const DEFAULT_MARK_DEPS: MarkProvenDeps = { write: writeMarkToStore };

/**
 * The prover the gateway registers: proofs are reused for a short while per
 * row, pool and starter (never an unreadable one); marks and notices go out in
 * the background and never throw into the turn.
 */
export function createInheritedOperatorPoolProver(
  deps: InheritedOperatorPoolProofDeps,
  reportDeps: UnprovenPoolReportDeps = DEFAULT_REPORT_DEPS,
  markDeps: MarkProvenDeps = DEFAULT_MARK_DEPS,
): InheritedOperatorPoolProver {
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { proof: InheritedOperatorPoolProof; at: number }>();
  const marksInFlight = new Set<string>();
  const reportsInFlight = new Set<string>();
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
    markProven: (params) => {
      markProvenInBackground(params, markDeps, marksInFlight);
    },
    reportUnproven: ({ sessionKey, row, proof }) => {
      const poolId = normalizePoolRuleRef(row.poolId);
      if (!poolId) {
        return;
      }
      const chatName = chatNameOf(row);
      void reportUnprovenInheritedPool(
        { sessionKey, poolId, proof, ...(chatName ? { chatName } : {}) },
        reportDeps,
        reportsInFlight,
      ).catch((error: unknown) => {
        log.warn(
          `evt=inherited-pool-report-failed session=${sessionKey} error=${error instanceof Error ? error.message : String(error)}`,
        );
      });
    },
  };
}

/** Register the prover for this gateway process (called once at start). */
export function registerInheritedOperatorPoolProver(): void {
  setInheritedOperatorPoolProver(
    createInheritedOperatorPoolProver({ readRow: (sessionKey) => readRowStrict(sessionKey) }),
  );
}
