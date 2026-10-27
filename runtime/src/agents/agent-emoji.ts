/**
 * An agent's emoji, for every reader: the roster's `identity.emoji`, the
 * acknowledgement reaction, mention patterns, the CLI summary, the assistant
 * identity and outbound identities (operator ruling, 2026-10-27).
 *
 * WHERE IT LIVES. On the agent's contact card, beside its name and picture
 * (`flowdown/runtime/agent-card-emoji.ts` checks it on write and on read). The
 * registration's `identity.emoji` is no longer read. Undefined for an agent
 * with none: there is no default emoji.
 */

import { readAgentCardName } from "../flowdown/runtime/agent-card-names.js";

/** The agent's emoji, its card's, or undefined. */
export function resolveAgentEmoji(agentId: string): string | undefined {
  return readAgentCardName(agentId)?.emoji;
}
