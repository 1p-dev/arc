/**
 * A team-chat causal chain: the exchange a message belongs to and how many hops it has gone, which the loop limit
 * counts (`TEAM_CHAT_MAX_CAUSAL_HOPS` in `team-chat.ts`). Its shape and its one reader live here, in a module that
 * imports nothing, so the provenance reader (`input-provenance.ts`), which `team-chat.ts` itself imports, can read
 * the chain a harness session's report carries without a cycle. `team-chat.ts` re-exports both.
 */

export type TeamChatCausalChain = {
  id: string;
  hop: number;
};

export function normalizeTeamChatCausalChain(value: unknown): TeamChatCausalChain | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const hop = raw.hop;
  if (!id || typeof hop !== "number" || !Number.isSafeInteger(hop) || hop < 1) {
    return undefined;
  }
  return { id, hop };
}
