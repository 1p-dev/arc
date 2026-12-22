import { isCliProvider } from "../../agents/model-selection.js";
import { preparePinnedFiles } from "../../agents/pi-embedded-runner/pinned-files-context.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  resolveAgentIdFromSessionKey,
  resolveSessionFilePath,
  resolveSessionFilePathOptions,
  type SessionEntry,
  updateSessionStoreEntry,
} from "../../config/sessions.js";
import { canonicalSessionKeyForBroadcast } from "../../gateway/session-utils.lookup.js";
import { appendSystemEntryToTranscript } from "../../gateway/system-entry.js";
import { logVerbose } from "../../globals.js";
import { PIN_FILE_WARNING_BYTES, type PinSizeItem } from "../../sessions/session-pins.js";
import {
  buildMemoryReminderText,
  MEMORY_REMINDER_ROLLUP_KEY,
  resolveMemoryReminderDecision,
  resolveMemoryReminderSettings,
} from "./memory-reminder.js";

type MemoryReminderStatePatch = Partial<Pick<SessionEntry, "memoryReminderNextAt" | "memoryReminderReplyCount">>;

function resolveSessionLogPath(params: {
  sessionId?: string;
  sessionFile?: string;
  sessionEntry?: SessionEntry;
  sessionKey?: string;
  storePath?: string;
}): string | undefined {
  if (!params.sessionId) {
    return undefined;
  }

  try {
    const transcriptPath = (
      params.sessionEntry as (SessionEntry & { transcriptPath?: string }) | undefined
    )?.transcriptPath?.trim();
    const sessionFile = params.sessionFile?.trim() || params.sessionEntry?.sessionFile?.trim() || transcriptPath;
    const agentId = resolveAgentIdFromSessionKey(params.sessionKey);
    const pathOpts = resolveSessionFilePathOptions({
      agentId,
      storePath: params.storePath,
    });
    return resolveSessionFilePath(params.sessionId, sessionFile ? { sessionFile } : params.sessionEntry, pathOpts);
  } catch {
    return undefined;
  }
}

async function persistMemoryReminderState(params: {
  entry: SessionEntry;
  patch: MemoryReminderStatePatch;
  sessionKey?: string;
  sessionStore?: Record<string, SessionEntry>;
  storePath?: string;
}): Promise<SessionEntry> {
  let nextEntry = { ...params.entry, ...params.patch };
  if (params.sessionKey && params.sessionStore) {
    params.sessionStore[params.sessionKey] = nextEntry;
  }
  if (!params.storePath || !params.sessionKey) {
    return nextEntry;
  }

  try {
    const updatedEntry = await updateSessionStoreEntry({
      storePath: params.storePath,
      sessionKey: params.sessionKey,
      update: async () => params.patch,
    });
    if (updatedEntry) {
      nextEntry = updatedEntry;
      if (params.sessionStore) {
        params.sessionStore[params.sessionKey] = updatedEntry;
      }
    }
  } catch (error) {
    logVerbose(`failed to persist memory reminder metadata: ${String(error)}`);
  }
  return nextEntry;
}

async function resolveOversizedPinnedItems(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  entry: SessionEntry;
}): Promise<PinSizeItem[]> {
  try {
    const prepared = await preparePinnedFiles({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      entry: params.entry,
    });
    if (!prepared) {
      return [];
    }
    return prepared.blocks
      .filter((block) => block.hasText && block.bytes > PIN_FILE_WARNING_BYTES)
      .map((block) => ({ label: block.key, bytes: block.bytes }));
  } catch (error) {
    logVerbose(`failed to check pinned file sizes for memory reminder: ${String(error)}`);
    return [];
  }
}

