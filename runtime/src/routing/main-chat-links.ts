import { easyStatePath } from "../canon/paths.js";
import { listDeliveryBindings } from "../config/bindings.js";
import type { EasyConfig } from "../config/config.js";
import { loadJsonFile, saveJsonFileAtomic } from "../infra/json-file.js";
import { normalizeMessageChannel } from "../utils/message-channel.js";
import { buildAgentMainSessionKey, normalizeAccountId, normalizeMainKey, parseAgentSessionKey } from "./session-key.js";

/**
 * Every channel peer this instance has seen linked to an agent's main chat by a
 * delivery binding, kept so that removing the link sticks.
 *
 * Two pieces of legacy continuity put a pre-#437 conversation back in the main
 * chat by inference: the per-message resume probe (`legacy-dm-resume.ts`) and the
 * boot sweep (`legacy-dm-link-sweep.ts`). Both read the main chat's last channel
 * record, which a removed binding leaves behind, so without this an operator's
 * unlink was undone by the next message or the next boot. A peer named here and no
 * longer pinned to that main chat was unlinked on purpose, and neither inference
 * may relink it. An explicit binding still can.
 *
 * Only the gateway writes this file (at boot, on a bindings reload and after the
 * sweep records a link), so a link added and removed while it was down is never
 * seen. Any read failure is an empty record: an instance that never unlinks
 * behaves exactly as before.
 */

const MAIN_CHAT_LINKS_FILE = "main-chat-links.json";

export type MainChatLink = {
  sessionKey: string;
  channel: string;
  accountId: string;
  peerId: string;
};

type StoredMainChatLink = MainChatLink & { firstSeenAt: number };

type MainChatLinksFile = { version: 1; links: StoredMainChatLink[] };

function mainChatLinksPath(): string {
  return easyStatePath(MAIN_CHAT_LINKS_FILE);
}

/**
 * A link's identity, normalised the way the main chat's channel record is read
 * (`readLegacyDirectMarker`), so a binding and a record naming the same peer
 * compare equal however each spells it.
 */
export function mainChatLinkKey(link: MainChatLink): string {
  const channel = normalizeMessageChannel(link.channel) ?? "";
  const accountId = normalizeAccountId(link.accountId);
  const to = link.peerId.trim().toLowerCase();
  const channelPrefix = `${channel}:`;
  const peerId = channel && to.startsWith(channelPrefix) ? to.slice(channelPrefix.length) : to;
  return [link.sessionKey.trim().toLowerCase(), channel, accountId, peerId].join("\t");
}

/** The delivery bindings in `cfg` that link a channel peer to an agent's main chat. */
export function listMainChatLinks(cfg: EasyConfig): MainChatLink[] {
  const mainKey = normalizeMainKey(cfg.session?.mainKey);
  const links: MainChatLink[] = [];
  for (const binding of listDeliveryBindings(cfg)) {
    const sessionKey = binding.sessionKey.trim().toLowerCase();
    const parsed = parseAgentSessionKey(sessionKey);
    if (!parsed || buildAgentMainSessionKey({ agentId: parsed.agentId, mainKey }).toLowerCase() !== sessionKey) {
      continue;
    }
    const channel = normalizeMessageChannel(binding.destination.channel ?? "");
    const peerId = (binding.destination.to ?? "").trim();
    if (!channel || !peerId) {
      continue;
    }
    links.push({ sessionKey, channel, accountId: normalizeAccountId(binding.destination.accountId), peerId });
  }
  return links;
}

function readStoredLinks(): StoredMainChatLink[] {
  const raw = loadJsonFile(mainChatLinksPath()) as Partial<MainChatLinksFile> | undefined;
  if (!raw || raw.version !== 1 || !Array.isArray(raw.links)) {
    return [];
  }
  return raw.links.filter(
    (link): link is StoredMainChatLink =>
      Boolean(link) &&
      typeof link.sessionKey === "string" &&
      typeof link.channel === "string" &&
      typeof link.accountId === "string" &&
      typeof link.peerId === "string",
  );
}

/**
 * Adds the main-chat links in `cfg` to the record. Writes only when a link is new,
 * so an instance with no main-chat link never gets the file. Never throws: an
 * unwritten record only means a later unlink is not remembered.
 */
export function recordMainChatLinks(cfg: EasyConfig, now: number = Date.now()): number {
  try {
    const stored = readStoredLinks();
    const known = new Set(stored.map(mainChatLinkKey));
    const added: StoredMainChatLink[] = [];
    for (const link of listMainChatLinks(cfg)) {
      const key = mainChatLinkKey(link);
      if (known.has(key)) {
        continue;
      }
      known.add(key);
      added.push({ ...link, firstSeenAt: now });
    }
    if (added.length === 0) {
      return 0;
    }
    const next: MainChatLinksFile = { version: 1, links: [...stored, ...added] };
    saveJsonFileAtomic(mainChatLinksPath(), next);
    return added.length;
  } catch {
    return 0;
  }
}

/** The recorded main-chat links that `cfg` no longer pins: each one an operator's unlink. */
export function listUnlinkedMainChatLinks(cfg: EasyConfig): MainChatLink[] {
  const current = new Set(listMainChatLinks(cfg).map(mainChatLinkKey));
  return readStoredLinks()
    .filter((link) => !current.has(mainChatLinkKey(link)))
    .map(({ sessionKey, channel, accountId, peerId }) => ({ sessionKey, channel, accountId, peerId }));
}

/**
 * Whether this exact peer was linked to this main chat and the link has since been
 * removed. The legacy inferences ask this before putting the peer back in main.
 */
export function wasMainChatLinkRemoved(cfg: EasyConfig, link: MainChatLink): boolean {
  const key = mainChatLinkKey(link);
  return listUnlinkedMainChatLinks(cfg).some((unlinked) => mainChatLinkKey(unlinked) === key);
}
