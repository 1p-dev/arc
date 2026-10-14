/**
 * A message from a peer, and the one decision that must precede delivering it.
 *
 * WHICH PATH IS THIS ON. Two things arrive through the same inbound message and
 * they are opposites, so the ingress separates them before anything else:
 *
 *   input        the peer is talking to an agent that runs HERE; it wakes that
 *                agent through the durable queue
 *   projection   the peer's agent is answering in ITS OWN chat here; it is that
 *                agent's run output and becomes a transcript row, never a prompt
 *
 * The discriminant is the chat's own agent, asked through the one resolver that
 * owns "does this agent run here" (`dispatch/remote-execution.ts`). If the chat
 * belongs to an imported agent, an inbound message is that agent's reply and
 * submitting it would send the reply straight back out as a fresh prompt: the
 * reflection loop `docs/architecture.md` names. If the chat belongs to a local
 * agent -- a published agent a peer is addressing, or a local agent whose
 * teammate conversation a remote reply is returning into -- the message is
 * conversational input and the agent is woken.
 *
 * Nothing here reads the text, the author kind, a mention or a perceived
 * intent. Wording is never the discriminant.
 *
 * HOW INPUT IS DELIVERED. `deliverSessionInput`, `input.kind: "user"`,
 * `steerMode: "interrupt"`, one idempotency key per accepted message, and
 * nothing else. Exactly what an explicit teammate send does
 * (`agents/team-chat/runtime-thread.ts`), for the same operator ruling: the queue
 * starts a turn when the chat is idle and joins an active run at its next safe
 * steering boundary, so the caller never has to know which it is.
 *
 * NOT `dispatchInboundMessage`. The channel path returns BEFORE agent dispatch
 * when a flow's `inbound_claim` hook reports handled
 * (`auto-reply/reply/dispatch-from-config.ts`), and `docs/architecture.md`
 * requires that a flow may observe this exchange and may not consume it in place
 * of the required interrupt or turn. The session-input queue does not traverse
 * that early return, so the hazard is closed by the path taken rather than by a
 * check inside it.
 *
 * NOT `checkAgentChatTargetAccess` either. That guard refuses a sandboxed
 * teammate target and it stays exactly as it is for local callers; a peer
 * reaching a published agent is not a local agent asking to message another
 * local agent. The sandbox itself is untouched: a published sandboxed agent
 * keeps `sandboxed` from the one local-resource-principal resolver, so it runs
 * with the restrictions it always had.
 *
 * A MISSING TARGET IS A REFUSAL, NEVER MAIN. Nothing here passes through
 * `resolveAgentIdFromSessionKey`, `pickFirstExistingAgentId` or
 * `resolveSessionReference`, which are the four ways a local lookup reaches
 * `main`. The chat comes from the stored conversation row, and an absent row is
 * the end of the matter.
 */

import {
  SessionInputTargetNotFoundError,
  type DeliverSessionInputParams,
  type DeliverSessionInputResult,
} from "../../agents/session-input/types.js";
import { A2A_INCOMING_GRANT_DIRECTION, isA2aGrantUsable } from "../../canon/a2a-grant-state.js";
import { InlineUserTurnRejectedError } from "../../gateway/inline-user-turn-limit.js";
import { deliverA2aPeerSessionInput } from "../../gateway/session-input-runtime.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { TeamChatRemoteAuthor } from "../../sessions/team-chat.js";
import { resolveA2aExecution } from "../dispatch/remote-execution.js";
import {
  type A2aPeerPictureDeps,
  resolveA2aImportedAgentAvatar,
  resolveA2aPeerAuthorAvatar,
} from "../profile/peer-picture.js";
import { findA2aContext, markA2aContextDeleted, recordA2aContextChain } from "../store/contexts.js";
import { getA2aGrant, getA2aImportedAgentByGrant } from "../store/grants.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import { touchA2aTask } from "../store/tasks.js";
import type { A2aContext, A2aGrant } from "../store/types.js";
import type { A2aInboundEvent } from "../transport/types.js";
import { resolveA2aWireAuthor, type A2aWireAuthor, type A2aWireEnvelopeRead } from "../wire/envelope.js";
import { resolveA2aGrantPeerId, toTeamChatRemoteAuthor } from "./authorship.js";
import {
  a2aContextKey,
  a2aCorrelationKey,
  type A2aCorrelation,
  type A2aCorrelationKind,
  isKeyableSegment,
} from "./correlation.js";
import { type A2aExchangeState, notifyA2aExchangeState } from "./native-state.js";
import { a2aParticipantSpeakerKey, recordA2aConversationParticipant } from "./participants.js";
import { appendA2aProjectedReply } from "./projection-append.js";
import {
  A2A_CONTACT_CHANNEL,
  type A2aSpeaker,
  type A2aSpeakerContact,
  OPEN_LINK_CONTACT_CHANNEL,
  resolveA2aSpeakerContact,
} from "./speaker-contact.js";

