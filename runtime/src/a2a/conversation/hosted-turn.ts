/**
 * "Did somebody on another instance start this chat?", asked where a turn starts.
 *
 * What a turn is built with (its tools, its force-loaded skills) is decided off
 * the durable queue, long after the request that admitted the message, so the
 * question is asked of the STORE by the chat's session key: the conversation
 * row this chat hosts. `server` is our role when the other side called us, and
 * it is fixed for the conversation's life, so this never answers for an
 * importer's direct chat or for a local agent's teammate conversation, which
 * are `client`.
 *
 * ANY STATE ANSWERS. A turn queued before a connection was revoked, or a link
 * closed, runs after it, and it is still a turn for somebody who is not the
 * operator here.
 *
 * A STORE THAT WILL NOT READ ANSWERS "HOSTED", with no row in hand. Both
 * readers want the narrow answer to "we do not know who this was": the public
 * link's tool list, and the rules for writing to another instance.
 *
 * The per-turn cost for every other chat on the instance is one string split.
 * The shape is `a2aHostedSessionKey`'s (`admission.ts`), tested by the ONE shape
 * predicate below and used only to skip the query, never to decide anything:
 * `open/turn.test.ts` pins that a key that function mints passes it. The STORE
 * half stays each reader's own, and differs from the door's
 * (`isA2aHostedChat`) on purpose: the door wants an ACTIVE
 * conversation and refuses when in doubt, this one answers "hosted" when in
 * doubt, and merging the two would make one of them wrong.
 */

import { isAgentJailed } from "../../agents/policy/local-resource-principal.js";
import { teammateSendToolOfAgent } from "../../agents/team-chat/reply-tool.js";
import { TEAMMATE_SEND_TOOL_NAME } from "../../agents/tools/policy/teammate-tools.js";
import { isA2aSessionKeyShape, normalizeSessionKey } from "../../sessions/session-key-utils.js";
import { isA2aOpenGranteePeerId } from "../open/types.js";
import { listA2aContextsForSession } from "../store/contexts.js";
import { getA2aGrant } from "../store/grants.js";
import type { A2aContext, A2aGrant } from "../store/types.js";

/** `context` is null when the chat is shaped like a hosted one and the store would not read. */
export type A2aHostedTurn = { context: A2aContext | null };

/**
 * Is this the key of a chat another instance opened?
 *
 * THE SHAPE, NOT THE STORE. Only `admission.ts` mints `agent:<id>:a2a:<digest>`,
 * so an ordinary chat pays a string split and nothing else. A hosted key whose
 * conversation has ended answers true; every reader that decides something asks
 * the store as well.
 */
export function isA2aHostedSessionKeyShape(sessionKey: string): boolean {
  return isA2aSessionKeyShape(sessionKey);
}

/**
 * The skill a hosted chat carries. A reply there leaves this instance whatever
 * the model chose to read first, so this is loaded by the fact and not by the
 * model. Force-loaded, which on this platform is what "loaded for the chat" IS:
 * a plain `skills_load` lives in a tool result and nothing restores it after a
 * compaction, and a persisted pin is wiped when a chat moves project and would
 * miss every chat hosted before it shipped. The block is byte-identical on
 * every turn of a hosted chat, so it sits inside the cached system prompt.
 */
export const A2A_HOSTED_TURN_SKILL = "remote-agent-writing";

/**
 * One line on the model-bound tail of every turn, beside the message being
 * answered. Speak-back is the precedent: a mode-forced skill, and a line each
 * turn that says it is in force (`voice/conversation-modes.ts`). The live leak
 * this answers was in LATER turns, where a standing instruction of the agent's
 * own to print a notice won over rules it had read once.
 *
 * THE LINE OF A `capture` CHAT, where the reply itself crosses. A `send` chat
 * gets `buildA2aSharedChatReminder` instead.
 */
export const A2A_HOSTED_TURN_REMINDER = `[Hosted chat: your reply to a guest's message leaves this instance; the ${A2A_HOSTED_TURN_SKILL} rules in your prompt apply]`;

/**
 * The tool a SANDBOXED agent reaches the other side of a connection chat with
 * (`agents/tools/remote-send-tool.ts`). It takes no target: it always means
 * the other side of the chat its turn runs in.
 */
