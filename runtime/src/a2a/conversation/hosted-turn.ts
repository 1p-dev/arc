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
 * The per-turn cost for every other chat on the instance is one substring test.
 * The shape is `a2aHostedSessionKey`'s (`admission.ts`), used only to skip the
 * query, never to decide anything: `open/turn.test.ts` pins that a key that
 * function mints passes it.
 */

import { listA2aContextsForSession } from "../store/contexts.js";
import type { A2aContext } from "../store/types.js";

/** `context` is null when the chat is shaped like a hosted one and the store would not read. */
export type A2aHostedTurn = { context: A2aContext | null };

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
 * True whoever started the turn: a hosted chat can also hold its own operator's
 * private messages, and the prompt build does not know which this one is.
 */
export const A2A_HOSTED_TURN_REMINDER = `[Hosted chat: your reply to a guest's message leaves this instance; the ${A2A_HOSTED_TURN_SKILL} rules in your prompt apply]`;

export function resolveA2aHostedTurn(sessionKey: string | null | undefined): A2aHostedTurn | null {
  if (!sessionKey?.includes(":a2a:")) {
    return null;
  }
  try {
    const context = listA2aContextsForSession(sessionKey).find((row) => row.role === "server");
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
  return resolveA2aHostedTurn(sessionKey) ? A2A_HOSTED_TURN_REMINDER : undefined;
}
