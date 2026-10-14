import { type PlayerOneConfig, readConfigFileSnapshot } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import type { SessionEntry } from "../config/sessions.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { getStartupDegradedState } from "../infra/startup-degraded.js";
import { deliveryContextFromSession } from "../utils/delivery-context.js";
import { normalizeMessageChannel } from "../utils/message-channel.js";
import {
  forgetMainChatUnlinks,
  isAgentMainChatKey,
  isMainChatSenderUnlinked,
  listMainChatLinks,
  listMainChatUnlinks,
  type MainChatLink,
  mainChatLinkKey,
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
 * - It never fires for a sender the operator explicitly unlinked from the main chat
 *   (`main-chat-links.ts`). The marker outlives the binding, so without this the
 *   unlink was undone by the sender's next message. A binding dropped by a plain
 *   config write is not an unlink, and this continuity still covers it.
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
        isMainChatSenderUnlinked({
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
 * Clears the main chat's last channel record when it names this sender, so the main
 * chat stops replying there and no inference can relink it. The chat, its history and
 * its place in the list stay. Runtime-only: the session store's lock is per process.
 */
export async function clearMainChatRecordOf(cfg: PlayerOneConfig, link: MainChatLink): Promise<boolean> {
  // Only ever an agent's main chat: the agent id picks a session store, so a key
  // read from the record file is checked before it can name one.
  const agentId = isAgentMainChatKey(cfg, link.sessionKey) ? parseAgentSessionKey(link.sessionKey)?.agentId : undefined;
  if (!agentId) {
    return false;
  }
  const storePath = resolveStorePath(cfg.session?.store, { agentId });
  let cleared = false;
  await SessionStore.mutate(storePath, link.sessionKey, (existing) => {
    const marker = readLegacyDirectMarker(existing);
    if (!existing || !marker || mainChatLinkKey({ sessionKey: link.sessionKey, ...marker }) !== mainChatLinkKey(link)) {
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
  return cleared;
}

function startedOnSanitizedConfig(): boolean {
  return getStartupDegradedState().entries.some((entry) => entry.code === "CONFIG_SANITIZED");
}

/**
 * Brings the recorded explicit unlinks in line with `cfg`. Called on every reload
 * that changes `bindings`, and at boot through `reconcileMainChatLinksAtBoot`.
 *
 * - A recorded sender that `cfg` pins to that main chat again was linked again, so
 *   the record is forgotten and the old self-healing covers them once more. Only a
 *   config written after the unlink (`meta.lastTouchedAt` later than `unlinkedAt`)
 *   can say so: a reconcile still holding the config from before a just-recorded
 *   unlink sees the old binding and must not undo the unlink.
 * - Every other recorded sender gets the main chat's record of them cleared, which
 *   covers an unlink made from the CLI (whose process cannot write the session
 *   store safely) or one whose clearing failed.
 *
 * It never infers an unlink from the config: a binding that is merely absent changes
 * nothing. It does nothing at all on a runtime that started on a sanitized config,
 * whose bindings may be missing only because the sanitizer dropped them. Errors are
 * reported and never thrown, so a reload or a boot cannot fail here.
 */
export async function reconcileMainChatLinks(params: {
  cfg: PlayerOneConfig;
  log?: (message: string) => void;
}): Promise<{ relinked: number; cleared: number }> {
  const { cfg } = params;
  const log = params.log ?? (() => {});
  const summary = { relinked: 0, cleared: 0 };
  if (startedOnSanitizedConfig()) {
    return summary;
  }
  try {
    const unlinks = listMainChatUnlinks();
    if (unlinks.length === 0) {
      return summary;
    }
    const pinned = new Set(listMainChatLinks(cfg).map(mainChatLinkKey));
    const writtenAt = Date.parse(cfg.meta?.lastTouchedAt ?? "");
    const relinked = unlinks.filter(
      (link) => pinned.has(mainChatLinkKey(link)) && Number.isFinite(writtenAt) && writtenAt > link.unlinkedAt,
    );
    summary.relinked = forgetMainChatUnlinks(relinked);
    for (const link of unlinks) {
      if (pinned.has(mainChatLinkKey(link))) {
        continue;
      }
      try {
        if (await clearMainChatRecordOf(cfg, link)) {
          summary.cleared += 1;
          log(`[main-chat-links] ${link.sessionKey} no longer replies to ${link.channel}:${link.peerId} (unlinked)`);
        }
      } catch (error) {
        log(`[main-chat-links] ${link.sessionKey} not updated: ${String(error)}`);
      }
    }
  } catch (error) {
    log(`[main-chat-links] not reconciled: ${String(error)}`);
  }
  return summary;
}

/**
 * The boot pass, run before the legacy sweep. It reads the config file itself rather
 * than the runtime snapshot, and runs only on a valid file that the boot did not have
 * to sanitize, so a dropped path can never pass for anything.
 */
export async function reconcileMainChatLinksAtBoot(params: {
  log?: (message: string) => void;
}): Promise<{ relinked: number; cleared: number } | null> {
  if (startedOnSanitizedConfig()) {
    return null;
  }
  try {
    const snapshot = await readConfigFileSnapshot();
    if (!snapshot.valid || snapshot.sanitized) {
      return null;
    }
    return await reconcileMainChatLinks({ cfg: snapshot.config, log: params.log });
  } catch (error) {
    params.log?.(`[main-chat-links] not reconciled at boot: ${String(error)}`);
    return null;
  }
}
