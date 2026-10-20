import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
import { isA2aSessionKeyShape, parseAgentSessionKey } from "../sessions/session-key-utils.js";
import type { CardRecord } from "./types.js";

/**
 * The chats a card may not ask the operator for a secret in (operator ruling,
 * 2026-10-20): a hosted A2A chat, which another instance or a public link
 * opened, and any chat of a jailed (sandboxed) agent, which is the agent
 * strangers reach. A card there is worded by a stranger, or by an agent a
 * stranger steers, and must not get the operator to save a secret (security
 * review of lane card-secret-block, note 1); a jailed agent has no vault to
 * use one with either. The vault field gets no capture ticket there and a
 * press carrying one is refused (`vault-promote.ts`).
 *
 * Fails closed: an agent whose jail the registry cannot read counts as jailed
 * (`isAgentJailed`), and the chat's own agent and the card's owner are both
 * asked.
 */
export type SecretRefusingChat = "a2a_hosted" | "sandboxed_agent";

export function chatRefusingSecrets(
  card: Pick<CardRecord, "sessionKey" | "ownerAgentId">,
  jailed: (agentId: string | null | undefined) => boolean = isAgentJailed,
): SecretRefusingChat | null {
  if (isA2aSessionKeyShape(card.sessionKey)) {
    return "a2a_hosted";
  }
  const chatAgent = parseAgentSessionKey(card.sessionKey)?.agentId;
  if ((chatAgent && jailed(chatAgent)) || (card.ownerAgentId && jailed(card.ownerAgentId))) {
    return "sandboxed_agent";
  }
  return null;
}
