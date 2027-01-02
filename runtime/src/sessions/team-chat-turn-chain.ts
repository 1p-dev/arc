import { resolveGlobalMap } from "../shared/global-singleton.js";
import {
  nextTeamChatWakeChain,
  TEAM_CHAT_MAX_CAUSAL_HOPS,
  type TeamChatCausalChain,
  teamChatHopLimitReached,
} from "./team-chat.js";

/**
 * The causal chain of the teammate messages a session's running turn answers, so a send it makes in that turn is
 * counted as the next hop of their exchange (`TEAM_CHAT_MAX_CAUSAL_HOPS`), however the message reached it.
 *
 * Two ways reach a turn that its start's record does not cover:
 *
 * - A message steered into an embedded agent's running turn. The turn's tools were built with the chain of the
 *   message that started it, so without this a busy agent sent every answer one hop past its first message, for ever:
 *   main and a Claude Code chat answered each other in a live check (21 Nov) with every send at `hopsRemaining: 98`.
 * - A coding harness's turn. Its sends come through its session MCP (`teammate`), whose tools are built per request
 *   with no run of their own, so the chain is held here for the session while the turn runs.
 *
 * A turn no teammate message reached holds none, and its sends start a chain, as any new independent turn does. Kept
 * in memory, one map for the process however many bundle chunks load this module (a restart ends every turn).
 */

type Held = { chain: TeamChatCausalChain | undefined; owner: symbol };

const held = resolveGlobalMap<string, Held>(Symbol.for("player-one.team-chat-turn-chain"));

function slot(sessionKey: string): string {
  return sessionKey.trim().toLowerCase();
}

/** The further of two chains: the higher hop, since the loop limit is about how far an exchange has gone. */
export function furtherTeamChatChain(
  a: TeamChatCausalChain | undefined,
  b: TeamChatCausalChain | undefined,
): TeamChatCausalChain | undefined {
  if (!a) {
    return b;
  }
  if (!b) {
    return a;
  }
  return b.hop > a.hop ? b : a;
}

/**
 * A turn starts on the session, answering `chain` (none for a turn no teammate message started). Returns its release,
 * which forgets the chain only while it is still this turn's: a newer turn (a message that cut this one short) keeps
 * its own.
 */
export function holdTeamChatTurnChain(sessionKey: string, chain: TeamChatCausalChain | undefined): () => void {
  const key = slot(sessionKey);
  const owner = Symbol(key);
  held.set(key, { chain, owner });
  return () => {
    if (held.get(key)?.owner === owner) {
      held.delete(key);
    }
  };
}

/** A teammate message reached the session's running turn: the turn now answers the further of the two chains. */
export function advanceTeamChatTurnChain(sessionKey: string, chain: TeamChatCausalChain | undefined): void {
  if (!chain) {
    return;
  }
  const key = slot(sessionKey);
  const current = held.get(key);
  held.set(key, { chain: furtherTeamChatChain(current?.chain, chain), owner: current?.owner ?? Symbol(key) });
}

type Queued = { chain: TeamChatCausalChain; at: number };

const queued = resolveGlobalMap<string, Queued>(Symbol.for("player-one.team-chat-turn-chain.queued"));

/** How long a chain waits for the session's next turn before it is forgotten. */
const QUEUED_FOR_MS = 30 * 60_000;

/**
 * A message that wakes the session from a source that carries no teammate record of its own: a harness's first task
 * from the start that made it, or the start relay bringing a harness's last message, or its failure, to its starter.
 * The session's running turn answers it if the message reaches that turn, and its next turn if it waits for one, so
 * whichever turn takes it counts the exchange (security review of lane J, M2: a start, and the relay's wake, began a
 * fresh chain, so "start a harness, hear its answer, start another" never reached the limit). Both are counted: a
 * count too high only lowers what is left of the limit.
 */
export function queueTeamChatChainForNextTurn(
  sessionKey: string,
  chain: TeamChatCausalChain,
  now: number = Date.now(),
): void {
  advanceTeamChatTurnChain(sessionKey, chain);
  const key = slot(sessionKey);
  const current = queued.get(key);
  const live = current && now - current.at < QUEUED_FOR_MS ? current.chain : undefined;
  queued.set(key, { chain: furtherTeamChatChain(live, chain) ?? chain, at: now });
}

/** A turn starts on the session: the chain queued for it (`queueTeamChatChainForNextTurn`), taken once. */
export function takeQueuedTeamChatChain(sessionKey: string, now: number = Date.now()): TeamChatCausalChain | undefined {
  const key = slot(sessionKey);
  const entry = queued.get(key);
  queued.delete(key);
  return entry && now - entry.at < QUEUED_FOR_MS ? entry.chain : undefined;
}

