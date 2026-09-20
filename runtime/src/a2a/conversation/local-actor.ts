/**
 * A person in the path breaks the causal chain, and this is where that is decided.
 *
 * `hop-guard.ts` states the rule: the loop the bound guards against is agents
 * answering agents, and a human in the path is the evidence that it is not that
 * loop. The bound itself is `TEAM_CHAT_MAX_CAUSAL_HOPS`, one constant shared
 * with a local exchange so an operator has one answer to learn.
 *
 * WITHOUT THE RESET THE BOUND IS A TIME BOMB, and that is the whole reason this
 * module exists. The chain's durable home is the conversation row, so it never
 * resets by itself. In a direct chat with an imported agent EVERY message the
 * operator types takes a hop, so an ordinary long-running conversation -- the
 * kind `docs/conversations.md` says the operator explicitly requires -- reaches
 * the bound and then refuses for ever. An operator would not call that a bound
 * working; they would call it the chat breaking. Raising the number does not
 * fix it; only the reset does.
 *
 * ONE FUNCTION, BOTH HALVES. `takeA2aOutboundHop` is reset-then-advance for a
 * person and advance-only for an agent, rather than two calls a caller has to
 * remember to order. A caller that forgot the reset would not fail: it would
 * work perfectly for twenty-seven exchanges.
 *
 * WHO IS A PERSON IS NOT A GUESS. It is the input provenance the runtime already
 * stamps -- `external_user` is a human at a surface, and every other kind is an
 * agent, the runtime itself or a peer. Nothing here reads wording, an author
 * kind off the wire, or who the chat belongs to.
 */

import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { A2aHopAdvance } from "./hop-guard.js";
import { advanceA2aContextChain, listA2aContextsForSession, resetA2aContextChain } from "../store/contexts.js";

/** Who is putting this message into the conversation. */
export type A2aLocalActor =
  /** A person at a surface on THIS instance. Breaks the chain. */
  | "local_human"
  /** One of this instance's own agents, sending deliberately. Does not. */
  | "local_agent";

/**
 * Is this turn a person's?
 *
 * `external_user` is the kind the runtime stamps for a human at a surface, and
 * it is the same bit `chat.send` hands the owner-authority resolver to say the
 * sender is not the session's owner. Every other kind -- `inter_session`,
 * `internal_system`, `remote_peer` -- is not a person HERE, and a peer's own
 * message emphatically is not: its author may well be a human on the other
 * instance, and a remote human is exactly the participant whose words must not
 * be allowed to reset our side of a bound they are inside.
 *
 * Owner authority is a separate question with a separate answer, and this
 * module states neither. `agents/session-owner-authority.ts` refuses owner
 * authority to a `remote_peer` turn outright; it does not fall out of the
 * `external_user` test above, and the paragraph that used to say it did was
 * wrong.
 */
export function resolveA2aLocalActor(provenance: InputProvenance | undefined): A2aLocalActor {
  return provenance?.kind === "external_user" ? "local_human" : "local_agent";
}

/**
 * Take one hop for an outbound send, breaking the chain first if a person spoke.
 *
 * Returns exactly what `advanceA2aContextChain` returns, so a caller refuses
 * with `hop_limit_exceeded` on `ok: false` and puts `chain` on the outbound
 * message on `ok: true`. A person's send can never be refused for the bound,
 * which is the point: the reset lands first and the advance that follows starts
 * a fresh chain at hop one.
 */
export async function takeA2aOutboundHop(params: {
  contextKey: string;
  actor: A2aLocalActor;
  now?: () => number;
}): Promise<A2aHopAdvance> {
  if (params.actor === "local_human") {
    await resetA2aContextChain(params.contextKey, params.now);
  }
  return await advanceA2aContextChain(params.contextKey, params.now ? { now: params.now } : {});
}

/**
 * A person typed into a chat, so every conversation that chat carries starts
 * again.
 *
 * The direct-chat case is covered by `takeA2aOutboundHop` on the send itself.
 * This is the OTHER one: a local agent's teammate conversation with a peer,
 * where the operator types into the local agent's chat and the agent answers
 * outward later. The human is in that path just as plainly, and the send that
 * eventually goes out is an agent's, so nothing on the send itself would ever
 * break the chain.
 *
 * Returns how many conversations were reset, which is what a log line and a
 * test can both read. Zero for an ordinary chat, which is every chat on an
 * instance that has never paired, so the common path is one indexed lookup.
 */
export async function resetA2aChainsForLocalTurn(params: {
  sessionKey: string;
  provenance: InputProvenance | undefined;
  now?: () => number;
}): Promise<number> {
  if (resolveA2aLocalActor(params.provenance) !== "local_human") {
    return 0;
  }
  const contexts = listA2aContextsForSession(params.sessionKey).filter((context) => context.state === "active");
  for (const context of contexts) {
    await resetA2aContextChain(context.contextKey, params.now);
  }
  return contexts.length;
}
