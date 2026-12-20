import type { SessionEntry } from "../config/sessions/types.js";
import { deriveChatKind, isTeamExcludedKind } from "./session-kind.js";

/**
 * Helper-chat lineage: who spawned a chat, and which team it belongs to.
 *
 * A chat spawned by another chat is a **helper chat**; the chat it was spawned
 * from is its **lead chat**; a lead and everything under it is a **team**.
 *
 * The facts live on the session row in sessions.db. The lead (`leadKeyOf`:
 * `reportsTo`, else `spawnedBy` / `parentSessionKey`) gives ONE hop; `spawnDepth`
 * and `rootSessionKey` are what turn a team into a single indexed
 * `WHERE root = ?` instead of a walk up the chain and a breadth-first walk back
 * down. This module is the one owner of how those three are derived, so the
 * five spawner paths cannot each invent their own answer.
 *
 * `rootSessionKey` is a cache of a fact the chain already holds. It is
 * authoritative for reads, and rebuildable from the lead chain whenever it is
 * missing or wrong.
 */

/**
 * Hard ceiling on how deep a team is tracked.
 *
 * Matches MAX_ANCESTRY_HOPS in root-session-key.ts deliberately: the two must
 * agree or a chat could be a helper by one measure and a root by the other.
 * A chain longer than this is pathological (a spawn cycle, or a runaway
 * orchestrator), and capping is what stops one from costing unbounded reads.
 */
export const MAX_LINEAGE_DEPTH = 8;

/** The most levels a subtree read reaches, either way (re-exported by `session-subtree.ts`). */
export const MAX_SUBTREE_DEPTH = MAX_LINEAGE_DEPTH;

/**
 * Chats that are never part of a team, whatever their row says.
 *
 * Operator ruling, 2026-09-15. A team contains only chats spawned FROM A CHAT:
 * job workers, teammates, ACP children and subagents. Scheduled runs, flow runs
 * and API chats have no spawning chat at all, and hanging thousands of nightly
 * runs under one chat would drown the feature it exists to serve.
 *
 * Delegates to the ONE kind derivation rather than re-testing key shapes here,
 * so this rule and the projected `chatKind` column can never disagree about
 * what a row is. It wins over the row's own fields, because a scheduled run
 * started from a chat does carry `spawnedBy`.
 */
export function isTeamExcludedSessionKey(sessionKey: string | undefined | null): boolean {
  const raw = (sessionKey ?? "").trim();
  if (!raw) {
    return false;
  }
  return isTeamExcludedKind(deriveChatKind(raw));
}

export type SessionLineage = {
  /** The chat that spawned this one; null for a root lead chat. */
  leadKey: string | null;
  /** Top of the spawn chain. A root lead's own key, never null. */
  rootKey: string;
  /** 0 for a root lead, 1 for its helpers, and so on. */
  depth: number;
  /** Derived, never stored: a helper chat is one with a lead. */
  isHelper: boolean;
};

type LineageFields = Pick<
  SessionEntry,
  "reportsTo" | "spawnedBy" | "parentSessionKey" | "spawnDepth" | "rootSessionKey"
>;

