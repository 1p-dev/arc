import { getRuntimeConfigSnapshot, type PlayerOneConfig } from "../../config/config.js";

export function resolveSkillRuntimeConfig(config?: PlayerOneConfig): PlayerOneConfig | undefined {
  return getRuntimeConfigSnapshot() ?? config;
}
