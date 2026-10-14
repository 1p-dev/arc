/**
 * A message leaving this instance for an agent it imported, and the answer
 * coming back on the same exchange.
 *
 * THE OTHER HALF OF THE DISPATCH BRANCH. `dispatch/remote-execution.ts` decides
 * that an agent runs elsewhere; this is what happens next. It is deliberately
 * not in `chat.ts`: the gateway's busiest module gets the branch and one call,
 * and everything that knows about grants, conversations, hop chains and the
 * projection lives here, where the rest of the conversation layer is.
 *
 * ONE CONVERSATION PER CHAT, FOUND BEFORE IT IS OPENED. A chat that has already
 * spoken to this agent continues its conversation -- `docs/conversations.md`
 * requires follow-ups to return to the same chats on both sides -- and a chat
 * that has not opens one. A deliberate new chat therefore gets a new context,
 * which is the other half of the same rule: separate chats with one remote
 * agent must not merge.
 *
 * THE OPERATOR'S OWN WORDS ARE WRITTEN HERE. The remote branch is taken before
 * `chat.send` persists the user turn, because it must come before any local
 * model or workspace state is built, so this path owns that append. Without it
 * the operator's chat would show the replies and not the questions.
 *
 * THE ANSWER IS NOT AWAITED. A host agent's turn takes as long as a turn takes,
 * and an RPC that blocked on it would hold the operator's socket for minutes
 * and die of its own ping timeout. So the send starts, the caller is told it
 * started, and the peer's frames are fed to the ingress as they arrive -- the
 * same shape a local turn has, where `chat.send` returns and the reply lands in
 * the transcript afterwards.
 *
 * EVERY FRAME GOES THROUGH THE INGRESS, never straight into the chat. The
 * ingress is what asks whose chat this is: an imported agent's chat takes the
 * reply as a projection, and a local agent's teammate conversation takes it as
 * input. Deciding that here would be a second owner of the rule that stops a
 * reflection loop.
 */

import { randomUUID } from "node:crypto";
import { getOperatorIdentity, type OperatorIdentity } from "../../flowdown/runtime/operator-card.js";
import { appendUserTranscriptMessage } from "../../gateway/server-methods/chat-transcript-append.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { UNNAMED_REMOTE_HUMAN_WIRE_NAME } from "../../sessions/remote-author.js";
import { indexTranscriptMessage } from "../../sessions/session-index-message.js";
import { withoutA2aWorkspaceLinksLeft } from "../files/workspace-links-crossing.js";
import { a2aOperatorPicture, a2aOwnAgentPicture } from "../profile/own-picture.js";
import { projectForPeer } from "../projection/public.js";
import type { A2aImportedTarget } from "../service.js";
import { listA2aContextsForSession } from "../store/contexts.js";
import { getSelfA2aPeer } from "../store/peers.js";
import { stampA2aTaskOrigin, touchA2aTask } from "../store/tasks.js";
import type { A2aContext } from "../store/types.js";
import { deriveA2aSubjectId } from "../subject-id.js";
import {
  a2aOutboundMessageIsEmpty,
  assertA2aTransportCarriesFiles,
  type A2aOutboundFilePart,
  type A2aOutboundTransferOffer,
  type A2aSendResult,
  type A2aTransport,
} from "../transport/types.js";
import type { A2aWireAuthor } from "../wire/envelope.js";
import { openA2aClientContext } from "./context-service.js";
import { a2aTaskKey } from "./correlation.js";
import { noteA2aDeliveryState } from "./delivery-state.js";
import { receiveA2aPeerMessage } from "./ingress.js";
import { resolveA2aLocalActor, takeA2aOutboundHop } from "./local-actor.js";
import { ensureA2aImportedChat } from "./local-chat.js";
import type { A2aExchangeRefusal } from "./native-state.js";
import {
  absorbA2aInboundEvent,
  reconcileA2aExchange,
  settleA2aAbsorbChain,
  type A2aExchangeReconciliation,
} from "./reconcile.js";
import { a2aReplyPokeUrlFor } from "./reply-poke.js";
import { extendA2aReplyWindowForSend } from "./reply-window.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "./return-route.js";
import { isTerminalA2aTaskState } from "./task-state.js";

