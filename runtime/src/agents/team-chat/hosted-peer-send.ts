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
 * IT CAN NAME NOTHING THE TOOL COULD NOT NAME BEFORE. The arm answers only when
 * the `sessionKey` argument equals the CALLER's own session key, which comes
 * from the trusted tool context and never from an argument, and only when the
 * store says that chat hosts a live conversation. Every other key is
 * `kind: "local"` and goes down the ordinary path with its ordinary checks. In
 * a chat that is not hosted the same call keeps the refusal it has always had
 * ("cannot target the calling session"). Pasted into any other chat, a route
 * does nothing.
 *
 * IT RECORDS AND IT CALLS NOBODY. The accepted send becomes an outgoing
 * team-chat row in the hosted chat, through the descriptor every local send
 * already returns (`agents/session-tool-result-guard.ts` writes the row). What
 * carries that row to the other instance is the conversation's own transports.
 *
 * REFUSED WHEN THE OTHER SIDE HAS NOTHING OPEN. Every road a message takes back
 * rides a task the other side started: the live stream, its `resubscribe`, the
 * late pull. Once that task has ended there is none, so a send then would be
 * recorded and never collected. Saying `accepted` to that would be the one
 * answer that cannot be recovered from, so it is refused in words.
 *
 * REUSE. `findA2aHostedConversation` (the one owner of "the live conversation a
 * peer started in this chat"), `listA2aTasksForContext` and
 * `isTerminalA2aTaskState` (the store and the vocabulary),
 * `buildA2aPeerSendRecord` (the record's one owner), the teammate descriptor.
 */

import crypto from "node:crypto";
import { findA2aHostedConversation } from "../../a2a/conversation/admission.js";
import { a2aHostedCrossing } from "../../a2a/conversation/hosted-turn.js";
import { buildA2aPeerSendRecord } from "../../a2a/conversation/peer-send.js";
import { isTerminalA2aTaskState } from "../../a2a/conversation/task-state.js";
import { listA2aTasksForContext } from "../../a2a/store/tasks.js";
import type { TeamChatMessageDescriptor } from "../../sessions/team-chat.js";
import type { AgentChatToolContext } from "./target.js";

export type HostedPeerSendAnswer =
  | { kind: "local" }
  | { kind: "refused"; error: string }
  | { kind: "answered"; payload: Record<string, unknown>; teamChatMessages: TeamChatMessageDescriptor[] };

export type HostedPeerSendDeps = {
  findConversation?: typeof findA2aHostedConversation;
  listTasks?: typeof listA2aTasksForContext;
};

/** The arguments that would name a second target beside the route. */
const OTHER_ADDRESS_ARGS = ["agentId", "label", "threadId"] as const;

const NOTHING_OPEN =
  "The other side has no request open in this conversation, so a message sent now would not reach them. Send it when they next write; what you say here in the meantime stays with your operator.";

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function answerHostedPeerSend(params: {
  action: string;
  args: Record<string, unknown>;
  context: Pick<AgentChatToolContext, "requesterSessionKey">;
  deps?: HostedPeerSendDeps;
}): HostedPeerSendAnswer {
  const route = text(params.args.sessionKey);
  if (params.action !== "send" || !route || route !== params.context.requesterSessionKey) {
    return { kind: "local" };
  }
  const conversation = (params.deps?.findConversation ?? findA2aHostedConversation)(route);
  // A chat that crosses by its agent's reply has no reader of sends, so a send
  // there would be recorded and never carried. It is every other call.
  if (!conversation || a2aHostedCrossing(route) === "capture") {
    return { kind: "local" };
  }
  // TWO ADDRESSES IN ONE CALL IS REFUSED, as the remote arm refuses it: words
  // meant for a local session must not leave the instance on a guess.
  const other = OTHER_ADDRESS_ARGS.find((name) => text(params.args[name]));
  if (other) {
    return {
      kind: "refused",
      error: `This sessionKey is the route to the other side of this conversation and is used alone; ${other} names somebody on this instance. Send again without ${other}, or with a different sessionKey to message a local session.`,
    };
  }
  const message = text(params.args.message);
  if (!message) {
    return { kind: "refused", error: "message is required." };
  }
  const tasks = (params.deps?.listTasks ?? listA2aTasksForContext)(conversation.contextKey);
  if (!tasks.some((task) => !isTerminalA2aTaskState(task.state))) {
    return { kind: "refused", error: NOTHING_OPEN };
  }

  const replyTo = Array.isArray(params.args.replyTo) ? [...new Set(params.args.replyTo.map(text).filter(Boolean))] : [];
  const replyId = crypto.randomUUID();
  return {
    kind: "answered",
    payload: {
      status: "accepted",
      replyId,
      // The route again, which is how the conversation is continued.
      sessionKey: route,
      // The same word the importing side's arm answers with: this message
      // leaves the instance.
      remote: true,
    },
    teamChatMessages: [
      {
        message,
        teamChat: buildA2aPeerSendRecord({ conversation, replyId, replyTo }),
        provenance: { kind: "inter_session", sourceSessionKey: route, sourceTool: "teammate" },
      },
    ],
  };
}