/** The session's turn ended: whatever reached it is forgotten. */
export function endTeamChatTurnChain(sessionKey: string): void {
  held.delete(slot(sessionKey));
}

/** The chain a send made now continues: the further of the turn's own (`own`, its start's) and what reached it since. */
export function teamChatTurnChain(sessionKey: string, own?: TeamChatCausalChain): TeamChatCausalChain | undefined {
  return furtherTeamChatChain(own, held.get(slot(sessionKey))?.chain);
}

/**
 * Quiet period after which a session pair's sends, or a session's starts, begin again at 1.
 * Only accepted sends and starts advance the timestamp; refused attempts do not lengthen the pause.
 */
export const TEAM_CHAT_QUIET_RESET_MS = 30 * 60_000;

const PRUNE_AT_SIZE = 1_024;
const PRUNE_MIN_INTERVAL_MS = 60_000;
const MAX_TRACKED_ENTRIES = 10_000;

type ActivityCount = { count: number; at: number };

const pairs = resolveGlobalMap<string, ActivityCount>(Symbol.for("player-one.team-chat-pair-limit"));
const starts = resolveGlobalMap<string, ActivityCount>(Symbol.for("player-one.team-chat-start-limit"));
const lastPruneAt = resolveGlobalMap<string, number>(Symbol.for("player-one.team-chat-limit-prune"));

let nowOverride: (() => number) | undefined;

function currentNow(): number {
  return nowOverride ? nowOverride() : Date.now();
}

function pairKeyOf(left: string, right: string): string {
  return left <= right ? `${left}\0${right}` : `${right}\0${left}`;
}

function pairSlot(a: string, b: string): string | undefined {
  const left = slot(a);
  const right = slot(b);
  return left && right ? pairKeyOf(left, right) : undefined;
}

function activeEntry(map: Map<string, ActivityCount>, key: string, now: number): ActivityCount | undefined {
  const entry = map.get(key);
  if (!entry) {
    return undefined;
  }
  if (now - entry.at > TEAM_CHAT_QUIET_RESET_MS) {
    map.delete(key);
    return undefined;
  }
  return entry;
}

