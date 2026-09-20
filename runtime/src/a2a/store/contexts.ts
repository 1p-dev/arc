/**
 * Conversation rows: which local chat one A2A context belongs to.
 *
 * One responsibility, stated as a question: given a grant and a context id the
 * peer used, which chat on this instance is that, and may it still be reached.
 *
 * ONLY AN IMPORTER'S INITIATION CREATES ONE. `openA2aContext` is the single
 * writer that inserts, and it is called from the paths where a local actor
 * starts a conversation or where this instance admits a peer's first message to
 * an agent it published. The lookup used by the return path
 * (`findA2aContext`) never creates: `docs/conversations.md` requires an unknown
 * context arriving through the return path to fail closed, because it is not a
 * request to create a conversation.
 *
 * REVOKED AND DELETED ARE TERMINAL. `markA2aContextsRevoked` follows a grant's
 * revocation, and `markA2aContextDeleted` follows a chat's. Neither is reversed
 * here: a late reply must not recreate a deleted chat, and a re-approval mints a
 * new grant id and therefore a new context key.
 */

import { runEasyDbWrite } from "../../easy-db/database.js";
import { a2aContextKey, type A2aConversationRole } from "../conversation/correlation.js";
import { type A2aReturnRoute, serializeA2aReturnRoute } from "../conversation/return-route.js";
import { db, type Row, rowToContext } from "./rows.js";
import type { A2aContext, A2aContextState } from "./types.js";

export function getA2aContext(contextKey: string): A2aContext | null {
  const row = db().prepare("SELECT * FROM a2a_contexts WHERE context_key = ?").get(contextKey) as Row | undefined;
  return row ? rowToContext(row) : null;
}

/**
 * The conversation for one grant and one peer context id, or null.
 *
 * The grant is half the key, which is what keeps two reciprocal grants that
 * chose the same context id apart. A caller holding only a bare context id
 * cannot ask this question, and that is deliberate.
 */
export function findA2aContext(params: { grantId: string; peerContextId: string }): A2aContext | null {
  return getA2aContext(a2aContextKey(params.grantId, params.peerContextId));
}

/** Every conversation on one grant, oldest first. */
export function listA2aContextsForGrant(grantId: string): A2aContext[] {
  const rows = db()
    .prepare("SELECT * FROM a2a_contexts WHERE grant_id = ? ORDER BY created_at ASC")
    .all(grantId) as Row[];
  return rows.flatMap((row) => {
    const context = rowToContext(row);
    return context ? [context] : [];
  });
}

/** Every conversation whose local chat is this one, oldest first. */
export function listA2aContextsForSession(localSessionKey: string): A2aContext[] {
  const rows = db()
    .prepare("SELECT * FROM a2a_contexts WHERE local_session_key = ? ORDER BY created_at ASC")
    .all(localSessionKey) as Row[];
  return rows.flatMap((row) => {
    const context = rowToContext(row);
    return context ? [context] : [];
  });
}

export type OpenA2aContextParams = {
  grantId: string;
  role: A2aConversationRole;
  peerContextId: string;
  localSessionKey: string;
  localAgentId: string;
  localProjectId?: string;
  returnRoute: A2aReturnRoute;
  now?: () => number;
};

/**
 * Open a conversation, or return the one that is already open.
 *
 * Idempotent on `(grantId, peerContextId)`: a retried initiation finds the
 * existing row rather than minting a second, which is what keeps one chat per
 * conversation across a transport retry. It deliberately does NOT reopen a
 * revoked or deleted row and does not rewrite the frozen return route of a live
 * one -- both would be a late caller redirecting a conversation that already has
 * a destination.
 */
export async function openA2aContext(params: OpenA2aContextParams): Promise<A2aContext> {
  const existing = findA2aContext({ grantId: params.grantId, peerContextId: params.peerContextId });
  if (existing) {
    return existing;
  }
  const now = (params.now ?? Date.now)();
  const contextKey = a2aContextKey(params.grantId, params.peerContextId);
  const returnRouteJson = serializeA2aReturnRoute(params.returnRoute);
  await runEasyDbWrite(() =>
    db()
      .prepare(
        `INSERT INTO a2a_contexts
           (context_key, grant_id, role, peer_context_id, local_session_key, local_agent_id,
            local_project_id, return_route_json, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(
        contextKey,
        params.grantId,
        params.role,
        params.peerContextId,
        params.localSessionKey,
        params.localAgentId,
        params.localProjectId ?? null,
        returnRouteJson,
        now,
        now,
      ),
  );
  return {
    contextKey,
    grantId: params.grantId,
    role: params.role,
    peerContextId: params.peerContextId,
    localSessionKey: params.localSessionKey,
    localAgentId: params.localAgentId,
    localProjectId: params.localProjectId,
    returnRoute: params.returnRoute,
    state: "active",
    createdAtMs: now,
    updatedAtMs: now,
  };
}

async function setState(contextKey: string, state: A2aContextState, now: () => number): Promise<A2aContext | null> {
  const at = now();
  await runEasyDbWrite(() =>
    db()
      .prepare("UPDATE a2a_contexts SET state = ?, updated_at = ? WHERE context_key = ? AND state = 'active'")
      .run(state, at, contextKey),
  );
  return getA2aContext(contextKey);
}

/** The conversation's chat is gone. Terminal: a late reply cannot recreate it. */
export async function markA2aContextDeleted(contextKey: string, now: () => number = Date.now): Promise<A2aContext | null> {
  return await setState(contextKey, "deleted", now);
}

/**
 * Every live conversation on a revoked grant stops.
 *
 * Called from `revokeA2aGrant` itself rather than beside one of its callers, so
 * a revocation reaches conversations in the same operator action whichever door
 * it came through -- the operator RPC, the roster removal, or a third caller
 * nobody has written yet. A deleted conversation stays deleted: the update
 * names `state = 'active'`, so revocation cannot overwrite the more specific
 * fact.
 */
export async function markA2aContextsRevoked(grantId: string, now: () => number = Date.now): Promise<number> {
  const at = now();
  const result = await runEasyDbWrite(() =>
    db()
      .prepare("UPDATE a2a_contexts SET state = 'revoked', updated_at = ? WHERE grant_id = ? AND state = 'active'")
      .run(at, grantId),
  );
  return Number(result.changes ?? 0);
}