/** The tool name stamped on every remote turn's provenance. */
export const A2A_INGRESS_SOURCE_TOOL = "a2a-adapter";

/** The channel name stamped on every remote turn's provenance. */
export const A2A_INGRESS_SOURCE_CHANNEL = "a2a";

const log = createSubsystemLogger("a2a-conversation");

export type A2aInboundDisposition = "input" | "projection";

/**
 * Input to a local agent, or a remote agent's own output arriving in its chat.
 *
 * The chat's agent decides, through the same resolver the dispatch branch uses,
 * so the two can never disagree about which side of the boundary an agent is on.
 */
export function resolveA2aInboundDisposition(context: A2aContext): A2aInboundDisposition {
  return resolveA2aExecution(context.localAgentId).kind === "local" ? "input" : "projection";
}

export type A2aIngressDeps = {
  deliverSessionInput: (params: DeliverSessionInputParams) => Promise<DeliverSessionInputResult>;
  now: () => number;
  /** How a speaking peer agent's picture is fetched and how long it is waited for. */
  peerPicture: A2aPeerPictureDeps;
  /** Where the other side's latest speaker is kept for a send back to them. */
  recordParticipant: typeof recordA2aConversationParticipant;
  /** The contact behind the speaker, created on first contact (`speaker-contact.ts`). */
  resolveSpeakerContact: typeof resolveA2aSpeakerContact;
};

/**
 * The local copy of the speaking agent's picture.
 *
 * ON A CONNECTION THIS INSTANCE HOSTS it is imported on first sight, because
 * the path is joined to the grant's return origin and that column is the asking
 * side's address only on an export grant, and imported again when the author
 * names a different version of it. See `profile/peer-picture.ts` for the key,
 * the version and the wait.
 *
 * ON ONE IT IMPORTED the speaker is the shared agent, whose picture was stored
 * at import under its local agent id: the same file the roster and the
 * Connections page draw it with. So nothing is fetched while the reply names
 * the version that copy was stored with (or none), and a reply that comes back
 * into a local agent's chat after a teammate consult wears that face instead
 * of a generated stand-in. A different version fetches the share card's
 * picture once and replaces the copy. No stored picture and no version, no face.
 *
 * On a connection this instance hosts, a PERSON's picture is imported the same
 * way: the asking side's operator, whose card picture its instance names
 * (operator ruling, 2026-09-23). On one it imported, only the shared agent
 * speaks. An envelope this instance cannot read degrades to the published agent
 * (`resolveA2aWireAuthor`), so on the importing side it is that agent's face.
 */
async function peerAuthorAvatarRef(
  grant: A2aGrant,
  peerId: string,
  envelope: A2aWireEnvelopeRead,
  deps: A2aPeerPictureDeps | undefined,
): Promise<string | undefined> {
  if (grant.direction !== A2A_INCOMING_GRANT_DIRECTION) {
    if (envelope.ok && envelope.envelope.author.kind !== "agent") {
      return undefined;
    }
    const imported = getA2aImportedAgentByGrant(grant.grantId);
    if (!imported) {
      return undefined;
    }
    // The stored face, fetched again from the share card only when the reply
    // names a different version of it.
    const avatarVersion = envelope.ok ? envelope.envelope.author.avatarVersion : undefined;
    return await resolveA2aImportedAgentAvatar(
      {
        localAgentId: imported.localAgentId,
        publication: getA2aPublishedAgent(grant.publicationId),
        ...(avatarVersion ? { avatarVersion } : {}),
      },
      deps,
    );
  }
  if (!grant.returnOrigin || !envelope.ok) {
    return undefined;
  }
  const author = envelope.envelope.author;
  if (!author.avatarPath) {
    return undefined;
  }
  return await resolveA2aPeerAuthorAvatar(
    {
      peerId,
      returnOrigin: grant.returnOrigin,
      avatarPath: author.avatarPath,
      ...(author.avatarVersion ? { avatarVersion: author.avatarVersion } : {}),
    },
    deps,
  );
}

