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

import crypto from "node:crypto";
import { runEasyDbWrite } from "../../easy-db/database.js";
import type { TeamChatCausalChain } from "../../sessions/team-chat.js";
import { a2aContextKey, type A2aConversationRole } from "../conversation/correlation.js";
import { advanceA2aHopChain, type A2aHopAdvance } from "../conversation/hop-guard.js";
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

/**
 * Does a live conversation on this grant belong to a chat other than this one?
 * One indexed probe (`idx_a2a_contexts_grant`), for the contact cleanup, which
 * keeps a party's contact while any other conversation with them lives.
 */
export function hasLiveA2aContextOnGrant(grantId: string, exceptSessionKey: string): boolean {
  return Boolean(
    db()
      .prepare("SELECT 1 FROM a2a_contexts WHERE grant_id = ? AND state = 'active' AND local_session_key != ? LIMIT 1")
      .get(grantId, exceptSessionKey),
  );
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
export async function markA2aContextDeleted(
  contextKey: string,
  now: () => number = Date.now,
): Promise<A2aContext | null> {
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

/**
 * Take one hop out of this conversation's causal chain, or refuse.
 *
 * THE OUTBOUND HALF OF THE BOUND. The inbound half is enforced where a message
 * arrives; this is what stops the reply going back out for ever. A sender calls
 * it, puts the chain it gets on `A2aOutboundMessage.chain`, and the transport
 * writes it into the envelope; a refusal is `hop_limit_exceeded`, the same
 * token and the same number a local exchange stops at, and the row is left
 * exactly as it was so a later human message can still start a fresh chain.
 *
 * Read-modify-write inside one easy.db write slot, and the UPDATE names the hop
 * it read, so two sends racing each other cannot both take hop N.
 */
export async function advanceA2aContextChain(
  contextKey: string,
  options: { newChainId?: () => string; now?: () => number } = {},
): Promise<A2aHopAdvance> {
  const newChainId = options.newChainId ?? crypto.randomUUID;
  const now = (options.now ?? Date.now)();
  const current = getA2aContext(contextKey)?.chain;
  const advanced = advanceA2aHopChain(current, newChainId);
  if (!advanced.ok) {
    return advanced;
  }
  const updated = await runEasyDbWrite(() =>
    db()
      .prepare(
        `UPDATE a2a_contexts
            SET chain_id = ?, chain_hop = ?, updated_at = ?
          WHERE context_key = ?
            AND state = 'active'
            AND COALESCE(chain_hop, 0) = ?`,
      )
      .run(advanced.chain.id, advanced.chain.hop, now, contextKey, current?.hop ?? 0),
  );
  if (Number(updated.changes ?? 0) === 0) {
    // Either the conversation has ended or another send took this hop first.
    // Re-reading and answering from the row is the truthful thing: a caller
    // that was beaten gets the refusal or the next hop, never a duplicate one.
    const after = getA2aContext(contextKey);
    return after?.state === "active"
      ? advanceA2aHopChain(after.chain, newChainId)
      : { ok: false, hop: advanced.chain.hop, limit: advanced.chain.hop };
  }
  return advanced;
}

/**
 * Record the chain a peer's message arrived on.
 *
 * ONLY EVER FORWARD WITHIN ONE CHAIN, AND A DIFFERENT CHAIN IS ADOPTED WHOLE.
 * A replayed or out-of-order message carrying a lower hop under the SAME
 * `chain_id` cannot rewind the count, which would hand a loop its budget back.
 * A message carrying a different `chain_id` is a different chain, and its hop
 * is taken as it stands.
 *
 * The adoption arm is the half that was missing, and without it a hosted
 * conversation died permanently. Only a PERSON mints a fresh chain -- a local
 * human's send resets the row and the advance that follows starts a new uuid
 * at hop one (`conversation/local-actor.ts`) -- and the hosting side has no
 * local human in its path at all, so nothing on that side could ever lower its
 * count. It climbed, per exchange, until the bound, and then every reply in
 * that conversation was refused `hop_limit_exceeded` for ever, about a loop
 * that had not happened. Found by the independent review of chunk B (F1).
 *
 * WHAT THIS TRUSTS, PLAINLY. The chain on the way in is the SENDER's
 * assertion: a peer that omits it is hop 1 by `advanceA2aHopChain`, and a peer
 * that rotates its chain id starts again here. That is the same limit
 * `conversation/hop-guard.ts` records for the inbound bound, and it is
 * inherent -- a causal chain across an untrusted boundary cannot be anything
 * but a claim. The bound is a loop guard between cooperating instances, not an
 * abuse control; what bounds an uncooperative peer is the per-grant budget the
 * route enforces (`http/protocol-route.ts`).
 *
 * A message with no chain says nothing and leaves the row alone -- absent
 * means a human broke it, and only `resetA2aContextChain` acts on that.
 */
export async function recordA2aContextChain(
  contextKey: string,
  chain: TeamChatCausalChain | undefined,
  now: () => number = Date.now,
): Promise<void> {
  if (!chain) {
    return;
  }
  const at = now();
  await runEasyDbWrite(() =>
    db()
      .prepare(
        `UPDATE a2a_contexts
            SET chain_id = ?, chain_hop = ?, updated_at = ?
          WHERE context_key = ?
            AND state = 'active'
            AND (COALESCE(chain_id, '') <> ? OR COALESCE(chain_hop, 0) < ?)`,
      )
      .run(chain.id, chain.hop, at, contextKey, chain.id, chain.hop),
  );
}

/**
 * A human broke the chain, so the next exchange starts a fresh one.
 *
 * `hop-guard.ts` states the rule: the loop this bounds is agents answering
 * agents, and a person in the path is the evidence that it is not that loop. A
 * local operator typing into a conversation's chat calls this before the send.
 */
export async function resetA2aContextChain(contextKey: string, now: () => number = Date.now): Promise<void> {
  const at = now();
  await runEasyDbWrite(() =>
    db()
      .prepare("UPDATE a2a_contexts SET chain_id = NULL, chain_hop = NULL, updated_at = ? WHERE context_key = ?")
      .run(at, contextKey),
  );
}

/**
 * Where the importer asked to be poked about this hosted conversation, or null.
 *
 * ITS OWN READ, NOT A FIELD ON `A2aContext`. The path is the importer's whole
 * authentication for the poke, so the address is kept off the object every
 * conversation caller holds and logs from. One reader, one writer.
 */
export function readA2aContextReplyPokeUrl(contextKey: string): string | null {
  const row = db()
    .prepare("SELECT reply_poke_url FROM a2a_contexts WHERE context_key = ? AND state = 'active'")
    .get(contextKey) as { reply_poke_url?: unknown } | undefined;
  return typeof row?.reply_poke_url === "string" && row.reply_poke_url ? row.reply_poke_url : null;
}

/**
 * Keep the address the latest send carried, or clear it.
 *
 * THE LATEST WINS AND NULL CLEARS, so every accepted send leaves the column
 * saying what that send said: an importer whose public address moved heals on
 * its next message, and one that stopped offering an address is not poked at
 * the old one.
 */
export async function recordA2aContextReplyPokeUrl(params: {
  contextKey: string;
  url: string | null;
  now?: () => number;
}): Promise<void> {
  const at = (params.now ?? Date.now)();
  await runEasyDbWrite(() =>
    db()
      .prepare(
        `UPDATE a2a_contexts
            SET reply_poke_url = ?, updated_at = ?
          WHERE context_key = ?
            AND role = 'server'
            AND COALESCE(reply_poke_url, '') <> COALESCE(?, '')`,
      )
      .run(params.url, at, params.contextKey, params.url),
  );
}
