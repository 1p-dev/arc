import type { PlayerOneConfig } from "../../config/config.js";

/**
 * Some channels are "configured" by credentials on disk rather than by anything in
 * config or the environment. WhatsApp is the canonical case: a linked device leaves
 * Baileys creds under the OAuth state dir and nothing in `channels.whatsapp`.
 *
 * Core must be able to answer that question while the channel's plugin is disabled
 * and unloaded -- `isChannelConfigured` decides whether to load the plugin at all,
 * and the onboarding surface reports "configured (plugin disabled)". So the probe
 * registers into core instead of core importing the extension: importing
 * `extensions/whatsapp` from `src/config` dragged every channel extension, the agent
 * command surface and the embeddings stack into any cold plugin load.
 */
export type ChannelAuthPresenceProbe = {
  /** Channel id the probe answers for, e.g. "whatsapp". */
  id: string;
  /** True when this channel has usable credentials on disk. Must not throw. */
  hasAuth: (cfg: PlayerOneConfig) => boolean;
};

const registeredChannelAuthPresenceProbes = new Map<string, ChannelAuthPresenceProbe>();

export function registerChannelAuthPresenceProbe(probe: ChannelAuthPresenceProbe): void {
  const id = probe.id.trim();
  if (!id) {
    throw new Error("Channel auth presence probe id is required");
  }
  const existing = registeredChannelAuthPresenceProbes.get(id);
  if (existing) {
    return;
  }
  registeredChannelAuthPresenceProbes.set(id, { ...probe, id });
}

export function unregisterChannelAuthPresenceProbe(id: string): void {
  registeredChannelAuthPresenceProbes.delete(id.trim());
}

export function getChannelAuthPresenceProbe(id: string): ChannelAuthPresenceProbe | null {
  const normalizedId = id.trim();
  if (!normalizedId) {
    return null;
  }
  return registeredChannelAuthPresenceProbes.get(normalizedId) ?? null;
}

/**
 * True when a probe is registered for the channel and reports credentials present.
 * A missing probe means "no on-disk credential concept", not "not configured".
 */
export function hasChannelAuthPresence(cfg: PlayerOneConfig, channelId: string): boolean {
  const probe = getChannelAuthPresenceProbe(channelId);
  if (!probe) {
    return false;
  }
  return probe.hasAuth(cfg);
}
