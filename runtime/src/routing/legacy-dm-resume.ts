import type { EasyConfig } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import type { SessionEntry } from "../config/sessions.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { deliveryContextFromSession } from "../utils/delivery-context.js";
import { normalizeMessageChannel } from "../utils/message-channel.js";
import {
  listUnlinkedMainChatLinks,
  mainChatLinkKey,
  recordMainChatLinks,
  wasMainChatLinkRemoved,
} from "./main-chat-links.js";
import { setLegacyDirectResumeProbe, type LegacyDirectResumeProbe } from "./resolve-route.js";
import {
  buildAgentMainSessionKey,
  buildAgentPeerSessionKey,
  normalizeAccountId,
  normalizeMainKey,
  parseAgentSessionKey,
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
 * - It never fires for a peer the operator unlinked from the main chat by removing
 *   its delivery binding (`main-chat-links.ts`). The marker outlives the binding, so
 *   without this the unlink was undone by the peer's next message.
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
      if (
        wasMainChatLinkRemoved(params.cfg, {
          sessionKey: mainSessionKey,
          channel: params.channel,
          accountId: params.accountId,
          peerId: params.peerId,
        })
      ) {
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

/**
 * Applies the operator's unlinks to the main chats they name. Called at boot, before
 * the legacy sweep, and on every reload that changes `bindings`, so it sees a binding
 * removed by any path: the CLI, a config RPC, an agent's config write or a hand edit.
 *
 * It first remembers every main-chat link `cfg` has, then, for each remembered link
 * `cfg` no longer has, clears the main chat's last channel record if it still names
 * that peer. With the record gone, neither the resume probe nor the sweep has
 * anything to infer a link from, and the main chat stops treating that peer as its
 * reply destination. The chat itself, its history and its place in the list stay.
 *
 * A record naming anyone else is left alone, and so is every main chat whose link is
 * still in place: an instance that never unlinks sees no change. Errors are reported
 * per link and never thrown, so a reload or a boot cannot fail here.
 */
export async function reconcileMainChatLinks(params: {
  cfg: EasyConfig;
  log?: (message: string) => void;
}): Promise<{ recorded: number; retired: number }> {
  const { cfg } = params;
  const log = params.log ?? (() => {});
  const recorded = recordMainChatLinks(cfg);
  let retired = 0;
  let unlinked: ReturnType<typeof listUnlinkedMainChatLinks> = [];
  try {
    unlinked = listUnlinkedMainChatLinks(cfg);
  } catch (error) {
    log(`[main-chat-links] unlinks not read: ${String(error)}`);
  }
  for (const link of unlinked) {
    const agentId = parseAgentSessionKey(link.sessionKey)?.agentId;
    if (!agentId) {
      continue;
    }
    try {
      const storePath = resolveStorePath(cfg.session?.store, { agentId });
      let cleared = false;
      await SessionStore.mutate(storePath, link.sessionKey, (existing) => {
        const marker = readLegacyDirectMarker(existing);
        if (
          !existing ||
          !marker ||
          mainChatLinkKey({ sessionKey: link.sessionKey, ...marker }) !== mainChatLinkKey(link)
        ) {
          return undefined;
        }
        cleared = true;
        return {
          ...existing,
          deliveryContext: undefined,
          lastChannel: undefined,
          lastTo: undefined,
          lastAccountId: undefined,
          lastThreadId: undefined,
        };
      });
      if (cleared) {
        retired += 1;
        log(`[main-chat-links] ${link.sessionKey} no longer replies to ${link.channel}:${link.peerId} (unlinked)`);
      }
    } catch (error) {
      log(`[main-chat-links] ${link.sessionKey} not updated: ${String(error)}`);
    }
  }
  return { recorded, retired };
}
