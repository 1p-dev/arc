import { hasActiveCliRunForSession } from "../agents/cli-active-runs.js";
import { isSessionRunQueued } from "../agents/pi-embedded-runner/queued-runs.js";
import { hasPendingSessionTurn, isEmbeddedPiRunActive } from "../agents/pi-embedded-runner/runs.js";
import { isSessionTurnComing } from "../agents/pi-embedded-runner/session-turn-coming.js";
import type { SessionInputQueueSummary } from "../agents/session-input/queue-view.js";
import {
  readSessionTeamBranch,
  readSessionTeamBranchPages,
  readSessionTeamLeads,
  type SessionTeamRow,
} from "../chat-catalog/session-team.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { peekAcceptPending } from "../gateway/accept-pending.js";
import { isSessionCompacting } from "../gateway/session-activity.js";
import { getTurnHoldForSession, isSessionWaitingInTurnBudget, type TurnPauseReason } from "../process/turn-budget.js";
import { isAcpSessionKey, isSubagentSessionKey } from "./session-key-utils.js";
import { readLeadEntryFromStore } from "./session-lineage-stamp.js";
import { MAX_SUBTREE_DEPTH, resolveLineageChain, type LineageEntryReader } from "./session-lineage.js";
import { arcRoleOf, type ArcRole } from "./session-role.js";

/**
 * A session's subtree: the sessions below it, the sessions above it, and
 * whether one session sits above another. The one reader arc's tree tool, its
 * authority checks, its branch stop and its journal scope all go through.
 *
 * Two sources, each for what it is good at, and no walk of its own:
 *
 *  - LISTING reads the chat catalogue, through the same range read the UI's
 *    team tree uses (`readSessionTeamBranch` in chat-catalog/session-team.ts).
 *    The catalogue is a projection: a stale row there is a display problem.
 *  - AUTHORITY reads the session store, through the one chain walk
 *    (`resolveLineageChain` in session-lineage.ts) with stamps NOT trusted. A
 *    session is above another only when the stored `spawnedBy` /
 *    `parentSessionKey` links climb from one to the other. The catalogue row,
 *    the `rootSessionKey` / `spawnDepth` stamps and the shape of the key are
 *    all claims a stale or forged row can make; none of them grants anything.
 *
 * Bounded like the lineage it rests on: MAX_LINEAGE_DEPTH levels either way.
 */

/** The most levels a subtree read reaches, either way. */
export { MAX_SUBTREE_DEPTH };

/** What a session is: a harness turn, a Player One helper, or a chat. */
export type SessionTreeKind = "acp" | "subagent" | "chat";

/**
 * Where a session's work stands, as far as this instance can see it. `queued`
 * is a turn accepted for it and waiting in a lane to start: its last run's
 * outcome is not where it stands.
 */
export type SessionTreeState =
  | "running"
  | "queued"
  | "paused"
  | "waiting"
  | "idle"
  | "done"
  | "failed"
  | "killed"
  | "timeout"
  | "error";

/**
 * A session with a turn going or about to: running, queued in a lane to start
 * (d986138fba), paused under a turn-budget hold (T-1202), or waiting for an
 * account cooldown reset (T-1210). Whatever decides whether a session is still
 * at work, a stop's sweep or a take-over, reads all four: a queued, paused, or
 * waiting turn starts as soon as its lane, hold, or reset clears.
 */
export function isLiveTreeState(state: SessionTreeState): boolean {
  return state === "running" || state === "queued" || state === "paused" || state === "waiting";
}

export type SessionTreeNode = {
  key: string;
  /** The session directly above this one. */
  parentKey: string | null;
  /** Levels from the session asked about: 1 is a direct child, or the direct parent when looking up. */
  depth: number;
  /** The machine handle a target can name. */
  label?: string;
  /** The chat's title, when it has one other than its label. */
  title?: string;
  agentId: string;
  kind: SessionTreeKind;
  state: SessionTreeState;
  /** Why a queued turn is held in the turn budget (`disk` or `operator`); absent when not paused. */
  pauseReason?: TurnPauseReason;
  /** What the session is for, as the session that created it wrote it. */
  description?: string;
  /** What the session says it is doing now, as it wrote it itself. */
  statusLine?: string;
  /**
   * A manager's stop halted it, idle or running (arc). Beside `state`, which
   * still says how its last run ended. Absent when it is not halted.
   */
  halted?: true;
  /**
   * Its role as Arc reads it (a manager, any other role a worker:
   * `sessions/session-role.ts`), the division it is a member of and the
   * divisions it leads (`sessions/arc-team.ts`, stored as `arcTeam` and
   * `arcTeamsLed`); absent outside an arc.
   */
  role?: ArcRole;
  division?: string;
  divisionsLed?: string[];
  /** Waiting `session_input_queue` summary for a session below its lead; absent when empty. */
  queue?: SessionInputQueueSummary;
};

