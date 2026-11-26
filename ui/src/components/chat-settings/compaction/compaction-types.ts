/**
 * What the compaction tab reads and writes. The three settings are the
 * runtime's one shape (`runtime/src/config/compaction-settings.ts`), which the
 * UI cannot import, so `chat-settings-compaction-limits.test.ts` pins the
 * ranges it copies. The read is the gateway's `sessions.compaction.get`
 * (`compaction-answer.ts` maps its answer to these types).
 */

/** When a session compacts: only once a request no longer fits, or past a share of the room above the base prompt. */
export type TriggerSetting = "full" | { percent: number };

/** The size the summary is asked to be: a number of tokens, or a share of the whole window. */
export type SummarySetting = { tokens: number } | { percent: number };

/** Whether the session compacts while idle, and past what share of the room above the base prompt. */
export type IdleSetting = { enabled?: boolean; percent?: number };

/** A session's own values. A field it does not set takes the default. */
export type StoredCompaction = {
  trigger?: TriggerSetting;
  summary?: SummarySetting;
  idle?: IdleSetting;
};

/** A change to a session's settings: a field set to null goes back to the default. */
export type CompactionPatch = {
  trigger?: TriggerSetting | null;
  summary?: SummarySetting | null;
  idle?: { enabled?: boolean | null; percent?: number | null } | null;
};

/** Where a default comes from: the instance's configuration, or the product's built-in value. */
export type DefaultSource = "config" | "default";

/** What each setting is when the session sets nothing: the instance's default. */
export type CompactionDefaults = {
  trigger: TriggerSetting;
  summary: SummarySetting;
  idle: { enabled: boolean; percent: number };
  /** Where each default comes from, when the read says. */
  sources?: { trigger: DefaultSource; summary: DefaultSource; idleEnabled: DefaultSource; idlePercent: DefaultSource };
};

/** Why the trigger and summary settings do not decide compaction in this chat. */
export type NotApplicableReason = "memory_session" | "server_compaction" | "native_mode";

/** Why a trigger was moved: a compaction has to free something, and the window is a ceiling. */
export type TriggerClamp = {
  reason: "no_room_to_free" | "past_window";
  /** What the setting asked for, in tokens. */
  requestedTokens: number;
};

/**
 * Why a summary size was lowered: the reply that writes it must fit the model's output limit and also leave room to
 * think before the summary, so the summary can be less than the limit.
 */
export type SummaryClamp = {
  reason: "model_output_limit";
  requestedTokens: number;
  /** The most the model writes in one reply, when the read knows it. */
  outputLimitTokens: number | null;
};

/** What the settings come to on the chat's current model, in tokens. Null in a read that resolves no model. */
export type CompactionEffective = {
  /** The model's id. */
  model: string;
  windowTokens: number;
  /** The base prompt (system prompt and tools), which no compaction removes. */
  baseTokens: number;
  /** True when the provider counted it; false when it is the average the runtime assumes. */
  baseMeasured: boolean;
  trigger: {
    /** Where it compacts after any clamp; the window for "when full". */
    tokens: number;
    clamp: TriggerClamp | null;
    /** The base prompt alone does not fit this model's window, so no trigger can help. */
    impossible: boolean;
  };
  /** The size the summary is asked to be on this model, after the output limit. */
  summary: { tokens: number; clamp: SummaryClamp | null };
  /** The size the conversation must pass for idle to compact it. */
  idleThresholdTokens: number;
};

/** The reason idle compaction is not at work in this chat. */
export type IdleWhy =
  | "off"
  | "chat_kind"
  | "cache_none"
  | "cache_unknown"
  | "cache_too_short"
  | "server_compaction"
  | "memory_session"
  /** The chat runs in a mode that manages its own context, which idle compaction does not run in. */
  | "native_mode"
  /** The chat's channel shows only part of the conversation, so compacting it would hide what the person can still see. */
  | "history_limited"
  | "other";

/** How long the route's cache keeps a request, in milliseconds, or that this is not known or there is none. */
export type CacheLifetime = { kind: "ms"; ms: number } | { kind: "unknown" } | { kind: "none" };

/** The route idle would compact on, as far as the tab names it: the provider and the model of the chat's last request. */
export type IdleRoute = { provider: string; model: string };

export type IdleInfo = {
  applies: boolean;
  /** The first reason that applies, when idle is not at work. */
  why: IdleWhy | null;
  cacheLifetime: CacheLifetime;
  /** The route idle would compact on: the last request's, else the current model's. Null when the runtime names none. */
  route: IdleRoute | null;
  /** The shortest cache lifetime idle compaction is worth it for. */
  minimumCacheLifetimeMs: number;
  /**
   * The chat has sent a request, so the runtime knows what kind of chat it is: the built-in default for idle is decided
   * from the session's last turn, and a chat with none yet reads off until its first message.
   */
  hasLastRequest: boolean;
  /**
   * When the chat's last request started, in epoch milliseconds, which its cache counts from; null before the first.
   * The end-of-chat cache notice reads it (`lib/cache-notice.ts`, A-1126-39).
   */
  lastRequestStartedAt: number | null;
  /**
   * How large the provider counted that request, in prompt tokens (the count the idle timer weighs); null when not known.
   * The cache notice shows its countdown only for a large chat (`CACHE_NOTICE_MIN_PROMPT_TOKENS`).
   */
  lastRequestPromptTokens: number | null;
  /** When the idle timer will next check the chat, in epoch milliseconds; absent when none is armed. */
  nextCheckAt: number | null;
  /** The last idle check and what became of it; its reason is the runtime's log text and is not read. */
  lastCheck: { at: number; outcome: "compacted" | "skipped" } | null;
};

/** Everything the tab shows about the settings, from one read. */
export type CompactionRead = {
  stored: StoredCompaction;
  defaults: CompactionDefaults;
  /** Whether the trigger and summary settings decide compaction in this chat, and why not. */
  applies: boolean;
  whyNotApplicable: NotApplicableReason | null;
  /** Null while the read has no model to give figures for. */
  effective: CompactionEffective | null;
  idle: IdleInfo;
};
