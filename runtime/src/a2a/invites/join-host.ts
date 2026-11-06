/**
 * A join arriving at the host: place a new conversation in the invited chat,
 * or refuse it and make nothing.
 *
 * THE RULE (`private-repo/1p/plans/a2a-agent-sharing/sections/11-contacts.md`, "Team
 * room"): joining a specific chat is by an invite token bound to that chat and
 * published agent, usable only by an installation that already holds a live
 * grant for it. So the checks, in order, each refusing with nothing written:
 *
 *   the token's digest names an invite            else `join_invalid`
 *   the grant the signed request came on is live,
 *     paired (never a public link's), and for the
 *     invite's publication; the chat holds paired
 *     conversations only                          else `join_invalid`
 *   the conversation is new on that grant         else `join_invalid`
 *     (a retry of the same join is answered again and changes nothing)
 *   the invite is not revoked, expired or used up  else its own reason
 *   the chat is still there, and is that agent's   else `join_chat_gone`
 *
 * Then one use is taken (one conditional UPDATE, `store.ts`), the conversation
 * is admitted with `local_session_key` = the invited chat instead of a new
 * hosted chat of its own, the joiner is recorded as the chat's participant for
 * that conversation, and one typed line says who joined.
 *
 * NEVER A SILENT FALLBACK. A join that fails does not become an ordinary first
 * message in a chat of its own: the joiner asked for a room, and a private chat
 * they did not ask for, with them believing they are in the room, is the worst
 * answer available. It is refused and they are told why.
 *
 * ONE LINE IN THE JOURNAL PER JOIN OR REFUSAL, `evt=a2a_chat_join`, naming the
 * invite by its id and the conversation by its key. Never the token.
 */

import { isA2aGrantUsable } from "../../canon/a2a-grant-state.js";
import { readContactModelLabel } from "../../flowdown/runtime/contacts.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { appendSystemEntry } from "../../gateway/system-entry.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { resolveA2aHostedProjectId } from "../conversation/admission.js";
import { admitA2aServerContext } from "../conversation/context-service.js";
import { identifyA2aIngressSpeaker, type A2aIngressDeps } from "../conversation/ingress.js";
import type { EnsureA2aLocalChatDeps } from "../conversation/local-chat.js";
import { recordA2aConversationParticipant } from "../conversation/participants.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { hashA2aOpenServerSecret } from "../open/server-secret.js";
import { isA2aOpenGranteePeerId } from "../open/types.js";
import { findA2aContext } from "../store/contexts.js";
import { getA2aGrant } from "../store/grants.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import type { A2aContext } from "../store/types.js";
import type { A2aWireEnvelopeRead } from "../wire/envelope.js";
import { a2aChatHoldsOnlyPairedConversations } from "./invites.js";
import type { A2aChatJoinHostRefusal } from "./join-refusals.js";
import { a2aChatInviteState, findA2aChatInviteByDigest, getA2aChatInvite, takeA2aChatInviteUse } from "./store.js";

const log = createSubsystemLogger("a2a-conversation");

/** The system entry a join writes. One owner for the literal. */
export const A2A_CHAT_JOINED_ENTRY_TYPE = "a2a-chat-joined";

export type A2aChatJoinAdmission = {
  /** What the route proved: the grant, the agent it executes, the publication's name, the peer. */
  call: { grantId: string; localAgentId: string; publishedAgentName: string; peerId: string };
  peerContextId: string;
  peerMessageId: string;
  /** The invite's token, off the envelope. Hashed here and never kept. */
  joinToken: string;
  /** The joining message's envelope, for who is joining. */
  envelope: A2aWireEnvelopeRead;
};

export type A2aChatJoinAdmitted =
  | { ok: true; context: A2aContext; joined: boolean }
  | { ok: false; reason: A2aChatJoinHostRefusal; detail: string };

export type A2aChatJoinDeps = {
  now?: () => number;
  chatDeps?: Partial<EnsureA2aLocalChatDeps>;
  speaker?: Partial<Pick<A2aIngressDeps, "peerPicture" | "resolveSpeakerContact">>;
};

function refuse(
  reason: A2aChatJoinHostRefusal,
  detail: string,
  fields: { inviteId?: string; grantId: string },
): A2aChatJoinAdmitted {
  log.info(
    `evt=a2a_chat_join side=host outcome=refused reason=${reason} grant=${fields.grantId}` +
      `${fields.inviteId ? ` invite=${fields.inviteId}` : ""} detail=${JSON.stringify(detail)}`,
  );
  return { ok: false, reason, detail };
}