export type SessionSubtree = {
  sessionKey: string;
  /** Nearest level first, each node after its parent. */
  nodes: SessionTreeNode[];
  truncated: boolean;
};

/** The kind of a session, from its key and whether it carries ACP runtime facts. */
export function sessionTreeKind(input: { key: string; hasAcp: boolean }): SessionTreeKind {
  if (input.hasAcp || isAcpSessionKey(input.key)) {
    return "acp";
  }
  return isSubagentSessionKey(input.key) ? "subagent" : "chat";
}

/** Stored states trusted when no live run is active; `"running"` is never trusted from disk alone. */
const STORED_STATES: readonly NonNullable<SessionEntry["status"]>[] = [
  "waiting",
  "done",
  "failed",
  "killed",
  "timeout",
];

export const POST_RESTART_RUNNING_GRACE_MS = 10 * 60_000;
const PROCESS_STARTED_AT_MS = Date.now();
export function isPostRestartGrace(now = Date.now()): boolean {
  const startedAt = (globalThis as Record<symbol, unknown>)[Symbol.for("player-one.gatewayStartedAtMs")];
  return now - (typeof startedAt === "number" ? startedAt : PROCESS_STARTED_AT_MS) < POST_RESTART_RUNNING_GRACE_MS;
}

export function isSessionLiveRunning(params: { sessionKey: string; sessionId?: string }): boolean {
  return (
    Boolean(params.sessionId && isEmbeddedPiRunActive(params.sessionId, { orWaiting: true })) ||
    hasActiveCliRunForSession(params.sessionKey) ||
    isSessionCompacting(params.sessionKey)
  );
}

export function isSessionLiveQueued(params: { sessionKey: string; sessionId?: string }): boolean {
  return (
    isSessionRunQueued(params) ||
    isSessionWaitingInTurnBudget(params.sessionKey) ||
    isSessionTurnComing(params) ||
    hasPendingSessionTurn(params.sessionKey) ||
    peekAcceptPending(params.sessionKey) !== null
  );
}

export function sessionTreeState(input: {
  status?: string;
  acpState?: "idle" | "running" | "error";
  runActive: boolean;
  runQueued?: boolean;
  pauseReason?: TurnPauseReason;
}): SessionTreeState {
  if (input.acpState) {
    if (input.acpState === "idle" && input.status === "waiting") {
      return "waiting";
    }
    return input.acpState;
  }
  if (input.runActive) {
    return "running";
  }
  if (input.pauseReason) {
    return "paused";
  }
  if (input.runQueued) {
    return "queued";
  }
  if (input.status === "running" && isPostRestartGrace()) {
    return "running";
  }
  return STORED_STATES.find((state) => state === input.status) ?? "idle";
}

function toNode(row: SessionTeamRow, parentKey: string | null, depth: number): SessionTreeNode {
  // Arc's reading of the chat's role, and only in an arc, as the pills show it.
  const role = row.arcTeam || row.arcTeamsLed?.length ? arcRoleOf(row.sessionRole) : undefined;
  const label = row.label?.trim() || undefined;
  const title = row.displayName?.trim() || undefined;
  const description = row.description?.trim() || undefined;
  const statusLine = row.statusLine?.trim() || undefined;
  const runActive = isSessionLiveRunning({ sessionKey: row.key, sessionId: row.sessionId });
  const hold = getTurnHoldForSession(row.key);
  const pauseReason = !row.acp && !runActive ? (hold?.pauseReason ?? row.pauseReason) : undefined;
  return {
    key: row.key,
    parentKey,
    depth,
    ...(label ? { label } : {}),
    ...(title && title !== label ? { title } : {}),
    agentId: row.agentId,
    kind: sessionTreeKind({ key: row.key, hasAcp: Boolean(row.acp) }),
    state: sessionTreeState({
      status: row.status,
      acpState: row.acp?.state,
      runActive,
      runQueued: isSessionLiveQueued({ sessionKey: row.key, sessionId: row.sessionId }),
      ...(pauseReason ? { pauseReason } : {}),
    }),
    ...(pauseReason ? { pauseReason } : {}),
    ...(description ? { description } : {}),
    ...(statusLine ? { statusLine } : {}),
    ...(typeof row.haltedAt === "number" ? { halted: true as const } : {}),
    ...(role ? { role } : {}),
    ...(row.arcTeam ? { division: row.arcTeam } : {}),
    ...(row.arcTeamsLed?.length ? { divisionsLed: row.arcTeamsLed } : {}),
  };
}

