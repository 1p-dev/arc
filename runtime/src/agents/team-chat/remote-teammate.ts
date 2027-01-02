/**
 * A teammate message to an agent that runs on another instance.
 *
 * WHAT A TEAM THREAD IS WHEN ONE END RUNS ELSEWHERE, which is the question this
 * answers and the reason it is not simply another call site. Everything after
 * `resolveAgentChatTarget` addresses a LOCAL target session -- the project
 * check, a durable thread row keyed on a `targetSessionKey`, the run mark, the
 * delivery -- and an imported agent has none of them. So the remote arm does
 * not build a local thread for a remote end: a teammate conversation with an
 * imported agent IS the `a2a_contexts` client row a direct chat already opens,
 * and `sendA2aConversationMessage` already finds or opens exactly that, writes
 * the requester's turn, takes the hop and feeds every frame to the ingress.
 *
 * THE ONE THING THAT DIFFERS FROM A DIRECT CHAT is whose chat the conversation
 * lives in, and it is one argument: `chat: { kind: "local_agent" }`. The
 * conversation row then names the SENDING agent, so the ingress reads the
 * peer's answer as input and wakes it once -- which is what a teammate reply
 * does locally -- rather than projecting it as a remote agent's own output.
 * `conversation/outbound.ts` carries the three couplings that follow from it.
 *
 * WHAT IT COSTS, DECIDED DELIBERATELY. A remote teammate exchange has NO
 * `threadId`, because a thread row is keyed on a local target session key and
 * inventing one would be a second owner of the conversation's identity. Three
 * consequences, each refused in words rather than half-answered:
 *
 *   - `status` and `open` have no thread to report on;
 *   - `set-label` has no local session here to name.
 *
 * `wait` IS ANSWERED, AND IT NEVER BLOCKS. There is no local run to wait for:
 * the run is on the other instance and its answer arrives in this chat when it
 * is ready, which may be after the stream that carried the send has ended. What
 * `wait` does here is say for how long such a late answer is still welcome. It
 * sets the chat's reply window (`a2a/conversation/reply-window.ts`), returns at
 * once, and the answer wakes the agent when it comes. Every send already allows
 * a day; `wait` is for longer, for shorter, or for zero, which stops waiting.
 *
 * THE SEND STILL LEAVES ITS OUTGOING ROW, the one a local send leaves: the
 * tool result carries a `teamChatMessages` descriptor, the tool-result guard
 * writes it beside the result, and the teammate card draws it as "<sender> →
 * <imported agent>". Without it the chat showed the other side's answers and
 * never what was asked (found live on 2026-09-22). The record wants a
 * `threadId` and there is no thread row, so it carries the sending chat's own
 * key, the same choice `a2a/conversation/peer-send.ts` makes on the other side;
 * it has no `toSessionKey`, because the imported agent has no session here.
 *
 * ITS FILES CROSS AS A DIRECT CHAT'S DO. A `workspace://` link in the message
 * is offered with it through `prepareA2aOutgoingFiles`, the same preparation
 * `chat.send`'s remote branch hands `sendA2aConversationMessage`, and the words
 * that cross carry the file's plain name. The outgoing row keeps the original,
 * as a person's own chat does. Found live on 2026-09-23: this arm passed the
 * raw text and the host read a link it could not open.
 *
 * REUSE. `resolveA2aExecution` and `describeA2aExecutionRefusal` (the one
 * resolver that owns "does this agent run here", the same one the direct-chat
 * dispatch branch and `checkAgentChatTargetAccess` ask), `sendA2aConversationMessage`
 * and `a2aHopsRemaining` (chunk C part 1), `getA2aContext` (the store),
 * `TEAM_CHAT_MAX_CAUSAL_HOPS` (the one bound, shared with the local arm),
 * `prepareA2aOutgoingFiles` (the direct chat's file preparation). New mechanism
 * count: zero.
 */

