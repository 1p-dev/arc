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
import { type IdleOwnerEntry, isLastTurnFromOutside, isOperatorsOwnLastTurn } from "./compaction-idle-owner.js";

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

/**
 * The session fields the resolver reads: its own settings, the lineage that
 * says whether it is a sub-agent's, and its stored last turn, which says
 * whose chat it is.
 */
export type CompactionSettingsEntry = Pick<
  SessionEntry,
  "compaction" | "reportsTo" | "spawnedBy" | "parentSessionKey" | "spawnDepth"
> &
  IdleOwnerEntry;

/**
 * Whether idle compaction is on by default: only for the operator's own
 * chat, the web chat or the owner's own direct chat on a channel, as its last
 * turn shows (compaction-idle-owner.ts). Not for a sub-agent's session, an
 * ACP harness's, a scheduled task's or a flow run's, which run to a schedule
 * or a manager's direction, and not for a chat driven from outside: an app on
 * the HTTP API, a hook, another instance, or a contact's DM or a group on a
 * channel. Each of those can be made a session per call, and is not a person
 * who may come back to it hours later. Their own setting or the
 * configuration's can still turn it on.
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
  if (deriveChatKind(sessionKey, entry?.spawnDepth) !== "chat") {
    return false;
  }
  if (isOperatorsOwnLastTurn(entry)) {
    return true;
  }
  // A person's chat stays theirs when an agent writes into it or a scheduled run is the last turn (A-1127-03, Frank
  // 27 Nov 00:38: idle summarising is the default mode for chats): the operator's own earlier turn decides. A person
  // or an app from outside writing last (a contact, the HTTP API, another instance) still makes it someone else's.
  return (
    typeof entry?.operatorTurnAt === "number" &&
    !isLastTurnFromOutside(entry) &&
    entry.chatType !== "group" &&
    entry.chatType !== "channel"
  );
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