function trimmed(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The lead of a chat, from its own row: who it reports to now. THE ONE READER
 * of who is above a session; nothing else reads the three fields below as a
 * place (`session-lineage.one-owner.test.ts` holds every other module to it).
 *
 * `reportsTo` is the place itself, and the only one a move rewrites. A row
 * written before it carries its lead in one of the two fields it came from:
 * `spawnedBy`, written by the spawn paths, or `parentSessionKey`, written by
 * dashboard-created children. `spawnedBy` wins when a row somehow has both,
 * because it is the one the spawn paths and the subagent registry agree on.
 * Both stay as history: who started the chat, which a move does not change.
 */
export function leadKeyOf(entry: LineageFields | null | undefined): string | null {
  if (!entry) {
    return null;
  }
  const reportsTo = trimmed(entry.reportsTo);
  if (reportsTo !== null && isTopLevelMarker(reportsTo)) {
    return null;
  }
  return reportsTo ?? trimmed(entry.spawnedBy) ?? trimmed(entry.parentSessionKey);
}

/**
 * Who started a chat, from its own row: the session that made it, which a move does not change (`spawnedBy`, written by
 * the spawn paths, or `parentSessionKey`, written by dashboard-created children). History, not a place: for who is above
 * the chat now, `leadKeyOf`. A reader that needs to tell the lead its starter chose from one a move gave it asks both.
 */
export function starterKeyOf(entry: LineageFields | null | undefined): string | null {
  return entry ? (trimmed(entry.spawnedBy) ?? trimmed(entry.parentSessionKey)) : null;
}

/**
 * The place of a session detached from its lead (`teammate action=place`,
 * `sessions/arc-place.ts`): stored in `reportsTo`, it says the session reports
 * to nobody, so `leadKeyOf` reads no lead although `spawnedBy` still names who
 * started it. A key always has a colon and this has none, so no row is ever
 * its child: `LEAD_SQL` reads it as a lead no row has, with no index change,
 * and the canonicaliser keeps it as it is (`canonicalizeSpawnedByForAgent`).
 */
export const TOP_LEVEL_MARKER = "!top";

/** Is a stored lead the detached session's mark, not a session's key? */
export function isTopLevelMarker(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === TOP_LEVEL_MARKER;
}

/**
 * Did an agent's work make this session: was it detached from a tree (it carries
 * the mark) or started by another session (`spawnedBy`)? A chat the operator
 * opened, or a channel's chat, is neither: attach leaves those to the
 * operator's own `arc.move` (`sessions/arc-place.ts`).
 */
export function isMadeByAgentWork(entry: LineageFields | null | undefined): boolean {
  return isTopLevelMarker(entry?.reportsTo) || trimmed(entry?.spawnedBy) !== null;
}

/**
 * The place to write back when a row is written again whole (a reset): the
 * lead, or the detached mark, which must survive the rewrite or `spawnedBy`
 * would put the session back under who started it.
 */
export function storedPlaceOf(entry: LineageFields | null | undefined): string | undefined {
  return isTopLevelMarker(entry?.reportsTo) ? TOP_LEVEL_MARKER : (leadKeyOf(entry) ?? undefined);
}

/**
 * The lead as a link to write back: the key `leadKeyOf` reads, with the field
 * a restore writes it into (`sessions.repoint` takes `spawnedBy` or
 * `parentSessionKey`, and writes the place with it). A row the dashboard
 * created keeps its `parentSessionKey`; every other link is a `spawnedBy`.
 * What the Trash records of a chat's parent and checks before it restores one.
 */
export function leadLinkOf(
  entry: LineageFields | null | undefined,
): { key: string; relation: "spawnedBy" | "parentSessionKey" } | null {
  const key = leadKeyOf(entry);
  if (!key) {
    return null;
  }
  const dashboardChild = !trimmed(entry?.spawnedBy) && trimmed(entry?.parentSessionKey) !== null;
  return { key, relation: dashboardChild ? "parentSessionKey" : "spawnedBy" };
}

/**
 * Reads one chat's own row, wherever it lives; undefined when the store holds
 * no such row.
 *
 * Injected rather than imported so this module stays the pure rule: the
 * store-backed reader is `readLeadEntryFromStore` in session-lineage-stamp.ts,
 * which reads each key from its OWN agent's store, because a team crosses
 * agents.
 */
export type LineageEntryReader = (sessionKey: string) => LineageFields | null | undefined;

/** A chat's place in its chain, as a walk of the chain proved it. */
export type ResolvedLineage = {
  rootKey: string;
  depth: number;
  /**
   * True when the walk reached a real top: a row with no lead, or (when stamps
   * are trusted) an ancestor stamped with its own root and depth. False when it
   * stopped at a row the store does not hold, at a cycle, or at the depth cap:
   * the answer is then the best available, not the truth.
   */
  proven: boolean;
};

function storedDepthOf(entry: LineageFields | null | undefined): number | null {
  return typeof entry?.spawnDepth === "number" && Number.isFinite(entry.spawnDepth) && entry.spawnDepth > 0
    ? Math.min(Math.trunc(entry.spawnDepth), MAX_LINEAGE_DEPTH)
    : null;
}

/**
 * Walk a chat's lead chain to its root, reading each row through `read`.
 *
 * The one chain walk. The runtime paths and the lineage sweep's writes use it
 * with `trustStamps`, so a chain stops at the first ancestor that already
 * knows its root; the sweep's stamp check uses it without, because a stamp is
 * what that check is testing. The sweep passes a `memo` shared across the
 * run, so a team of N costs one climb rather than N. A memo holds the answers
 * of one setting of `trustStamps` only, so the sweep keeps one per setting.
 *
 * It exists because a lead is NOT always one hop below the root. A team chat
 * crosses agents and stores: on mai, `agent:main:subagent:a2a-...` (REMOVE
 * NOTES) was opened by the coordinator job `agent:coordinator:subagent:job-...`,
 * itself opened by `agent:main:flowdown-realworld-postfix-...`. Rooting a chat
 * at its lead, which every path did when the lead's row was out of reach, put
 * REMOVE NOTES at depth 1 under the job and its four helpers at depth 2, so the
 * job's team missed it and its lead chain missed the real root (2026-10-13).
 *
 * Bounded: at most MAX_LINEAGE_DEPTH + 1 reads, and a cycle resolves to the
 * key it came back to rather than looping.
 */
export function resolveLineageChain(params: {
  sessionKey: string;
  read: LineageEntryReader;
  trustStamps?: boolean;
  memo?: Map<string, ResolvedLineage>;
}): ResolvedLineage {
  const start = params.sessionKey.trim();
  const memo = params.memo;
  const cached = memo?.get(start);
  if (cached) {
    return cached;
  }
  const chain: string[] = [];
  const seen = new Set<string>();
  let cursor = start;
  let resolved: ResolvedLineage | undefined;

  while (!resolved) {
    const hit = memo?.get(cursor);
    if (hit) {
      resolved = hit;
      break;
    }
    if (seen.has(cursor)) {
      // A cycle. The key we came back to stands as the root: wrong, but
      // bounded and stable, and it keeps a corrupt chain out of a real team.
      resolved = { rootKey: cursor, depth: 0, proven: false };
      break;
    }
    if (chain.length > MAX_LINEAGE_DEPTH) {
      // Past the cap. The deepest key reached is the best root available and
      // the cap is the depth; both are stable across repeat runs.
      resolved = { rootKey: cursor, depth: MAX_LINEAGE_DEPTH, proven: false };
      break;
    }
    seen.add(cursor);
    const entry = params.read(cursor);
    if (!entry) {
      // A lead the store no longer holds. It is the top of what can be proven.
      // Not memoised: a row this reader cannot find may still be swept in its
      // own right, and must not then read as a missing root.
      resolved = { rootKey: cursor, depth: 0, proven: false };
      break;
    }
    const lead = isTeamExcludedSessionKey(cursor) ? null : leadKeyOf(entry);
    if (!lead || lead === cursor) {
      resolved = { rootKey: cursor, depth: 0, proven: true };
      memo?.set(cursor, resolved);
      break;
    }
    if (params.trustStamps) {
      const stampedRoot = trimmed(entry.rootSessionKey);
      const stampedDepth = storedDepthOf(entry);
      if (stampedRoot && stampedDepth !== null) {
        resolved = { rootKey: stampedRoot, depth: stampedDepth, proven: true };
        break;
      }
    }
    chain.push(cursor);
    cursor = lead;
  }

  // Walk back down setting every link, so the next member of the team is a
  // memo hit. `resolved` is the lineage of the last key reached.
  let answer = resolved;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    answer = {
      rootKey: resolved.rootKey,
      depth: Math.min(answer.depth + 1, MAX_LINEAGE_DEPTH),
      proven: resolved.proven,
    };
    memo?.set(chain[i], answer);
  }
  return answer;
}