const log = createSubsystemLogger("a2a-conversation");

/**
 * What a peer is told a local person is called, when the operator's card has
 * no name yet (it still carries its placeholder) and this instance has no
 * label of its own recorded.
 *
 * A ROLE, NOT AN INVENTED PERSON. `docs/conversations.md` requires the actual
 * author to be preserved and forbids inventing a human identity. So the KIND is
 * truthful -- a human said this, not an agent -- and the label says only what
 * is known. The operator's own name comes from their contact card
 * (`flowdown/runtime/operator-card.ts`) as soon as they give one.
 */
export const A2A_LOCAL_HUMAN_FALLBACK_NAME = UNNAMED_REMOTE_HUMAN_WIRE_NAME;

/**
 * Whose chat this conversation lives in, and it decides three things that have
 * to agree with each other.
 *
 * THE ROW'S AGENT IS WHAT THE INGRESS ASKS. `resolveA2aInboundDisposition`
 * reads `context.localAgentId` through the one resolver that owns "does this
 * agent run here", and that single answer is the difference between the two
 * arms:
 *
 *   `imported_agent`  a DIRECT chat. The chat's agent is the remote one, so the
 *                     peer's answer is that agent's own output and is PROJECTED
 *                     into the transcript. The person's words are this chat's
 *                     user turn, and this path creates the chat, because a chat
 *                     with an imported agent exists only once somebody opens one.
 *
 *   `local_agent`     a TEAMMATE conversation. The chat is the requesting
 *                     agent's own and already exists, its agent runs HERE, so
 *                     the peer's answer is INPUT and wakes it once -- which is
 *                     exactly what a teammate reply does locally. Its outgoing
 *                     words are its own teammate message, recorded by the tool
 *                     that sent them, so nothing is appended here: a user row in
 *                     an agent's own transcript would read as somebody having
 *                     prompted it.
 *
 * ONE PARAMETER FOR THREE COUPLINGS ON PURPOSE. Splitting them into three flags
 * would let a caller ask for a chat that is created but whose row names a local
 * agent, which is a conversation whose replies wake an agent that has no idea
 * it is in one. There is one fact here and it is "whose chat is this".
 */
export type A2aConversationChat = { kind: "imported_agent" } | { kind: "local_agent"; localAgentId: string };

/** A direct chat, which is what every caller wanted before the teammate arm. */
const A2A_IMPORTED_AGENT_CHAT: A2aConversationChat = { kind: "imported_agent" };

export type A2aOutboundSendResult =
  | { status: "started"; context: A2aContext }
  | { status: "refused"; reason: A2aExchangeRefusal; detail?: string };

export type A2aOutboundDeps = {
  now?: () => number;
  /** Awaited by a test instead of left running; production never passes it. */
  onSettled?: (result: A2aSendResult) => void;
  receiveMessage?: typeof receiveA2aPeerMessage;
  /**
   * How an unfinished exchange is chased. The real one by default.
   *
   * Injected so a case can assert WHICH state was reported without standing up
   * a peer that answers `getTask` and `resubscribe`; the real reconciliation
   * has its own suite and the paired scenarios run it end to end.
   */
  reconcile?: typeof reconcileA2aExchange;
};

