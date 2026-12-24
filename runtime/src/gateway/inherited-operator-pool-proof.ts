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
 *   operator choice to keep; an older chat keeps its pool and any other follows
 *   the project's rule, told either way.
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
  type ReportedPoolProof,
  type SessionPoolChoiceDeps,
  type SessionRowPoolFields,
} from "../agents/routing/session-pool-rule.js";
import { loadConfig } from "../config/config.js";
import { findSessionEntriesBySessionId, SessionStore, updateSessionStoreEntry } from "../config/sessions.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { INHERITED_POOL_MARK_SINCE_META_KEY } from "../player-one-db/schema.js";
import { readProjectName } from "../projects/ancestry.js";
import { DEFAULT_PROJECT_ID, readProjectPoolPolicyStrict, readSessionProjectIdStrict } from "../projects/pool-read.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { starterKeyOf } from "../sessions/session-lineage.js";
import { resolveGatewaySessionStoreTargets } from "./session-utils.js";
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
  const parentPoolId = normalizePoolRuleRef(parent.poolId);
  if (!parentPoolId) {
    // Up to 4.0.74 a child could inherit its parent's agent or project pool, which
    // the parent's own row doesn't carry: not proof, and not a change either.
    return { kind: "unproven", cause: "parent_pool_not_on_row", parentKey };
  }
  if (parentPoolId !== poolId) {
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
export type ChatDatingDeps = {
  /** When this install left the schema whose child chats predate the mark; none on a fresh or 4.0.75 install. */
  markSince: () => string | undefined;
  /** The chat's catalogue creation time (`session_index.createdAt`). */
  createdAtOf: (sessionKey: string) => string | undefined;
  /** The chat's key, from its session id, for a caller that holds only the row. */
  keyOfSessionId: (sessionId: string) => string | undefined;
};

/**
 * Was this chat made before the operator-cover mark existed? Only when both
 * dates are known and its catalogue creation time is before the install left
 * the pre-mark schema. A restored chat (`importedAt`) keeps an older creation
 * time, so it never counts. Anything missing reads as not dated: the safe side.
 */
export function isChatMadeBeforeMark(
  row: SessionRowPoolFields,
  sessionKey: string | undefined,
  deps: ChatDatingDeps,
): boolean {
  if (row.importedAt !== undefined || row.poolInheritedAt !== undefined) {
    return false;
  }
  const since = Date.parse(deps.markSince() ?? "");
  if (!Number.isFinite(since)) {
    return false;
  }
  const key = sessionKey?.trim() || (row.sessionId ? deps.keyOfSessionId(row.sessionId) : undefined);
  if (!key) {
    return false;
  }
  const createdAt = Date.parse(deps.createdAtOf(key) ?? "");
  return Number.isFinite(createdAt) && createdAt < since;
}

const DEFAULT_DATING_DEPS: ChatDatingDeps = {
  markSince: () => {
    const row = getPlayerOneDb()
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(INHERITED_POOL_MARK_SINCE_META_KEY) as { value?: string } | undefined;
    return row?.value?.trim() || undefined;
  },
  createdAtOf: (sessionKey) => {
    const row = getPlayerOneDb().prepare("SELECT createdAt FROM session_index WHERE sessionKey = ?").get(sessionKey) as
      | { createdAt?: string }
      | undefined;
    return row?.createdAt?.trim() || undefined;
  },
  keyOfSessionId: (sessionId) => {
    const matches = findSessionEntriesBySessionId(resolveGatewaySessionStoreTargets(loadConfig()), sessionId);
    return matches.length === 1 ? matches[0]?.sessionKey : undefined;
  },
};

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
  proof: ReportedPoolProof;
  /** True: the chat was made before the mark and keeps the pool. False: it follows the project's rule. */
  kept: boolean;
  chatName?: string;
};

export type UnprovenPoolReportDeps = {
  readSessionProjectId: (sessionKey: string) => string | undefined;
  readProjectPolicy: typeof readProjectPoolPolicyStrict;
  /** The id of the pool this chat pays from once the inherited one is set aside; `undefined` when it can't be read. */
  newPoolOf: (sessionKey: string, projectId: string) => string | undefined;
  /** Was this chat and pool already reported, ever (persisted)? */
  isClaimed: (key: string) => boolean;
  /** Record that it was reported. */
  claim: (key: string) => void;
  warn: (line: string) => void;
  /**
   * Say it in the chat itself, at most once per key; synchronous, so it lands
   * before the turn's reply. False when it couldn't be written.
   */
  notifyChat: (notice: {
    sessionKey: string;
    text: string;
    idempotencyKey: string;
    event: "kept" | "moved";
  }) => boolean;
  /** Raise the inbox entry in the chat's project; resolves once it is raised, rejects when it wasn't. */
  notify: (notice: { message: string; dedupeKey: string; sessionKey: string; projectId: string }) => Promise<void>;
  poolName: (poolId: string) => string;
  projectName: (projectId: string) => string;
};

