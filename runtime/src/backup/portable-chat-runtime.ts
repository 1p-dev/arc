import type { SessionEntry } from "../config/sessions/types.js";

// The runtime fields of a chat's row that move with it, in both directions:
// the packer writes only these (pack-chats.ts), and the applier keeps only
// these of what an archive says (apply-chats.ts), so a field an archive adds
// by hand is never written to a row. One list for both, so the two cannot
// drift.

/**
 * The runtime fields that travel, by name.
 *
 * An allow-list, not a deny-list: `SessionEntry` gains fields regularly, and a
 * deny-list silently exports the next one. Anything absent here is either
 * machine-specific (paths, exec hosts), account authority (channel accounts,
 * auth profiles), foreign harness identity (ACP, CLI session ids) or
 * per-process state that means nothing after a move: a helper's inherited
 * workspace (`spawnedWorkspaceDir`) and the last measured turn (`lastTurn`),
 * which a run that only compacts repeats, never travel.
 */
const PORTABLE_RUNTIME_KEYS = [
  "playerOneSessionVersion",
  "chatType",
  "thinkingLevel",
  "fastMode",
  "fastModeCostShown",
  "verboseLevel",
  "reasoningLevel",
  "elevatedLevel",
  "ttsAuto",
  "responseUsage",
  "execSecurity",
  "execAsk",
  "providerOverride",
  "modelOverride",
  "modelInitiatedBy",
  "modelRule",
  "modelOnPlan",
  "modelPromotedFrom",
  "modelAccountByArc",
  "model",
  "modelProvider",
  "usageModel",
  "usageModelProvider",
  "queueMode",
  "queueDebounceMs",
  "queueCap",
  "queueDrop",
  "groupActivation",
  "sendPolicy",
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "totalTokensFresh",
  "lastCallOutputTokens",
  "estimatedCostUsd",
  "cacheRead",
  "cacheWrite",
  "contextTokens",
  "compactionCount",
  "label",
  "displayName",
  "subject",
  "todos",
  "todoLists",
  "spawnDepth",
  "subagentRole",
  "subagentControlScope",
  "subagentRoutingScope",
  "forkedFromParent",
  "startedAt",
  "endedAt",
  "runtimeMs",
  "status",
  "systemSent",
] as const satisfies readonly (keyof SessionEntry)[];

/** Origin fields that are user-visible conversation metadata, not authority. */
const PORTABLE_ORIGIN_KEYS = ["label", "provider", "surface", "chatType", "from", "to"] as const;

/** Pure. The portable runtime fields of a row, or of an archive's copy of one. */
export function portableChatRuntime(
  entry: SessionEntry | Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return {};
  }
  const source = entry as Readonly<Record<string, unknown>>;
  const out: Record<string, unknown> = {};
  for (const key of PORTABLE_RUNTIME_KEYS) {
    const value = source[key];
    if (value !== undefined) {
      out[key] = value;
    }
  }
  const sourceOrigin = source.origin;
  if (sourceOrigin && typeof sourceOrigin === "object" && !Array.isArray(sourceOrigin)) {
    const origin: Record<string, unknown> = {};
    for (const key of PORTABLE_ORIGIN_KEYS) {
      const value = (sourceOrigin as Readonly<Record<string, unknown>>)[key];
      if (value !== undefined) {
        origin[key] = value;
      }
    }
    if (Object.keys(origin).length > 0) {
      out.origin = origin;
    }
  }
  return out;
}
