import { isOperatorPassthroughSessionKey, PASSTHROUGH_AGENT_ID } from "../agents/policy/system-agents.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { isCronSessionKey, isFlowdownSessionKey, parseAgentSessionKey } from "./session-key-utils.js";

/**
 * Helper-chat lineage: who spawned a chat, and which team it belongs to.
 *
 * A chat spawned by another chat is a **helper chat**; the chat it was spawned
 * from is its **lead chat**; a lead and everything under it is a **team**.
 *
 * The facts live on the session row in sessions.db. `spawnedBy` /
 * `parentSessionKey` (both indexed since schema v3) give ONE hop; `spawnDepth`
 * and `rootSessionKey` are what turn a team into a single indexed
 * `WHERE root = ?` instead of a walk up the chain and a breadth-first walk back
 * down. This module is the one owner of how those three are derived, so the
 * five spawner paths cannot each invent their own answer.
 *
 * `rootSessionKey` is a cache of a fact the chain already holds. It is
 * authoritative for reads, and rebuildable from `spawnedBy` /
 * `parentSessionKey` whenever it is missing or wrong.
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

/**
 * Chats that are never part of a team, whatever their row says.
 *
 * Operator ruling, 2026-09-15. A team contains only chats spawned FROM A CHAT:
 * job workers, teammates, ACP children and subagents. Two kinds are excluded
 * and they are excluded for different reasons:
 *
 *  - A cron run is spawned by a SCHEDULE, not by a chat. It has no lead, and
 *    treating the job's owning chat as one would hang thousands of nightly runs
 *    under a single chat and drown the feature it exists to serve.
 *  - A passthrough session is infrastructure sharing one agent with many
 *    callers (Fold summaries, the auto-titler, provider probes). The operator's
 *    own passthrough chats are ordinary chats and are NOT excluded here; the
 *    infrastructure ones have no spawning chat at all.
 *
 * Flow Runtime children are excluded on the same reading: they are spawned by a
 * flow rather than by a chat, and the ruling's list of what a team contains is
 * exhaustive. Flag this one if it was not the intent -- it is a single line.
 *
 * This is ONE named rule so there is one place to change it, and it is
 * deliberately separate from the sidebar's key-fragment hides: those answer
 * "show this row?", this answers "is this chat in a team?".
 */
export function isTeamExcludedSessionKey(sessionKey: string | undefined | null): boolean {
  const raw = (sessionKey ?? "").trim();
  if (!raw) {
    return false;
  }
  if (isCronSessionKey(raw) || isFlowdownSessionKey(raw)) {
    return true;
  }
  const parsed = parseAgentSessionKey(raw);
  if (parsed?.agentId === PASSTHROUGH_AGENT_ID) {
    // The operator's own passthrough chats are ordinary chats; only the
    // infrastructure callers that share the agent are excluded.
    return !isOperatorPassthroughSessionKey(raw);
  }
  return false;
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

type LineageFields = Pick<SessionEntry, "spawnedBy" | "parentSessionKey" | "spawnDepth" | "rootSessionKey">;

function trimmed(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The lead of a chat, from its own row.
 *
 * Two fields carry it and both are real: `spawnedBy` is written by the spawn
 * paths, `parentSessionKey` by dashboard-created children. `spawnedBy` wins
 * when a row somehow has both, because it is the one the spawn paths and the
 * subagent registry agree on. Deliberately NOT a third stored field: one owner
 * per fact, and schema v3 indexes exactly these two.
 */
export function leadKeyOf(entry: LineageFields | null | undefined): string | null {
  if (!entry) return null;
  return trimmed(entry.spawnedBy) ?? trimmed(entry.parentSessionKey);
}

/**
 * Read the lineage a row already carries.
 *
 * Falls back rather than lying when the row predates the lineage fields: a row
 * with a lead but no stored depth is a helper at depth 1 (its true depth is
 * unknown until the backfill reaches it, and 1 is the shallowest it can be),
 * and a row with no lead is its own root at depth 0. So a store that has never
 * been backfilled still answers "is this a helper" correctly, which is the
 * question the sidebar filter asks; only the exact level is provisional.
 */
export function lineageFromEntry(sessionKey: string, entry: LineageFields | null | undefined): SessionLineage {
  const key = sessionKey.trim();
  const lead = isTeamExcludedSessionKey(key) ? null : leadKeyOf(entry);
  if (!lead) {
    return { leadKey: null, rootKey: key, depth: 0, isHelper: false };
  }
  const storedRoot = trimmed(entry?.rootSessionKey);
  const storedDepth =
    typeof entry?.spawnDepth === "number" && Number.isFinite(entry.spawnDepth) && entry.spawnDepth > 0
      ? Math.min(Math.trunc(entry.spawnDepth), MAX_LINEAGE_DEPTH)
      : null;
  return {
    leadKey: lead,
    // An unbackfilled helper roots at its lead: wrong only for a chain deeper
    // than two, and it still groups the chat with somebody rather than
    // stranding it as its own root, which would put it back in the sidebar.
    rootKey: storedRoot ?? lead,
    depth: storedDepth ?? 1,
    isHelper: true,
  };
}

/**
 * The lineage to stamp on a chat being created, given its lead's row.
 *
 * Called by every spawner path (subagent spawn, ACP spawn, job worker,
 * teammate/A2A, cron isolated run) in the same write that creates the row, so
 * the three fields are present from the first moment the chat exists and no
 * surface ever has to walk to find them.
 *
 * `leadEntry` is the lead's own row when the caller already holds it, which
 * every spawner does. Passing null is safe and costs correctness only for a
 * chain deeper than two: the child then roots at its lead.
 */
export function lineageForNewChat(params: {
  sessionKey: string;
  leadKey: string | null | undefined;
  leadEntry?: LineageFields | null;
}): SessionLineage {
  const key = params.sessionKey.trim();
  const lead = isTeamExcludedSessionKey(key) ? null : trimmed(params.leadKey);
  if (!lead || lead === key) {
    // No spawner, or a row that points at itself: a root lead chat. Its own key
    // is its root, so the team query never has a null case to special-case.
    return { leadKey: null, rootKey: key, depth: 0, isHelper: false };
  }
  const leadLineage = lineageFromEntry(lead, params.leadEntry);
  const depth = Math.min(leadLineage.depth + 1, MAX_LINEAGE_DEPTH);
  return {
    leadKey: lead,
    rootKey: leadLineage.rootKey,
    depth,
    isHelper: true,
  };
}

/** The three fields to merge into a SessionEntry being written. */
export function lineageEntryFields(lineage: SessionLineage): Pick<SessionEntry, "spawnDepth" | "rootSessionKey"> {
  return { spawnDepth: lineage.depth, rootSessionKey: lineage.rootKey };
}
