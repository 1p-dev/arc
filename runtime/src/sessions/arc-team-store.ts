import { emitArcChanged } from "../arc-live/events.js";
import { loadConfig } from "../config/config.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { readArcTeamPlace, type ArcStartPlacement, type ArcTeamFields, type ArcTeamPlace } from "./arc-team.js";
import { lineageFromEntry } from "./session-lineage.js";
import { MANAGER_ROLE } from "./session-role.js";
import { listEverySessionBelow, MAX_SUBTREE_DEPTH } from "./session-subtree.js";

/**
 * Where arc's teams are kept: on each session's own row in the session store
 * (`config/sessions/types.ts`, `arcTeam`, `role`, `arcTeamsLed`), so a
 * lookup is a point read and survives a restart. The rules are `arc-team.ts`.
 *
 * Writes go through the store's partial update, which reads the row fresh
 * under the lock and merges only these fields, so a write made during the
 * session's own turn is not undone by that turn's end (`merge-load-state.ts`).
 */

/** One row, by point query (the per-turn lookup the journal already uses). */
export function readArcTeamEntryFromStore(sessionKey: string): ArcTeamFields | null | undefined {
  return loadSessionEntry(sessionKey).entry;
}

/** A session's place among the teams, from the store. */
export function readArcTeamPlaceFromStore(sessionKey: string): ArcTeamPlace | null {
  return readArcTeamPlace(sessionKey, readArcTeamEntryFromStore);
}

function storePathOf(sessionKey: string): string {
  return resolveStorePath(loadConfig().session?.store, { agentId: parseAgentSessionKey(sessionKey)?.agentId });
}

/** Give a new session its division, its role and the division it leads: one it was started to found, or a replacement's position's. False when the store has no row for it. */
export async function writeArcTeam(params: { sessionKey: string } & ArcStartPlacement): Promise<boolean> {
  const written = await SessionStore.update(storePathOf(params.sessionKey), params.sessionKey, async () => ({
    ...(params.team ? { arcTeam: params.team } : {}),
    ...(params.role ? { role: params.role } : {}),
    ...(params.teamsLed ? { arcTeamsLed: params.teamsLed } : {}),
  }));
  const divisionIds = [...new Set([...(params.team ? [params.team] : []), ...(params.teamsLed ?? [])])];
  if (written !== null && divisionIds.length > 0) {
    // A page showing the arc live places the session (`arc-live/events.ts`).
    emitArcChanged({ what: "division", sessionKey: params.sessionKey, divisionIds, reason: "placed" });
  }
  return written !== null;
}

/** The top of `sessionKey`'s tree, which is an arc: team ids are kept apart within it. */
function arcRootKeyOf(sessionKey: string): string {
  const entry = readArcTeamEntryFromStore(sessionKey);
  return lineageFromEntry(sessionKey, entry, readArcTeamEntryFromStore).rootKey;
}

/**
 * The session in `sessionKey`'s tree that already leads `team`, or null. Team
 * ids are kept apart within a tree, which is an arc: the session store holds
 * the led team inside each row's document, with no index across the
 * installation, so this reads the tree through the chat catalogue's indexed
 * range (`listEverySessionBelow`), once, when a team is founded.
 */
export function findArcTeamLeadInTree(params: { sessionKey: string; team: string }): string | null {
  const rootKey = arcRootKeyOf(params.sessionKey);
  if (readArcTeamEntryFromStore(rootKey)?.arcTeamsLed?.includes(params.team)) {
    return rootKey;
  }
  for (const page of listEverySessionBelow({ sessionKey: rootKey, maxDepth: MAX_SUBTREE_DEPTH })) {
    const lead = page.find((node) => node.divisionsLed?.includes(params.team));
    if (lead) {
      return lead.key;
    }
  }
  return null;
}

/**
 * Whether `sessionKey` is in an arc: some session in its tree, from the chat at
 * the top, is placed in a division. The management chat is in one though it
 * leads no division itself, and so is any session below it, a helper beside the
 * divisions included; a tree with no division in it is a plain chat's, and is
 * in none. Read from the top, a division being the first thing a tree grows, so
 * an arc ends the scan at its first page.
 */
export function isSessionInArcTree(sessionKey: string): boolean {
  const rootKey = arcRootKeyOf(sessionKey);
  const placed = (key: string) => {
    const row = readArcTeamEntryFromStore(key);
    return Boolean(row?.arcTeam || row?.arcTeamsLed?.length);
  };
  if (placed(sessionKey) || placed(rootKey)) {
    return true;
  }
  for (const page of listEverySessionBelow({ sessionKey: rootKey, maxDepth: MAX_SUBTREE_DEPTH })) {
    if (page.some((node) => node.division || node.divisionsLed?.length)) {
      return true;
    }
  }
  return false;
}

/**
 * The managers of `team` in `sessionKey`'s tree that do not lead it: a
 * division's co-managers, `arcTeam: team` and `role: manager` with no
 * `arcTeamsLed` for it (a division may have several managers, the main manager
 * above it giving each; `arc-team.ts`). Nearest the top first, so the first
 * that is alive is the one a move into the division falls back to when its
 * lead has ended.
 */
export function listArcCoManagersInTree(params: { sessionKey: string; team: string }): string[] {
  const found: string[] = [];
  for (const page of listEverySessionBelow({
    sessionKey: arcRootKeyOf(params.sessionKey),
    maxDepth: MAX_SUBTREE_DEPTH,
  })) {
    for (const node of page) {
      if (node.division === params.team && node.role === MANAGER_ROLE && !node.divisionsLed?.includes(params.team)) {
        found.push(node.key);
      }
    }
  }
  return found;
}
