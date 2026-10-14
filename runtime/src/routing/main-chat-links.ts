import { playerOneStatePath } from "../canon/paths.js";
import { listDeliveryBindings } from "../config/bindings.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { AgentDeliveryBinding } from "../config/types.js";
import { loadJsonFile, saveJsonFileAtomic } from "../infra/json-file.js";
import { normalizeMessageChannel } from "../utils/message-channel.js";
import { buildAgentMainSessionKey, normalizeAccountId, normalizeMainKey, parseAgentSessionKey } from "./session-key.js";

/**
 * The channel senders an operator explicitly unlinked from an agent's main chat.
 *
 * A channel shares the main chat through a delivery binding. When the binding goes,
 * two pieces of legacy continuity can put the sender back by inference: the
 * per-message resume probe (`legacy-dm-resume.ts`) and the boot sweep
 * (`legacy-dm-link-sweep.ts`). That self-healing is what keeps an upgraded tenant's
 * conversation in one place, so a config write that merely drops the binding (a
 * patch, an apply, a restore) leaves it working. Only an explicit unlink, the
 * `agents unpin-delivery` command, its `config.delivery.unpin` RPC or a pin that
 * replaces the binding, records the sender here with `unlinkedAt`, and the probe and
 * the sweep leave a recorded sender alone.
 *
 * Nothing else creates this file: an instance whose operator never unlinks has none.
 * An unreadable file is an empty record, which is the behaviour from before it.
 */

const MAIN_CHAT_LINKS_FILE = "main-chat-links.json";

/** One sender on one channel account, linked to (or unlinked from) one main chat. */
export type MainChatLink = {
  sessionKey: string;
  channel: string;
  accountId: string;
  peerId: string;
};

export type MainChatUnlink = MainChatLink & { unlinkedAt: number };

type MainChatLinksFile = { version: 1; links: MainChatUnlink[] };

function mainChatLinksPath(): string {
  return playerOneStatePath(MAIN_CHAT_LINKS_FILE);
}

/**
 * A link's identity, normalised the way the main chat's last channel record is read
 * (`readLegacyDirectMarker`), so a binding, a record and an inbound sender naming the
 * same peer compare equal however each spells it.
 */
export function mainChatLinkKey(link: MainChatLink): string {
  const channel = normalizeMessageChannel(link.channel) ?? "";
  const accountId = normalizeAccountId(link.accountId);
  const to = link.peerId.trim().toLowerCase();
  const channelPrefix = `${channel}:`;
  const peerId = channel && to.startsWith(channelPrefix) ? to.slice(channelPrefix.length) : to;
  return [link.sessionKey.trim().toLowerCase(), channel, accountId, peerId].join("\t");
}

/** Whether `sessionKey` is an agent's main chat under this config's main key. */
export function isAgentMainChatKey(cfg: PlayerOneConfig, sessionKey: string): boolean {
  const key = sessionKey.trim().toLowerCase();
  const parsed = parseAgentSessionKey(key);
  if (!parsed) {
    return false;
  }
  const mainKey = normalizeMainKey(cfg.session?.mainKey);
  return buildAgentMainSessionKey({ agentId: parsed.agentId, mainKey }).toLowerCase() === key;
}

/** The main-chat link a delivery binding makes, or null when it pins some other chat. */
export function mainChatLinkFromBinding(cfg: PlayerOneConfig, binding: AgentDeliveryBinding): MainChatLink | null {
  const sessionKey = binding.sessionKey.trim().toLowerCase();
  if (!isAgentMainChatKey(cfg, sessionKey)) {
    return null;
  }
  const channel = normalizeMessageChannel(binding.destination.channel ?? "");
  const peerId = (binding.destination.to ?? "").trim();
  if (!channel || !peerId) {
    return null;
  }
  return { sessionKey, channel, accountId: normalizeAccountId(binding.destination.accountId), peerId };
}

/** The delivery bindings in `cfg` that link a sender to an agent's main chat. */
export function listMainChatLinks(cfg: PlayerOneConfig): MainChatLink[] {
  return listDeliveryBindings(cfg)
    .map((binding) => mainChatLinkFromBinding(cfg, binding))
    .filter((link): link is MainChatLink => link !== null);
}

/** The recorded explicit unlinks. A malformed or hostile file reads as none. */
export function listMainChatUnlinks(): MainChatUnlink[] {
  const raw = loadJsonFile(mainChatLinksPath()) as Partial<MainChatLinksFile> | undefined;
  if (!raw || raw.version !== 1 || !Array.isArray(raw.links)) {
    return [];
  }
  return raw.links.filter(
    (link): link is MainChatUnlink =>
      Boolean(link) &&
      typeof link === "object" &&
      typeof link.sessionKey === "string" &&
      typeof link.channel === "string" &&
      typeof link.accountId === "string" &&
      typeof link.peerId === "string" &&
      typeof link.unlinkedAt === "number" &&
      Number.isSafeInteger(link.unlinkedAt) &&
      link.unlinkedAt > 0,
  );
}

/** Whether the operator explicitly unlinked this exact sender from this main chat. */
export function isMainChatSenderUnlinked(link: MainChatLink): boolean {
  const key = mainChatLinkKey(link);
  return listMainChatUnlinks().some((unlink) => mainChatLinkKey(unlink) === key);
}

function writeUnlinks(links: MainChatUnlink[]): void {
  saveJsonFileAtomic(mainChatLinksPath(), { version: 1, links } satisfies MainChatLinksFile);
}

/**
 * Records explicit unlinks. Returns the ones that were not already recorded, so a
 * caller whose config write then fails can take back exactly what it added. Throws
 * when the record cannot be written: an explicit unlink that is not remembered is
 * one the operator would see undone, so the caller must report it.
 */
export function recordMainChatUnlinks(links: readonly MainChatLink[], now: number = Date.now()): MainChatLink[] {
  const stored = listMainChatUnlinks();
  const known = new Set(stored.map(mainChatLinkKey));
  const added: MainChatLink[] = [];
  for (const link of links) {
    const key = mainChatLinkKey(link);
    if (known.has(key)) {
      continue;
    }
    known.add(key);
    added.push(link);
  }
  if (added.length > 0) {
    writeUnlinks([...stored, ...added.map((link) => ({ ...link, unlinkedAt: now }))]);
  }
  return added;
}

/**
 * Forgets recorded unlinks: the sender was linked again, or the unlink that recorded
 * them did not happen after all. Writes only when something is forgotten.
 */
export function forgetMainChatUnlinks(links: readonly MainChatLink[]): number {
  if (links.length === 0) {
    return 0;
  }
  const forget = new Set(links.map(mainChatLinkKey));
  const stored = listMainChatUnlinks();
  const kept = stored.filter((link) => !forget.has(mainChatLinkKey(link)));
  if (kept.length === stored.length) {
    return 0;
  }
  writeUnlinks(kept);
  return stored.length - kept.length;
}
