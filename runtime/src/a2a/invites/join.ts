/**
 * Joining a chat another installation hosts, from the side that holds a grant.
 *
 * A join opens a NEW conversation with an agent this installation imported and
 * asks the host to place it in the chat the invite names. The first message
 * carries the invite's token in the Player One envelope and no words (`join` on the
 * wire envelope): joining is not speaking, so the host wakes nobody and answers
 * at once, with an acknowledgement or a refusal the person can act on.
 *
 * THE TOKEN GOES OVER THE GRANT WE ALREADY HOLD, NOWHERE ELSE. The link names
 * an origin and an agent (`link.ts`); they select one of this installation's
 * own imports, and the token then travels only on that import's signed
 * transport, to the address its person approved at pairing. A link naming any
 * other place matches nothing here and is refused before anything leaves, so
 * a forged link cannot make this installation send a request anywhere.
 *
 * NOTHING IS WRITTEN HERE UNTIL THE HOST SAYS YES. The new conversation's id is
 * minted first and sent; the chat and the conversation row are made only once
 * the host has admitted the join, so a refused join leaves this installation as
 * it found it.
 *
 * WHICH CHAT, AND WHY. A person joining from the Connections page gets a NEW
 * direct chat with the imported agent, exactly what "new chat" with that agent
 * makes: it is theirs to open, and the room's answers are that agent's output,
 * projected there as in any direct chat. An agent joining through its tool
 * joins from the chat it is working in, the way its `teammate` consult works:
 * the room's answers come back to it as input, and what it sends with
 * `teammate` to that agent lands in the room. A chat that already talks to that
 * agent is refused rather than given a second conversation, because a send
 * from it could then only guess which of the two it meant.
 */

import { randomUUID } from "node:crypto";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { openA2aClientContext } from "../conversation/context-service.js";
import { ensureA2aImportedChat } from "../conversation/local-chat.js";
import { resolveA2aOutboundAuthor } from "../conversation/outbound.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { normalizeA2aOrigin } from "../origin.js";
import { authorizeA2aPairingManagement, type A2aPairingCaller } from "../pairing/authz.js";
import { resolveImportedA2aTarget, type A2aImportedTarget } from "../service.js";
import { listA2aContextsForSession } from "../store/contexts.js";
import { listA2aImportedAgents } from "../store/grants.js";
import { getA2aTransport } from "../transport/types.js";
import { a2aChatJoinHostRefusalIn, type A2aChatJoinRefusal } from "./join-refusals.js";
import { parseA2aChatJoinUrl, type A2aChatJoinLink } from "./link.js";

const log = createSubsystemLogger("a2a-conversation");

/** Where the joined conversation lives here. See the header. */
export type A2aChatJoinFrom =
  /** A new direct chat with the imported agent, for a person. */
  | { kind: "new_direct_chat" }
  /** The chat an agent is working in, for the agent tool. */
  | { kind: "local_agent"; sessionKey: string; localAgentId: string; agentDisplayName?: string };

export type A2aChatJoinResult =
  | {
      ok: true;
      /** The chat here that now holds the conversation. */
      sessionKey: string;
      /** The imported agent the room belongs to, as this installation names it. */
      importedAgentId: string;
      /** The name the host's share card gave that agent, when it gave one. */
      agentName?: string;
    }
  | { ok: false; reason: A2aChatJoinRefusal | "missing_scope"; detail?: string };

export type A2aChatJoinDeps = {
  now?: () => number;
};

/**
 * The import a link names: the same origin, the same agent, and ours.
 *
 * Every registration whose chain resolves, compared on the normalised origin
 * of the address its person approved and on the host's agent id. Nothing the
 * link says is used for anything but this comparison.
 */
function importNamedBy(link: A2aChatJoinLink): A2aImportedTarget | null {
  for (const row of listA2aImportedAgents()) {
    const resolved = resolveImportedA2aTarget(row.localAgentId);
    if (!resolved.ok) {
      continue;
    }
    const publication = resolved.target.publication;
    if (publication.hostAgentId === link.hostAgentId && normalizeA2aOrigin(publication.cardUrl) === link.origin) {
      return resolved.target;
    }
  }
  return null;
}