/**
 * Is this inherited pool outside the chat's project's pools? As the shared rule
 * reads them: a project with no pool settings, or no policy row, allows Default
 * Pool alone. A policy that can't be read says nothing (coding-harness chats
 * never reach here).
 */
function poolOutsideProject(
  sessionKey: string,
  poolId: string,
  deps: UnprovenPoolReportDeps,
): { projectId: string } | undefined {
  const projectId = deps.readSessionProjectId(sessionKey) ?? DEFAULT_PROJECT_ID;
  const policy = deps.readProjectPolicy(projectId);
  if (policy.status === "unavailable") {
    return undefined;
  }
  const allowed = effectiveAllowedPoolsForProject(policy.status === "present" ? policy : undefined);
  return allowed.includes(poolId) ? undefined : { projectId };
}

/**
 * The pool the shared rule picks for this chat without its inherited one: its
 * agent's own pool where the project lets that count, else the project's, else
 * Default Pool. `undefined` when a binding can't be read, so no payer is named.
 */
export function poolWithoutInherited(
  sessionKey: string,
  projectId: string,
  deps: SessionPoolChoiceDeps = { readProjectPoolPolicyStrict, readAgentPoolStrict, isPoolFenceSeen },
): string | undefined {
  const agentId = resolveAgentIdFromSessionKey(sessionKey);
  const choice = resolveSessionPoolChoice({ ...(agentId ? { agentId } : {}), projectId }, deps);
  if (choice.kind === "unreadable") {
    return undefined;
  }
  return choice.kind === "selected" ? choice.poolId : DEFAULT_ACCOUNT_POOL_ID;
}

type ReportedCause =
  | Extract<ReportedPoolProof, { kind: "unproven" }>["cause"]
  | "not_operator"
  | "set_by_agent"
  | "set_by_unrecorded";

const CAUSE_TEXT: Record<ReportedCause, string> = {
  parent_gone: "the chat that started it no longer exists",
  parent_pool_changed: "the chat that started it now uses another pool",
  parent_pool_not_on_row: "the chat that started it doesn't record that pool on itself",
  parent_unattributed: "the chat that started it has no record of who chose its pool",
  no_parent: "there is no record of the chat that started it",
  too_deep: "the chain of chats that started it is too long to follow",
  not_operator: "its pool was chosen by an agent, or not passed on to the chats it starts",
  set_by_agent: "an agent set it",
  set_by_unrecorded: "there is no record of who set it",
};

function causeOf(proof: ReportedPoolProof): ReportedCause {
  if (proof.kind === "own_pool") {
    return `set_by_${proof.setBy}`;
  }
  return proof.kind === "not_operator" ? "not_operator" : proof.cause;
}

type NoticeParts = {
  chatName: string;
  oldPool: string;
  newPool: string;
  project: string;
  cause: string;
  /** False: the pool was set on the chat itself, so the notice doesn't say it was inherited. */
  inherited: boolean;
};

/**
 * The operator's inbox entry when an older chat keeps a pool nothing proves (made
 * before the mark). The chat's row holds that pool, and the chooser ignores a pick
 * of the pool it already shows, so picking it again goes through Inherit.
 */
export function keptPoolInboxText(p: NoticeParts): string {
  return (
    `The chat "${p.chatName}" keeps paying from pool ${p.oldPool}, which it inherited from the chat that started it before Arc recorded who chose an inherited pool. ` +
    `Arc can't confirm you chose ${p.oldPool} for it (${p.cause}), and ${p.oldPool} isn't among project ${p.project}'s pools. ` +
    `Nothing changed for this chat, but it doesn't pass ${p.oldPool} on to helpers it starts in project ${p.project} from now on. ` +
    `To move it, open the chat's account pool and choose one the project allows. ` +
    `To keep it and pass it on to helpers in project ${p.project}, choose Inherit there, then choose ${p.oldPool} and confirm.`
  );
}

