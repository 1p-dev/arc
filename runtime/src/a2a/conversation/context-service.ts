/**
 * The two ways a conversation is allowed to come into existence, and no third.
 *
 * `docs/conversations.md`: only the importing instance may initiate a new
 * external conversation under its grant, and receiving an unknown context
 * through the RETURN path fails closed because it is not a request to create
 * one. Those are two different callers, so they are two named functions here,
 * and the return path (`ingress.ts`) calls neither.
 *
 *   openA2aClientContext    a local actor opens a conversation with an agent we
 *                           imported; we are the client
 *   admitA2aServerContext   a peer's FIRST message reaches an agent we published
 *                           under an approved grant; we are the server
 *
 * THE ROLE IS DERIVED, NEVER PASSED. A grant's direction already says which way
 * the authority points: `import` means we may call the peer, `export` means the
 * peer may call us. Taking the role as an argument would let a caller open a
 * client conversation on an export grant, which is a conversation nobody is
 * authorised to start.
 *
 * A CALLER'S PROJECT ID IS NOT LOCAL AUTHORITY. `docs/architecture.md`: each
 * instance owns its project ids and the publishing side selects the approved
 * local scope. The project stored on the row is this instance's choice, passed
 * by the local caller, and nothing reads it off the wire.
 *
 * ADMISSION ALSO BRINGS THE CHAT INTO BEING. `admitA2aServerContext` is the one
 * inbound path allowed to create anything, so it is where the published agent's
 * local chat is created if it does not exist yet (`local-chat.ts`). Without
 * that the conversation's FIRST message found no session record, the queue
 * refused it, and the ingress read that refusal as the chat having been
 * deleted -- so hosting a conversation killed it on arrival.
 */

import crypto from "node:crypto";
import {
  A2A_INCOMING_GRANT_DIRECTION,
  A2A_OUTGOING_GRANT_DIRECTION,
  isA2aGrantUsable,
} from "../../canon/a2a-grant-state.js";
import { findA2aContext, openA2aContext } from "../store/contexts.js";
import { getA2aGrant } from "../store/grants.js";
import type { A2aContext } from "../store/types.js";
import { ensureA2aLocalChat, type EnsureA2aLocalChatDeps } from "./local-chat.js";
import type { A2aExchangeRefusal } from "./native-state.js";
import type { A2aReturnRoute } from "./return-route.js";

export type A2aContextOpenResult =
  | { ok: true; context: A2aContext; created: boolean }
  | { ok: false; reason: A2aExchangeRefusal; detail?: string };

type OpenParams = {
  grantId: string;
  localSessionKey: string;
  localAgentId: string;
  localProjectId?: string;
  returnRoute: A2aReturnRoute;
  now?: () => number;
};

/**
 * A conversation that has ended stays ended.
 *
 * `openA2aContext` returns whatever row exists, whatever its state, because the
 * store's job is to be truthful rather than to judge. The judgement is here: a
 * late message for a deleted chat must not recreate it (`docs/conversations.md`
 * forbids that by name), and a revoked conversation is not reopened by traffic.
 */
function endedContextRefusal(existing: A2aContext | null): Extract<A2aContextOpenResult, { ok: false }> | null {
  if (!existing || existing.state === "active") {
    return null;
  }
  return { ok: false, reason: existing.state === "deleted" ? "chat_deleted" : "grant_revoked" };
}

function grantRefusal(grantId: string): Extract<A2aContextOpenResult, { ok: false }> | null {
  const grant = getA2aGrant(grantId);
  if (!grant) {
    return { ok: false, reason: "unknown_grant" };
  }
  if (!isA2aGrantUsable(grant.state)) {
    return { ok: false, reason: grant.state === "revoked" ? "grant_revoked" : "grant_pending" };
  }
  return null;
}

/**
 * Open a conversation with an agent this instance imported.
 *
 * `peerContextId` is minted here when the caller does not supply one, because
 * the initiating side names the context. A deliberate new chat passes no id and
 * gets a new conversation; `docs/conversations.md` requires that separate chats
 * with the same remote agent do not merge, and a fresh id is how that holds.
 */
export async function openA2aClientContext(
  params: OpenParams & { peerContextId?: string },
): Promise<A2aContextOpenResult> {
  const refused = grantRefusal(params.grantId);
  if (refused) {
    return refused;
  }
  const grant = getA2aGrant(params.grantId);
  if (grant?.direction !== A2A_OUTGOING_GRANT_DIRECTION) {
    return {
      ok: false,
      reason: "unknown_grant",
      detail: `grant ${params.grantId} does not authorise this instance to call a peer`,
    };
  }
  const peerContextId = params.peerContextId?.trim() || crypto.randomUUID();
  const existing = findA2aContext({ grantId: params.grantId, peerContextId });
  const ended = endedContextRefusal(existing);
  if (ended) {
    return ended;
  }
  const context = await openA2aContext({
    grantId: params.grantId,
    role: "client",
    peerContextId,
    localSessionKey: params.localSessionKey,
    localAgentId: params.localAgentId,
    ...(params.localProjectId ? { localProjectId: params.localProjectId } : {}),
    returnRoute: params.returnRoute,
    ...(params.now ? { now: params.now } : {}),
  });
  return { ok: true, context, created: !existing };
}

/**
 * Admit a peer's first message to an agent this instance published.
 *
 * The ONLY inbound path that may create a row, and it exists because the
 * importer's initiation is what created the conversation -- this side is
 * recording it. Every later message goes through `ingress.ts`, which looks up
 * and never creates, so a context that was never admitted stays unknown.
 *
 * Idempotent: a retried first message finds the row rather than minting a second
 * chat for one conversation.
 */
export async function admitA2aServerContext(
  params: OpenParams & { peerContextId: string; chatDeps?: Partial<EnsureA2aLocalChatDeps> },
): Promise<A2aContextOpenResult> {
  const refused = grantRefusal(params.grantId);
  if (refused) {
    return refused;
  }
  const grant = getA2aGrant(params.grantId);
  if (grant?.direction !== A2A_INCOMING_GRANT_DIRECTION) {
    return {
      ok: false,
      reason: "unknown_grant",
      detail: `grant ${params.grantId} does not authorise a peer to reach this instance`,
    };
  }
  const peerContextId = params.peerContextId.trim();
  if (!peerContextId) {
    return { ok: false, reason: "unknown_context", detail: "the peer sent no context id" };
  }
  const existing = findA2aContext({ grantId: params.grantId, peerContextId });
  const ended = endedContextRefusal(existing);
  if (ended) {
    return ended;
  }
  // The chat FIRST, so a conversation row never points at a chat that does not
  // exist. Both halves are idempotent, so a retried first message finds both.
  await ensureA2aLocalChat(
    {
      sessionKey: params.localSessionKey,
      agentId: params.localAgentId,
      ...(params.localProjectId ? { projectId: params.localProjectId } : {}),
    },
    params.chatDeps ?? {},
  );
  const context = await openA2aContext({
    grantId: params.grantId,
    role: "server",
    peerContextId,
    localSessionKey: params.localSessionKey,
    localAgentId: params.localAgentId,
    ...(params.localProjectId ? { localProjectId: params.localProjectId } : {}),
    returnRoute: params.returnRoute,
    ...(params.now ? { now: params.now } : {}),
  });
  return { ok: true, context, created: !existing };
}
