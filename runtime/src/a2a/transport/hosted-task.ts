/**
 * What a peer's task id entitles it to, and what it does not.
 *
 * WHY THIS IS ITS OWN MODULE. These are the three questions the request handler
 * asks that are not about the protocol at all: whose conversation is this, what
 * causal chain does a reconnect ride, and how much of this grant's allowance is
 * already spent. Each one is an authority rule with its own reasoning and its
 * own way of being got wrong, and each was got wrong once already (the review
 * of chunk C part 1 found two of the three). They sat among the members of
 * `A2ARequestHandler` in a 600-line file where the enumeration test asserts
 * that every member is in exactly one of two lists, so they were the part of
 * that file which was NOT the interface -- which is the seam to cut on, and the
 * reason this is a split by responsibility rather than by size.
 *
 * Nothing here touches the SDK. The handler maps these answers onto the
 * protocol; this module only decides them.
 */

import type { A2aHopAdvance } from "../conversation/hop-guard.js";
import { isTerminalA2aTaskState } from "../conversation/task-state.js";
import {
  getA2aContext,
  advanceA2aContextChain,
  listA2aContextsForGrant,
  listA2aContextsForSession,
} from "../store/contexts.js";
import { listA2aTasksForContext } from "../store/tasks.js";
import type { A2aContext } from "../store/types.js";

/** Conversations this grant still holds open, which is what the bound counts. */
export function countOpenA2aConversations(grantId: string): number {
  return listA2aContextsForGrant(grantId).filter((context) => context.state === "active").length;
}

/**
 * The HOSTED conversation a task belongs to, when it is still one a peer may act on.
 *
 * `role === "server"` IS THE LOAD-BEARING HALF, and leaving it out was a real
 * hole rather than a tidiness point. A task row is not necessarily hosted: the
 * importer writes one for its OWN client-role conversation under the IMPORT
 * grant (`conversation/outbound.ts`), with the host's chosen task id and the
 * operator's own chat as `localSessionKey`. Were a caller ever handed that
 * import grant, it could name the importer's own task id and reach two things
 * it must never reach: `cancelTask` would abort the run in the OPERATOR's chat,
 * and `resubscribe` would stream that chat's tail back through the projection.
 *
 * A FAIL-CLOSED BELT TODAY. `authorizeA2aRequest` authorises only incoming
 * grants, so no caller holds an import grant on this surface. The arm that
 * would have handed one over (a host calling back) was removed; the check stays
 * because it costs one comparison and the harm it guards is total. Found by the
 * independent review of part 1 (K2).
 */
export function findA2aConversationForTask(contextKey: string): A2aContext | null {
  const context = getA2aContext(contextKey);
  return context && context.state === "active" && context.role === "server" ? context : null;
}

/**
 * Is this task's conversation one this instance HOSTS at all?
 *
 * A NARROWER QUESTION THAN THE ONE ABOVE, AND THE DIFFERENCE IS DELIBERATE.
 * `findA2aConversationForTask` answers "may this peer act on the live
 * conversation behind this row", which is what `cancelTask`'s stop and
 * `resubscribe`'s reply stream need, and it requires the conversation to still
 * be active. This answers "is this row a peer's to be told about at all", which
 * is what `getTask` needs, and it asks the role alone.
 *
 * Conflating the two would change what a peer is told about its OWN finished
 * exchange in a chat the operator has since deleted: the conversation is no
 * longer active, the task genuinely was hosted for this grant, and answering
 * its last state discloses nothing the peer did not already choose the id for.
 * Refusing there would be a lifecycle change wearing an authority check's
 * clothes.
 *
 * THE ROLE, THOUGH, IS NOT A LIFECYCLE QUESTION. A client-role row belongs to a
 * conversation the OPERATOR started with an agent on the other instance, in the
 * operator's own chat, and is written under the IMPORT grant -- which is the
 * grant `authorizeReturnToOurImport` hands a host calling back. Nothing about
 * such a row is the caller's to read, stop or resume.
 */
export function isA2aTaskOnHostedConversation(contextKey: string): boolean {
  return getA2aContext(contextKey)?.role === "server";
}

/**
 * Is another party's request still open in this conversation's chat?
 *
 * A CHAT MAY HOLD SEVERAL CONVERSATIONS (a team room), and its agent has ONE
 * turn at a time, which may be working on any of their messages. A peer's
 * cancel is about ITS task, so it may stop that turn only when no other
 * conversation in the chat is waiting on it: stopping it then would cancel a
 * party who asked for nothing of the kind. Its own task is still recorded as
 * cancel-requested, and the turn's end settles it. Asks the store; a store that
 * will not read answers yes, which leaves the turn running.
 */
export function isAnotherA2aRequestOpenInChat(
  conversation: Pick<A2aContext, "contextKey" | "localSessionKey">,
): boolean {
  try {
    return listA2aContextsForSession(conversation.localSessionKey).some(
      (context) =>
        context.contextKey !== conversation.contextKey &&
        context.role === "server" &&
        context.state === "active" &&
        listA2aTasksForContext(context.contextKey).some((task) => !isTerminalA2aTaskState(task.state)),
    );
  } catch {
    return true;
  }
}

/**
 * The chain a RECONNECT rides, which is the one already spent.
 *
 * A HOP IS A CAUSAL STEP, NOT A DELIVERY. Charging again for the same answer
 * arriving by a second route would let a flaky network shorten a conversation's
 * life, which is the ratchet the chunk B review found on the hosting side (F1)
 * coming back through another door. So a resubscribe takes the conversation's
 * current chain as it stands and advances nothing. A conversation with no chain
 * yet has had no reply cross, so the first one still costs a hop.
 *
 * WHAT THAT UNDER-COUNTS, stated rather than left to be discovered. A stream
 * that dropped before any row went out never spent the turn's hop, and a
 * reattach will not spend it either, so a peer that takes every reply by
 * `message/send` plus `tasks/resubscribe` ratchets the host's half of the chain
 * once per ROUND TRIP rather than once per causal step. The bound still holds
 * -- the importer advances on each of its own sends through
 * `takeA2aOutboundHop` -- and against F7 (the inbound chain is the sender's
 * assertion anyway) the delta is small. Raised by the independent review (K11).
 */
export async function reattachA2aChain(contextKey: string): Promise<A2aHopAdvance> {
  const chain = getA2aContext(contextKey)?.chain;
  return chain ? { ok: true, chain } : await advanceA2aContextChain(contextKey);
}