export const A2A_REMOTE_SEND_TOOL = "remote_send";

/**
 * Whose grant is behind a hosted chat.
 *
 *   `open`        a PUBLIC LINK's: anybody on the internet is typing.
 *   `connection`  another Player One instance's, through a grant our operator gave.
 *   `unknown`     shaped like a hosted chat, and the store would not say.
 *
 * Null for every chat nobody outside started. `a2a/open/turn.ts` reads the same
 * answer for the public link's tool list, so the two cannot disagree about
 * which chat is which.
 */
export type A2aHostedAdmission =
  | { kind: "open"; grant: A2aGrant }
  | { kind: "connection"; grant: A2aGrant }
  | { kind: "unknown" };

export function resolveA2aHostedAdmission(sessionKey: string | null | undefined): A2aHostedAdmission | null {
  const normalized = normalizeSessionKey(sessionKey);
  const hosted = resolveA2aHostedTurn(normalized)?.context;
  if (hosted === undefined || !normalized) {
    return null;
  }
  if (hosted === null) {
    return { kind: "unknown" };
  }
  try {
    // A FACT ABOUT THE CHAT, and a chat can hold several conversations (a team
    // room), so it is asked of every one of them and never of the first: a
    // public link's in it at all makes it a public link's, the narrow answer
    // for the tool list and the crossing alike.
    const grants = listA2aContextsForSession(normalized)
      .filter((row) => row.role === "server")
      .map((row) => getA2aGrant(row.grantId));
    const [first] = grants;
    if (!first || grants.some((grant) => !grant)) {
      return { kind: "unknown" };
    }
    const open = grants.find((grant) => grant && isA2aOpenGranteePeerId(grant.granteePeerId));
    return open ? { kind: "open", grant: open } : { kind: "connection", grant: first };
  } catch {
    return { kind: "unknown" };
  }
}

/**
 * How the agent of a hosted chat reaches the other side.
 *
 *   `send`     A SHARED CHAT IS A TEAM CHAT (operator, 2026-09-21). The agent's
 *              ordinary reply stays in the chat, with its operator, and only an
 *              explicit send crosses: `teammate` to the chat's own key for an
 *              ordinary agent (`agents/team-chat/hosted-peer-send.ts`), and
 *              `remote_send`, which names nothing, for a SANDBOXED one (operator,
 *              2026-09-23: "for sandboxed agents make a remote-send tool"). Both
 *              write the same row through the same arm. Replies have been
 *              explicit sends in team chat since 2026-07-24; capturing prose
 *              here is what let local chatter and the owner's talk cross.
 *   `capture`  the agent's reply crosses, as it always did: a sandboxed agent on
 *              a PUBLIC LINK, whose turn is clamped to the read and search floor
 *              and has no send of any kind. Also a sandboxed agent's hosted chat
 *              whose grant the store will not name, because the narrow answer
 *              keeps the owner's door shut.
 *
 * ONE OWNER, FIVE READERS, so they cannot disagree about one chat: the source
 * of what crosses (`reply-source.ts`), the line below, the tool's arm, the
 * turn's tool list (`agents/prompt/tools-phase.ts`, through
 * `a2aHostedChatOffersRemoteSend`), and the owner's door
 * (`gateway/server-methods/chat-append.ts`), which stays SHUT in a `capture`
 * chat because there the answer to the owner would cross.
 *
 * An ordinary agent answers with no row in hand, from the KEY's agent, which
 * `admission.ts` mints from the conversation's own. A sandboxed agent's answer
 * asks the store whose grant it is.
 */
export type A2aHostedCrossing = "send" | "capture";

export function a2aHostedCrossing(hostedSessionKey: string): A2aHostedCrossing {
  const normalized = normalizeSessionKey(hostedSessionKey);
  if (!isAgentJailed(normalized.split(":")[1], { sessionKey: normalized })) {
    return "send";
  }
  return resolveA2aHostedAdmission(normalized)?.kind === "connection" ? "send" : "capture";
}

