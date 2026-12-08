import { listPotentialConfiguredChannelIds } from "../channels/config-presence.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  channelIdLiftingPluginGate,
  normalizePluginsConfig,
  type PluginGateCode,
  pluginGateCode,
  resolveEffectiveEnableState,
} from "./config-state.js";
import { loadPluginManifestRegistry } from "./manifest-registry.js";

/** A plugin setting keeping a channel's plugin out, and the config change that
 *  lets it in when setting the channel up can make it. */
export type ChannelPluginGate = { code: PluginGateCode; enablePatch?: Record<string, unknown> };

export function resolveChannelPluginIds(params: {
  config: PlayerOneConfig;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
}): string[] {
  return loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  })
    .plugins.filter((plugin) => plugin.channels.length > 0)
    .map((plugin) => plugin.id);
}

export function resolveConfiguredChannelPluginIds(params: {
  config: PlayerOneConfig;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
}): string[] {
  const configuredChannelIds = new Set(
    listPotentialConfiguredChannelIds(params.config, params.env).map((id) => id.trim()),
  );
  if (configuredChannelIds.size === 0) {
    return [];
  }
  return resolveChannelPluginIds(params).filter((pluginId) => configuredChannelIds.has(pluginId));
}

export function resolveConfiguredDeferredChannelPluginIds(params: {
  config: PlayerOneConfig;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
}): string[] {
  const configuredChannelIds = new Set(
    listPotentialConfiguredChannelIds(params.config, params.env).map((id) => id.trim()),
  );
  if (configuredChannelIds.size === 0) {
    return [];
  }
  return loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  })
    .plugins.filter(
      (plugin) =>
        plugin.channels.some((channelId) => configuredChannelIds.has(channelId)) &&
        plugin.startupDeferConfiguredChannelFullLoadUntilAfterListen === true,
    )
    .map((plugin) => plugin.id);
}

export function resolveGatewayStartupPluginIds(params: {
  config: PlayerOneConfig;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
}): string[] {
  const configuredChannelIds = new Set(
    listPotentialConfiguredChannelIds(params.config, params.env).map((id) => id.trim()),
  );
  const pluginsConfig = normalizePluginsConfig(params.config.plugins);
  const manifestRegistry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  return manifestRegistry.plugins
    .filter((plugin) => {
      // An operator extension is on whatever the tenant's plugin settings say (`loader.ts` forces its enable state),
      // so it is always in the startup scope: left out, its pre-listen tasks would not run before listen and its hooks
      // would not be registered at listen, on any install whose `plugins.allow` does not name it.
      if (plugin.operatorExtension === true) {
        return true;
      }
      if (plugin.channels.some((channelId) => configuredChannelIds.has(channelId))) {
        return true;
      }
      const enabled = resolveEffectiveEnableState({
        id: plugin.id,
        origin: plugin.origin,
        config: pluginsConfig,
        rootConfig: params.config,
        enabledByDefault: plugin.enabledByDefault,
      }).enabled;
      if (!enabled) {
        return false;
      }
      if (plugin.channels.length > 0) {
        // Built-in channels already have a static setup catalogue and stay lazy
        // until configured. Enabled external channels must register, however, so
        // their setup metadata appears before the first account exists; so does
        // a bundled channel whose manifest opts in (`player-one.startup
        // .registerChannelBeforeConfigured`), because its channel id is not a
        // built-in one and it has no static catalogue entry to fall back on.
        return plugin.origin !== "bundled" || plugin.startupRegisterChannelBeforeConfigured === true;
      }
      if (plugin.origin !== "bundled") {
        return true;
      }
      return (
        pluginsConfig.allow.includes(plugin.id) ||
        pluginsConfig.entries[plugin.id]?.enabled === true ||
        pluginsConfig.slots.memory === plugin.id
      );
    })
    .map((plugin) => plugin.id);
}

/**
 * The gate on each channel a manifest plugin declares, decided by the same
 * rule as the startup scope above (#760). The gateway loads only the plugins in
 * that scope, so a channel nobody has set up leaves no record in the active
 * registry; this is where `channels.status` learns that a setting keeps it out.
 *
 * A channel is gated only when every copy of its plugin is, since a copy that
 * would load serves it. The patch is offered only when it lifts every copy, so
 * the card never promises that setup switches on what another copy keeps out.
 * The code is the config-origin copy's when there is one, as that copy wins.
 */
export function resolveChannelPluginGates(params: {
  config: PlayerOneConfig;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
}): Map<string, ChannelPluginGate> {
  const pluginsConfig = normalizePluginsConfig(params.config.plugins);
  const copiesByChannel = new Map<
    string,
    Array<{ code?: PluginGateCode; liftingChannelId: string | null; config: boolean }>
  >();
  for (const plugin of loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  }).plugins) {
    if (plugin.channels.length === 0) {
      continue;
    }
    const state = resolveEffectiveEnableState({
      id: plugin.id,
      origin: plugin.origin,
      config: pluginsConfig,
      rootConfig: params.config,
      enabledByDefault: plugin.enabledByDefault,
    });
    const code = state.enabled ? undefined : pluginGateCode(state.reason);
    const copy = {
      code,
      liftingChannelId: code ? channelIdLiftingPluginGate({ id: plugin.id, origin: plugin.origin, code }) : null,
      config: plugin.origin === "config",
    };
    for (const channelId of plugin.channels) {
      const key = channelId.trim().toLowerCase();
      if (key) {
        copiesByChannel.set(key, [...(copiesByChannel.get(key) ?? []), copy]);
      }
    }
  }
  const gates = new Map<string, ChannelPluginGate>();
  for (const [channelId, copies] of copiesByChannel) {
    if (!copies.every((copy) => copy.code)) {
      continue;
    }
    const code = (copies.find((copy) => copy.config) ?? copies[0]).code as PluginGateCode;
    const lifting = copies[0].liftingChannelId;
    const liftsEvery = lifting !== null && copies.every((copy) => copy.liftingChannelId === lifting);
    gates.set(channelId, {
      code,
      ...(liftsEvery ? { enablePatch: { channels: { [lifting]: { enabled: true } } } } : {}),
    });
  }
  return gates;
}