function clampLevels(levels: number | undefined): number {
  const value = typeof levels === "number" && Number.isFinite(levels) ? Math.floor(levels) : 1;
  return Math.max(1, Math.min(value, MAX_SUBTREE_DEPTH));
}

/** The sessions below a session, `maxDepth` levels down (default 1, its own children). */
export function listSessionsBelow(params: { sessionKey: string; maxDepth?: number; limit?: number }): SessionSubtree {
  const branch = readSessionTeamBranch({
    sessionKey: params.sessionKey,
    maxDepth: clampLevels(params.maxDepth),
    limit: params.limit,
  });
  const levelOf = new Map<string, number>([[branch.sessionKey, 0]]);
  const nodes = branch.rows.map((row) => {
    const parentKey = row.parentKey ?? branch.sessionKey;
    const depth = (levelOf.get(parentKey) ?? 0) + 1;
    levelOf.set(row.key, depth);
    return toNode(row, parentKey, depth);
  });
  return { sessionKey: branch.sessionKey, nodes, truncated: branch.truncated };
}

/**
 * Does any session hang below this one? One row answers it. Listing, like
 * listSessionsBelow: good for "has this session started anything", in any
 * turn, and never for authority.
 */
export function hasSessionBelow(sessionKey: string): boolean {
  return listSessionsBelow({ sessionKey, maxDepth: 1, limit: 1 }).nodes.length > 0;
}

/**
 * EVERY session below a session, a page at a time, nearest level first, each
 * after its parent: for a branch stop, which must not stop at a read's cap.
 * Listing, like listSessionsBelow; the stop proves each one below itself.
 */
export function* listEverySessionBelow(params: {
  sessionKey: string;
  maxDepth?: number;
}): Generator<SessionTreeNode[], void, void> {
  const sessionKey = params.sessionKey.trim();
  const levelOf = new Map<string, number>([[sessionKey, 0]]);
  for (const page of readSessionTeamBranchPages({ sessionKey, maxDepth: clampLevels(params.maxDepth) })) {
    yield page.map((row) => {
      const parentKey = row.parentKey ?? sessionKey;
      const depth = (levelOf.get(parentKey) ?? 0) + 1;
      levelOf.set(row.key, depth);
      return toNode(row, parentKey, depth);
    });
  }
}

/** The sessions above a session, nearest first, `maxDepth` levels up (default 1, its own creator). */
export function listSessionsAbove(params: { sessionKey: string; maxDepth?: number }): SessionTreeNode[] {
  const nearestFirst = readSessionTeamLeads({ sessionKey: params.sessionKey }).toReversed();
  return nearestFirst
    .slice(0, clampLevels(params.maxDepth))
    .map((row, index) => toNode(row, nearestFirst[index + 1]?.key ?? null, index + 1));
}

/**
 * The sessions below, as listSessionsBelow reads them from the catalogue, kept
 * only where the stored links prove them below. What a session is SHOWN, or
 * may NAME as a target, follows the same proof as what it may control: a
 * stale catalogue row must not hand one tree's labels, lines and keys to
 * another (adversarial review of lane A, finding 5). About one point read per
 * row, since a row whose parent is proven stops there.
 */
export function listSessionsProvenBelow(params: {
  sessionKey: string;
  maxDepth?: number;
  limit?: number;
  read?: LineageEntryReader;
}): SessionSubtree {
  const listed = listSessionsBelow(params);
  const isBelow = createSessionAncestryCheck({ ancestorKey: listed.sessionKey, read: params.read });
  return { ...listed, nodes: listed.nodes.filter((node) => isBelow(node.key)) };
}

/** The sessions above, as listSessionsAbove reads them, kept only where the stored links prove them above. */
export function listSessionsProvenAbove(params: {
  sessionKey: string;
  maxDepth?: number;
  read?: LineageEntryReader;
}): SessionTreeNode[] {
  return listSessionsAbove(params).filter((node) =>
    isSessionAncestor({ ancestorKey: node.key, sessionKey: params.sessionKey, read: params.read }),
  );
}

