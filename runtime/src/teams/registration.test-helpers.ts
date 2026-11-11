import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import { setRuntimeConfigSnapshot, type PlayerOneConfig } from "../config/config.js";

/**
 * Register these agents the two ways the live membership facts read them: the
 * composed config `loadConfig` answers (`isRegisteredAgentId`), and the config
 * file the jail projection reads from disk (`readAgentJailStatus`), which does
 * not see a runtime snapshot. Undone by `vi.unstubAllEnvs`,
 * `clearRuntimeConfigSnapshot` and `invalidateAgentLocalResourcePrincipalCache`.
 */
export function registerAgentsForTeamsTest(directory: string, list: Array<Record<string, unknown>>): void {
  const configPath = join(directory, "1p.json");
  writeFileSync(configPath, JSON.stringify({ agents: { list } }));
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
  vi.stubEnv("PLAYER_ONE_STATE_DIR", directory);
  vi.stubEnv("PLAYER_ONE_AGENT_FILES", "off");
  setRuntimeConfigSnapshot({ agents: { list } } as unknown as PlayerOneConfig);
  invalidateAgentLocalResourcePrincipalCache();
}