/**
 * Is `remote_send` offered in this chat's turns? A SANDBOXED agent's connection
 * chat, and nothing else: not its own chats, not a public link, and never an
 * ordinary agent, which sends with `teammate`.
 */
export function a2aHostedChatOffersRemoteSend(sessionKey: string | null | undefined): boolean {
  const normalized = normalizeSessionKey(sessionKey);
  return Boolean(
    normalized &&
    isA2aHostedSessionKeyShape(normalized) &&
    isAgentJailed(normalized.split(":")[1], { sessionKey: normalized }) &&
    a2aHostedCrossing(normalized) === "send",
  );
}

/** What the owner is told on writing into a `capture` chat, where the door is shut. */
export const A2A_CAPTURE_CHAT_OWNER_REFUSAL =
  "This conversation's agent is sandboxed, so everything it says in this chat goes to the other side, and its answer to a private message from you would be read over there. Your message was not sent. Talk to this agent in a chat of your own.";

/**
 * The line of a `send` chat, which names the call that crosses. It rides every
 * turn of the chat, the owner's included. The team-chat guidance entry cannot
 * carry it: that entry is built from a `TeamChatRecord`, and a peer's message
 * deliberately has none (`sessions/remote-author.ts`).
 *
 * NO SESSION KEY, AND NO ROUTE AT ALL (operator, 2026-09-23: one id reaches the
 * model for a remote party, its contact handle). In a shared chat the send
 * needs none: no address means this chat, and `to` names whom by the handle
 * in their tag, which a chat with several other sides requires
 * (`agents/team-chat/hosted-peer-send.ts`). So the line is the same bytes in
 * every shared chat of an agent.
 *
 * It names the call the agent HAS: `teammate_send` for an agent that holds
 * the send-only form (every worker's messaging tool by default, and a coding
 * agent's in teammate's place: agents/team-chat/reply-tool.ts), `teammate`
 * for one that holds only that, and `remote_send` for a sandboxed one. It is
 * read from the agent's policy alone, so every shared chat of one agent still
 * carries the same bytes.
 */
export function buildA2aSharedChatReminder(hostedSessionKey: string): string {
  const normalized = normalizeSessionKey(hostedSessionKey);
  const agentId = normalized.split(":")[1] ?? "";
  const send = isAgentJailed(agentId, { sessionKey: normalized })
    ? `${A2A_REMOTE_SEND_TOOL}(to="<handle>", message="...")`
    : teammateSendToolOfAgent(agentId) === TEAMMATE_SEND_TOOL_NAME
      ? `${TEAMMATE_SEND_TOOL_NAME}(to="<handle>", message="...")`
      : `teammate(action="send", to="<handle>", message="...")`;
  // One short sentence (operator, 2026-09-23); what the tags mean is the
  // skill's key, and the skill is in the prompt already. The second clause is
  // load-bearing: without it the owner's questions were answered with a
  // send (live, 2026-09-23), because the line only said what crosses.
  return `[Shared chat: only what you send with ${send} reaches the other side; your plain reply is for your owner only]`;
}

export function resolveA2aHostedTurn(sessionKey: string | null | undefined): A2aHostedTurn | null {
  const normalized = normalizeSessionKey(sessionKey);
  if (!normalized || !isA2aHostedSessionKeyShape(normalized)) {
    return null;
  }
  try {
    const context = listA2aContextsForSession(normalized).find((row) => row.role === "server");
    return context ? { context } : null;
  } catch {
    return { context: null };
  }
}

/** The names a hosted chat adds to a turn's force-loaded skills. */
export function a2aHostedTurnForceLoadedSkills(hostedTurn: A2aHostedTurn | null): string[] {
  return hostedTurn ? [A2A_HOSTED_TURN_SKILL] : [];
}

/** The tail line of a hosted chat's turn, and nothing for any other chat. */
export function buildA2aHostedTurnContext(sessionKey: string | null | undefined): string | undefined {
  const normalized = normalizeSessionKey(sessionKey);
  if (!normalized || !resolveA2aHostedTurn(normalized)) {
    return undefined;
  }
  return a2aHostedCrossing(normalized) === "capture"
    ? A2A_HOSTED_TURN_REMINDER
    : buildA2aSharedChatReminder(normalized);
}
