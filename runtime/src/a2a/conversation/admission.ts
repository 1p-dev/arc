/**
 * Where an importer-initiated conversation lands on the hosting side.
 *
 * The route knows a peer is authorised and which agent it published; it does
 * not know, and must not decide, which local chat the conversation belongs in.
 * That is a native decision -- the chat, its project and its destination are
 * this instance's, and `transport/server-handler.ts` deliberately has no
 * default for it. This module is that decision, and it is the function the
 * route's `admitContext` takes.
 *
 * ONE CHAT PER CONVERSATION, AND NEVER THE OPERATOR'S OWN. A peer's
 * conversation gets a chat of its own rather than the published agent's `main`,
 * which belongs to the local human: `docs/access.md` says publishing an agent
 * does not expose existing chats, and `docs/conversations.md` requires separate
 * chats with one remote agent not to merge. The key is derived from the
 * conversation, so a retried first message finds the chat it already made
 * rather than minting a second -- the row and the chat are both idempotent, but
 * only a DERIVED key makes them idempotent together.
 *
 * NO PEER SPELLING IN A LOCAL KEY. The suffix is a digest of the conversation
 * key, not the peer's context id: a peer chooses that id, and a chat key is a
 * local identifier that ends up in a path, a lane name and a log line.
 *
 * THE PROJECT IS THE PUBLISHER'S. `docs/access.md` keeps each remote
 * conversation scoped to its connection, agent and local project, and
 * `docs/architecture.md` says the publishing side selects the approved local
 * scope. Nothing reads a project off the wire. Until the publication row
 * carries one, the instance's default answers, through the same resolver every
 * unstamped chat already resolves through.
 */

import { getProject } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { listA2aContextsForSession } from "../store/contexts.js";
import { getA2aGrant } from "../store/grants.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import type { A2aContext, A2aPublishedAgent } from "../store/types.js";
import { admitA2aServerContext } from "./context-service.js";
import { a2aContextKey } from "./correlation.js";
import { a2aHostedSessionKey } from "./hosted-session-key.js";
import { isA2aHostedSessionKeyShape } from "./hosted-turn.js";
import type { EnsureA2aLocalChatDeps } from "./local-chat.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "./return-route.js";

/**
 * What the route knows about an authenticated call.
 *
 * Structurally the transport's `A2aAuthorizedCall` and deliberately declared
 * here: `conversation/` must not import from `transport/`, which is where the
 * SDK edge lives, and this only needs the four facts the grant already proved.
 */
export type A2aAdmissionCall = {
  grantId: string;
  /** The local agent the grant executes. Derived from the grant, never a body. */
  localAgentId: string;
};

export type A2aAdmissionDeps = {
  chatDeps?: Partial<EnsureA2aLocalChatDeps>;
  now?: () => number;
};

/** The chat one hosted conversation opens. Its owner is the leaf `hosted-session-key.ts`. */
export { a2aHostedSessionKey };

/**
 * Is somebody on another instance in this chat now: does it hold a live
 * conversation a PEER started?
 *
 * A FACT ABOUT THE CHAT, AND ONLY THAT. A chat can hold several conversations
 * (a team room), so this answers yes or no and hands out none of them: there
 * is no "the conversation" of a room, and a caller that wanted one for a
 * message (whom a send goes to, which task a reply rides) must pick that
 * message's own from `listA2aHostedConversations`. It returned the first one
 * until the team room's audit (`lanes/tr3.md`), and every caller only asked
 * whether there was one.
 *
 * `chat.send` asks this of every message, so the key's shape is tested before
 * the store is: only this module mints a hosted key, so any other shape is
 * answered without a query and the instance's ordinary chats pay nothing. The
 * shape has ONE test, `isA2aHostedSessionKeyShape` (`hosted-turn.ts`).
 *
 * `server` is our role when the peer called us, and it is fixed for the
 * conversation's life, so this cannot confuse the hosting side's chat with an
 * importer's direct chat -- those are `client` and live under the imported
 * agent's own id.
 */
export function isA2aHostedChat(sessionKey: string): boolean {
  return listA2aHostedConversations(sessionKey).length > 0;
}

/**
 * EVERY live conversation peers started in this chat, oldest first. A chat can
 * hold several (a team room), so "is this chat hosted" asks whether there is
 * any (`isA2aHostedChat`), and anything about ONE message (whom a send goes to,
 * which task a reply rides) must pick its own from here, never the first.
 */
export function listA2aHostedConversations(sessionKey: string): A2aContext[] {
  if (!isA2aHostedSessionKeyShape(sessionKey)) {
    return [];
  }
  return listA2aContextsForSession(sessionKey).filter(
    (context) => context.role === "server" && context.state === "active",
  );
}

/**
 * Which project a hosted conversation belongs to.
 *
 * The publisher's choice when the publication carries one, and the instance's
 * default otherwise -- which is what `projects/store.ts` answers for any chat
 * with no assignment, so stamping it keeps the catalogue row and that resolver
 * saying the same thing rather than one of them guessing.
 *
 * `A2aPublishedAgent.projectId` is `{01}`'s column, and its own docstring says
 * absent means the default, resolved at READ time so a publication made before
 * a default existed does not carry a stale id. This is that read.
 *
 * A PROJECT THAT HAS SINCE BEEN DELETED IS THE DEFAULT TOO. Nothing clears the
 * column when a project goes, and stamping a chat into a project that does not
 * exist throws (`project_not_found`), so every new conversation with that agent,
 * paired or through a public link, failed at admission. Everything else in a
 * deleted project moves to the default one, and this is the same rule.
 */
export function resolveA2aHostedProjectId(publication: A2aPublishedAgent | null | undefined): string {
  const chosen = publication?.projectId?.trim();
  return chosen && getProject(chosen) ? chosen : DEFAULT_PROJECT_ID;
}

/**
 * Admit a peer's first message to an agent this instance published.
 *
 * Returns the conversation, or null when it may not be opened -- a revoked or
 * pending grant, a grant pointing the wrong way, or a conversation that has
 * already ended. Null rather than a reason: the route answers a peer with one
 * word for every cause of "no such conversation", and which one it was is a log
 * line on this side, not a reply.
 */
export async function admitA2aHostedContext(
  params: { call: A2aAdmissionCall; peerContextId: string },
  deps: A2aAdmissionDeps = {},
): Promise<A2aContext | null> {
  const grant = getA2aGrant(params.call.grantId);
  if (!grant) {
    return null;
  }
  const contextKey = a2aContextKey(params.call.grantId, params.peerContextId);
  const opened = await admitA2aServerContext({
    grantId: params.call.grantId,
    peerContextId: params.peerContextId,
    localSessionKey: a2aHostedSessionKey({ localAgentId: params.call.localAgentId, contextKey }),
    localAgentId: params.call.localAgentId,
    localProjectId: resolveA2aHostedProjectId(getA2aPublishedAgent(grant.publicationId)),
    // A hosted conversation has no external destination: the peer is reached
    // back over A2A, not over a channel, so an idle queued turn answers in the
    // chat and the transport carries the reply.
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    ...(deps.chatDeps ? { chatDeps: deps.chatDeps } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });
  return opened.ok ? opened.context : null;
}
