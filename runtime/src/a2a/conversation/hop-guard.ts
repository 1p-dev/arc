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
 * the path is the evidence that it is not that loop.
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
