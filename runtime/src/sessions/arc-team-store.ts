import { loadConfig } from "../config/config.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { readArcTeamPlace, type ArcStartPlacement, type ArcTeamEntryReader, type ArcTeamPlace } from "./arc-team.js";
import { lineageFromEntry } from "./session-lineage.js";
import { listEverySessionBelow, MAX_SUBTREE_DEPTH } from "./session-subtree.js";

/**
 * Where arc's teams are kept: on each session's own row in the session store
 * (`config/sessions/types.ts`, `arcTeam`, `arcRole`, `arcTeamsLed`), so a
 * lookup is a point read and survives a restart. The rules are `arc-team.ts`.
 *
 * Writes go through the store's partial update, which reads the row fresh
 * under the lock and merges only these fields, so a write made during the
 * session's own turn is not undone by that turn's end (`merge-load-state.ts`).
 */

/** One row, by point query (the per-turn lookup the journal already uses). */
export const readArcTeamEntryFromStore: ArcTeamEntryReader = (sessionKey) => loadSessionEntry(sessionKey).entry;

/** A session's place among the teams, from the store. */
export function readArcTeamPlaceFromStore(sessionKey: string): ArcTeamPlace | null {
  return readArcTeamPlace(sessionKey, readArcTeamEntryFromStore);
}

function storePathOf(sessionKey: string): string {
  return resolveStorePath(loadConfig().session?.store, { agentId: parseAgentSessionKey(sessionKey)?.agentId });
}

/** Give a new session its team, its role and, for a replacement, the team its position leads. False when the store has no row for it. */
export async function writeArcTeam(params: { sessionKey: string } & ArcStartPlacement): Promise<boolean> {
  const written = await SessionStore.update(storePathOf(params.sessionKey), params.sessionKey, async () => ({
    ...(params.team ? { arcTeam: params.team } : {}),
    ...(params.role ? { arcRole: params.role } : {}),
    ...(params.teamsLed ? { arcTeamsLed: params.teamsLed } : {}),
  }));
  return written !== null;
}

/** Record that a session leads `team`, unless it already leads one: a session leads one team. */
export async function recordArcTeamLed(params: { sessionKey: string; team: string }): Promise<void> {
  await SessionStore.update(storePathOf(params.sessionKey), params.sessionKey, async (entry) =>
    entry.arcTeamsLed?.length ? null : { arcTeamsLed: [params.team] },
  );
}

/**
 * The session in `sessionKey`'s tree that already leads `team`, or null. Team
 * ids are kept apart within a tree, which is an arc: the session store holds
 * the led team inside each row's document, with no index across the
 * installation, so this reads the tree through the chat catalogue's indexed
 * range (`listEverySessionBelow`), once, when a team is founded.
 */
export function findArcTeamLeadInTree(params: { sessionKey: string; team: string }): string | null {
  const entry = readArcTeamEntryFromStore(params.sessionKey);
  const rootKey = lineageFromEntry(params.sessionKey, entry, readArcTeamEntryFromStore).rootKey;
  if (readArcTeamEntryFromStore(rootKey)?.arcTeamsLed?.includes(params.team)) {
    return rootKey;
  }
  for (const page of listEverySessionBelow({ sessionKey: rootKey, maxDepth: MAX_SUBTREE_DEPTH })) {
    const lead = page.find((node) => node.teamsLed?.includes(params.team));
    if (lead) {
      return lead.key;
    }
  }
  return null;
}
