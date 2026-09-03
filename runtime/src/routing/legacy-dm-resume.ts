import { SessionStore } from "../config/sessions.js";
import type { SessionEntry } from "../config/sessions.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { deliveryContextFromSession } from "../utils/delivery-context.js";
import { normalizeMessageChannel } from "../utils/message-channel.js";
import { setLegacyDirectResumeProbe, type LegacyDirectResumeProbe } from "./resolve-route.js";
import {
  buildAgentMainSessionKey,
  buildAgentPeerSessionKey,
  normalizeAccountId,
  normalizeMainKey,
} from "./session-key.js";

/**
 * Legacy direct-message continuity for tenants upgraded onto per-sender session
 * keys (#437). Before that change every DM lived in the agent's main session, so
 * an upgraded tenant's channel has no marker of the new scheme: without help, the
 * first message after the upgrade silently continues in a brand-new chat.
 *
 * The one durable marker such a tenant has is the main session's persisted route:
 * the exact channel + account + peer its conversation was living with. When a
 * first-contact sender matches that marker exactly, their conversation resumes in
 * the main chat instead of splitting.
 *
 * The gate is deliberately conservative, in both directions:
 *
 * - It only ever fires for a peer with NO per-sender session yet. It prevents the
 *   upgrade split before it happens; it never merges a conversation that already
 *   forked, because re-linking a forked chat is an operator decision (a delivery
 *   binding), not an inference.
 * - The marker must match the inbound sender exactly. Any other sender, and any
 *   read error at all, falls through to the canonical per-sender key - the same
 *   fail-open-to-isolation rule the rest of #437 follows.
 */
/**
 * The channel, account and peer a main session was last conversing with -- the only
 * durable marker an upgraded tenant has of the chat its channel used to live in.
 *
 * Stored markers are channel-qualified (`telegram:555000123`) as often as they are
 * bare, so both are accepted. Only an exact `<channel>:` prefix is stripped: provider
 * ids are opaque and may contain colons, so splitting on the first one would corrupt
 * the value rather than normalise it.
 *
 * Shared by the runtime probe and the boot sweep deliberately. They answer the same
 * question and must never disagree about what the marker says.
 */
export function readLegacyDirectMarker(
  entry: SessionEntry | undefined,
): { channel: string; accountId: string; peerId: string } | null {
  if (!entry) {
    return null;
  }
  const marker = deliveryContextFromSession(entry);
  const channel = normalizeMessageChannel(marker?.channel ?? "");
  const to = (marker?.to ?? "").trim().toLowerCase();
  if (!channel || !to) {
    return null;
  }
  const channelPrefix = `${channel}:`;
  const peerId = to.startsWith(channelPrefix) ? to.slice(channelPrefix.length) : to;
  if (!peerId) {
    return null;
  }
  return { channel, accountId: normalizeAccountId(marker?.accountId), peerId };
}

export function createLegacyDirectResumeProbe(): LegacyDirectResumeProbe {
  return (params) => {
    try {
      const storePath = resolveStorePath(params.cfg.session?.store, {
        agentId: params.agentId,
      });

      const senderScopedKey = buildAgentPeerSessionKey({
        agentId: params.agentId,
        channel: params.channel,
        accountId: params.accountId,
        peerKind: "direct",
        peerId: params.peerId,
      }).toLowerCase();
      if (SessionStore.get(storePath, senderScopedKey)) {
        // The split already exists; this sender's chat is wherever it is.
        return null;
      }

      const mainSessionKey = buildAgentMainSessionKey({
        agentId: params.agentId,
        mainKey: normalizeMainKey(params.cfg.session?.mainKey),
      }).toLowerCase();
      const mainEntry = SessionStore.get(storePath, mainSessionKey);
      if (!mainEntry) {
        return null;
      }
      const marker = readLegacyDirectMarker(mainEntry);
      if (!marker) {
        return null;
      }
      if (marker.channel !== params.channel || marker.accountId !== params.accountId) {
        return null;
      }
      if (marker.peerId !== params.peerId.trim().toLowerCase()) {
        return null;
      }
      return mainSessionKey;
    } catch {
      return null;
    }
  };
}

/** Runtime startup hook: inbound routing gains legacy DM continuity. */
export function installLegacyDirectResumeProbe(): void {
  setLegacyDirectResumeProbe(createLegacyDirectResumeProbe());
}