/** The chat's own notice when it keeps that pool. */
export function keptPoolChatText(p: NoticeParts): string {
  return (
    `This chat keeps paying from pool ${p.oldPool}, which isn't among project ${p.project}'s pools: ` +
    `Arc can't confirm the operator chose it for this chat (${p.cause}). ` +
    `It doesn't pass ${p.oldPool} on to helpers it starts in project ${p.project}, unless the operator chooses ${p.oldPool} for it or the project allows ${p.oldPool}. ` +
    `The operator has been told and can change it.`
  );
}

/**
 * The operator's inbox entry when a chat moves to a pool its project allows. Its
 * row still holds the old pool, so the way back goes through Inherit too.
 */
export function movedPoolInboxText(p: NoticeParts): string {
  return (
    `The chat "${p.chatName}" moved from pool ${p.oldPool} to ${p.newPool}. ` +
    (p.inherited ? `It inherited ${p.oldPool} from the chat that started it, but ` : "") +
    `Arc can't confirm you chose that pool (${p.cause}), and ${p.oldPool} isn't allowed in project ${p.project}. ` +
    `It doesn't pass ${p.oldPool} on to helpers it starts in project ${p.project} from now on either. ` +
    `To put it back, for the chat and the helpers it starts in project ${p.project} after that, open the chat's account pool, choose Inherit, then choose ${p.oldPool} and confirm.`
  );
}

/** The chat's own notice when it moves, said before the turn's reply. */
export function movedPoolChatText(p: NoticeParts): string {
  return (
    `This chat now pays from pool ${p.newPool}, not ${p.oldPool}: ${p.oldPool} isn't allowed in project ${p.project}, ` +
    `and Arc can't confirm the operator chose it for this chat (${p.cause}). ` +
    `It doesn't pass ${p.oldPool} on to helpers it starts in project ${p.project} either, unless the operator chooses ${p.oldPool} for it or the project allows ${p.oldPool}. ` +
    `The operator has been told and can set it back.`
  );
}

/**
 * Tell the chat and the operator, once per chat and pool, about an inherited
 * pool nothing proves that sits outside the project's pools: kept (an older
 * chat) or set aside (any other). The chat's notice is written first, before
 * the turn goes on (idempotent by key); the inbox entry follows, and the claim
 * is recorded only after it was raised, so a failed send is tried again on a
 * later paying turn. `inFlight` keeps two turns of one process from raising it
 * twice.
 */