/** The author block for a turn this instance is sending. */
export function resolveA2aOutboundAuthor(params: {
  provenance?: InputProvenance;
  /** The local agent's display name, when an agent is the sender. */
  agentDisplayName?: string;
  /**
   * The sending agent's own id here, when an agent is the sender, so the other
   * side can be told where this instance serves its picture. Only the PATH
   * crosses, and only when the agent has a picture (`profile/own-picture.ts`);
   * the id travels inside it because the route is keyed on it, and that route
   * is already public.
   */
  agentId?: string;
  /** Who the operator is; the card by default. Injected by a test. */
  operatorIdentity?: () => OperatorIdentity | undefined;
}): A2aWireAuthor {
  if (resolveA2aLocalActor(params.provenance) === "local_human") {
    // The operator, as their contact card says (operator ruling, 2026-09-23):
    // their name, and the PATH this instance serves their picture on, so the
    // other side imports it once through the same pipeline an agent's picture
    // takes (`profile/peer-picture.ts`). Only the operator speaks as a human
    // on this wire; a public link's replies are always the agent's
    // (`transport/reply-stream.ts`), so the owner's picture never goes there.
    const operator = readOperatorIdentity(params.operatorIdentity);
    const picture = operator ? a2aOperatorPicture(operator.avatarRef) : undefined;
    const subjectId = deriveA2aSubjectId({ kind: "human" });
    return {
      kind: "human",
      displayName: operator?.name || getSelfA2aPeer()?.label?.trim() || A2A_LOCAL_HUMAN_FALLBACK_NAME,
      ...pictureFields(picture),
      ...(subjectId ? { subjectId } : {}),
    };
  }
  const picture = params.agentId ? a2aOwnAgentPicture(params.agentId) : undefined;
  // Only for an agent this instance can name; without one the other side keys
  // the speaker by name (`subject-id.ts`).
  const subjectId = params.agentId ? deriveA2aSubjectId({ kind: "agent", agentId: params.agentId }) : undefined;
  return {
    kind: "agent",
    displayName: params.agentDisplayName?.trim() || A2A_LOCAL_HUMAN_FALLBACK_NAME,
    ...pictureFields(picture),
    ...(subjectId ? { subjectId } : {}),
  };
}

/**
 * Where the picture is served, and which picture it is, so the other side
 * replaces its copy when it changes and fetches nothing while it does not.
 */
function pictureFields(picture: { path: string; version?: string } | undefined): Partial<A2aWireAuthor> {
  if (!picture) {
    return {};
  }
  return { avatarPath: picture.path, ...(picture.version ? { avatarVersion: picture.version } : {}) };
}

/**
 * The operator's identity, or undefined when the card cannot be read: a person
 * still speaks, under the fallback name and with no picture, rather than not
 * at all.
 */
function readOperatorIdentity(read?: () => OperatorIdentity | undefined): OperatorIdentity | undefined {
  try {
    return (read ?? getOperatorIdentity)();
  } catch (error) {
    log.warn(`evt=a2a_operator_identity_unreadable error=${JSON.stringify(String(error))}`);
    return undefined;
  }
}

/**
 * The conversation this chat holds with this agent, opening one if it has none.
 *
 * Matched on the grant as well as the chat, so a chat that somehow carried two
 * connections would keep them apart, and on `active`, so a revoked or deleted
 * conversation is never continued -- `openA2aClientContext` refuses those in
 * its own right, which is what makes a second attempt say why rather than
 * quietly starting again.
 */
async function conversationFor(params: {
  sessionKey: string;
  target: A2aImportedTarget;
  chat: A2aConversationChat;
  projectId?: string;
  now?: () => number;
}): Promise<{ ok: true; context: A2aContext } | { ok: false; reason: A2aExchangeRefusal; detail?: string }> {
  const grantId = params.target.grant.grantId;
  const existing = listA2aContextsForSession(params.sessionKey).find(
    (context) => context.grantId === grantId && context.state === "active" && context.role === "client",
  );
  if (existing) {
    return { ok: true, context: existing };
  }
  if (params.chat.kind === "imported_agent") {
    // The chat first, for the reason `local-chat.ts` carries: the projection
    // writer refuses a chat with no session record, so the reply would have been
    // lost in a chat that existed only in the operator's browser. This is the
    // INITIATING side, which `docs/conversations.md` allows to create; the return
    // path still creates nothing. `ensureA2aImportedChat` rather than the hosted
    // one, because the chat's agent runs on the other instance and the local
    // dispatch authority refuses it -- creating the record starts nothing.
    //
    // A teammate conversation creates NOTHING here: the chat is the requesting
    // agent's own and it is already running, and minting one for it would put a
    // second session record over a live one.
    await ensureA2aImportedChat({
      sessionKey: params.sessionKey,
      agentId: params.target.localAgentId,
      ...(params.projectId ? { projectId: params.projectId } : {}),
    });
  }
  const opened = await openA2aClientContext({
    grantId,
    localSessionKey: params.sessionKey,
    // THE ROW'S AGENT, WHICH IS THE INGRESS'S WHOLE QUESTION. See
    // `A2aConversationChat`: naming the imported agent makes the peer's answer a
    // projection, and naming the local requester makes it input that wakes it.
    localAgentId: params.chat.kind === "imported_agent" ? params.target.localAgentId : params.chat.localAgentId,
    ...(params.projectId ? { localProjectId: params.projectId } : {}),
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    ...(params.now ? { now: params.now } : {}),
  });
  return opened.ok
    ? { ok: true, context: opened.context }
    : { ok: false, reason: opened.reason, ...(opened.detail ? { detail: opened.detail } : {}) };
}

