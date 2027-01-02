/**
 * A teammate message to the other side of a chat another instance started.
 *
 * THE SHARING SIDE'S ARM, AND THE MIRROR OF `remote-teammate.ts`. There a local
 * agent names an agent on another instance by `agentId`. Here the agent this
 * instance shares is answering whoever started its chat, and that party has no
 * agent id, no session and no label on this instance. What it has is the
 * conversation, and the conversation IS the hosted chat. So the reply route is
 * the hosted chat's own session key, in team chat's own terms: an exact
 * canonical `sessionKey` on `action=send`.
 *
 * IT CAN NAME NOTHING THE TOOL COULD NOT NAME BEFORE. The arm answers only for
 * the CALLER's own chat, whose key comes from the trusted tool context and
 * never from an argument: the `sessionKey` argument equal to it, or (operator,
 * 2026-09-23) no address at all, and only when the store says that chat hosts
 * a live conversation. Every other key is `kind: "local"` and goes down the
 * ordinary path with its ordinary checks. In a chat that is not hosted the same
 * call keeps the refusal it has always had ("cannot target the calling
 * session"). Pasted into any other chat, a route does nothing.
 *
 * A CHAT MAY HOLD SEVERAL CONVERSATIONS (a team room), and then `to`, a contact
 * handle, says whose (`a2a/conversation/hosted-recipients.ts`). Everything the
 * send does after that is THAT conversation's: its open request, its poke
 * address and watcher, and the row, which names it (`toConversation`) so only
 * its own reader carries it.
 *
 * IT RECORDS AND IT CALLS NOBODY. The accepted send becomes an outgoing
 * team-chat row in the hosted chat, through the descriptor every local send
 * already returns (`agents/session-tool-result-guard.ts` writes the row). What
 * carries that row to the other instance is the conversation's own transports.
 *
 * A SEND AFTER THEIR REQUEST HAS ENDED STILL REACHES THEM, AND IS NEVER
 * PROMISED. Every road a message takes back rides a task the other side
 * started. While one of theirs is unfinished, its stream or the watcher that
 * stream left behind carries the send, and nothing more is done here. Once it
 * has ended there is no stream, which is the ORDINARY case and not an edge: an
 * owner asking their agent to write to the other side does so in a turn of
 * their own, after the other side's request is over. So such a send starts the
 * host's one detached watcher (`a2a/transport/late-reply-watch.ts`), which
 * waits for THIS turn to settle and then pokes the address their instance gave;
 * their instance asks again after its newest task and is answered with what was
 * sent since (`a2a/transport/server-handler.ts`, `resubscribe`). Once per turn,
 * because the watcher is one per conversation: two sends in a turn are one poke
 * and one pull.
 *
 * WHAT THE AGENT IS TOLD IS WHAT IS TRUE. Whether the poke is honoured is
 * decided on THEIR instance, by a reply window on THEIR session that this one
 * can never see (`a2a/conversation/reply-window.ts`): a day after their last
 * message, longer if they asked to wait, closed at once if they pressed Stop.
 * So the answer says sent, and says when it reaches them. With NO address there
 * is no way to tell them anything is waiting, the send would be recorded and
 * never collected, and saying `accepted` to that is the one answer that cannot
 * be recovered from: it is refused in words, as it always was.
 *
 * REUSE. `chooseA2aHostedRecipient` (over `listA2aHostedConversations`, the one
 * owner of "the live conversations peers started in this chat"), `listA2aTasksForContext` and
 * `isTerminalA2aTaskState` (the store and the vocabulary),
 * `readA2aContextReplyPokeUrl` and `watchForA2aLateReply` (the address and the
 * watcher the late reply already had), `buildA2aPeerSendRecord` (the record's
 * one owner), the teammate descriptor.
 */

import crypto from "node:crypto";
import { type A2aHostedRecipientDeps, chooseA2aHostedRecipient } from "../../a2a/conversation/hosted-recipients.js";
import { a2aHostedCrossing, isA2aHostedSessionKeyShape } from "../../a2a/conversation/hosted-turn.js";
import { buildA2aPeerSendRecord } from "../../a2a/conversation/peer-send.js";
import { isTerminalA2aTaskState } from "../../a2a/conversation/task-state.js";
import { a2aFilesNamedInText, a2aHostedReplyMayOfferFiles } from "../../a2a/files/conversation-files-offer.js";
import { readA2aContextReplyPokeUrl } from "../../a2a/store/contexts.js";
import { listA2aTasksForContext } from "../../a2a/store/tasks.js";
import { watchForA2aLateReply } from "../../a2a/transport/late-reply-watch.js";
import { turnIsInside, turnProvenanceStamp } from "../../sessions/message-origin.js";
import {
  TEAM_CHAT_MAX_CAUSAL_HOPS,
  type TeamChatCausalChain,
  teamChatHopLimitReached,
  type TeamChatMessageDescriptor,
} from "../../sessions/team-chat.js";
import { isOutsideTurnForGate } from "../tools/policy/outside-turn-gate.js";
import { API_TURN_TEAM_CHAT_TREE_REFUSAL } from "./api-turn-tree.js";
import { OUTSIDE_TEAM_CHAT_TARGET_REFUSAL, type AgentChatToolContext } from "./target.js";

