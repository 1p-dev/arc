import { resolveGlobalMap } from "../shared/global-singleton.js";
import { nextTeamChatWakeChain, type TeamChatCausalChain, teamChatHopLimitReached } from "./team-chat.js";

/**
 * The causal chain of the teammate messages a session's running turn answers, so a send it makes in that turn is
 * counted as the next hop of their exchange (`TEAM_CHAT_MAX_CAUSAL_HOPS`), however the message reached it.
 *
 * Two ways reach a turn that its start's record does not cover:
 *
 * - A message steered into an embedded agent's running turn. The turn's tools were built with the chain of the
 *   message that started it, so without this a busy agent sent every answer one hop past its first message, for ever:
 *   main and a Claude Code chat answered each other on host.example.com (21 Nov) with every send at `hopsRemaining: 98`.
 * - A coding harness's turn. Its sends come through its session MCP (`teammate`), whose tools are built per request
 *   with no run of their own, so the chain is held here for the session while the turn runs.
 *
 * A turn no teammate message reached holds none, and its sends start a chain, as any new independent turn does. Kept
 * in memory, one map for the process however many bundle chunks load this module (a restart ends every turn).
 */

type Held = { chain: TeamChatCausalChain | undefined; owner: symbol };

const held = resolveGlobalMap<string, Held>(Symbol.for("player-one.team-chat-turn-chain"));

function slot(sessionKey: string): string {
  return sessionKey.trim().toLowerCase();
}

/** The further of two chains: the higher hop, since the loop limit is about how far an exchange has gone. */
export function furtherTeamChatChain(
  a: TeamChatCausalChain | undefined,
  b: TeamChatCausalChain | undefined,
): TeamChatCausalChain | undefined {
  if (!a) {
    return b;
  }
  if (!b) {
    return a;
  }
  return b.hop > a.hop ? b : a;
}

/**
 * A turn starts on the session, answering `chain` (none for a turn no teammate message started). Returns its release,
 * which forgets the chain only while it is still this turn's: a newer turn (a message that cut this one short) keeps
 * its own.
 */
export function holdTeamChatTurnChain(sessionKey: string, chain: TeamChatCausalChain | undefined): () => void {
  const key = slot(sessionKey);
  const owner = Symbol(key);
  held.set(key, { chain, owner });
  return () => {
    if (held.get(key)?.owner === owner) {
      held.delete(key);
    }
  };
}

/** A teammate message reached the session's running turn: the turn now answers the further of the two chains. */
export function advanceTeamChatTurnChain(sessionKey: string, chain: TeamChatCausalChain | undefined): void {
  if (!chain) {
    return;
  }
  const key = slot(sessionKey);
  const current = held.get(key);
  held.set(key, { chain: furtherTeamChatChain(current?.chain, chain), owner: current?.owner ?? Symbol(key) });
}

/** The session's turn ended: whatever reached it is forgotten. */
export function endTeamChatTurnChain(sessionKey: string): void {
  held.delete(slot(sessionKey));
}

/** The chain a send made now continues: the further of the turn's own (`own`, its start's) and what reached it since. */
export function teamChatTurnChain(sessionKey: string, own?: TeamChatCausalChain): TeamChatCausalChain | undefined {
  return furtherTeamChatChain(own, held.get(slot(sessionKey))?.chain);
}

/**
 * The chain a harness session's report to its starter carries (`manager_respond`): its turn's, one hop on, as a
 * `teammate` send from that turn would carry; none when the exchange has reached the loop limit, and nothing is sent.
 * The starter's turn counts its own sends on it (`InputProvenance.chain`), so the two stop at the limit.
 */
export function harnessReportChain(sessionKey: string): TeamChatCausalChain | undefined {
  const chain = teamChatTurnChain(sessionKey);
  return teamChatHopLimitReached(chain) ? undefined : nextTeamChatWakeChain(chain);
}

export const __testing = { reset: () => held.clear() };