export async function runMemoryReminderIfNeeded(params: {
  cfg: PlayerOneConfig;
  provider: string;
  sessionId?: string;
  sessionFile?: string;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  isSentry: boolean;
  nowMs?: number;
}): Promise<SessionEntry | undefined> {
  const settings = resolveMemoryReminderSettings();
  if (
    params.isSentry ||
    isCliProvider(params.provider, params.cfg) ||
    !params.sessionKey ||
    resolveAgentIdFromSessionKey(params.sessionKey) === "passthrough"
  ) {
    return params.sessionEntry;
  }

  const entry = params.sessionStore?.[params.sessionKey] ?? params.sessionEntry;
  if (!entry) {
    return params.sessionEntry;
  }

  const nowMs = Number.isFinite(params.nowMs) ? Math.floor(params.nowMs as number) : Date.now();
  const decision = resolveMemoryReminderDecision({
    entry,
    nowMs,
    settings,
  });

  if (decision.action === "none") {
    return entry;
  }

  if (decision.action === "schedule") {
    return await persistMemoryReminderState({
      entry,
      patch: { memoryReminderNextAt: decision.nextAt },
      sessionKey: params.sessionKey,
      sessionStore: params.sessionStore,
      storePath: params.storePath,
    });
  }

  const transcriptPath = resolveSessionLogPath({
    sessionId: params.sessionId ?? entry.sessionId,
    sessionFile: params.sessionFile,
    sessionEntry: entry,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
  });
  if (!transcriptPath) {
    return entry;
  }

  const oversizedPins = await resolveOversizedPinnedItems({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    entry,
  });
  const reminderText = buildMemoryReminderText(oversizedPins);
  const idempotencyKey = `memory-reminder:${entry.memoryReminderNextAt ?? decision.nextAt}`;
  // Named on the live push so the listeners do not walk the session index to
  // work out which session this transcript belongs to. Canonical, because a raw
  // key that differs from the resolver's answer would name a session nobody is
  // subscribed to -- worse than the walk it replaces.
  const broadcastSessionKey = canonicalSessionKeyForBroadcast(params.sessionKey);
  const appended = appendSystemEntryToTranscript({
    transcriptPath,
    type: "system-notice",
    text: reminderText,
    severity: "info",
    rollupKey: MEMORY_REMINDER_ROLLUP_KEY,
    modelContextLimit: 1,
    idempotencyKey,
    now: nowMs,
    data: {
      source: "memory-reminder",
    },
    ...(broadcastSessionKey ? { sessionKey: broadcastSessionKey } : {}),
  });
  if (!appended.ok) {
    logVerbose(`memory reminder append failed: ${appended.error ?? "unknown error"}`);
    return entry;
  }

  logVerbose(`memory reminder appended: sessionKey=${params.sessionKey}`);
  return await persistMemoryReminderState({
    entry,
    patch: {
      memoryReminderNextAt: decision.nextAt,
      memoryReminderReplyCount: 0,
    },
    sessionKey: params.sessionKey,
    sessionStore: params.sessionStore,
    storePath: params.storePath,
  });
}

function normalizeReplyCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function shouldTrackMemoryReminderReplies(params: {
  cfg: PlayerOneConfig;
  provider: string;
  isSentry: boolean;
}): boolean {
  return !params.isSentry && !isCliProvider(params.provider, params.cfg);
}

/** Update the current in-memory entry; the usage write persists the same increment. */
export function recordMemoryReminderReply(params: {
  cfg: PlayerOneConfig;
  provider: string;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  isSentry: boolean;
}): SessionEntry | undefined {
  const entry = params.sessionKey
    ? (params.sessionStore?.[params.sessionKey] ?? params.sessionEntry)
    : params.sessionEntry;
  if (!entry || !params.sessionKey || !shouldTrackMemoryReminderReplies(params)) {
    return entry;
  }

  const nextEntry = {
    ...entry,
    memoryReminderReplyCount: normalizeReplyCount(entry.memoryReminderReplyCount) + 1,
  };
  if (params.sessionStore) {
    params.sessionStore[params.sessionKey] = nextEntry;
  }
  return nextEntry;
}
