export const CHAT_TITLE_SOURCES = ["user", "auto", "derived", "system"] as const;

export type ChatTitleSource = (typeof CHAT_TITLE_SOURCES)[number];

export const CHAT_CONTEXT_PROJECTION_SOURCES = ["transcript-path", "compaction"] as const;

export type ChatContextProjectionSource = (typeof CHAT_CONTEXT_PROJECTION_SOURCES)[number];

/** Fully materialized chat catalogue row with authoritative Project membership. */
export type ChatRecord = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  title: string | null;
  isPinned: boolean;
  isArchived: boolean;
  /** Compatibility mirror. New readers should use unreadAgentCount. */
  unread: boolean;
  unreadAgentCount: number;
  pinLabel: string | null;
  kind: string | null;
  model: string | null;
  modelProvider: string | null;
  messageCount: number;
  durationMs: number | null;
  firstText: string | null;
  lastText: string | null;
  firstTextAt: string | null;
  lastTextAt: string | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  lastTurnPromptTokens: number;
  contextProjectionSource: ChatContextProjectionSource | null;
  usageSchemaVersion: number;
  lastTurnInputTokens: number;
  lastTurnOutputTokens: number;
  lastTurnCacheReadTokens: number;
  lastTurnCacheWriteTokens: number;
  sinceCompactionInputTokens: number;
  sinceCompactionOutputTokens: number;
  sinceCompactionCacheReadTokens: number;
  sinceCompactionCacheWriteTokens: number;
  sinceCompactionTurnCount: number;
  handoffFromSessionKey: string | null;
  handoffFromAgentId: string | null;
  /** Serialized preview descriptor retained for compatibility with the existing index. */
  currentPreview: string | null;
  /** The chat's tabs (private-repo/1p/plans/panels/), as the JSON `panels/store.ts` owns. */
  panels: string | null;
  titleSource: ChatTitleSource | null;
  titleSetByUser: boolean;
  titleSetByAuto: boolean;
  createdAt: string;
  updatedAt: string;
  /** Compatibility tombstone; new deletion flows use Trash snapshots. */
  deletedAt: string | null;
};

/**
 * Import shape used by the one-time catalogue migration and future rebuilds.
 * Identity and timestamps are required; every other legacy field has a safe default.
 * Project membership is intentionally absent and must be written through session_projects.
 */
export type ChatImportEntry = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  title?: string | null;
  isPinned?: boolean;
  unread?: boolean;
  unreadAgentCount?: number;
  pinLabel?: string | null;
  kind?: string | null;
  model?: string | null;
  modelProvider?: string | null;
  messageCount?: number;
  durationMs?: number | null;
  firstText?: string | null;
  lastText?: string | null;
  firstTextAt?: string | null;
  lastTextAt?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  lastTurnPromptTokens?: number;
  contextProjectionSource?: ChatContextProjectionSource | null;
  usageSchemaVersion?: number;
  lastTurnInputTokens?: number;
  lastTurnOutputTokens?: number;
  lastTurnCacheReadTokens?: number;
  lastTurnCacheWriteTokens?: number;
  sinceCompactionInputTokens?: number;
  sinceCompactionOutputTokens?: number;
  sinceCompactionCacheReadTokens?: number;
  sinceCompactionCacheWriteTokens?: number;
  sinceCompactionTurnCount?: number;
  handoffFromSessionKey?: string | null;
  handoffFromAgentId?: string | null;
  currentPreview?: string | null;
  panels?: string | null;
  titleSource?: ChatTitleSource | null;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
};

export type ChatUpdate = Partial<Omit<ChatImportEntry, "sessionKey" | "createdAt">>;

/** Replace the current context projection after selecting one exact transcript path. */
export function createChatTranscriptPathUsagePatch(projectedTokens: number): ChatUpdate {
  const tokens =
    typeof projectedTokens === "number" && Number.isFinite(projectedTokens)
      ? Math.max(0, Math.floor(projectedTokens))
      : 0;
  return {
    lastTurnPromptTokens: tokens,
    contextProjectionSource: "transcript-path",
  };
}

/** Replace the current context projection with a post-compaction measurement. */
export function createChatCompactionUsagePatch(projectedTokens: number): ChatUpdate {
  const tokens =
    typeof projectedTokens === "number" && Number.isFinite(projectedTokens)
      ? Math.max(0, Math.floor(projectedTokens))
      : 0;
  return {
    lastTurnPromptTokens: tokens,
    contextProjectionSource: "compaction",
  };
}

/** Reset provider-usage counters when a catalogue row adopts a new conversation. */
export function createChatUsageResetPatch(): ChatUpdate {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    contextProjectionSource: null,
    lastTurnInputTokens: 0,
    lastTurnOutputTokens: 0,
    lastTurnCacheReadTokens: 0,
    lastTurnCacheWriteTokens: 0,
    sinceCompactionInputTokens: 0,
    sinceCompactionOutputTokens: 0,
    sinceCompactionCacheReadTokens: 0,
    sinceCompactionCacheWriteTokens: 0,
    sinceCompactionTurnCount: 0,
  };
}

export type ChatListOptions = {
  agentId?: string;
  projectId?: string;
  /** Match only these exact session keys. An explicit empty array matches none. */
  sessionKeys?: readonly string[];
  isPinned?: boolean;
  isArchived?: boolean;
  unread?: boolean;
  minimumMessageCount?: number;
  /** Include rows represented in Trash. Active lists exclude them by default. */
  includeTrashed?: boolean;
  limit?: number;
  skip?: number;
};

export type ChatImportResult = {
  processed: number;
  created: number;
  updated: number;
};
