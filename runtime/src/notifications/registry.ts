/**
 * Process-wide registry of notification channels (D11, N-01).
 *
 * Held on `globalThis` via `resolveGlobalSingleton` for the same reason as
 * `channels/operator/registry.ts`: the plugin loader evaluates runtime modules
 * in a second module graph, and channels registered from either graph must be
 * visible to both.
 *
 * Supports two registration paths:
 * - Direct channels (`registerNotificationChannel`): web UI (N-03), phone push
 *   (N-04), and tests. Direct entries take precedence over provider entries
 *   with the same id.
 * - Dynamic providers (`registerNotificationChannelProvider`): messaging
 *   plugins (N-02) so newly loaded plugins and operator extensions appear
 *   automatically without per-channel registration.
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { NotificationChannel } from "./contract.js";

const log = createSubsystemLogger("notifications");

export type NotificationChannelProvider = () => readonly NotificationChannel[];

type NotificationChannelRegistryState = {
  direct: Map<string, NotificationChannel>;
  providers: Map<string, NotificationChannelProvider>;
};

const REGISTRY_KEY = Symbol.for("player-one.notifications.channel-registry");

const state = resolveGlobalSingleton<NotificationChannelRegistryState>(REGISTRY_KEY, () => ({
  direct: new Map(),
  providers: new Map(),
}));

export function normalizeNotificationChannelId(channelId: string): string {
  return channelId.trim().toLowerCase();
}

/**
 * Register a notification channel directly. Last registration for the same id
 * wins so in-process restarts are idempotent. Returns an unregister callback.
 */
export function registerNotificationChannel(channel: NotificationChannel): () => void {
  const id = normalizeNotificationChannelId(channel.id);
  if (!id) {
    throw new Error("notification channel id must be non-empty");
  }
  state.direct.set(id, channel);
  return () => {
    if (state.direct.get(id) === channel) {
      state.direct.delete(id);
    }
  };
}

export function unregisterNotificationChannel(channelId: string): boolean {
  const id = normalizeNotificationChannelId(channelId);
  if (!id) {
    return false;
  }
  return state.direct.delete(id);
}

/**
 * Register a dynamic source of notification channels (e.g. N-02's shared
 * messaging-plugin adapter). Direct registrations override provider channels
 * with the same id.
 */
export function registerNotificationChannelProvider(providerId: string, list: NotificationChannelProvider): () => void {
  const id = providerId.trim();
  if (!id) {
    throw new Error("notification channel provider id must be non-empty");
  }
  state.providers.set(id, list);
  return () => {
    if (state.providers.get(id) === list) {
      state.providers.delete(id);
    }
  };
}

export function unregisterNotificationChannelProvider(providerId: string): boolean {
  const id = providerId.trim();
  if (!id) {
    return false;
  }
  return state.providers.delete(id);
}

function readProviderChannels(): NotificationChannel[] {
  const channels: NotificationChannel[] = [];
  for (const [providerId, list] of state.providers) {
    try {
      for (const channel of list()) {
        channels.push(channel);
      }
    } catch (error) {
      log.warn("notification channel provider failed", {
        evt: "notification-provider-failed",
        providerId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return channels;
}

export function getNotificationChannel(channelId: string): NotificationChannel | null {
  const id = normalizeNotificationChannelId(channelId);
  if (!id) {
    return null;
  }
  const direct = state.direct.get(id);
  if (direct) {
    return direct;
  }
  for (const channel of readProviderChannels()) {
    if (normalizeNotificationChannelId(channel.id) === id) {
      return channel;
    }
  }
  return null;
}

/** List every registered notification channel, direct registrations first, deduplicated by id. */
export function listNotificationChannels(): NotificationChannel[] {
  const byId = new Map<string, NotificationChannel>();
  for (const [id, channel] of state.direct) {
    byId.set(id, channel);
  }
  for (const channel of readProviderChannels()) {
    const id = normalizeNotificationChannelId(channel.id);
    if (id && !byId.has(id)) {
      byId.set(id, channel);
    }
  }
  return Array.from(byId.values());
}

/** Test helper: drops every direct registration and provider. */
export function clearNotificationChannelsForTests(): void {
  state.direct.clear();
  state.providers.clear();
}
