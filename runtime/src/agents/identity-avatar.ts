/**
 * An agent's picture, for every reader: the roster's `identity.avatarUrl`, the
 * agent avatar route `/__avatars__/<agentId>` (which Slack's public `icon_url`
 * and the A2A share route rely on), outbound identities, the picture an agent
 * names to another instance, backups and pack exports (operator ruling,
 * 2026-10-27).
 *
 * WHERE IT LIVES. On the agent's contact card, local or imported: the file in
 * the shared store under the card's own key (`flowdown/runtime/agent-card-picture.ts`
 * writes it, re-encoded). The registration's `identity.avatar` and a
 * workspace's `avatar.webp` are no longer read: an agent can write any file
 * into its own workspace, and what is served from this origin must have been
 * through the re-encode.
 *
 * LIGHT. One indexed read of the orchestration store and one stat, through
 * the card reader that touches nothing else (`agent-card-names.ts`).
 */

import { type A2aSharedAvatarFile, findA2aSharedAvatar } from "../a2a/profile/avatar-store.js";
import { type AgentCard, readAgentCardName } from "../flowdown/runtime/agent-card-names.js";
import { contactAvatarKey } from "../flowdown/runtime/contact-avatar-key.js";

export type AgentAvatarResolution =
  | { kind: "none"; reason: "no_card" | "no_picture" | "missing" }
  | { kind: "local"; filePath: string; file: A2aSharedAvatarFile };

/** The file behind a card's picture, from a card the caller already read. */
export function agentCardAvatarFrom(card: AgentCard | undefined): AgentAvatarResolution {
  if (!card) {
    return { kind: "none", reason: "no_card" };
  }
  if (!card.avatarRef) {
    return { kind: "none", reason: "no_picture" };
  }
  const found = findA2aSharedAvatar(contactAvatarKey(card.contactId));
  return found ? { kind: "local", filePath: found.filePath, file: found } : { kind: "none", reason: "missing" };
}

/** The agent's picture: the file under its card's own key, or why there is none. */
export function resolveAgentAvatar(agentId: string): AgentAvatarResolution {
  return agentCardAvatarFrom(readAgentCardName(agentId));
}

/** The agent's picture file, or null when it has none. */
export function resolveAgentAvatarFile(agentId: string): string | null {
  const resolved = resolveAgentAvatar(agentId);
  return resolved.kind === "local" ? resolved.filePath : null;
}

/**
 * Where the browser asks this instance for the agent's picture: the card's own
 * bare `/__avatars__/shared/<key>?v=...` path, or undefined when it has none.
 */
export function resolveAgentAvatarRef(agentId: string): string | undefined {
  return readAgentCardName(agentId)?.avatarRef;
}