import crypto from "node:crypto";
import { a2aHopsRemaining } from "../../a2a/conversation/hop-guard.js";
import { sendA2aConversationMessage } from "../../a2a/conversation/outbound.js";
import {
  A2A_REPLY_WINDOW_MAX_MS,
  A2A_REPLY_WINDOW_SEND_MS,
  setA2aReplyWindow,
} from "../../a2a/conversation/reply-window.js";
import { describeA2aExecutionRefusal, resolveA2aExecution } from "../../a2a/dispatch/remote-execution.js";
import { prepareA2aOutgoingFiles } from "../../a2a/files/conversation-files-offer.js";
import { getA2aContext, listA2aContextsForSession } from "../../a2a/store/contexts.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import {
  TEAM_CHAT_MAX_CAUSAL_HOPS,
  type TeamChatCausalChain,
  teamChatHopLimitReached,
  type TeamChatMessageDescriptor,
} from "../../sessions/team-chat.js";
import { resolveOwnAgentName } from "../agent-name.js";
import { isOutsideTurnForGate } from "../tools/policy/outside-turn-gate.js";
import { API_TURN_TEAM_CHAT_TREE_REFUSAL } from "./api-turn-tree.js";
import { OUTSIDE_TEAM_CHAT_TARGET_REFUSAL, type AgentChatToolContext } from "./target.js";

/**
 * What the tool should do with this call.
 *
 * `local` means this is not a remote target at all and the ordinary path
 * continues untouched, which is what every existing teammate call gets.
 */
export type RemoteTeammateAnswer =
  | { kind: "local" }
  | { kind: "refused"; error: string; hopLimit?: true }
  | { kind: "answered"; payload: Record<string, unknown>; teamChatMessages?: TeamChatMessageDescriptor[] };

/** The actions that mean something for a conversation with no local thread. */
const REMOTE_TEAMMATE_ACTIONS = new Set(["start", "send", "wait"]);

const HOUR_MS = 60 * 60 * 1000;

/**
 * The arguments that address a session on THIS instance, which a remote agent
 * never has. `label` also names the session a local `start` creates.
 */
const LOCAL_ADDRESS_ARGS = ["sessionKey", "label", "threadId"] as const;

/**
 * What only a session on THIS instance can be handed (arc): files and texts
 * pinned to it, skills it keeps and tools loaded for it, read and loaded here,
 * the compaction settings written on its row, and the project it is filed under (A-1125-54). Sent to another instance
 * they would be dropped in silence, and the starter would believe its directive
 * went with the message.
 */
const LOCAL_HAND_OVER_ARGS = ["pinnedFiles", "pinnedText", "skills", "tools", "compaction", "project"] as const;

/**
 * Why an action that needs a thread cannot have one here.
 *
 * Each sentence says what is true and what to do instead, because "not
 * supported" sends an agent looking for a switch to turn on. They are NOT the
 * `direct_chat_only` sentence: that one says this way in is not available yet,
 * and once the send below works it would be false.
 */
const NO_LOCAL_THREAD: Record<string, (agentId: string) => string> = {
  status: (agentId) =>
    `"${agentId}" runs on another instance, so this conversation has no local thread to report on. Send it a message with agentId="${agentId}" and its answer arrives in this chat.`,
  open: (agentId) =>
    `"${agentId}" runs on another instance, so there is no local thread to open. action=send with agentId="${agentId}" starts the conversation and continues it.`,
  "set-label": (agentId) => `"${agentId}" runs on another instance, so there is no local session here to name.`,
  post: (agentId) =>
    `"${agentId}" runs on another instance, which has no queue of this instance's to post into. Use action=send with agentId="${agentId}".`,
};