export type A2aIngressMessage = {
  /** The grant the authenticated request came in on. Ours, never the peer's. */
  grantId: string;
  event: Extract<A2aInboundEvent, { kind: "message" }>;
  /**
   * What to call the sender when the peer's envelope cannot be read.
   *
   * The published agent's display name. An unreadable envelope degrades to an
   * honest remote agent, never to an invented human and never to the local
   * operator.
   */
  publishedAgentName: string;
  /**
   * Who said it, when the CALLER already knows and the envelope must not decide.
   *
   * The open route's caller is a stranger who controls the whole request body,
   * so its handler builds the author from the publication alone and passes it
   * here. Given one, nothing below asks the envelope about authorship at all.
   *
   * THIS IS THE SECOND OF TWO INDEPENDENT DEFENCES, not a convenience. The
   * first is that the open route deletes `metadata["player-one.a2a"]` from the body
   * before anything parses it, so the envelope this function sees is already
   * absent. A strip is one careless edit away from being bypassed and the
   * failure is silent -- nothing throws when a stranger becomes a named person
   * in the operator's chat -- so the door that faces the caller does not
   * inherit the rule, it carries it. Both halves are pinned separately: the
   * strip removes the envelope, and with the strip mutated away the author is
   * still the visitor.
   *
   * Absent on the paired route, where the envelope is the point and a peer's
   * own instance vouched for the name in it.
   */
  author?: TeamChatRemoteAuthor;
  /**
   * The message arrived on a request whose signature this instance checked
   * (the paired route's server side). A reply read back on a request this
   * instance made is not, so a subject id in it keys a contact without
   * verifying it (`speaker-contact.ts`).
   */
  signedRequest?: boolean;
  /**
   * What a public-link caller declared itself (`open/caller-declaration.ts`).
   * Files the contact it becomes as an agent or a person; nothing else reads it.
   */
  callerDeclaration?: "agent" | "person";
  /**
   * The key a public-link conversation's contact is filed under when it began
   * with a declared visitor id (`open/visitor-declaration.ts`), already bound
   * to the conversation. Keys the contact; nothing else reads it.
   */
  visitorKey?: string;
};

/**
 * The speaker as the contacts directory keys them, or undefined for a voice
 * that is nobody on the other side (a notice).
 *
 * A visitor is a public-link caller, keyed by the visitor id it declared when
 * its conversation began, else by its conversation; anyone else is
 * on a connected instance, keyed by the signing installation and the subject
 * id its envelope carried. The subject id is read only from an envelope that
 * was read whole, so a degraded author (the published agent, standing in for
 * an envelope this build could not read) is keyed by name like an older peer.
 */
function a2aSpeakerFor(
  message: A2aIngressMessage,
  grant: A2aGrant,
  context: A2aContext,
  author: TeamChatRemoteAuthor,
): A2aSpeaker | undefined {
  if (author.kind === "visitor") {
    return {
      channel: OPEN_LINK_CONTACT_CHANNEL,
      grant,
      visitorId: context.peerContextId,
      ...(message.visitorKey ? { visitorKey: message.visitorKey } : {}),
      ...(message.callerDeclaration ? { declared: message.callerDeclaration } : {}),
    };
  }
  if (author.kind === "notice") {
    return undefined;
  }
  const envelope = message.event.envelope;
  const subjectId = !message.author && envelope.ok ? envelope.envelope.author.subjectId : undefined;
  return {
    channel: A2A_CONTACT_CHANNEL,
    peerId: author.peerId,
    grant,
    kind: author.kind,
    claimedName: author.displayName,
    ...(subjectId ? { subjectId } : {}),
    signedRequest: message.signedRequest === true,
    // The picture the author block was just given (`peerAuthorAvatarRef`), so
    // the contact wears the face the chat row does.
    ...(author.avatarRef ? { avatarRef: author.avatarRef } : {}),
  };
}

/**
 * Who said a message: the author the chat and the model are shown, and the
 * contact behind them. Null only for a broken chain (see the refusal it
 * feeds in `receiveA2aPeerMessage`).
 *
 * ITS OWN FUNCTION because a join names its speaker the same way a message
 * does (`invites/join-host.ts`), and a second copy of this is how the two
 * would come to disagree about who somebody is.
 */