function writeEntry(
  map: Map<string, ActivityCount>,
  pruneKey: string,
  key: string,
  entry: ActivityCount,
  now: number,
): void {
  // Refresh insertion order so the oldest entries stay at the head for bounded eviction.
  map.delete(key);
  map.set(key, entry);
  if (map.size >= PRUNE_AT_SIZE) {
    const prevPrune = lastPruneAt.get(pruneKey);
    if (prevPrune === undefined || now - prevPrune >= PRUNE_MIN_INTERVAL_MS || now < prevPrune) {
      for (const [entryKey, value] of map) {
        if (now - value.at > TEAM_CHAT_QUIET_RESET_MS) {
          map.delete(entryKey);
        }
      }
      lastPruneAt.set(pruneKey, now);
    }
  }
  while (map.size > MAX_TRACKED_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
}

/**
 * Active local waking send count for this session pair (0 when none or quiet past 30 minutes).
 * A missing or blank session key fails closed (`TEAM_CHAT_MAX_CAUSAL_HOPS`), never as "no limit".
 */
export function teamChatPairCount(a: string, b: string, now: number = currentNow()): number {
  const key = pairSlot(a, b);
  if (!key) {
    return TEAM_CHAT_MAX_CAUSAL_HOPS;
  }
  return activeEntry(pairs, key, now)?.count ?? 0;
}

/**
 * True when a local waking send between these two sessions (either direction) would pass the 500-message loop limit.
 * Missing or blank session keys fail closed (refused).
 */
export function isTeamChatPairLimitReached(a: string, b: string, now: number = currentNow()): boolean {
  return teamChatPairCount(a, b, now) >= TEAM_CHAT_MAX_CAUSAL_HOPS;
}

/**
 * Record an accepted local waking send between these two sessions (either direction) and return the new count.
 * Missing or blank session keys fail closed (`TEAM_CHAT_MAX_CAUSAL_HOPS`) without inserting blank map entries.
 */
export function recordTeamChatPairSend(a: string, b: string, now: number = currentNow()): number {
  const key = pairSlot(a, b);
  if (!key) {
    return TEAM_CHAT_MAX_CAUSAL_HOPS;
  }
  const prev = activeEntry(pairs, key, now);
  const next = (prev?.count ?? 0) + 1;
  writeEntry(pairs, "pairs", key, { count: next, at: now }, now);
  return next;
}

/**
 * Active local session start count for `starterSessionKey` (0 when none or quiet past 30 minutes).
 * A missing or blank starter key fails closed (`TEAM_CHAT_MAX_CAUSAL_HOPS`), never as "no limit".
 */
export function teamChatStartCount(starterSessionKey: string, now: number = currentNow()): number {
  const starterKey = slot(starterSessionKey);
  if (!starterKey) {
    return TEAM_CHAT_MAX_CAUSAL_HOPS;
  }
  return activeEntry(starts, starterKey, now)?.count ?? 0;
}

/**
 * True when starting another new session from `starterSessionKey` would pass the 500-start loop limit.
 * A missing or blank starter key fails closed (refused).
 */
export function isTeamChatStartLimitReached(starterSessionKey: string, now: number = currentNow()): boolean {
  return teamChatStartCount(starterSessionKey, now) >= TEAM_CHAT_MAX_CAUSAL_HOPS;
}

/**
 * Record an accepted local session start from `starterSessionKey` creating `childSessionKey`.
 * The child begins with the starter's start count (bounding recursive spawn chains), and the
 * start's initial message seeds the `(starter, child)` pair count. Returns the starter's new start count
 * (or `TEAM_CHAT_MAX_CAUSAL_HOPS` if `starterSessionKey` is missing/blank, failing closed).
 */
export function recordTeamChatStart(
  starterSessionKey: string,
  childSessionKey: string,
  now: number = currentNow(),
): number {
  const starterKey = slot(starterSessionKey);
  if (!starterKey) {
    return TEAM_CHAT_MAX_CAUSAL_HOPS;
  }
  const prev = activeEntry(starts, starterKey, now);
  const next = (prev?.count ?? 0) + 1;
  writeEntry(starts, "starts", starterKey, { count: next, at: now }, now);
  const childKey = slot(childSessionKey);
  if (childKey && childKey !== starterKey) {
    const existingChild = activeEntry(starts, childKey, now);
    const childCount = Math.max(existingChild?.count ?? 0, next);
    writeEntry(starts, "starts", childKey, { count: childCount, at: now }, now);
    const pairKey = pairKeyOf(starterKey, childKey);
    const existingPair = activeEntry(pairs, pairKey, now);
    writeEntry(pairs, "pairs", pairKey, { count: (existingPair?.count ?? 0) + 1, at: now }, now);
  }
  return next;
}

/** Refusal wording when a local pair reaches the loop limit (names no raw session keys). */
export function pairLoopLimitError(): string {
  return (
    `The exchange between these two sessions reached the ${TEAM_CHAT_MAX_CAUSAL_HOPS}-message loop limit. ` +
    "It can go on after 30 minutes with no message between them; messages to other sessions go on now."
  );
}

/** Refusal wording when a session's local starts reach the loop limit (names no raw session keys). */
export function startLoopLimitError(): string {
  return (
    `New session starts from this session reached the ${TEAM_CHAT_MAX_CAUSAL_HOPS}-start loop limit, so nothing was started. ` +
    "Starts from this session can go on after 30 minutes with no start; messages to existing sessions go on now."
  );
}

/**
 * The chain a harness session's report to its starter carries (`manager_respond`): its turn's, one hop on, as a
 * `teammate` send from that turn would carry; none when the exchange has reached the loop limit, and nothing is sent.
 * When `targetSessionKey` is provided, checks the local pair limit (failing closed on blank keys); otherwise falls
 * back to the chain's hop bound.
 */
export function harnessReportChain(
  sessionKey: string,
  targetSessionKey?: string,
  now: number = currentNow(),
): TeamChatCausalChain | undefined {
  if (!slot(sessionKey)) {
    return undefined;
  }
  const chain = teamChatTurnChain(sessionKey);
  if (targetSessionKey !== undefined) {
    return isTeamChatPairLimitReached(sessionKey, targetSessionKey, now) ? undefined : nextTeamChatWakeChain(chain);
  }
  return teamChatHopLimitReached(chain) ? undefined : nextTeamChatWakeChain(chain);
}

export const __testing = {
  reset: () => {
    held.clear();
    queued.clear();
    pairs.clear();
    starts.clear();
    lastPruneAt.clear();
    nowOverride = undefined;
  },
  setNowForTests: (clock?: () => number) => {
    nowOverride = clock;
  },
  pairCount: (a: string, b: string, now: number = currentNow()) => {
    const key = pairSlot(a, b);
    return key ? (activeEntry(pairs, key, now)?.count ?? 0) : 0;
  },
  startCount: (sessionKey: string, now: number = currentNow()) => {
    const key = slot(sessionKey);
    return key ? (activeEntry(starts, key, now)?.count ?? 0) : 0;
  },
  pairMapSize: () => pairs.size,
  startMapSize: () => starts.size,
};
