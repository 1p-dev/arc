import type { EasyConfig } from "./config.js";

export function ensurePluginAllowlisted(cfg: EasyConfig, pluginId: string): EasyConfig {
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
