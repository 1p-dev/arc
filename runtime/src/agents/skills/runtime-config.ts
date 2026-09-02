import { getRuntimeConfigSnapshot, type EasyConfig } from "../../config/config.js";

export function resolveSkillRuntimeConfig(config?: EasyConfig): EasyConfig | undefined {
  return getRuntimeConfigSnapshot() ?? config;
}