export async function identifyA2aIngressSpeaker(
  message: A2aIngressMessage,
  grant: A2aGrant,
  context: A2aContext,
  deps: Partial<Pick<A2aIngressDeps, "peerPicture" | "resolveSpeakerContact">> = {},
): Promise<{ remoteAuthor: TeamChatRemoteAuthor; contact?: A2aSpeakerContact; speakerKey?: string } | null> {
  const peerId = resolveA2aGrantPeerId(grant);
  // An explicit author short-circuits the conversion AND the peer lookup it
  // needs: the caller that built it already knows which link the visitor is on,
  // and `toTeamChatRemoteAuthor` is the one call that reads the envelope for a
  // name.
  const avatarRef =
    message.author || !peerId
      ? undefined
      : await peerAuthorAvatarRef(grant, peerId, message.event.envelope, deps.peerPicture);
  const remoteAuthor = message.author
    ? message.author
    : peerId
      ? toTeamChatRemoteAuthor({
          envelope: message.event.envelope,
          peerId,
          publishedAgentName: message.publishedAgentName,
          ...(avatarRef ? { avatarRef } : {}),
        })
      : undefined;
  if (!remoteAuthor) {
    return null;
  }
  // Who they are in the contacts directory, found in one read and created the
  // first time they speak. A record of who spoke, never a condition of being
  // heard: the resolver logs and answers undefined on any failure, and this
  // guards a resolver that throws anyway.
  let contact: A2aSpeakerContact | undefined;
  const speaker = a2aSpeakerFor(message, grant, context, remoteAuthor);
  if (speaker) {
    try {
      contact = await (deps.resolveSpeakerContact ?? resolveA2aSpeakerContact)(speaker);
    } catch (error) {
      log.warn(`evt=a2a_speaker_contact_failed context=${context.contextKey} error=${JSON.stringify(String(error))}`);
    }
  }
  // The key the chat's participant entry tells this speaker apart by, from the
  // same id the contact is filed under, so it holds while the directory fails.
  const speakerKey = a2aParticipantSpeakerKey(speaker);
  return { remoteAuthor, ...(contact ? { contact } : {}), ...(speakerKey ? { speakerKey } : {}) };
}

export type A2aIngressOutcome = {
  state: A2aExchangeState;
  /** Absent when the message was refused before a conversation could be found. */
  disposition?: A2aInboundDisposition;
  correlation: A2aCorrelation;
  correlationKey: string;
  contextKey: string;
  localSessionKey?: string;
  /**
   * Who the message is attributed to, after the degrade rule has run.
   *
   * Two vocabularies meet here and neither is wrong. A peer's message is
   * attributed from its envelope, which speaks `A2aWireAuthor`; a caller that
   * already knows who is speaking passes a `TeamChatRemoteAuthor` and gets it
   * back unchanged. This field is REPORTED rather than acted on: what reaches
   * the model and the chat is the `remoteAuthor` on the delivered provenance.
   */
  author: A2aWireAuthor | TeamChatRemoteAuthor;
};

/**
 * Receive one message from an authenticated peer.
 *
 * The caller has already authenticated the peer and authorised the grant
 * (`a2a/service.ts`). This rechecks the grant by id anyway, because
 * `docs/access.md` requires every operation to recheck current scope and a
 * revocation can land between the authorization and the delivery.
 *
 * A `projection` outcome is NOT delivered to the queue. It is appended as the
 * remote agent's own assistant row, under the same correlation key this
 * exchange is reported by, so a retried delivery appends once. See
 * `projection-append.ts`.
 */
