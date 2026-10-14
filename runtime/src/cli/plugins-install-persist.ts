import type { PlayerOneConfig } from "../config/config.js";
import { writeConfigFile } from "../config/config.js";
import { type HookInstallUpdate, recordHookInstall } from "../hooks/installs.js";
import { enablePluginInConfig } from "../plugins/enable.js";
import { type PluginInstallUpdate, recordPluginInstall } from "../plugins/installs.js";
import { defaultRuntime } from "../runtime.js";
import { theme } from "../terminal/theme.js";
import {
  applySlotSelectionForPlugin,
  enableInternalHookEntries,
  logHookPackRestartHint,
  logSlotWarnings,
} from "./plugins-command-helpers.js";

/** What installing a plugin changes in a config: enabled, recorded, and its slot chosen. */
export function applyPluginInstall(
  config: PlayerOneConfig,
  pluginId: string,
  install: Omit<PluginInstallUpdate, "pluginId">,
): { config: PlayerOneConfig; warnings: string[] } {
  let next = enablePluginInConfig(config, pluginId).config;
  next = recordPluginInstall(next, { pluginId, ...install });
  const slotResult = applySlotSelectionForPlugin(next, pluginId);
  return { config: slotResult.config, warnings: slotResult.warnings };
}

export function logPluginInstalled(params: {
  pluginId: string;
  successMessage?: string;
  warningMessage?: string;
}): void {
  if (params.warningMessage) {
    defaultRuntime.log(theme.warn(params.warningMessage));
  }
  defaultRuntime.log(params.successMessage ?? `Installed plugin: ${params.pluginId}`);
  defaultRuntime.log("Restart the gateway to load plugins.");
}

export async function persistPluginInstall(params: {
  config: PlayerOneConfig;
  pluginId: string;
  install: Omit<PluginInstallUpdate, "pluginId">;
  successMessage?: string;
  warningMessage?: string;
}): Promise<PlayerOneConfig> {
  const applied = applyPluginInstall(params.config, params.pluginId, params.install);
  await writeConfigFile(applied.config);
  logSlotWarnings(applied.warnings);
  logPluginInstalled(params);
  return applied.config;
}

export async function persistHookPackInstall(params: {
  config: PlayerOneConfig;
  hookPackId: string;
  hooks: string[];
  install: Omit<HookInstallUpdate, "hookId" | "hooks">;
  successMessage?: string;
}): Promise<PlayerOneConfig> {
  let next = enableInternalHookEntries(params.config, params.hooks);
  next = recordHookInstall(next, {
    hookId: params.hookPackId,
    hooks: params.hooks,
    ...params.install,
  });
  await writeConfigFile(next);
  defaultRuntime.log(params.successMessage ?? `Installed hook pack: ${params.hookPackId}`);
  logHookPackRestartHint();
  return next;
}
