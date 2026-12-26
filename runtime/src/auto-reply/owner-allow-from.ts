/**
 * Which `commands.ownerAllowFrom` entries name the operator on a channel (T-inside-rule, item 21). Owner authority
 * makes a channel turn the operator's, and so inside: it may drive coding harnesses and the paired computer. So no
 * entry widens it:
 *
 * - "*" names nobody;
 * - `<channel>:<id>` names the operator on that channel only;
 * - an entry with no prefix names the operator only when exactly one messaging channel is configured, because the
 *   same id on another channel is somebody else. "Configured" is what `listPotentialConfiguredChannelIds` says, the
 *   resolver that decides which channel plugins load, env-configured channels included (`configuredMessagingChannels`
 *   below). The security audit warns about such an entry (`security/audit-owner-allow-from.ts`).
 */

import { listPotentialConfiguredChannelIds } from "../channels/config-presence.js";
import { channelCanAnswerAsOperator } from "../channels/operator/inbound-authority.js";
import { normalizeAnyChannelId } from "../channels/registry.js";
import type { PlayerOneConfig } from "../config/config.js";

/**
 * The messaging channels configured, from the resolver that decides which channel plugins load
 * (`channels/config-presence.ts`, read by `plugins/channel-plugin-ids.ts`), so the count and the channels that run
 * cannot disagree: a channel set up only by env (`TELEGRAM_BOT_TOKEN`, a `CHANNEL_ENV_PREFIXES` variable, WhatsApp
 * auth state on disk) counts, and a stub block holding only `enabled` does not. The resolver also counts a block
 * switched off with `enabled: false`, and a key no loaded plugin names; that is the safe direction, since one more
 * channel only narrows what an unprefixed owner entry may match.
 */
export function configuredMessagingChannels(cfg: PlayerOneConfig, env: NodeJS.ProcessEnv = process.env): string[] {
  const ids = listPotentialConfiguredChannelIds(cfg, env);
  return [...new Set(ids.map((id) => normalizeAnyChannelId(id) ?? id.trim().toLowerCase()))];
}

/**
 * Pure. Whether `commands.ownerAllowFrom` lists anyone at all, on any channel, "*" included. While it does, owner-gated
 * commands need the owner on every channel, one with no entry for itself too: who IS the owner stays per channel
 * (`ownerEntriesForChannel`), but the gate never falls back to who may send there (the #208 second look, item 14).
 */
export function ownerAllowFromConfigured(raw: ReadonlyArray<string | number> | undefined): boolean {
  return (raw ?? []).some((value) => String(value ?? "").trim() !== "");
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
  // A channel that says who a sender is only by their own word (email, IRC) never carries owner authority (D-1211,
  // `channels/operator/inbound-authority.ts`): neither a prefixed entry nor a lone channel's unprefixed one names an
  // owner there.
  if (params.providerId && !channelCanAnswerAsOperator(params.providerId)) {
    return [];
  }
  const onlyChannel = params.configuredChannels.length === 1 ? params.configuredChannels[0] : undefined;
  const entries: string[] = [];
  for (const value of params.raw ?? []) {
    const entry = String(value ?? "").trim();
    if (!entry || entry === "*") {
      continue;
    }
    const prefixed = ownerEntryChannel(entry, params.channelOf ?? ((prefix) => normalizeAnyChannelId(prefix)));
    if (prefixed) {
      if (!channelCanAnswerAsOperator(prefixed.channel)) {
        continue;
      }
      if (prefixed.id && prefixed.id !== "*" && (!params.providerId || prefixed.channel === params.providerId)) {
        entries.push(prefixed.id);
      }
      continue;
    }
    if (
      onlyChannel !== undefined &&
      channelCanAnswerAsOperator(onlyChannel) &&
      (!params.providerId || onlyChannel === params.providerId)
    ) {
      entries.push(entry);
    }
  }
  return entries;
}