export async function receiveA2aPeerMessage(
  message: A2aIngressMessage,
  deps: Partial<A2aIngressDeps> = {},
): Promise<A2aIngressOutcome> {
  const now = deps.now ?? Date.now;
  // NOT the plugin runtime's `sessionInput.deliver`, which refuses a
  // `remote_peer` provenance and a `remoteAuthor` outright. This is the one
  // caller of the A2A door (`gateway/session-input-runtime.ts`), and the
  // author it puts on the row is derived from the grant the signed request
  // arrived on rather than from anything the sender said about itself.
  const deliverSessionInput = deps.deliverSessionInput ?? deliverA2aPeerSessionInput;
  // THE ENVELOPE IS NOT ASKED WHEN THE CALLER ALREADY KNOWS. See `author` on
  // the parameter type for why the open route does not merely strip it.
  const author = message.author ?? resolveA2aWireAuthor(message.event.envelope, message.publishedAgentName);

  const correlationFor = (kind: A2aCorrelationKind): A2aCorrelation => ({
    kind,
    grantId: message.grantId,
    peerContextId: message.event.peerContextId,
    messageId: message.event.peerMessageId,
    ...(message.event.peerTaskId ? { peerTaskId: message.event.peerTaskId } : {}),
  });

  const settle = (
    state: A2aExchangeState,
    correlation: A2aCorrelation,
    contextKey: string,
    localSessionKey?: string,
    disposition?: A2aInboundDisposition,
  ): A2aIngressOutcome => {
    const outcome: A2aIngressOutcome = {
      state,
      correlation,
      correlationKey: a2aCorrelationKey(correlation),
      contextKey,
      author,
      ...(localSessionKey ? { localSessionKey } : {}),
      ...(disposition ? { disposition } : {}),
    };
    notifyA2aExchangeState({
      grantId: correlation.grantId,
      contextKey: outcome.contextKey,
      ...(outcome.localSessionKey ? { localSessionKey: outcome.localSessionKey } : {}),
      correlationKey: outcome.correlationKey,
      state: outcome.state,
      atMs: now(),
    });
    return outcome;
  };

  // The refusals below are all on the return path, so they are reported under
  // that kind even when no conversation was found to classify.
  const onReturnPath = correlationFor("return_input");

  // A peer that sends an empty or control-bearing id has sent something this
  // instance cannot key on. Refusing here keeps the key grammar's own throw off
  // the ingress, so a malformed request is a denial and not a stack trace.
  if (!isKeyableSegment(message.event.peerContextId) || !isKeyableSegment(message.event.peerMessageId)) {
    return {
      state: {
        status: "refused",
        reason: "unknown_context",
        detail: "the peer sent an unusable context or message id",
      },
      correlation: onReturnPath,
      correlationKey: "",
      contextKey: "",
      author,
    };
  }

  // The envelope echoes the peer's own context id so a mismatch is visible
  // rather than silent, and this is the reading of it. Two ids from one sender
  // that disagree name no conversation, and guessing which one it meant is how
  // a message lands in the wrong chat. Refused before anything is looked up.
  const echoed = message.event.envelope.ok ? message.event.envelope.envelope.contextId : undefined;
  if (echoed && echoed !== message.event.peerContextId.trim()) {
    return settle(
      {
        status: "refused",
        reason: "unknown_context",
        detail: "the peer's envelope names a different conversation from the one it addressed",
      },
      onReturnPath,
      a2aContextKey(message.grantId, message.event.peerContextId),
    );
  }

  const context = findA2aContext({ grantId: message.grantId, peerContextId: message.event.peerContextId });
  if (!context) {
    // FAILS CLOSED. A context this instance has no row for is not a request to
    // create a conversation (`docs/conversations.md`), and the lookup never
    // creates one, so nothing has been written by the time we refuse.
    return settle(
      { status: "refused", reason: "unknown_context" },
      onReturnPath,
      a2aContextKey(message.grantId, message.event.peerContextId),
    );
  }
  if (context.state === "deleted") {
    return settle({ status: "refused", reason: "chat_deleted" }, onReturnPath, context.contextKey);
  }
  if (context.state === "revoked") {
    return settle({ status: "refused", reason: "grant_revoked" }, onReturnPath, context.contextKey);
  }
  const grant = getA2aGrant(message.grantId);
  if (!grant) {
    return settle({ status: "refused", reason: "unknown_grant" }, onReturnPath, context.contextKey);
  }
  if (!isA2aGrantUsable(grant.state)) {
    return settle(
      { status: "refused", reason: grant.state === "revoked" ? "grant_revoked" : "grant_pending" },
      onReturnPath,
      context.contextKey,
      context.localSessionKey,
    );
  }

  // How far this exchange has gone, kept on the conversation so the reply going
  // back out can be refused at the same bound. The route enforces the INBOUND
  // half when the message arrives; this is what carries the count to the
  // outbound half, and it survives a restart because the row does. Only ever
  // forward: a replayed message carrying a lower hop cannot hand a loop its
  // budget back.
  await recordA2aContextChain(
    context.contextKey,
    message.event.envelope.ok ? message.event.envelope.envelope.chain : undefined,
    now,
  );

  if (message.event.peerTaskId) {
    // The row, and not a claim about the task's state: a message is evidence
    // that the task exists and no evidence at all that it is working. Writing
    // `working` here would take a completed task back to running and invite a
    // reconnect to re-run finished work. Status updates own the state.
    const task = await touchA2aTask({
      contextKey: context.contextKey,
      grantId: message.grantId,
      peerTaskId: message.event.peerTaskId,
      now,
    });
    if (task.contextKey !== context.contextKey) {
      // The peer reused one task id across two of its own conversations. The
      // store never re-points a row, so the task still belongs to the first,
      // and carrying on would attribute this message's work to that chat --
      // under an export grant, to a different customer's chat.
      return settle(
        {
          status: "refused",
          reason: "unknown_context",
          detail: "that task belongs to a different conversation on this connection",
        },
        onReturnPath,
        context.contextKey,
        context.localSessionKey,
      );
    }
  }

  const disposition = resolveA2aInboundDisposition(context);
  if (disposition === "projection") {
    // The remote agent answering in its own chat. It is that agent's run output
    // and it belongs in the transcript; handing it to the queue would submit the
    // reply back to the peer as a fresh prompt, which is the reflection loop.
    const projected = correlationFor("run_output");
    const written = appendA2aProjectedReply({
      context,
      text: message.event.text,
      // The same key this exchange is reported under, so a peer that retries
      // because it never saw our acknowledgement appends once.
      correlationKey: a2aCorrelationKey(projected),
    });
    if (written.status === "failed") {
      // `session_missing` is the chat being gone, which ends the conversation
      // the way a deleted chat does; a write failure is this instance's problem
      // and leaves the conversation alone so a retry can still land.
      const state: A2aExchangeState =
        written.reason === "session_missing"
          ? { status: "refused", reason: "chat_deleted", detail: written.detail }
          : { status: "failed", reason: "unknown_target", attempts: 1, detail: written.detail };
      if (written.reason === "session_missing") {
        await markA2aContextDeleted(context.contextKey, now);
      }
      return settle(state, projected, context.contextKey, context.localSessionKey, disposition);
    }
    return settle(
      written.status === "duplicate"
        ? { status: "duplicate" }
        : { status: "accepted", ...(message.event.peerTaskId ? { peerTaskId: message.event.peerTaskId } : {}) },
      projected,
      context.contextKey,
      context.localSessionKey,
      disposition,
    );
  }

  if (!context.returnRoute) {
    // `return-route.ts` says a conversation with no readable route delivers
    // nothing, and this is where that is true rather than merely stated. The
    // column is written once when the conversation opens and no statement
    // anywhere updates it, so an unreadable one is a corrupt row, not a chat
    // with nowhere to answer. Delivering anyway would run the turn and answer
    // into the dashboard while the person waiting is on a channel.
    return settle(
      { status: "refused", reason: "return_route_unreadable" },
      onReturnPath,
      context.contextKey,
      context.localSessionKey,
    );
  }

  const correlation = onReturnPath;
  const identified = await identifyA2aIngressSpeaker(message, grant, context, deps);
  if (!identified) {
    // A BROKEN CHAIN, REFUSED WITH A TOKEN RATHER THAN DELIVERED UNATTRIBUTED.
    // `resolveA2aGrantPeerId` answers null only when an import grant's
    // publication row cannot be read, which reaches this arm when that import's
    // registration has also been removed. Delivering anyway would put the turn
    // in front of the model and in the chat as the LOCAL OPERATOR's own words,
    // which is what the author block exists to prevent -- and the door onto the
    // queue now refuses it outright (`gateway/session-input-runtime.ts`), so
    // without this the peer would get a fault instead of a reason.
    return settle(
      { status: "refused", reason: "unknown_target", detail: "the grant names no peer this instance can attribute to" },
      correlation,
      context.contextKey,
      context.localSessionKey,
      disposition,
    );
  }
  const { remoteAuthor, contact, speakerKey } = identified;
  // The row says which contact wrote it, so two people on one connection who
  // arrive with the same kind and name are still told apart per message
  // (`speaker-label.ts`). The participant record below takes the same block and
  // keeps the contact in its own field.
  const rowAuthor: TeamChatRemoteAuthor = contact ? { ...remoteAuthor, contactId: contact.contactId } : remoteAuthor;
  // Who spoke, kept on the chat's entry as this speaker of this conversation
  // when they are new or changed, so their tag, their name on the page and a
  // send back to them all find them (`participants.ts`). Before the delivery,
  // so the turn this wakes already sees it. A display fact: a store that cannot
  // be written costs the card its name and never the message.
  try {
    await (deps.recordParticipant ?? recordA2aConversationParticipant)(
      context,
      rowAuthor,
      contact,
      speakerKey ? { speakerKey } : undefined,
    );
  } catch (error) {
    log.warn(`evt=a2a_participant_not_recorded context=${context.contextKey} error=${JSON.stringify(String(error))}`);
  }
  try {
    const delivery = await deliverSessionInput({
      sessionKey: context.localSessionKey,
      idempotencyKey: a2aCorrelationKey(correlation),
      input: {
        kind: "user",
        text: message.event.text,
        inputProvenance: {
          kind: "remote_peer",
          sourceChannel: A2A_INGRESS_SOURCE_CHANNEL,
          sourceTool: A2A_INGRESS_SOURCE_TOOL,
          // The conversation, in the one spelling the store uses. A reader that
          // wants the grant or the peer context splits it there.
          continuationId: context.contextKey,
          // Who said it, carried to the model and to the chat. Without it the
          // turn reaches both as the local operator's own words, which is the
          // impersonation `docs/access.md` forbids. The peer is derived from
          // the grant, so a peer cannot name itself under another connection.
          remoteAuthor: rowAuthor,
        },
      },
      // The frozen destination, so an idle queued turn answers where the
      // conversation lives rather than wherever the agent last spoke. No
      // `origin` is passed, exactly as the teammate path passes none: an origin
      // is matched EXACTLY against an active run's channel and a mismatch
      // declines the steer, which would turn an interrupt into a queued turn for
      // the common case of a dashboard chat.
      ...(context.returnRoute.delivery.deliver ? { delivery: context.returnRoute.delivery } : {}),
      steerMode: "interrupt",
    });
    // `processed` is a receipt for a message the queue has already RUN, so a
    // retry that lands on one is a duplicate and not a fresh delivery. Reading
    // it as delivered would tell a peer its second attempt woke the agent.
    const state: A2aExchangeState =
      delivery.status === "duplicate" || delivery.status === "processed"
        ? { status: "duplicate", deliveryId: delivery.deliveryId }
        : delivery.status === "dropped"
          ? { status: "failed", reason: "unknown_target", attempts: 1, detail: "the queue dropped the input" }
          : { status: "delivered", deliveryId: delivery.deliveryId };
    return settle(state, correlation, context.contextKey, context.localSessionKey, disposition);
  } catch (error) {
    if (error instanceof InlineUserTurnRejectedError) {
      // The peer sent more inline text than a turn may carry. It is the same
      // limit a local turn is held to, so it is a refusal the peer can act on
      // -- send less, or send a file -- and not a fault in the conversation.
      // The queue has already written the passive notice into the chat.
      return settle(
        { status: "refused", reason: "message_too_large", detail: error.message },
        correlation,
        context.contextKey,
        context.localSessionKey,
        disposition,
      );
    }
    if (error instanceof SessionInputTargetNotFoundError) {
      // ONE ERROR CLASS, THREE CAUSES, AND ONLY ONE OF THEM ENDS ANYTHING.
      // Recording every one as `chat_deleted` made a conversation terminal
      // whenever its agent's registration was momentarily absent, and -- before
      // the hosting side created its chat at admission -- on the very first
      // message of every conversation it hosted.
      if (error.reason === "session_missing") {
        // The chat is genuinely gone. Record it on the row so the NEXT late
        // message refuses without touching the session store at all, and so
        // nothing downstream reads the conversation as live.
        await markA2aContextDeleted(context.contextKey, now);
        return settle(
          { status: "refused", reason: "chat_deleted", detail: error.message },
          correlation,
          context.contextKey,
          context.localSessionKey,
          disposition,
        );
      }
      // The chat is there and its agent is not usable right now. Refused, and
      // the conversation stays exactly as it was.
      return settle(
        { status: "refused", reason: "unknown_target", detail: error.message },
        correlation,
        context.contextKey,
        context.localSessionKey,
        disposition,
      );
    }
    throw error;
  }
}
