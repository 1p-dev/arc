import {
  type CompactionSummarySetting,
  type CompactionTriggerSetting,
  DEFAULT_COMPACTION_IDLE_PERCENT,
  DEFAULT_COMPACTION_SUMMARY,
  DEFAULT_COMPACTION_TRIGGER,
  readCompactionSettings,
} from "../config/compaction-settings.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { isAcpSessionKey, isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { deriveChatKind } from "../sessions/session-kind.js";
import { leadKeyOf } from "../sessions/session-lineage.js";

// The one resolver of a session's compaction settings
// (private-repo/1p/plans/session-compaction-strategies/sections/02-settings.md).
// The turn, the compactor and the idle timer read the settings through it and
// nowhere else. The session's own value wins field by field; a field it does not
// set takes the configuration's default, and a field neither sets takes the
// built-in one. Idle's built-in default depends on the kind of session.

/** Where a value came from: the session's own record, the configuration's default, or the built-in default. */
export type CompactionSettingSource = "session" | "config" | "default";

export type EffectiveCompactionSettings = {
  trigger: CompactionTriggerSetting;
  summary: CompactionSummarySetting;
  idle: { enabled: boolean; percent: number };
  source: {
    trigger: CompactionSettingSource;
    summary: CompactionSettingSource;
    idleEnabled: CompactionSettingSource;
    idlePercent: CompactionSettingSource;
  };
};

/** The session fields the resolver reads: its own settings, and the lineage that says whether it is a sub-agent's. */
export type CompactionSettingsEntry = Pick<
  SessionEntry,
  "compaction" | "spawnedBy" | "parentSessionKey" | "spawnDepth"
>;

/**
 * Whether idle compaction is on by default: for a chat the operator uses
 * directly, whatever its channel, and not for a sub-agent's session, an ACP
 * harness's, a scheduled task's, a flow run's or one an outside app made
 * through the API. Those run to a schedule or a manager's direction, not to a
 * person who may come back hours later.
 */
export function isCompactionIdleOnByDefault(
  sessionKey: string | undefined,
  entry: CompactionSettingsEntry | undefined,
): boolean {
  if (!sessionKey?.trim()) {
    return false;
  }
  if (isSubagentSessionKey(sessionKey) || isAcpSessionKey(sessionKey) || leadKeyOf(entry) !== null) {
    return false;
  }
  return deriveChatKind(sessionKey, entry?.spawnDepth) === "chat";
}

function pick<T>(
  session: T | undefined,
  config: T | undefined,
  builtIn: T,
): { value: T; source: CompactionSettingSource } {
  if (session !== undefined) {
    return { value: session, source: "session" };
  }
  if (config !== undefined) {
    return { value: config, source: "config" };
  }
  return { value: builtIn, source: "default" };
}

export function resolveCompactionSettings(params: {
  config: PlayerOneConfig | undefined;
  sessionKey?: string;
  entry?: CompactionSettingsEntry;
}): EffectiveCompactionSettings {
  const configured = readCompactionSettings(params.config?.agents?.defaults?.compaction);
  const own = readCompactionSettings(params.entry?.compaction);
  const trigger = pick(own?.trigger, configured?.trigger, DEFAULT_COMPACTION_TRIGGER);
  const summary = pick(own?.summary, configured?.summary, DEFAULT_COMPACTION_SUMMARY);
  const idleEnabled = pick(
    own?.idle?.enabled,
    configured?.idle?.enabled,
    isCompactionIdleOnByDefault(params.sessionKey, params.entry),
  );
  const idlePercent = pick(own?.idle?.percent, configured?.idle?.percent, DEFAULT_COMPACTION_IDLE_PERCENT);
  return {
    trigger: trigger.value,
    summary: summary.value,
    idle: { enabled: idleEnabled.value, percent: idlePercent.value },
    source: {
      trigger: trigger.source,
      summary: summary.source,
      idleEnabled: idleEnabled.source,
      idlePercent: idlePercent.source,
    },
  };
}

/** The summary size in tokens on a window: a percentage is of the whole window, with no base offset. */
export function compactionSummaryTokens(summary: CompactionSummarySetting, contextWindowTokens: number): number {
  if ("tokens" in summary) {
    return summary.tokens;
  }
  return Math.max(1, Math.floor((Math.max(0, contextWindowTokens) * summary.percent) / 100));
}