/** A row's lineage as the runtime projects it, and whether it is proven. */
export type EntryLineage = SessionLineage & {
  /**
   * True for a row's own full stamp (root and depth) and for a chain walked to
   * a real top (see ResolvedLineage). False for a guess: a chain cut short, a
   * stamp without its depth, or a helper with no reader to climb with.
   */
  proven: boolean;
};

/**
 * The lineage a row carries: the one derivation behind lineageFromEntry, so
 * behind every session_start projection, and behind the lineage sweep.
 *
 * Shared so the sweep can never write a lineage that the next session_start
 * projects differently. A sweep that walked past a stamp the runtime trusts
 * was undone on each row as the row got a turn, while its teammates kept the
 * sweep's root, and readSessionTeam's `rootKey = ? AND leadKey = ?` then split
 * the team (review of the v3 sweep, 2026-10-13).
 *
 * A row stamped with its root keeps it. A row with a lead and no stamp -- every
 * chat that predates the lineage fields -- climbs its chain through `read` when
 * the caller passes one, so a helper two or more levels down still lands under
 * its real root. The climb starts at the lead, never at the row: a `memo` entry
 * for the row's own key can predate a lead the row has gained since, and the
 * row in hand is the truth about itself.
 *
 * Without a reader it falls back rather than lying: a row with a lead but no
 * stored depth is a helper at depth 1 (1 is the shallowest it can be), rooted
 * at its lead, and a row with no lead is its own root at depth 0. So a caller
 * that cannot read the store still answers "is this a helper" correctly, which
 * is the question the sidebar filter asks; only the exact level and root are
 * provisional, and every caller that writes the catalogue passes a reader.
 *
 * A helper's depth is never below 1, whatever the chain or the memo holds.
 */
