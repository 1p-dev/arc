import { type CompactionSettingsEntry, isArcOperatorChat } from "../agents/compaction-settings.js";
import {
  type CompactionIdleSetting,
  type CompactionSettings,
  DEFAULT_ARC_CHILD_COMPACTION_IDLE_PERCENT,
  readCompactionSettings,
} from "../config/compaction-settings.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { SessionStore } from "../config/sessions/session-store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { isEngramAgentId } from "../engram/runtime-policy.js";
import type { SessionsPatchParams } from "../gateway/protocol/index.js";
import { isA2aSessionKeyShape, isAcpSessionKey, parseAgentSessionKey } from "./session-key-utils.js";
import { leadKeyOf, type SessionLineage } from "./session-lineage.js";

/**
 * Default idle compaction for sessions started inside an arc
 * (Frank, 26 Nov 2026): every lead, worker and helper an arc starts gets idle
 * compaction on at 35% unless the caller or the operator's configuration sets
 * idle otherwise.
 *
 * Applied in the one shared place every start route writes parentage through
 * (`gateway/sessions-patch.ts`, right beside `stampEntryLineage`), so teammate
 * starts (named or placed), `sessions_spawn`, `/subagents spawn`, job
 * coordinators/workers and dashboard child creates all inherit it without
 * per-route duplication. Coding harnesses (`acp:*`), Engram memory sessions,
 * flow runs and helpers outside an arc stay untouched.
 */

/** Cap the ancestor walk so a malformed cycle in a test store can never loop. */
const MAX_ARC_ANCESTOR_HOPS = 16;

export type ArcAncestorEntryReader = (sessionKey: string) => CompactionSettingsEntry | undefined;

function hasDivisionMarker(entry: Pick<SessionEntry, "arcTeam" | "arcTeamsLed"> | undefined): boolean {
  if (!entry) {
    return false;
  }
  return Boolean(entry.arcTeam?.trim() || (Array.isArray(entry.arcTeamsLed) && entry.arcTeamsLed.length > 0));
}

function isInArcTreeForCompactionDefault(params: {
  entry: SessionEntry;
  lineage: SessionLineage;
  readAncestor: ArcAncestorEntryReader;
}): boolean {
  if (hasDivisionMarker(params.entry)) {
    return true;
  }
  const visited = new Set<string>();
  let cursor: string | null = params.lineage.leadKey;
  for (let hops = 0; cursor && hops < MAX_ARC_ANCESTOR_HOPS; hops += 1) {
    const normalized = cursor.toLowerCase();
    if (visited.has(normalized)) {
      break;
    }
    visited.add(normalized);
    const row = params.readAncestor(cursor);
    if (hasDivisionMarker(row) || isArcOperatorChat(cursor, row)) {
      return true;
    }
    cursor = leadKeyOf(row);
  }
  const rootKey = params.lineage.rootKey;
  if (rootKey && !visited.has(rootKey.toLowerCase())) {
    const rootRow = params.readAncestor(rootKey);
    if (hasDivisionMarker(rootRow) || isArcOperatorChat(rootKey, rootRow)) {
      return true;
    }
  }
  return false;
}

function patchExplicitlyClearsIdle(patch: Pick<SessionsPatchParams, "compaction">): boolean {
  if (!("compaction" in patch)) {
    return false;
  }
  if (patch.compaction === null) {
    return true;
  }
  return Boolean(patch.compaction && typeof patch.compaction === "object" && patch.compaction.idle === null);
}

/**
 * Pure. Computes the updated `compaction` object for a newly parented session
 * inside an arc, or `undefined` when nothing should be stamped.
 */
export function resolveArcChildIdleCompactionDefault(params: {
  sessionKey: string;
  entry: SessionEntry;
  lineage: SessionLineage | null;
  patch: Pick<SessionsPatchParams, "compaction">;
  cfg: PlayerOneConfig;
  isInitialParentage: boolean;
  readAncestor: ArcAncestorEntryReader;
}): CompactionSettings | undefined {
  if (!params.isInitialParentage || !params.lineage?.isHelper) {
    return undefined;
  }
  const key = params.sessionKey.trim();
  if (!key || isAcpSessionKey(key) || isA2aSessionKeyShape(key)) {
    return undefined;
  }
  const agentId = parseAgentSessionKey(key)?.agentId;
  if (agentId && isEngramAgentId(agentId)) {
    return undefined;
  }
  if (patchExplicitlyClearsIdle(params.patch)) {
    return undefined;
  }
  if (params.entry.compaction?.idle?.enabled === false) {
    return undefined;
  }
  const configuredIdle = readCompactionSettings(params.cfg.agents?.defaults?.compaction)?.idle;
  if (configuredIdle?.enabled === false) {
    return undefined;
  }
  const needEnabled = params.entry.compaction?.idle?.enabled === undefined && configuredIdle?.enabled !== true;
  const needPercent = params.entry.compaction?.idle?.percent === undefined && configuredIdle?.percent === undefined;
  if (!needEnabled && !needPercent) {
    return undefined;
  }
  if (
    !isInArcTreeForCompactionDefault({
      entry: params.entry,
      lineage: params.lineage,
      readAncestor: params.readAncestor,
    })
  ) {
    return undefined;
  }
  const nextIdle: CompactionIdleSetting = {
    ...params.entry.compaction?.idle,
    ...(needEnabled ? { enabled: true } : {}),
    ...(needPercent ? { percent: DEFAULT_ARC_CHILD_COMPACTION_IDLE_PERCENT } : {}),
  };
  return {
    ...params.entry.compaction,
    idle: nextIdle,
  };
}

/**
 * Reads an ancestor session row by O(1) lookup: checks the caller's in-memory
 * `store` map first (same-agent patches and unit tests), then falls back to one
 * SQLite point query on that ancestor's own agent store (cross-agent starts).
 */
export function readAncestorEntryForArcCompaction(params: {
  cfg: PlayerOneConfig;
  store: Record<string, SessionEntry>;
  sessionKey: string;
}): SessionEntry | undefined {
  const inStore = params.store[params.sessionKey] ?? params.store[params.sessionKey.toLowerCase()];
  if (inStore) {
    return inStore;
  }
  const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  if (!agentId) {
    return undefined;
  }
  try {
    const storePath = resolveStorePath(params.cfg.session?.store, { agentId });
    return SessionStore.get(storePath, params.sessionKey) ?? undefined;
  } catch {
    return undefined;
  }
}
