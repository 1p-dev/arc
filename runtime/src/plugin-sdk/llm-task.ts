// Narrow plugin-sdk surface for the bundled llm-task plugin.
// Keep this list additive and scoped to symbols used under extensions/llm-task.

export { definePluginEntry } from "./plugin-entry.js";
export { resolveSessionPoolIdForSideRun } from "../agents/routing/session-side-run-pool.js";
export { createManagedTempDir } from "../infra/managed-temp.js";
export { resolvePreferredPlayerOneTmpDir } from "../infra/tmp-player-one-dir.js";
export {
  formatThinkingLevels,
  formatXHighModelHint,
  normalizeThinkLevel,
  supportsXHighThinking,
} from "../auto-reply/thinking.js";
export type { AnyAgentTool, PlayerOnePluginApi } from "../plugins/types.js";

// One-release aliases of the SDK-exported Player One* names renamed by the
// identifier pass (operator ruling 2, 2026-09-02, PLAN §4). The measurement
// found no out-of-repo consumer; belt-and-braces only. They die at the cut
// with the player-one/plugin-sdk specifier (R9). Marker lines are skipped by
// the rename tool's identifier mode.