export async function reportUnprovenInheritedPool(
  report: UnprovenPoolReport,
  deps: UnprovenPoolReportDeps,
  inFlight: Set<string> = new Set(),
): Promise<void> {
  // Told once per chat, pool and outcome (a chat told it keeps a pool is told
  // again if it later moves), and once per place: the chat and the Inbox are
  // each tried every time until each is written, and recorded apart.
  const onceKey = `pool-${report.kept ? "kept" : "moved"}:${report.sessionKey}:${report.poolId}`;
  const chatKey = `${onceKey}:chat`;
  const inboxKey = `${onceKey}:inbox`;
  if (inFlight.has(onceKey)) {
    return;
  }
  const chatOwed = !deps.isClaimed(chatKey);
  const inboxOwed = !deps.isClaimed(inboxKey);
  if (!chatOwed && !inboxOwed) {
    return;
  }
  const outside = poolOutsideProject(report.sessionKey, report.poolId, deps);
  if (!outside) {
    return;
  }
  // The agent's own pool can be the inherited one: the chat pays from it either way, so there is nothing to tell.
  const newPoolId = deps.newPoolOf(report.sessionKey, outside.projectId);
  if (newPoolId === report.poolId || (!newPoolId && !report.kept)) {
    return;
  }
  inFlight.add(onceKey);
  try {
    const parts: NoticeParts = {
      chatName: report.chatName?.trim() || report.sessionKey,
      oldPool: deps.poolName(report.poolId),
      newPool: deps.poolName(report.kept || !newPoolId ? report.poolId : newPoolId),
      project: deps.projectName(outside.projectId),
      cause: CAUSE_TEXT[causeOf(report.proof)],
      inherited: report.proof.kind !== "own_pool",
    };
    if (chatOwed) {
      const saidInChat = deps.notifyChat({
        sessionKey: report.sessionKey,
        text: report.kept ? keptPoolChatText(parts) : movedPoolChatText(parts),
        idempotencyKey: chatKey,
        event: report.kept ? "kept" : "moved",
      });
      if (saidInChat) {
        deps.claim(chatKey);
      }
    }
    if (inboxOwed) {
      await deps.notify({
        sessionKey: report.sessionKey,
        dedupeKey: inboxKey,
        message: report.kept ? keptPoolInboxText(parts) : movedPoolInboxText(parts),
        projectId: outside.projectId,
      });
      deps.claim(inboxKey);
      const parentKey = report.proof.kind === "unproven" ? report.proof.parentKey : undefined;
      deps.warn(
        `evt=inherited-pool-${report.kept ? "kept" : "set-aside"} session=${report.sessionKey} pool=${report.poolId} project=${outside.projectId} cause=${causeOf(report.proof)}${parentKey ? ` parent=${parentKey}` : ""}`,
      );
    }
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

/**
 * The chat's own notice: an existing `system-notice` with the source and event
 * the chat page draws it by (`ui/src/lib/system-entry-visibility.ts`); without a
 * listed source the page drops it.
 */
export function writePoolChatNotice(
  notice: { sessionKey: string; text: string; idempotencyKey: string; event: "kept" | "moved" },
  append: typeof appendSystemEntry = appendSystemEntry,
): boolean {
  const written = append({
    sessionKey: notice.sessionKey,
    type: "system-notice",
    severity: "warn",
    text: notice.text,
    idempotencyKey: notice.idempotencyKey,
    data: { source: "account-pools", event: notice.event },
  });
  if (!written.ok) {
    log.warn(`evt=inherited-pool-chat-notice-failed session=${notice.sessionKey} error=${written.error ?? "unknown"}`);
  }
  return written.ok;
}

async function raiseInboxEntry(notice: {
  message: string;
  dedupeKey: string;
  sessionKey: string;
  projectId: string;
}): Promise<void> {
  const { askOperator, markOperatorNoticesRead } = await import("../channels/operator/registry.js");
  const asked = await askOperator({
    question: notice.message,
    context: JSON.stringify({ sessionKey: notice.sessionKey }),
    // In the chat's project, so the entry shows in that project's Inbox, not only under all projects.
    source: { kind: "system", id: "account-pools", label: "Account pools", projectId: notice.projectId },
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
  newPoolOf: (sessionKey, projectId) => poolWithoutInherited(sessionKey, projectId),
  warn: (line) => log.warn(line),
  notifyChat: (notice) => writePoolChatNotice(notice),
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
  datingDeps: ChatDatingDeps = DEFAULT_DATING_DEPS,
): InheritedOperatorPoolProver {
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { proof: InheritedOperatorPoolProof; at: number }>();
  const dated = new Map<string, { old: boolean; at: number }>();
  const marksInFlight = new Set<string>();
  const reportsInFlight = new Set<string>();
  return {
    prove: (row, options) => {
      const poolId = normalizePoolRuleRef(row.poolId);
      const starter = starterKeyOf(row);
      const cacheKey = row.sessionId && poolId ? `${row.sessionId}\u0000${poolId}\u0000${starter ?? ""}` : undefined;
      const at = now();
      const cached = cacheKey ? cache.get(cacheKey) : undefined;
      if (cached && !options?.fresh && at - cached.at < INHERITED_POOL_PROOF_TTL_MS) {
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
    isOldChat: (row, sessionKey) => {
      const datedKey = `${sessionKey ?? ""}\u0000${row.sessionId ?? ""}\u0000${row.importedAt ?? ""}`;
      const at = now();
      const cached = dated.get(datedKey);
      if (cached && at - cached.at < INHERITED_POOL_PROOF_TTL_MS) {
        return cached.old;
      }
      // A read that fails here throws to the caller, which counts the chat as not dated.
      const old = isChatMadeBeforeMark(row, sessionKey, datingDeps);
      if (dated.size >= PROOF_CACHE_MAX) {
        dated.clear();
      }
      dated.set(datedKey, { old, at });
      return old;
    },
    markProven: (params) => {
      markProvenInBackground(params, markDeps, marksInFlight);
    },
    reportUnproven: ({ sessionKey, row, proof, kept }) => {
      const poolId = normalizePoolRuleRef(row.poolId);
      if (!poolId) {
        return;
      }
      const chatName = chatNameOf(row);
      void reportUnprovenInheritedPool(
        { sessionKey, poolId, proof, kept, ...(chatName ? { chatName } : {}) },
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
