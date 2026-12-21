/**
 * Spawn mode constants and types for subagent runs.
 *
 * Zero-import leaf module so tool schemas (such as `sessions-spawn-tool.ts`)
 * can read `SUBAGENT_SPAWN_MODES` at module evaluation time without entering
 * the `subagent-spawn.ts` import graph.
 */

export const SUBAGENT_SPAWN_MODES = ["run", "session"] as const;
export type SpawnSubagentMode = (typeof SUBAGENT_SPAWN_MODES)[number];
export const SUBAGENT_SPAWN_SANDBOX_MODES = ["inherit", "require"] as const;
export type SpawnSubagentSandboxMode = (typeof SUBAGENT_SPAWN_SANDBOX_MODES)[number];
