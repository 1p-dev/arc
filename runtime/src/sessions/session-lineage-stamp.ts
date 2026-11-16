import { sessionIndexSetLineage } from "../chat-catalog/session-index.js";
import { loadConfig } from "../config/config.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { SessionStore } from "../config/sessions/session-store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { parseAgentSessionKey } from "./session-key-utils.js";
import { leadKeyOf, lineageEntryFields, lineageUnder, type SessionLineage } from "./session-lineage.js";

/**
 * Stamping and projecting helper-chat lineage, for every write that sets a lead.
 *
 * The rule (operator, 2026-09-15): a write that leaves a lead on a session row
 * (`leadKeyOf`: `reportsTo`, `spawnedBy` or `parentSessionKey`) also leaves `spawnDepth` and
 * `rootSessionKey` on it, and projects `leadKey`, `rootKey`, `depth` and
 * `chatKind` onto the catalogue row, in the same operation.
 *
 * It exists because the spawn paths do not agree about WHEN they know their
 * parentage. Subagent and ACP spawns stamp it on the call that creates the row,
 * which the `session_start` index hook then projects. The team-chat thread path
 * records `parentSessionKey` on `sessions.create` and `spawnedBy` on a LATER
 * `sessions.patch`, so its row already existed by the time it gained a lead:
 * nothing projected it, the chat listed as a lead of its own, `session_team.get`
 * found no helpers, and the avatar strip above the composer went blank (mai,
 * 2026-09-15). Rather than teach a fourth path to derive lineage, the patch
 * applier -- which every one of them goes through -- derives it here.
 *
 * Deliberately a module of its own rather than more of `session-lineage.ts`:
 * that module is the pure rule, imported by the hooks, the sweep and the team
 * queries, and it stays free of the session store and the catalogue.
 */

const log = createSubsystemLogger("session-lineage");

/** The only fields of a row this cares about. */
export type LineageEntryFields = Pick<
  SessionEntry,
  "reportsTo" | "spawnedBy" | "parentSessionKey" | "spawnDepth" | "rootSessionKey"
>;

/** Reads the lead's own row. One point query, on the lead's own agent store. */
export type LeadEntryReader = (sessionKey: string) => LineageEntryFields | undefined;

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * The default reader: ONE point query for the lead, in the lead's OWN store.
 *
 * The store is per agent, and a team chat crosses agents --
 * `agent:main:aa:<uuid>` spawns `agent:general:subagent:a2a-<uuid>` -- so the
 * lead's row is in a different store file from the one the patch is being
 * applied to. Reading the lead out of that map would have answered "unknown
 * lead" for exactly the case this fixes.
 *
 * The path is resolved the way `root-session-key.ts` and `session-team.ts`
 * resolve it, through the config, never by assuming a layout. A point query,
 * never a whole-store read: this runs inside the session-store write lock on a
 * request path.
 */
export const readLeadEntryFromStore: LeadEntryReader = (sessionKey) => {
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  if (!agentId) {
    return undefined;
  }
  try {
    const storePath = resolveStorePath(loadConfig().session?.store, { agentId });
    const entry = SessionStore.get(storePath, sessionKey);
    if (!entry) {
      return undefined;
    }
    const spawnDepth = typeof entry.spawnDepth === "number" ? entry.spawnDepth : undefined;
    return {
      ...(trimmedString(entry.reportsTo) ? { reportsTo: trimmedString(entry.reportsTo) } : {}),
      ...(trimmedString(entry.spawnedBy) ? { spawnedBy: trimmedString(entry.spawnedBy) } : {}),
      ...(trimmedString(entry.parentSessionKey) ? { parentSessionKey: trimmedString(entry.parentSessionKey) } : {}),
      ...(spawnDepth !== undefined ? { spawnDepth } : {}),
      ...(trimmedString(entry.rootSessionKey) ? { rootSessionKey: trimmedString(entry.rootSessionKey) } : {}),
    };
  } catch {
    // An unreadable lead means an unknown depth, never a wrong parentage: the
    // derivation falls back to rooting the chat at its lead, which still files
    // it as a helper of somebody.
    return undefined;
  }
};