export function resolveEntryLineage(params: {
  sessionKey: string;
  entry: LineageFields | null | undefined;
  read?: LineageEntryReader;
  /** Trusted-walk answers shared across a sweep (see resolveLineageChain). */
  memo?: Map<string, ResolvedLineage>;
}): EntryLineage {
  const key = params.sessionKey.trim();
  const entry = params.entry;
  const lead = isTeamExcludedSessionKey(key) ? null : leadKeyOf(entry);
  if (!lead) {
    return { leadKey: null, rootKey: key, depth: 0, isHelper: false, proven: true };
  }
  const storedRoot = trimmed(entry?.rootSessionKey);
  const storedDepth = storedDepthOf(entry);
  const read = params.read;
  if (!storedRoot && read) {
    const above = resolveLineageChain({
      sessionKey: lead,
      read: (k) => (k === key ? entry : read(k)),
      trustStamps: true,
      memo: params.memo,
    });
    return {
      leadKey: lead,
      rootKey: above.rootKey,
      depth: Math.min(above.depth + 1, MAX_LINEAGE_DEPTH),
      isHelper: true,
      proven: above.proven,
    };
  }
  return {
    leadKey: lead,
    // Rooting at the lead is wrong for a chain deeper than two, but it still
    // groups the chat with somebody rather than stranding it as its own root,
    // which would put it back in the sidebar.
    rootKey: storedRoot ?? lead,
    depth: storedDepth ?? 1,
    isHelper: true,
    proven: storedRoot !== null && storedDepth !== null,
  };
}

/** Read the lineage a row already carries; see resolveEntryLineage. */
export function lineageFromEntry(
  sessionKey: string,
  entry: LineageFields | null | undefined,
  read?: LineageEntryReader,
): SessionLineage {
  const { leadKey, rootKey, depth, isHelper } = resolveEntryLineage({ sessionKey, entry, read });
  return { leadKey, rootKey, depth, isHelper };
}

/**
 * The lineage a chat carries, given the chat it sits under.
 *
 * The ONE derivation every write goes through. Not just creation: the patch
 * gate calls it for any write that leaves a lead on the row, because the spawn
 * paths do not all write their lineage in the same call that creates the row --
 * the team-chat thread path records its parentage on `sessions.create` and its
 * `spawnedBy` on a later `sessions.patch`, and before this it left `spawnDepth`
 * and `rootSessionKey` unset for ever (mai, 2026-09-15).
 *
 * `leadEntry` is the lead's own row when the caller already holds it, which
 * every spawner does. Passing null is safe and costs correctness only for a
 * chain deeper than two: the child then roots at its lead. `read` lets an
 * unstamped lead climb to its real root instead (see lineageFromEntry).
 */
export function lineageUnder(params: {
  sessionKey: string;
  leadKey: string | null | undefined;
  leadEntry?: LineageFields | null;
  read?: LineageEntryReader;
}): SessionLineage {
  const key = params.sessionKey.trim();
  const lead = isTeamExcludedSessionKey(key) ? null : trimmed(params.leadKey);
  if (!lead || lead === key) {
    // No spawner, or a row that points at itself: a root lead chat. Its own key
    // is its root, so the team query never has a null case to special-case.
    return { leadKey: null, rootKey: key, depth: 0, isHelper: false };
  }
  const leadLineage = lineageFromEntry(lead, params.leadEntry, params.read);
  const depth = Math.min(leadLineage.depth + 1, MAX_LINEAGE_DEPTH);
  return {
    leadKey: lead,
    rootKey: leadLineage.rootKey,
    depth,
    isHelper: true,
  };
}

/**
 * Whether an existing row's lineage fields qualify for an initial `spawnedBy`
 * attach during two-step child creation (`sessions.create` + `sessions.patch`
 * in team-chat, or initial row + lineage patch in `subagent-spawn`).
 *
 * Keeps the three lead-field checks (`spawnedBy`, `reportsTo`,
 * `parentSessionKey`) inside the one lineage owner (`session-lineage.ts`) so
 * no other module chains them directly.
 */
export function isInitialSpawnAttachLineage(params: {
  existing: LineageFields;
  patchedSpawnedBy: string;
  allowSubagentDepthWithoutParent: boolean;
}): boolean {
  const { existing, patchedSpawnedBy, allowSubagentDepthWithoutParent } = params;
  if (existing.spawnedBy) {
    return false;
  }
  if (existing.reportsTo && existing.reportsTo !== patchedSpawnedBy) {
    return false;
  }
  return (
    existing.parentSessionKey === patchedSpawnedBy ||
    (allowSubagentDepthWithoutParent &&
      !existing.parentSessionKey &&
      typeof existing.spawnDepth === "number" &&
      existing.spawnDepth >= 1)
  );
}

/** The three fields to merge into a SessionEntry being written. */
export function lineageEntryFields(lineage: SessionLineage): Pick<SessionEntry, "spawnDepth" | "rootSessionKey"> {
  return { spawnDepth: lineage.depth, rootSessionKey: lineage.rootKey };
}