export type HostedPeerSendAnswer =
  | { kind: "local" }
  | { kind: "refused"; error: string; hopLimit?: true }
  | {
      kind: "answered";
      payload: Record<string, unknown>;
      teamChatMessages: TeamChatMessageDescriptor[];
      /** Whom it went to, as the model may be told of them. */
      recipient: { handle?: string; name: string };
    };

export type HostedPeerSendDeps = A2aHostedRecipientDeps & {
  listTasks?: typeof listA2aTasksForContext;
};

/** The arguments that would name a second target beside the route. */
const OTHER_ADDRESS_ARGS = ["agentId", "label", "threadId"] as const;

/** No request of theirs is open AND their instance gave no address: a send now would never be collected. */
const NO_WAY_TO_REACH_THEM =
  "The other side has no request open in this conversation and their instance gave no address to be told at, so a message sent now would not reach them. Send it when they next write; what you say here in the meantime stays with your operator.";

/** `to` in a chat nobody outside started. */
const TO_OUTSIDE_A_SHARED_CHAT =
  "to names somebody on the other side of a chat another Arc instance started, and this chat is not one. Message a local session by sessionKey or label.";

/** Nothing named, in a chat shaped like a shared one whose conversations have all ended. */
const NOBODY_LEFT =
  "Nobody on another instance is in this conversation any more, so there is nobody to send to. Message a local session by sessionKey or label.";

/**
 * What an accepted send is told when nothing of theirs is open. NEVER A
 * PROMISE: the window it names lives on their session and cannot be seen here.
 */
const SENT_AFTER_THEIR_REQUEST_ENDED =
  "Sent. The other side has no request open, so their instance is told a message is waiting once this turn ends. It reaches them if they are still expecting a reply: for a day after their last message, longer if they asked to wait, and not at all if they stopped the conversation.";

const FILE_NOT_SENT =
  "The message was sent without its file: from this chat a file goes only when your operator asks for it here.";

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Whether the turn is the owner's own in this chat: the message they typed here started it (`hostedOwnerTurn`).
 *
 * The outside-turn test alone cannot say so. A chat another instance opened never passes an inside origin on, so the
 * owner's turn in it is marked `sessionRefused` (`withSessionPassOnMark`) and reads as outside there. The mark limits
 * what the turn hands to other sessions; this send stays in the chat. The origin is asked too, since a caller may have
 * narrowed the one the run holds.
 */
function isOwnersOwnTurn(context: Partial<Pick<AgentChatToolContext, "senderOrigin" | "hostedOwnerTurn">>): boolean {
  const turn = context.senderOrigin;
  return context.hostedOwnerTurn === true && turn !== undefined && turnIsInside(turn) && !turn.passedOn;
}