function refused(reason: A2aChatJoinRefusal | "missing_scope", detail?: string): A2aChatJoinResult {
  // No token and no link in this line, ever: the link carries the token.
  log.info(`evt=a2a_chat_join side=joiner outcome=refused reason=${reason}`);
  return { ok: false, reason, ...(detail ? { detail } : {}) };
}

export async function joinA2aChat(params: {
  link: string;
  /** Management, like publishing: a person needs the pairing scope, an agent its operator's authority. */
  caller: A2aPairingCaller;
  from: A2aChatJoinFrom;
  /** Who is joining, for the author the host names in its "joined" line. */
  provenance?: InputProvenance;
  deps?: A2aChatJoinDeps;
}): Promise<A2aChatJoinResult> {
  if (!authorizeA2aPairingManagement(params.caller).ok) {
    return refused("missing_scope");
  }
  const link = parseA2aChatJoinUrl(params.link);
  if (!link) {
    return refused("bad_join_link");
  }
  const target = importNamedBy(link);
  if (!target) {
    return refused(
      "join_no_grant",
      "no agent in this installation's roster is the one that link names; an invite gives no access, so pair with it first",
    );
  }
  if (!target.dispatchable) {
    return refused("join_no_grant", target.reason);
  }
  // Bound, because the target is dispatchable (`resolveImportedA2aTarget` asks
  // the same binding); asked again rather than asserted.
  const transport = getA2aTransport();
  if (!transport) {
    return refused("join_unconfirmed", "nothing in this process can reach another installation");
  }
  const grantId = target.grant.grantId;

  if (params.from.kind === "local_agent") {
    const sessionKey = params.from.sessionKey;
    const conversing = listA2aContextsForSession(sessionKey).some(
      (context) => context.grantId === grantId && context.state === "active" && context.role === "client",
    );
    if (conversing) {
      return refused("already_in_conversation");
    }
  }

  const from = params.from;
  const sessionKey = from.kind === "local_agent" ? from.sessionKey : `agent:${target.localAgentId}:aa:${randomUUID()}`;
  const peerContextId = randomUUID();
  const sent = await transport.send({
    correlation: { kind: "initiating_request", grantId, peerContextId, messageId: randomUUID() },
    text: "",
    author: resolveA2aOutboundAuthor({
      ...(params.provenance ? { provenance: params.provenance } : {}),
      ...(from.kind === "local_agent"
        ? {
            agentId: from.localAgentId,
            ...(from.agentDisplayName ? { agentDisplayName: from.agentDisplayName } : {}),
          }
        : {}),
    }),
    join: link.token,
  });

  if (sent.status === "refused") {
    const hostSaid = a2aChatJoinHostRefusalIn(sent.detail);
    if (hostSaid) {
      return refused(hostSaid);
    }
    return refused(
      sent.reason === "grant_not_usable" ? "join_no_grant" : "join_unconfirmed",
      sent.detail ?? sent.reason,
    );
  }
  // ONLY AN ACKNOWLEDGEMENT IS A JOIN. A host that admitted it answers a bare
  // message; a task is a host that took the message as an ordinary first turn
  // (one that does not know what a join is), which placed nobody in the room.
  if (sent.status !== "accepted" || sent.peerTaskId !== undefined || sent.taskState !== undefined) {
    return refused(
      "join_unconfirmed",
      sent.status === "uncertain" ? sent.detail : "the other installation did not acknowledge a join",
    );
  }

  if (from.kind === "new_direct_chat") {
    await ensureA2aImportedChat({ sessionKey, agentId: target.localAgentId });
  }
  const opened = await openA2aClientContext({
    grantId,
    peerContextId,
    localSessionKey: sessionKey,
    localAgentId: from.kind === "local_agent" ? from.localAgentId : target.localAgentId,
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    ...(params.deps?.now ? { now: params.deps.now } : {}),
  });
  if (!opened.ok) {
    // The host placed us and the grant ended in between. Said, not hidden.
    return refused("join_no_grant", opened.reason);
  }
  log.info(`evt=a2a_chat_join side=joiner outcome=joined context=${opened.context.contextKey}`);
  return {
    ok: true,
    sessionKey,
    importedAgentId: target.localAgentId,
    ...(target.publication.displayName ? { agentName: target.publication.displayName } : {}),
  };
}
