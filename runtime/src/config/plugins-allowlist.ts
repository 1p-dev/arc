import type { PlayerOneConfig } from "./config.js";

export function ensurePluginAllowlisted(cfg: PlayerOneConfig, pluginId: string): PlayerOneConfig {
  const allow = cfg.plugins?.allow;
  if (!Array.isArray(allow) || allow.includes(pluginId)) {
    return cfg;
  }
  return {
    ...cfg,
    plugins: {
      ...cfg.plugins,
      allow: [...allow, pluginId],
    },
  };
}