export function answerHostedPeerSend(params: {
  action: string;
  args: Record<string, unknown>;
  context: Pick<AgentChatToolContext, "requesterSessionKey"> &
    Partial<Pick<AgentChatToolContext, "senderOrigin" | "outsideTurn" | "hostedOwnerTurn">>;
  parentChain?: TeamChatCausalChain;
  deps?: HostedPeerSendDeps;
}): HostedPeerSendAnswer {
  if (params.action !== "send") {
    return { kind: "local" };
  }
  const requester = params.context.requesterSessionKey;
  const named = text(params.args.sessionKey);
  const to = text(params.args.to);
  const other = OTHER_ADDRESS_ARGS.find((name) => text(params.args[name]));
  // WHICH CHAT THE CALL MEANS. Its own key, as before; or, in a shared chat,
  // nothing at all (operator, 2026-09-23: absent is this chat). A call naming
  // anything else is every other call, unless it also names a party here.
  const meansThisChat = named ? named === requester : !other;
  if (!meansThisChat) {
    return to
      ? {
          kind: "refused",
          error: `to names somebody on the other side of this chat and is used alone; ${named ? "sessionKey" : other} names a session on this instance. Send again with one of them.`,
        }
      : { kind: "local" };
  }
  // A chat that crosses by its agent's reply has no reader of sends, so a send
  // there would be recorded and never carried. It is every other call.
  const choice =
    isA2aHostedSessionKeyShape(requester) && a2aHostedCrossing(requester) === "send"
      ? chooseA2aHostedRecipient({
          sessionKey: requester,
          ...(to ? { to } : {}),
          ...(params.deps ? { deps: params.deps } : {}),
        })
      : ({ kind: "none" } as const);
  if (choice.kind === "none") {
    if (to) {
      return { kind: "refused", error: TO_OUTSIDE_A_SHARED_CHAT };
    }
    // Nothing named is only ever this chat, and there is nobody in it to send to.
    return !named && isA2aHostedSessionKeyShape(requester)
      ? { kind: "refused", error: NOBODY_LEFT }
      : { kind: "local" };
  }
  if (choice.kind === "refused") {
    return choice;
  }
  if (teamChatHopLimitReached(params.parentChain)) {
    return {
      kind: "refused",
      hopLimit: true,
      error: `This team-chat chain reached the ${TEAM_CHAT_MAX_CAUSAL_HOPS}-hop loop limit. A new independent turn can continue the conversation.`,
    };
  }
  // In a hosted chat, the owner's own turn or a reply on the remote peer's own
  // turn (`origin === "remote"`) may cross back on the thread the remote agent
  // opened here; other outside turns (api, hook, cron, contact) are refused (T-1209).
  if (params.context.outsideTurn || params.context.senderOrigin?.origin === "api") {
    const isOutsideSender = isOutsideTurnForGate({ turnOrigin: params.context.senderOrigin });
    if (isOutsideSender && params.context.senderOrigin?.origin === "api") {
      return { kind: "refused", error: API_TURN_TEAM_CHAT_TREE_REFUSAL };
    }
    if (
      params.context.outsideTurn &&
      isOutsideSender &&
      params.context.senderOrigin?.origin !== "remote" &&
      !isOwnersOwnTurn(params.context)
    ) {
      return { kind: "refused", error: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL };
    }
  }
  // TWO ADDRESSES IN ONE CALL IS REFUSED, as the remote arm refuses it: words
  // meant for a local session must not leave the instance on a guess.
  if (other) {
    return {
      kind: "refused",
      error: `This chat's other side is named by to alone; ${other} names somebody on this instance. Send again without ${other}, or with a sessionKey to message a local session.`,
    };
  }
  const message = text(params.args.message);
  if (!message) {
    return { kind: "refused", error: "message is required." };
  }
  // EVERYTHING BELOW IS THIS ONE CONVERSATION'S: whether their request is
  // open, the address to poke, the watcher, the row. Never the chat's first.
  const { conversation } = choice.recipient;
  const tasks = (params.deps?.listTasks ?? listA2aTasksForContext)(conversation.contextKey);
  // While a request of theirs is unfinished, its stream or the watcher that
  // stream left behind carries this send. NOTHING IS STARTED THEN, on purpose:
  // a poke after every ordinary exchange would arm the other instance's
  // thirty second brake against the late send that really needs it.
  const theirsIsOpen = tasks.some((task) => !isTerminalA2aTaskState(task.state));
  if (!theirsIsOpen && !readA2aContextReplyPokeUrl(conversation.contextKey)) {
    return { kind: "refused", error: NO_WAY_TO_REACH_THEM };
  }
  if (!theirsIsOpen) {
    // Detached and never awaited: it outlives this call by design, waits for
    // the turn this call is part of to settle, and only then pokes, so the row
    // this answer becomes is in the transcript before anybody asks for it. One
    // per conversation, so a second send in the same turn starts nothing.
    void watchForA2aLateReply(conversation, {}, "late_send");
  }

  const replyTo = Array.isArray(params.args.replyTo) ? [...new Set(params.args.replyTo.map(text).filter(Boolean))] : [];
  const replyId = crypto.randomUUID();
  // Who it goes to: the speaker the handle named, or the conversation's one
  // speaker, as the chat's own entry keeps them, so the card names them from
  // the row rather than by reading the chat back. None when the send names the
  // conversation and not one speaker of it.
  const { addressee } = choice.recipient;
  const recipient = {
    ...(choice.recipient.handle ? { handle: choice.recipient.handle } : {}),
    name: choice.recipient.name,
  };
  const turn = params.context.senderOrigin;
  const stamp = turnProvenanceStamp(
    turn ? { ...turn, sessionRefused: isOwnersOwnTurn(params.context) ? undefined : true } : undefined,
  );
  const fileNotSent =
    a2aFilesNamedInText(message).length > 0 &&
    !a2aHostedReplyMayOfferFiles(conversation, { turnOrigin: stamp.origin, scheduledJobs: stamp.scheduledJobs });
  return {
    kind: "answered",
    recipient,
    payload: {
      status: "accepted",
      replyId,
      // The same word the importing side's arm answers with: this message
      // leaves the instance.
      remote: true,
      // WHOM, as the model knows them: the handle in their tag and their
      // name. Never this chat's key, the conversation's key, a peer id or a
      // subject id (operator, 2026-09-23); no route is needed to send again.
      to: recipient,
      ...(theirsIsOpen ? {} : { delivery: SENT_AFTER_THEIR_REQUEST_ENDED }),
      ...(fileNotSent ? { warning: FILE_NOT_SENT } : {}),
    },
    teamChatMessages: [
      {
        message,
        teamChat: buildA2aPeerSendRecord({ conversation, replyId, replyTo, ...(addressee ? { addressee } : {}) }),
        provenance: { kind: "inter_session", sourceSessionKey: requester, sourceTool: "teammate", ...stamp },
      },
    ],
  };
}