export async function admitA2aChatJoin(
  params: A2aChatJoinAdmission,
  deps: A2aChatJoinDeps = {},
): Promise<A2aChatJoinAdmitted> {
  const now = deps.now ?? Date.now;
  const grantId = params.call.grantId;
  const digest = hashA2aOpenServerSecret(params.joinToken);
  const invite = digest ? findA2aChatInviteByDigest(digest) : null;
  if (!invite) {
    return refuse("join_invalid", "no invite has that token", { grantId });
  }
  const fields = { inviteId: invite.inviteId, grantId };
  // THE LINE THAT MAKES AN INVITE GRANT NOTHING. The route authorised this
  // grant for the agent the request names; the invite is for one publication,
  // and only a grant of that publication may use it.
  const grant = getA2aGrant(grantId);
  if (!grant || grant.publicationId !== invite.publicationId) {
    return refuse("join_invalid", "the invite is for another agent", fields);
  }
  // Asked here as well as by admission below, so a grant revoked a moment ago
  // costs the invite no use.
  if (!isA2aGrantUsable(grant.state)) {
    return refuse("join_invalid", `the grant is ${grant.state}`, fields);
  }
  // A PAIRED GRANT, NEVER A PUBLIC LINK'S. The open route strips the envelope a
  // token rides in, so a visitor cannot get here; this holds whichever route a
  // join arrives on. And the room is still one of paired installations only
  // (`invites.ts` says why a public link's chat is never a room).
  if (isA2aOpenGranteePeerId(grant.granteePeerId)) {
    return refuse("join_invalid", "a public link's conversation cannot join a chat", fields);
  }
  if (!a2aChatHoldsOnlyPairedConversations(invite.localSessionKey)) {
    return refuse("join_invalid", "the invited chat holds a public link's conversation", fields);
  }
  const existing = findA2aContext({ grantId, peerContextId: params.peerContextId });
  if (existing) {
    // A RETRY OF THE SAME JOIN is answered again: the joiner did not see the
    // first answer. Nothing more is taken, recorded or written.
    if (
      existing.role === "server" &&
      existing.state === "active" &&
      existing.localSessionKey === invite.localSessionKey
    ) {
      return { ok: true, context: existing, joined: false };
    }
    return refuse("join_invalid", "a join opens a new conversation, and this one exists", fields);
  }
  const state = a2aChatInviteState(invite, now());
  if (state !== "live") {
    return refuse(
      state === "revoked" ? "join_revoked" : state === "expired" ? "join_expired" : "join_used_up",
      state,
      fields,
    );
  }
  // The chat, and that it is this agent's. The invite was made for a hosted
  // chat of this publication, so the agent can only differ if the rows were
  // edited underneath; refused rather than trusted either way.
  if (
    !loadSessionEntry(invite.localSessionKey).entry ||
    resolveAgentIdFromSessionKey(invite.localSessionKey) !== params.call.localAgentId
  ) {
    return refuse("join_chat_gone", "the invited chat is not there any more", fields);
  }
  if (!(await takeA2aChatInviteUse(invite.inviteId, now()))) {
    // Revoked, run out or used up between the read and the write.
    const reread = getA2aChatInvite(invite.inviteId);
    const late = reread ? a2aChatInviteState(reread, now()) : "revoked";
    return refuse(
      late === "expired" ? "join_expired" : late === "used_up" ? "join_used_up" : "join_revoked",
      `taken while joining: ${late}`,
      fields,
    );
  }
  const opened = await admitA2aServerContext({
    grantId,
    peerContextId: params.peerContextId,
    // THE INVITED CHAT, instead of the hosted chat a first message would mint.
    localSessionKey: invite.localSessionKey,
    localAgentId: params.call.localAgentId,
    localProjectId: resolveA2aHostedProjectId(getA2aPublishedAgent(grant.publicationId)),
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    ...(deps.chatDeps ? { chatDeps: deps.chatDeps } : {}),
    now,
  });
  if (!opened.ok) {
    return refuse("join_invalid", `the conversation could not be admitted: ${opened.reason}`, fields);
  }
  const context = opened.context;

  // WHO JOINED, the way the ingress names whoever speaks: the author the
  // envelope vouches for under this grant, and the contact behind them, made
  // the first time. A record, never a condition: the join has happened.
  const identified = await identifyA2aIngressSpeaker(
    {
      grantId,
      event: {
        kind: "message",
        peerMessageId: params.peerMessageId,
        peerContextId: params.peerContextId,
        text: "",
        envelope: params.envelope,
      },
      publishedAgentName: params.call.publishedAgentName,
      signedRequest: true,
    },
    grant,
    context,
    deps.speaker ?? {},
  ).catch(() => null);
  if (identified) {
    try {
      await recordA2aConversationParticipant(
        context,
        identified.remoteAuthor,
        identified.contact,
        identified.speakerKey ? { speakerKey: identified.speakerKey } : undefined,
      );
    } catch (error) {
      log.warn(`evt=a2a_participant_not_recorded context=${context.contextKey} error=${JSON.stringify(String(error))}`);
    }
  }
  const label = identified?.contact
    ? readContactModelLabel(identified.contact.contactId, identified.contact.channelId)
    : null;
  const name = label?.displayName ?? identified?.remoteAuthor.displayName ?? params.call.publishedAgentName;
  const written = appendSystemEntry({
    sessionKey: invite.localSessionKey,
    type: A2A_CHAT_JOINED_ENTRY_TYPE,
    text: `${name} joined`,
    severity: "info",
    // Ids and the handle, never a sentence to parse: a surface draws the
    // contact's CURRENT name from the id, in its own words.
    data: {
      a2aChatJoined: {
        contextKey: context.contextKey,
        ...(identified?.contact ? { contactId: identified.contact.contactId } : {}),
        ...(label?.handle ? { handle: label.handle } : {}),
      },
    },
    idempotencyKey: `a2a-chat-joined:${context.contextKey}`,
  });
  if (!written.ok) {
    log.warn(
      `evt=a2a_chat_joined_notice_failed context=${context.contextKey} detail=${JSON.stringify(written.error ?? "")}`,
    );
  }
  log.info(
    `evt=a2a_chat_join side=host outcome=joined grant=${grantId} invite=${invite.inviteId} context=${context.contextKey}`,
  );
  return { ok: true, context, joined: true };
}
