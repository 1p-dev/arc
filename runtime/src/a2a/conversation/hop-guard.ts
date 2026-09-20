/**
 * A remote exchange is bounded exactly like a local one.
 *
 * Two agents messaging each other on one instance cannot loop forever: every
 * waking send carries a causal chain and consumes one of
 * `TEAM_CHAT_MAX_CAUSAL_HOPS` (`sessions/team-chat.ts`). Cross the instance
 * boundary and that guard simply stops applying, because the chain lives on a
 * local record and a peer never sees it -- so two agents on two instances would
 * have no bound at all, and each hop costs a model call on both machines.
 *
 * So the chain rides the versioned envelope, and the bound is the SAME constant
 * rather than a second number for the remote case. One owner: a local loop and a
 * remote loop stop at the same place, and an operator who has learned what the
 * bound means does not have to learn a second answer.
 *
 * REFUSED, NOT DROPPED. A message over the bound gets a token back
 * (`hop_limit_exceeded`), because a silently dropped message is indistinguishable
 * from a peer that never answered, and the two want completely different things
 * from whoever is looking into it.
 *
 * A HUMAN BREAKS THE CHAIN. A person typing into a direct chat starts a fresh
 * one: the loop this guards against is agents answering agents, and a human in
 * the path is the evidence that it is not that loop. A fresh chain from the
 * other instance's person is adopted on arrival, because there is no other way
 * for that person to break a chain on this side (`store/contexts.ts`).
 *
 * THE INBOUND CHECK IS A COURTESY; THE ENFORCEMENT IS OURS ON THE WAY OUT.
 * `advanceA2aHopChain` reads the chain out of the SENDER's envelope, so a peer
 * that omits one is hop 1 and always passes, and a peer that rotates its chain
 * id starts again. That is not fixable: a causal chain across an untrusted
 * boundary is the sender's claim and nothing else. What is enforced is this
 * instance's own durable count on the conversation row, which every reply of
 * ours spends a hop of before it leaves. So the bound is a loop guard between
 * cooperating instances, and the thing that bounds an uncooperative peer is
 * the per-grant budget the protocol route enforces -- a different mechanism
 * for a different question. Stated here rather than implied, because the
 * module's own name invites the other reading.
 */

import {
  TEAM_CHAT_MAX_CAUSAL_HOPS,
  type TeamChatCausalChain,
  normalizeTeamChatCausalChain,
} from "../../sessions/team-chat.js";

export type A2aHopAdvance =
  | { ok: true; chain: TeamChatCausalChain }
  | { ok: false; hop: number; limit: number };

/**
 * The chain a peer sent, or undefined.
 *
 * Through the runtime's own normaliser, so a peer cannot post a chain shape this
 * build would read differently from the local path that made it.
 */
export function readA2aHopChain(value: unknown): TeamChatCausalChain | undefined {
  return normalizeTeamChatCausalChain(value);
}

/**
 * Take one hop, or refuse.
 *
 * An absent chain starts at hop 1, which is what a local first contact does. A
 * chain already at the limit refuses rather than wrapping or clamping: clamping
 * would make the bound unreachable and the loop permanent.
 */
export function advanceA2aHopChain(
  current: TeamChatCausalChain | undefined,
  newChainId: () => string,
): A2aHopAdvance {
  const hop = (current?.hop ?? 0) + 1;
  if (hop > TEAM_CHAT_MAX_CAUSAL_HOPS) {
    return { ok: false, hop, limit: TEAM_CHAT_MAX_CAUSAL_HOPS };
  }
  return { ok: true, chain: { id: current?.id ?? newChainId(), hop } };
}

/** How many hops are left on this chain. Never negative. */
export function a2aHopsRemaining(chain: TeamChatCausalChain | undefined): number {
  return Math.max(0, TEAM_CHAT_MAX_CAUSAL_HOPS - (chain?.hop ?? 0));
}

export { TEAM_CHAT_MAX_CAUSAL_HOPS as A2A_MAX_CAUSAL_HOPS };