/**
 * Every key the stored chain names above `sessionKey`, nearest first: rows the
 * store holds and the lead a missing row was last named by. Stops where the
 * one chain walk stops (a root, a missing row, a cycle, the depth cap), or at
 * `stopAt` when it says so.
 */
function collectChainAbove(sessionKey: string, read: LineageEntryReader, stopAt?: (key: string) => boolean): string[] {
  const above: string[] = [];
  resolveLineageChain({
    sessionKey,
    // A stamp is a cache of the chain, not proof of it: authority climbs the
    // links themselves.
    trustStamps: false,
    read: (key) => {
      if (key === sessionKey) {
        return read(key);
      }
      above.push(key);
      // Answering "no such row" ends the climb here; nothing above it matters.
      return stopAt?.(key) ? undefined : read(key);
    },
  });
  return above;
}

/**
 * A checker for "is this session below `ancestorKey`", for one ancestor and
 * any number of sessions, so a branch costs one climb per session at most and
 * usually one read: a session whose stored parent is already proven below
 * stops there.
 *
 * Strict and fail-closed. A session is never its own ancestor. A cycle in the
 * stored links proves nothing: a session that also sits ABOVE the ancestor is
 * refused, so a corrupt pair cannot each control the other. A missing row, an
 * unreadable store or a chain past the depth cap ends the climb short of the
 * ancestor, which answers no.
 */
export function createSessionAncestryCheck(params: {
  ancestorKey: string;
  read?: LineageEntryReader;
}): (sessionKey: string) => boolean {
  const ancestorKey = params.ancestorKey.trim();
  const reader = params.read ?? readLeadEntryFromStore;
  // A reader that throws is a store that cannot prove anything: no row.
  const read: LineageEntryReader = (key) => {
    try {
      return reader(key);
    } catch {
      return undefined;
    }
  };
  const provenBelow = new Set<string>();
  let aboveAncestor: Set<string> | undefined;
  return (rawSessionKey: string) => {
    const sessionKey = rawSessionKey.trim();
    if (!ancestorKey || !sessionKey || sessionKey === ancestorKey) {
      return false;
    }
    if (provenBelow.has(sessionKey)) {
      return true;
    }
    let reached = false;
    const climbed = collectChainAbove(sessionKey, read, (key) => {
      reached = key === ancestorKey || provenBelow.has(key);
      return reached;
    });
    if (!reached) {
      return false;
    }
    // The climb minus where it stopped: the session and everything between it
    // and a session already known to be below the ancestor.
    const between = [sessionKey, ...climbed.slice(0, -1)];
    aboveAncestor ??= new Set(collectChainAbove(ancestorKey, read));
    if (between.some((key) => aboveAncestor?.has(key))) {
      return false;
    }
    for (const key of between) {
      provenBelow.add(key);
    }
    return true;
  };
}

/** Is `ancestorKey` above `sessionKey` by the stored links? See createSessionAncestryCheck. */
export function isSessionAncestor(params: {
  ancestorKey: string;
  sessionKey: string;
  read?: LineageEntryReader;
}): boolean {
  return createSessionAncestryCheck({ ancestorKey: params.ancestorKey, read: params.read })(params.sessionKey);
}

/**
 * Do two sessions sit in one tree (for Arc, one organisation): the chain of
 * stored leads above each ends in the same session. Authority, so it reads the
 * store and trusts no stamp (`resolveLineageChain`), and fails closed: a chain
 * that stops at a row the store does not hold, at a cycle or at the depth cap
 * proves nothing, and a chat with no lead is the top of a tree of its own, so
 * two such chats are in one tree only when they are the same chat.
 */
export function isInSameTree(params: { aKey: string; bKey: string; read?: LineageEntryReader }): boolean {
  const reader = params.read ?? readLeadEntryFromStore;
  // A reader that throws is a store that cannot prove anything: no row.
  const read: LineageEntryReader = (key) => {
    try {
      return reader(key);
    } catch {
      return undefined;
    }
  };
  const top = (sessionKey: string) => {
    const key = sessionKey.trim();
    if (!key) {
      return undefined;
    }
    const lineage = resolveLineageChain({ sessionKey: key, read, trustStamps: false });
    return lineage.proven ? lineage.rootKey.trim().toLowerCase() : undefined;
  };
  const a = top(params.aKey);
  return a !== undefined && a === top(params.bKey);
}