/**
 * Fill the derived lineage fields on an entry that has a lead.
 *
 * Fills, never overwrites: `reportsTo` is rewritten only by a move, and
 * `spawnDepth` and `rootSessionKey` are immutable once set to anything but a
 * move (see the patch gate), and a spawner that stamped its own exact depth
 * knows better than a derivation from one row. Returns the lineage the row now
 * reads as -- the value to project -- or null when the chat has no lead, in
 * which case there is nothing to fix and the projection is left alone.
 */
export function stampEntryLineage(params: { sessionKey: string; entry: SessionEntry }): SessionLineage | null {
  const sessionKey = params.sessionKey.trim();
  const lead = leadKeyOf(params.entry);
  if (!sessionKey || !lead || lead === sessionKey) {
    return null;
  }
  // The place, stored: who the row reports to is the lead it was written with
  // until a move rewrites it, while `spawnedBy` keeps who started it.
  if (!params.entry.reportsTo?.trim()) {
    params.entry.reportsTo = lead;
  }
  const storedDepth =
    typeof params.entry.spawnDepth === "number" && Number.isFinite(params.entry.spawnDepth)
      ? Math.max(0, Math.trunc(params.entry.spawnDepth))
      : undefined;
  const storedRoot = trimmedString(params.entry.rootSessionKey);

  // Read the lead only when something is actually missing. A row already
  // stamped -- which every row is after its first write -- costs no query.
  // An unstamped lead climbs on to the first stamped ancestor or the root, one
  // point query per hop: without that, a helper of a helper whose own lead
  // predates the stamps was stamped with that lead's lead as its root, for
  // good, since a stamp is immutable (mai, 2026-10-13).
  const needsLeadEntry = storedDepth === undefined || !storedRoot;
  const lineage = lineageUnder({
    sessionKey,
    leadKey: lead,
    leadEntry: needsLeadEntry ? (readLeadEntryFromStore(lead) ?? null) : null,
    read: needsLeadEntry ? readLeadEntryFromStore : undefined,
  });
  if (!lineage.isHelper) {
    // A team-excluded chat -- a scheduled or flow run, an API chat -- carries
    // `spawnedBy` and is still not in a team. Leave both stores untouched
    // rather than stamping a lineage the team rules would refuse anyway.
    return null;
  }

  const merged: SessionLineage = {
    leadKey: lineage.leadKey,
    rootKey: storedRoot ?? lineage.rootKey,
    depth: storedDepth !== undefined && storedDepth > 0 ? storedDepth : lineage.depth,
    isHelper: true,
  };
  const fields = lineageEntryFields(merged);
  params.entry.spawnDepth = fields.spawnDepth;
  params.entry.rootSessionKey = fields.rootSessionKey;
  return merged;
}

/**
 * Write the derived lineage onto the catalogue row.
 *
 * Called by the callers of the patch applier, AFTER the session store write has
 * committed: the projection is disposable and rebuildable, and projecting ahead
 * of a write that then fails would describe a row that does not exist.
 *
 * Best-effort by design. A catalogue that cannot be written costs a chat filed
 * as a lead until the bounded sweep reaches it, which is a display problem; a
 * throw here would fail the session write that already succeeded.
 */
export function projectSessionLineage(sessionKey: string, lineage: SessionLineage | null | undefined): void {
  if (!lineage?.isHelper) {
    return;
  }
  try {
    sessionIndexSetLineage(sessionKey, {
      leadKey: lineage.leadKey,
      rootKey: lineage.rootKey,
      depth: lineage.depth,
    });
  } catch (err) {
    log.warn(`lineage not projected for ${sessionKey}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