/**
 * Does this `agentId` name an agent on another instance?
 *
 * Exported for the ONE caller that has to ask before this module runs: the
 * `teammate` tool validates its arguments above the runtime, and its rules for
 * `send` are about addressing a LOCAL session -- a `sessionKey` or a `label`,
 * and never an `agentId`. A remote teammate has none of the three, by design,
 * so those rules refused every continuation of a remote conversation before
 * `answerRemoteTeammateAction` was reached, and the sentences above cheerfully
 * sent an agent into that refusal. Found by the paired journey.
 *
 * It is the same resolver the arm itself asks, so the tool and the arm cannot
 * disagree about which side of the boundary an agent is on.
 */
export function namesARemoteTeammate(agentId: unknown): boolean {
  const named = typeof agentId === "string" ? agentId.trim() : "";
  return named ? resolveA2aExecution(normalizeAgentId(named)).kind !== "local" : false;
}

/**
 * What this instance calls the sending agent: its contact card's name
 * (`agents/agent-name.ts`). NEVER ITS ID, which is this instance's own: an
 * agent with no name sends none, and the other side then reads "Remote Agent".
 * A name the owner gave is sent as written, even one that spells the id.
 */
function sendingAgentName(context: AgentChatToolContext): string | undefined {
  return resolveOwnAgentName(context.cfg, context.requesterAgentId);
}

export type RemoteTeammateDeps = {
  send?: typeof sendA2aConversationMessage;
  readContext?: typeof getA2aContext;
  setReplyWindow?: typeof setA2aReplyWindow;
};

/**
 * `wait` for a remote agent: how long a late answer is still welcome here.
 *
 * `hours` is clamped by the window's owner (a week at most, zero closes), and a
 * call that names none asks for what a send allows. Refused in words when this
 * chat has no conversation with that agent, because there is then nothing a
 * reply could be an answer to.
 */
async function answerRemoteWait(params: {
  agentId: string;
  grantId: string;
  args: Record<string, unknown>;
  context: AgentChatToolContext;
  deps?: RemoteTeammateDeps;
}): Promise<RemoteTeammateAnswer> {
  const sessionKey = params.context.requesterSessionKey;
  const conversing = listA2aContextsForSession(sessionKey).some(
    (context) => context.grantId === params.grantId && context.state === "active" && context.role === "client",
  );
  if (!conversing) {
    return {
      kind: "refused",
      error: `This chat has not messaged "${params.agentId}" yet, so there is no answer to wait for. Use action=send with agentId="${params.agentId}" first.`,
    };
  }
  const asked = params.args.hours;
  const forMs = typeof asked === "number" && Number.isFinite(asked) ? asked * HOUR_MS : A2A_REPLY_WINDOW_SEND_MS;
  const until = await (params.deps?.setReplyWindow ?? setA2aReplyWindow)({ sessionKey, forMs });
  if (until === null) {
    return { kind: "refused", error: "This chat has no session record to keep the wait on." };
  }
  return {
    kind: "answered",
    payload: {
      status: until === 0 ? "closed" : "waiting",
      agentId: params.agentId,
      remote: true,
      // When the wait ends, or null once it has been closed. Nothing blocks and
      // nothing fires then: a reply after it is simply not collected.
      repliesAllowedUntil: until === 0 ? null : new Date(until).toISOString(),
      maxHours: A2A_REPLY_WINDOW_MAX_MS / HOUR_MS,
    },
  };
}

/**
 * Answer a teammate call whose target runs on another instance.
 *
 * ONLY THE `agentId` FORM CAN NAME ONE, and that is a fact about the other
 * forms rather than a shortcut: a `sessionKey`, a `label` and a `threadId` all
 * address a local session, and an imported agent has none, so they cannot
 * resolve to one. They keep their existing answer through
 * `checkAgentChatTargetAccess`, which asks the same resolver.
 */
