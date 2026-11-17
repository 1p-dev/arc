import { useContext, useSyncExternalStore } from "react";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import type { SessionGroupMemberRow } from "@/monitors/hooks";

/**
 * What a team read has already told this browser about a session: its
 * position's label, its title and description, its place in an arc's
 * divisions, whether it is an arc's main chat, and the operator's go-ahead on
 * the arc it leads.
 *
 * A team-chat card names two sessions by key and nothing more, while the rows
 * that say who they are already arrive for the strip, the sidebar and the tree
 * (`useSessionTeam`, `session_team.tree`). Those reads leave the facts here, by
 * session key, and a card reads them with no request of its own. A session no
 * read has returned is unknown, and its card says what it said before.
 *
 * Kept per gateway client, since a key names a session on one installation.
 */
export type KnownSession = Pick<
  SessionGroupMemberRow,
  "label" | "displayName" | "description" | "sessionRole" | "arcTeam" | "arcTeamsLed" | "arcApprovedAt" | "arcMain"
>;

/** Sessions kept per gateway; past it the ones heard of longest ago go first. */
const MAX_KNOWN_SESSIONS = 2000;

const known = new WeakMap<GatewayClient, Map<string, KnownSession>>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Keep what these rows say. A row that says what is already held changes
 * nothing, so no card repaints. A row that says nothing of `arcMain` leaves
 * what is held: only a read of the top chat looks, and the read of a chat
 * below it lists the top without having looked.
 */
export function rememberSessions(gw: GatewayClient, rows: readonly SessionGroupMemberRow[]): void {
  let sessions = known.get(gw);
  if (!sessions) {
    sessions = new Map();
    known.set(gw, sessions);
  }
  let changed = false;
  for (const row of rows) {
    const next: KnownSession = {
      label: row.label?.trim() || undefined,
      displayName: row.displayName?.trim() || undefined,
      description: row.description?.trim() || undefined,
      sessionRole: row.sessionRole?.trim() || undefined,
      arcTeam: row.arcTeam,
      arcTeamsLed: row.arcTeamsLed?.length ? row.arcTeamsLed : undefined,
      arcApprovedAt: typeof row.arcApprovedAt === "number" ? row.arcApprovedAt : undefined,
      arcMain: typeof row.arcMain === "boolean" ? row.arcMain : sessions.get(row.key)?.arcMain,
    };
    if (JSON.stringify(sessions.get(row.key)) === JSON.stringify(next)) continue;
    sessions.delete(row.key);
    sessions.set(row.key, next);
    changed = true;
  }
  for (const key of sessions.keys()) {
    if (sessions.size <= MAX_KNOWN_SESSIONS) break;
    sessions.delete(key);
  }
  if (changed) {
    for (const listener of listeners) listener();
  }
}

/**
 * Keep the go-ahead an `arc.approve` this browser sent just recorded, so the
 * chat shows it at once; the next team read says the same, from the row.
 */
export function rememberArcApproval(gw: GatewayClient, sessionKey: string, arcApprovedAt: number | undefined): void {
  const sessions = known.get(gw);
  const session = sessions?.get(sessionKey);
  if (!sessions || !session || session.arcApprovedAt === arcApprovedAt) return;
  sessions.set(sessionKey, { ...session, arcApprovedAt });
  for (const listener of listeners) listener();
}

export function useKnownSession(sessionKey: string | null | undefined): KnownSession | undefined {
  const gw = useContext(GatewayContext);
  return useSyncExternalStore(subscribe, () => (sessionKey ? known.get(gw)?.get(sessionKey) : undefined));
}