/**
 * Send one message into a direct chat with an imported agent.
 *
 * Returns as soon as the exchange has STARTED. Everything that can be refused
 * before the network -- an ended conversation, a chain at its bound, a message
 * with nothing left in it after the projection -- is refused synchronously, so
 * the operator is told at the moment they press send. What happens after the
 * request leaves is reported into the chat, because that is where they are
 * looking.
 */
export async function sendA2aConversationMessage(params: {
  sessionKey: string;
  target: A2aImportedTarget;
  transport: A2aTransport;
  text: string;
  idempotencyKey: string;
  provenance?: InputProvenance;
  /**
   * What the sending AGENT is called here, when an agent is the sender. It is
   * the name the other side shows beside the message; absent, the wire carries
   * the role word and the other side reads "Remote Agent". Never an agent id,
   * which is this instance's own.
   */
  agentDisplayName?: string;
  clientMessageId?: string;
  projectId?: string;
  /**
   * Whose chat this conversation lives in. A direct chat with the imported
   * agent unless the caller says otherwise; see `A2aConversationChat`, which is
   * where the three things this decides are written down.
   */
  chat?: A2aConversationChat;
  /**
   * WHO PRESSED SEND, stamped on the task so Stop can ask the same question the
   * local rule asks.
   *
   * The local abort compares against the run's owner
   * (`canRequesterAbortChatRun`), and a remote turn has no local run, so
   * without this the remote half of Stop had nothing to compare and was wider
   * than the local half inside one RPC. Absent for a send that has no
   * connection behind it, which the cancel side treats the way the local rule
   * treats a run with no owner recorded.
   */
  requester?: { deviceId?: string; connId?: string };
  /**
   * What the person's own chat records, when it is more than what crosses.
   *
   * A message with attachments is written to the LOCAL transcript whole, with
   * its attachment manifest and its local links, exactly as any local message
   * is; `text` is what is left once the manifest has been lifted out.
   */
  localText?: string;
  /**
   * The files this message carries, made into an offer once the conversation
   * is known, and the text as it may cross.
   *
   * INJECTED, BECAUSE THE TRANSFER GRAPH MUST NOT FOLLOW THE CONVERSATION LAYER
   * (`plugin-graph-budget`). `files/conversation-files-offer.ts` owns it and
   * `chat.send`'s remote branch passes it. It is handed the PROJECTED text, so
   * nothing it returns has skipped the allowlist. A refusal stops the send: an
   * attachment that cannot be offered must never cross as a message without it.
   */
  prepareFiles?: (
    context: A2aContext,
    crossingText: string,
  ) => Promise<{ ok: true; text: string; offer?: A2aOutboundTransferOffer["offer"] } | { ok: false; reason: string }>;
  deps?: A2aOutboundDeps;
}): Promise<A2aOutboundSendResult> {
  const deps = params.deps ?? {};
  const now = deps.now ?? Date.now;
  const receive = deps.receiveMessage ?? receiveA2aPeerMessage;

  // The projection first, because a message with nothing left in it must not
  // open a conversation or consume a hop.
  const projected = projectForPeer({ kind: "local_message", text: params.text });
  const outboundText = projected
    ?.filter((part): part is { kind: "text"; text: string } => part.kind === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
  // A message that carries files may have no words at all; what it carries is decided below,
  // once there is a conversation to offer them in.
  if (!outboundText && !params.prepareFiles) {
    return { status: "refused", reason: "nothing_to_send", detail: "nothing in this message may cross" };
  }

  const chat = params.chat ?? A2A_IMPORTED_AGENT_CHAT;
  const conversation = await conversationFor({
    sessionKey: params.sessionKey,
    target: params.target,
    chat,
    ...(params.projectId ? { projectId: params.projectId } : {}),
    ...(deps.now ? { now } : {}),
  });
  if (!conversation.ok) {
    return {
      status: "refused",
      reason: conversation.reason,
      ...(conversation.detail ? { detail: conversation.detail } : {}),
    };
  }
  const context = conversation.context;

  // The operator's own turn, in their own chat, before anything leaves. It is
  // written even if the send is refused below: they said it, and a chat that
  // swallowed the question and showed only the refusal would be lying about
  // what happened.
  //
  // ONLY IN THE REMOTE AGENT'S OWN CHAT. In a teammate conversation this chat
  // belongs to the agent doing the SENDING, and a user row in an agent's own
  // transcript reads as somebody having prompted it; its outgoing words are a
  // teammate message and the tool that sent them records them as one.
  //
  // AND IT IS COUNTED WHERE A LOCAL CHAT'S TURN IS. No run writes this row, so
  // no `before_message_write` hook sees it; the catalogue hears of it from the
  // same function that hook calls, or the chat stays at no messages and the
  // sidebar never lists it (`sessions/session-index-message.ts`).
  const { entry, storePath, canonicalKey } = loadSessionEntry(params.sessionKey);
  if (chat.kind === "imported_agent" && entry?.sessionId) {
    const written = appendUserTranscriptMessage({
      message: params.localText ?? params.text,
      savedImages: [],
      sessionKey: params.sessionKey,
      sessionId: entry.sessionId,
      storePath,
      sessionFile: entry.sessionFile,
      agentId: context.localAgentId,
      playerOneSessionVersion: entry.playerOneSessionVersion,
      idempotencyKey: params.idempotencyKey,
      ...(params.clientMessageId ? { clientMessageId: params.clientMessageId } : {}),
      ...(params.provenance ? { provenance: params.provenance } : {}),
      timestamp: now(),
      createIfMissing: true,
    });
    // A retried send finds its key already in the file and writes nothing, so
    // it has nothing to count either.
    if (written.ok && written.messageId && written.message) {
      indexTranscriptMessage({
        sessionKey: canonicalKey,
        agentId: context.localAgentId,
        message: written.message,
        logger: log,
        source: "a2a outbound",
      });
    }
  }

  // THE FILES, BEFORE A HOP IS SPENT ON A MESSAGE THAT MAY NOT LEAVE. The person's row is already in
  // their chat, as it is for every refusal below: they said it.
  let crossingText = outboundText ?? "";
  let files: A2aOutboundFilePart[] | undefined;
  if (params.prepareFiles) {
    const prepared = await params.prepareFiles(context, crossingText);
    if (!prepared.ok) {
      return { status: "refused", reason: "files_not_offered", detail: prepared.reason };
    }
    crossingText = prepared.text.trim();
    files = prepared.offer ? [{ offer: prepared.offer }] : undefined;
  }
  // THE LAST LINE: no `workspace://` link crosses, whichever caller forgot to prepare it (`workspace-links-crossing.ts`).
  crossingText = withoutA2aWorkspaceLinksLeft(crossingText, (count) => {
    log.warn(`evt=a2a_local_links_caught context=${context.contextKey} count=${count} side=send`);
  });
  if (a2aOutboundMessageIsEmpty({ text: crossingText, ...(files ? { files } : {}) })) {
    return { status: "refused", reason: "nothing_to_send", detail: "nothing in this message may cross" };
  }
  const uncarried = assertA2aTransportCarriesFiles(params.transport, files ? { files } : {});
  if (uncarried) {
    return {
      status: "refused",
      reason: "files_not_offered",
      ...(uncarried.detail ? { detail: uncarried.detail } : {}),
    };
  }

  const hop = await takeA2aOutboundHop({
    contextKey: context.contextKey,
    actor: resolveA2aLocalActor(params.provenance),
    ...(deps.now ? { now } : {}),
  });
  if (!hop.ok) {
    return {
      status: "refused",
      reason: "hop_limit_exceeded",
      detail: `hop ${hop.hop} of ${hop.limit}`,
    };
  }

  // A LATE REPLY IS WELCOME FOR A DAY, AND HERE IS WHERE TO SAY IT IS READY.
  // Both before the request leaves, so a reply that beats this function's own
  // return still finds the window open. The window is the chat's and the
  // address is the conversation's; `reply-window.ts` and `reply-poke.ts` own
  // the two facts. An instance with no public address offers none, and the
  // exchange is then exactly what it was before late replies existed.
  await extendA2aReplyWindowForSend(params.sessionKey, now);
  const replyPokeUrl = a2aReplyPokeUrlFor(context);

  const publishedAgentName = params.target.publication.displayName ?? params.target.publication.hostAgentId;
  const messageId = randomUUID();
  // Declared before the stream starts: the callback below chains onto it, and a
  // frame can arrive before the call that created the stream has returned.
  let pending: Promise<void> = Promise.resolve();
  // Stamped once per send, on the first frame that names a task. See below.
  let stamped = false;
  const settled = params.transport
    .stream(
      {
        correlation: {
          kind: "initiating_request",
          grantId: context.grantId,
          peerContextId: context.peerContextId,
          messageId,
        },
        text: crossingText,
        ...(files ? { files } : {}),
        author: resolveA2aOutboundAuthor({
          ...(params.provenance ? { provenance: params.provenance } : {}),
          ...(params.agentDisplayName ? { agentDisplayName: params.agentDisplayName } : {}),
          // The chat's own agent is the one speaking in a teammate
          // conversation. A direct chat's agent is the REMOTE one, so it names
          // nobody here whose picture could be meant.
          ...(chat.kind === "local_agent" ? { agentId: chat.localAgentId } : {}),
        }),
        chain: hop.chain,
        ...(replyPokeUrl ? { replyPokeUrl } : {}),
      },
      (event) => {
        // Serialised behind one chain: the frames arrive in the peer's order and
        // the ingress must see them in it, and an async callback per frame would
        // interleave a status with the message it belongs to.
        pending = pending.then(async () => {
          await absorbA2aInboundEvent({
            event,
            context,
            grantId: context.grantId,
            publishedAgentName,
            receive,
            now,
          });
          // THE ROW EXISTS FROM HERE, SO THIS IS WHERE IT LEARNS WHOSE IT IS.
          // The peer's first frame names the task and `absorbA2aInboundEvent`
          // has just written the row for it. Stamping at the end of the send
          // instead would leave the window this is FOR -- a restart during the
          // host's turn -- with a row and nothing to say about it: the delivery
          // notices are a sequence keyed on the message, so a boot sweep with
          // no key has a task it cannot talk about (K6). The requester rides
          // along because it belongs to the same message (K8).
          //
          // NOT AWAITED, AND THAT IS THE POINT. This chain is what
          // `settleA2aAbsorbChain` waits on before the outcome is reported, so
          // anything awaited here sits between the peer's answer and the
          // person being told what happened to their message. A rejection was
          // already caught; a chain that never settles is not a rejection, and
          // it would produce silence with nothing logged. This is bookkeeping
          // about a task id, it needs no ordering against the frames, and it
          // has no business gating whether a chat says anything.
          if (!stamped && event.kind === "task_status") {
            stamped = true;
            void stampA2aTaskOrigin({
              taskKey: a2aTaskKey(context.grantId, event.peerTaskId),
              contextKey: context.contextKey,
              sendIdempotencyKey: params.idempotencyKey,
              ...(params.requester?.deviceId ? { requesterDeviceId: params.requester.deviceId } : {}),
              ...(params.requester?.connId ? { requesterConnId: params.requester.connId } : {}),
              now,
            }).catch((error: unknown) => {
              // Best effort, and said out loud: the only cost of losing it is
              // that a boot sweep cannot name this exchange, which it reports
              // as `unkeyed` rather than guessing.
              log.warn(
                `evt=a2a_task_origin_stamp_failed context=${context.contextKey}` +
                  ` detail=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
              );
            });
          }
        });
      },
    )
    .then(async (result) => {
      // A FRAME THAT COULD NOT BE ABSORBED MUST NOT READ AS "IT NEVER ARRIVED".
      // `pending` is one `absorbA2aInboundEvent` per frame, each of which
      // writes to the store; a rejection used to take the whole `.then` into
      // the `.catch` below, which says "did not reach the other instance"
      // about an exchange that reached it, was answered, and whose answer is
      // very likely already in the transcript. Same rule the reconciliation
      // applies to its own chain, and now the same owner. Found by the
      // independent review of chunk C part 1 (K4).
      const absorbed = await settleA2aAbsorbChain(pending, `context=${context.contextKey}`);
      if (result.status === "accepted" && result.peerTaskId) {
        await touchA2aTask({
          contextKey: context.contextKey,
          grantId: context.grantId,
          peerTaskId: result.peerTaskId,
          initialState: "working",
          now,
        });
        // The same stamp, for the send whose stream named a task without ever
        // yielding a status frame. Write-once in the store, so the frame path
        // above and this one cannot disagree about whose exchange it is.
        await stampA2aTaskOrigin({
          taskKey: a2aTaskKey(context.grantId, result.peerTaskId),
          contextKey: context.contextKey,
          sendIdempotencyKey: params.idempotencyKey,
          ...(params.requester?.deviceId ? { requesterDeviceId: params.requester.deviceId } : {}),
          ...(params.requester?.connId ? { requesterConnId: params.requester.connId } : {}),
          now,
        });
      }
      await reportOutcome({
        result,
        absorbed,
        context,
        messageId,
        publishedAgentName,
        sessionKey: params.sessionKey,
        idempotencyKey: params.idempotencyKey,
        transport: params.transport,
        receive,
        now,
        reconcile: deps.reconcile ?? reconcileA2aExchange,
      });
      deps.onSettled?.(result);
      return result;
    })
    .catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      log.warn(`evt=a2a_send_failed context=${context.contextKey} detail=${JSON.stringify(detail)}`);
      noteA2aDeliveryState({
        sessionKey: params.sessionKey,
        idempotencyKey: params.idempotencyKey,
        state: "failed",
        detail,
      });
      const result: A2aSendResult = { status: "refused", reason: "peer_unreachable", detail };
      deps.onSettled?.(result);
      return result;
    });
  // Not awaited: the peer's answer arrives when its agent has finished, and the
  // caller is an RPC that must not hold a socket open for a turn.
  void settled;

  return { status: "started", context };
}

/**
 * Say what happened to one message, and chase it when that is not yet known.
 *
 * THREE SILENCES, ONE DOOR. A refused send, an `uncertain` one and a stream
 * that ended without a terminal state were three separate ways for a chat to
 * show the person's question and nothing else, for ever. They are one branch
 * now, and the discriminant is runtime state rather than wording: the peer's
 * own last reported task state, asked of `isTerminalA2aTaskState`.
 *
 * WHY AN `accepted` SEND CAN STILL BE UNFINISHED. The host ends a stream that
 * ran past its deadline with nothing terminal, deliberately -- saying
 * `completed` because it stopped listening would be the optimism
 * `docs/conversations.md` forbids -- and a connection that breaks mid-answer
 * ends the same way. The importer read both as "accepted" and stopped there.
 * `accepted` is true and it is about the REQUEST; whether the exchange
 * finished is a different fact and is the one the person is waiting on.
 *
 * NOT AWAITED BY THE SEND. Reconciliation is one more request to the other
 * instance and can take as long as any other; the caller is an RPC that has
 * already returned. It reports into the chat, which is where the person is
 * looking.
 */
async function reportOutcome(params: {
  result: A2aSendResult;
  /** False when a frame the peer sent could not be absorbed. Never silent. */
  absorbed: boolean;
  context: A2aContext;
  messageId: string;
  publishedAgentName: string;
  sessionKey: string;
  idempotencyKey: string;
  transport: A2aTransport;
  receive: typeof receiveA2aPeerMessage;
  now: () => number;
  reconcile: typeof reconcileA2aExchange;
}): Promise<void> {
  const { result } = params;
  if (result.status === "refused") {
    noteA2aDeliveryState({
      sessionKey: params.sessionKey,
      idempotencyKey: params.idempotencyKey,
      state: "failed",
      detail: result.detail ?? result.reason,
    });
    return;
  }
  // A TERMINAL STATE IS NOT A SUCCESSFUL ONE, and reading it as one put F5's
  // own sentence back inside the branch the F5 fix created.
  // `TERMINAL_A2A_TASK_STATES` holds `failed` and `rejected` as well, and the
  // host settles `failed` for two reasons of its own: its chat has gone, and
  // its reply hit the causal bound. Both left the person's message in the chat
  // with nothing after it. Found by the independent review (K3).
  //
  // `completed` and `canceled` are the two the person does not need telling
  // about -- one produced the answer they are reading, and the other is what
  // they asked for -- and they are named rather than inferred from the set.
  const state = result.status === "accepted" ? result.taskState : undefined;
  if (params.absorbed && (state === "completed" || state === "canceled")) {
    return;
  }
  if (params.absorbed && state !== undefined && isTerminalA2aTaskState(state)) {
    // Terminal and unsuccessful. The other instance has told us how it ended,
    // so there is nothing to reconcile -- only something to say.
    noteA2aDeliveryState({
      sessionKey: params.sessionKey,
      idempotencyKey: params.idempotencyKey,
      state: "failed",
      detail: `the other instance ended the exchange as ${state}`,
    });
    return;
  }
  // NOTHING IS SAID YET. An exchange that is merely unfinished is ordinary for
  // a long turn, so the chat stays quiet while the other instance is asked; the
  // cause goes to the log, which is where an operator looks for it.
  const detail = !params.absorbed
    ? "part of the other instance's answer could not be recorded here"
    : result.status === "uncertain"
      ? result.detail
      : `the other instance ended the exchange without a final state${result.taskState ? ` (${result.taskState})` : ""}`;
  log.info(`evt=a2a_exchange_unfinished context=${params.context.contextKey} detail=${JSON.stringify(detail)}`);
  // A RECONCILIATION THAT THROWS IS `unknown`, NEVER `failed`. The real
  // transport answers rather than throwing -- that is the whole point of
  // `A2aTaskFetchResult`'s third arm -- but the send's own `catch` is right
  // there, and letting a throw fall into it would report "did not reach the
  // other instance" about an exchange nobody established anything about. The
  // three states are only worth having if the failure mode of asking is one of
  // them rather than the most alarming one.
  let reconciled: A2aExchangeReconciliation;
  try {
    reconciled = await params.reconcile({
      context: params.context,
      ...(result.peerTaskId ? { peerTaskId: result.peerTaskId } : {}),
      messageId: params.messageId,
      transport: params.transport,
      publishedAgentName: params.publishedAgentName,
      receive: params.receive,
      now: params.now,
    });
  } catch (error) {
    reconciled = {
      state: "unknown",
      detail: `asking the other instance about it failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  log.info(
    `evt=a2a_exchange_reconciled context=${params.context.contextKey} state=${reconciled.state}` +
      ` detail=${JSON.stringify(reconciled.detail)}`,
  );
  // `finished` has its answer in the chat (a frame that could not be recorded
  // the first time was read back by the pull), and `working` is a long turn
  // whose reply comes later (`reply-poke.ts`). Only what the person could not
  // otherwise know is said.
  if (reconciled.state === "failed" || reconciled.state === "unknown") {
    noteA2aDeliveryState({
      sessionKey: params.sessionKey,
      idempotencyKey: params.idempotencyKey,
      state: reconciled.state,
      detail: reconciled.detail,
    });
  }
}