export async function answerRemoteTeammateAction(params: {
  action: string;
  args: Record<string, unknown>;
  context: AgentChatToolContext;
  parentChain?: TeamChatCausalChain;
  deps?: RemoteTeammateDeps;
}): Promise<RemoteTeammateAnswer> {
  const named = typeof params.args.agentId === "string" ? params.args.agentId.trim() : "";
  if (!named) {
    return { kind: "local" };
  }
  const agentId = normalizeAgentId(named);
  const decision = resolveA2aExecution(agentId);
  if (decision.kind === "local") {
    return { kind: "local" };
  }
  if ((params.action === "start" || params.action === "send") && teamChatHopLimitReached(params.parentChain)) {
    return {
      kind: "refused",
      hopLimit: true,
      error: `This team-chat chain reached the ${TEAM_CHAT_MAX_CAUSAL_HOPS}-hop loop limit. A new independent turn can continue the conversation.`,
    };
  }
  const isOutsideSender = isOutsideTurnForGate({ turnOrigin: params.context.senderOrigin });
  if (isOutsideSender && params.context.senderOrigin?.origin === "api") {
    return { kind: "refused", error: API_TURN_TEAM_CHAT_TREE_REFUSAL };
  }
  // An outside turn may not initiate or continue an outbound remote-teammate
  // conversation with an agent on a connected instance (T-1209). Replies on a
  // thread a remote agent opened to this chat ride `hosted-peer-send.ts`
  // (`role === "server"`), never this outbound `agentId` arm (`role === "client"`).
  if (params.context.outsideTurn && isOutsideSender) {
    return { kind: "refused", error: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL };
  }
  if (decision.kind === "refused") {
    // The connection's real reason, not this module's: a revoked grant and an
    // unreachable peer are different things to an operator, and the resolver
    // is where that vocabulary lives.
    return { kind: "refused", error: describeA2aExecutionRefusal(decision.reason, agentId) };
  }
  if (!REMOTE_TEAMMATE_ACTIONS.has(params.action)) {
    const sentence = NO_LOCAL_THREAD[params.action];
    return {
      kind: "refused",
      error: sentence
        ? sentence(agentId)
        : `"${agentId}" runs on another instance, and action=${params.action} needs a local thread it does not have.`,
    };
  }
  // TWO ADDRESSES IN ONE CALL IS REFUSED, NOT RESOLVED IN THE REMOTE ONE'S
  // FAVOUR. Once the tool lets `send` name a remote agent by `agentId`, a call
  // carrying that AND a `sessionKey`, a `label` or a `threadId` names a session
  // on this instance as well, and this arm runs above every local lookup, so it
  // would win silently: words meant for a local session would leave the
  // instance. Before the tool's rule was relaxed that call was refused ("send
  // does not accept agentId"), and crossing the boundary is the wrong default
  // for an ambiguous one.
  const localAddress = LOCAL_ADDRESS_ARGS.find((name) => {
    const value = params.args[name];
    return typeof value === "string" && value.trim();
  });
  if (localAddress === "label" && params.action === "start") {
    // On start, label names the session start creates (its position); there
    // is no session here to name, and the other instance keeps its own names.
    return {
      kind: "refused",
      error: `"${agentId}" runs on another instance, and label names a session started on this one; there is no session here to give it. Start again with agentId="${agentId}" and no label.`,
    };
  }
  if (localAddress) {
    return {
      kind: "refused",
      error: `"${agentId}" runs on another instance and is named by agentId alone; ${localAddress} addresses a session on this instance. Send again with agentId="${agentId}" and no ${localAddress}, or drop agentId to message the local session.`,
    };
  }
  const localHandOver = LOCAL_HAND_OVER_ARGS.find((name) => params.args[name] !== undefined);
  if (localHandOver) {
    return {
      kind: "refused",
      error: `"${agentId}" runs on another instance; ${localHandOver} can be handed only to a session on this instance. Start it without ${localHandOver}, and put what it needs in the message.`,
    };
  }
  if (params.action === "wait") {
    return await answerRemoteWait({
      agentId,
      grantId: decision.target.grant.grantId,
      args: params.args,
      context: params.context,
      ...(params.deps ? { deps: params.deps } : {}),
    });
  }
  const message = typeof params.args.message === "string" ? params.args.message.trim() : "";
  if (!message) {
    return { kind: "refused", error: "message is required." };
  }

  const send = params.deps?.send ?? sendA2aConversationMessage;
  const readContext = params.deps?.readContext ?? getA2aContext;
  const result = await send({
    // THE SENDING AGENT'S OWN CHAT, which is what makes the answer come back to
    // it as input rather than being projected into a chat it is not watching.
    sessionKey: params.context.requesterSessionKey,
    chat: { kind: "local_agent", localAgentId: params.context.requesterAgentId },
    target: decision.target,
    transport: decision.transport,
    text: message,
    // ITS FILES, THE WAY A PERSON'S DIRECT CHAT SENDS THEM (`chat.send`'s remote
    // branch): each `workspace://` link is offered with the message under this
    // agent's own authority, and what crosses says the file's plain name, or
    // `<name> (not sent)`. The outgoing row below keeps what the agent wrote.
    prepareFiles: (conversation, crossingText) =>
      prepareA2aOutgoingFiles({
        contextKey: conversation.contextKey,
        sessionKey: params.context.requesterSessionKey,
        text: crossingText,
        attachments: [],
      }),
    idempotencyKey:
      typeof params.args.idempotencyKey === "string" && params.args.idempotencyKey.trim()
        ? params.args.idempotencyKey.trim()
        : `teammate:${crypto.randomUUID()}`,
    // WHO THE OTHER SIDE IS TOLD IS SPEAKING. Nothing passed this before, so
    // every agent's message crossed under the role word "Operator", and the
    // sharing side could not tell an agent's consult from a person's chat.
    ...(sendingAgentName(params.context) ? { agentDisplayName: sendingAgentName(params.context) } : {}),
    // An agent is speaking, not a person, and the hop guard reads exactly this
    // to decide whether the chain may be broken: a human breaks a chain and an
    // agent does not.
    provenance: { kind: "inter_session", sourceSessionKey: params.context.requesterSessionKey, sourceTool: "teammate" },
  });
  if (result.status === "refused") {
    return { kind: "refused", error: describeA2aExecutionRefusal(result.reason, agentId) };
  }

  // READ BACK, NOT CARRIED. The send advances the conversation's durable chain
  // after the row was resolved, so the context object in hand is one hop stale
  // and answering from it would tell the model it has a hop it has just spent.
  const chain = readContext(result.context.contextKey)?.chain ?? result.context.chain;
  return {
    kind: "answered",
    payload: {
      status: "accepted",
      agentId,
      // The same two fields the local arm answers with, from the conversation's
      // own durable count rather than a second counter.
      hopsRemaining: a2aHopsRemaining(chain),
      maxHops: TEAM_CHAT_MAX_CAUSAL_HOPS,
      // NO `sessionKey`, AND THAT IS THE CORRECTION THE JOURNEY FORCED. This
      // answered the REQUESTER's own session key, while the local arm's
      // `sessionKey` means the TARGET's -- the one an agent is told to pass
      // back to `action=send`. So a model following the tool's own contract
      // would have addressed itself. A remote teammate has no session key on
      // this instance at all; `agentId` is how it is named, and `remote` says
      // which of the two shapes this answer is.
      remote: true,
    },
    teamChatMessages: [
      {
        message,
        teamChat: {
          threadId: params.context.requesterSessionKey,
          fromAgentId: params.context.requesterAgentId,
          fromSessionKey: params.context.requesterSessionKey,
          toAgentId: agentId,
          deliveryMode: "wake",
          direction: "outgoing",
        },
        provenance: {
          kind: "inter_session",
          sourceSessionKey: params.context.requesterSessionKey,
          sourceTool: "teammate",
        },
      },
    ],
  };
}
