// Narrow plugin-sdk surface for the bundled diffs plugin.
// Keep this list additive and scoped to symbols used under extensions/diffs.

export { definePluginEntry } from "./plugin-entry.js";
export type { EasyConfig } from "../config/config.js";
export { resolveManagedEasyTmpDir } from "../infra/managed-temp.js";
export { resolvePreferredEasyTmpDir } from "../infra/tmp-openclaw-dir.js";
export type {
  AnyAgentTool,
  EasyPluginApi,
  EasyPluginConfigSchema,
  EasyPluginToolContext,
  PluginLogger,
} from "../plugins/types.js";

// One-release aliases of the SDK-exported OpenClaw* names renamed by the
// identifier pass (operator ruling 2, 2026-09-02, PLAN §4). The measurement
// found no out-of-repo consumer; belt-and-braces only. They die at the cut
// with the openclaw/plugin-sdk specifier (R9). Marker lines are skipped by
// the rename tool's identifier mode.
export { resolvePreferredEasyTmpDir as resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js"; // EASY-ID-RENAME-ALIAS
