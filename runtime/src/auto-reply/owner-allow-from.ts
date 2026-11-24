/**
 * Which `commands.ownerAllowFrom` entries name the operator on a channel (T-inside-rule, item 21). Owner authority
 * makes a channel turn the operator's, and so inside: it may drive coding harnesses and the paired computer. So no
 * entry widens it:
 *
 * - "*" names nobody;
 * - `<channel>:<id>` names the operator on that channel only;
 * - an entry with no prefix names the operator only when exactly one messaging channel is configured, because the
 *   same id on another channel is somebody else. The security audit warns about such an entry
 *   (`security/audit-owner-allow-from.ts`).
 */

import { normalizeAnyChannelId } from "../channels/registry.js";
import type { PlayerOneConfig } from "../config/config.js";

/** The keys of `channels` that hold settings, not a channel. */
const NOT_A_CHANNEL: ReadonlySet<string> = new Set(["defaults", "modelByChannel"]);

/**
 * The messaging channels the config sets up and does not switch off, by their key. A key no loaded plugin names
 * still counts: one more channel only narrows what an unprefixed owner entry may match.
 */
export function configuredMessagingChannels(cfg: PlayerOneConfig): string[] {
  const channels = cfg.channels;
  if (!channels || typeof channels !== "object") {
    return [];
  }
  return Object.entries(channels as Record<string, unknown>).flatMap(([key, value]) => {
    if (NOT_A_CHANNEL.has(key) || !value || typeof value !== "object") {
      return [];
    }
    if ((value as { enabled?: unknown }).enabled === false) {
      return [];
    }
    return [normalizeAnyChannelId(key) ?? key.trim().toLowerCase()];
  });
}

/** Pure. The entry's channel prefix and the id after it, or undefined for an entry with no channel prefix. */
export function ownerEntryChannel(
  entry: string,
  channelOf: (prefix: string) => string | null | undefined = normalizeAnyChannelId,
): { channel: string; id: string } | undefined {
  const separatorIndex = entry.indexOf(":");
  if (separatorIndex <= 0) {
    return undefined;
  }
  const channel = channelOf(entry.slice(0, separatorIndex));
  return channel ? { channel, id: entry.slice(separatorIndex + 1).trim() } : undefined;
}

/**
 * Pure. The ids that name the operator on `providerId`, before the channel's own formatting. With no channel named
 * (an internal surface), every prefixed entry is kept, as before, for the prompt's owner line; it matches no channel
 * sender there.
 */
export function ownerEntriesForChannel(params: {
  raw: ReadonlyArray<string | number> | undefined;
  providerId: string | undefined;
  configuredChannels: readonly string[];
  channelOf?: (prefix: string) => string | null | undefined;
}): string[] {
  const onlyChannel = params.configuredChannels.length === 1 ? params.configuredChannels[0] : undefined;
  const entries: string[] = [];
  for (const value of params.raw ?? []) {
    const entry = String(value ?? "").trim();
    if (!entry || entry === "*") {
      continue;
    }
    const prefixed = ownerEntryChannel(entry, params.channelOf ?? ((prefix) => normalizeAnyChannelId(prefix)));
    if (prefixed) {
      if (prefixed.id && prefixed.id !== "*" && (!params.providerId || prefixed.channel === params.providerId)) {
        entries.push(prefixed.id);
      }
      continue;
    }
    if (onlyChannel !== undefined && (!params.providerId || onlyChannel === params.providerId)) {
      entries.push(entry);
    }
  }
  return entries;
}
