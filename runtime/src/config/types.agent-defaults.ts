import type { ChannelId } from "../channels/plugins/types.js";
import type {
  CompactionIdleSetting,
  CompactionSummarySetting,
  CompactionTriggerSetting,
} from "./compaction-settings.js";
import type { TurnLimitMode } from "./turn-limit-mode.js";
import type { AgentModelConfig, AgentSandboxConfig } from "./types.agents-shared.js";
import type {
  BlockStreamingChunkConfig,
  BlockStreamingCoalesceConfig,
  HumanDelayConfig,
  TypingMode,
} from "./types.base.js";

export type AgentModelEntryConfig = {
  alias?: string;
  /** Provider-specific API parameters (e.g., GLM-4.7 thinking mode). */
  params?: Record<string, unknown>;
  /** Enable streaming for this model (default: true, false for Ollama to avoid SDK issue #1205). */
  streaming?: boolean;
};

export type AgentModelListConfig = {
  primary?: string;
  fallbacks?: string[];
};

export type CliBackendConfig = {
  /** CLI command to execute (absolute path or on PATH). */
  command: string;
  /** Base args applied to every invocation. */
  args?: string[];
  /** Output parsing mode (default: json). */
  output?: "json" | "text" | "jsonl";
  /** Output parsing mode when resuming a CLI session. */
  resumeOutput?: "json" | "text" | "jsonl";
  /** Prompt input mode (default: arg). */
  input?: "arg" | "stdin";
  /** Max prompt length for arg mode (if exceeded, stdin is used). */
  maxPromptArgChars?: number;
  /** Extra env vars injected for this CLI. */
  env?: Record<string, string>;
  /** Env vars to remove before launching this CLI. */
  clearEnv?: string[];
  /** Flag used to pass model id (e.g. --model). */
  modelArg?: string;
  /** Model aliases mapping (config model id → CLI model id). */
  modelAliases?: Record<string, string>;
  /** Flag used to pass session id (e.g. --session-id). */
  sessionArg?: string;
  /** Extra args used when resuming a session (use {sessionId} placeholder). */
  sessionArgs?: string[];
  /** Alternate args to use when resuming a session (use {sessionId} placeholder). */
  resumeArgs?: string[];
  /** When to pass session ids. */
  sessionMode?: "always" | "existing" | "none";
  /** JSON fields to read session id from (in order). */
  sessionIdFields?: string[];
  /** Flag used to pass system prompt. */
  systemPromptArg?: string;
  /** System prompt behavior (append vs replace). */
  systemPromptMode?: "append" | "replace";
  /** When to send system prompt. */
  systemPromptWhen?: "first" | "always" | "never";
  /** Flag used to pass image paths. */
  imageArg?: string;
  /** How to pass multiple images. */
  imageMode?: "repeat" | "list";
  /** Serialize runs for this CLI. */
  serialize?: boolean;
  /** Runtime reliability tuning for this backend's process lifecycle. */
  reliability?: {
    /** No-output watchdog tuning (fresh vs resumed runs). */
    watchdog?: {
      /** Fresh/new sessions (non-resume). */
      fresh?: {
        /** Fixed watchdog timeout in ms (overrides ratio when set). */
        noOutputTimeoutMs?: number;
        /** Fraction of overall timeout used when fixed timeout is not set. */
        noOutputTimeoutRatio?: number;
        /** Lower bound for computed watchdog timeout. */
        minMs?: number;
        /** Upper bound for computed watchdog timeout. */
        maxMs?: number;
      };
      /** Resume sessions. */
      resume?: {
        /** Fixed watchdog timeout in ms (overrides ratio when set). */
        noOutputTimeoutMs?: number;
        /** Fraction of overall timeout used when fixed timeout is not set. */
        noOutputTimeoutRatio?: number;
        /** Lower bound for computed watchdog timeout. */
        minMs?: number;
        /** Upper bound for computed watchdog timeout. */
        maxMs?: number;
      };
    };
  };
};

/** `agents.defaults.modelPicks`: one chain entry per need the catalogue ranks. */
export type AgentModelPicksConfig = {
  /** Very quick with OK quality. */
  fast?: string;
  /** About as low as cost goes while still doing text work and categorisation. */
  cheap?: string;
};

/** The installation's voice models: for each purpose, a model id per voice provider. */
export type VoiceModelsConfig = {
  /** Spoken replies: live calls and audio_say's default route. */
  speech?: Record<string, string>;
  /** audio_say's expressive route. */
  narration?: Record<string, string>;
  /** Live-call transcription: a model that streams. */
  realtimeTranscription?: Record<string, string>;
  /** The speech-to-speech model a Fast voice call runs on. */
  realtimeVoice?: Record<string, string>;
};

export type AgentDefaultsConfig = {
  /** Primary model and fallbacks (provider/model). Accepts string or {primary,fallbacks}. */
  model?: AgentModelConfig;
  /** Optional image-capable model and fallbacks (provider/model). Accepts string or {primary,fallbacks}. */
  imageModel?: AgentModelConfig;
  /** Optional image-generation model and fallbacks (provider/model). Accepts string or {primary,fallbacks}. */
  imageGenerationModel?: AgentModelConfig;
  /**
   * The installation's voice models, per purpose and voice provider
   * (`{ [provider]: model id }`). An agent's own voice setting wins; with none,
   * these; with none, the model catalogue's default for the provider.
   */
  voiceModels?: VoiceModelsConfig;
  /**
   * The installation's call mode for an agent with none of its own (voice routing plan, section 02): `chained`
   * (listening, thinking and speaking apart, the default) or `realtime` (one speech-to-speech model, the Realtime list's
   * first that can serve). An agent's own `callMode` wins.
   */
  callMode?: "chained" | "realtime";
  /**
   * How long a caller may pause before a call takes their words as finished (voice/turn-end.ts): `short`, `normal`
   * (the default, also when unset) or `long`. Chat settings > Voice > All agents sets it.
   */
  callTurnPause?: "short" | "normal" | "long";
  /**
   * The operator's own model for a need a background job asks for, instead of
   * the catalogue's pick (agents/model-picks.ts). Each is one chain entry,
   * `provider/model` with an optional thinking level in brackets. Unset, the
   * catalogue picks from the connected providers.
   */
  modelPicks?: AgentModelPicksConfig;
  /** Maximum PDF file size in megabytes (default: 10). */
  pdfMaxBytesMb?: number;
  /** Maximum number of PDF pages to process (default: 20). */
  pdfMaxPages?: number;
  /** Model catalog with optional aliases (full provider/model keys). */
  models?: Record<string, AgentModelEntryConfig>;
  /** Agent working directory (preferred). Used as the default cwd for agent runs. */
  workspace?: string;
  /** Optional repository root for system prompt runtime line (overrides auto-detect). */
  repoRoot?: string;
  /** Skip bootstrap (BOOTSTRAP.md creation, etc.) for pre-configured deployments. */
  skipBootstrap?: boolean;
  /** Max chars for injected bootstrap files before truncation (default: 25000). */
  bootstrapMaxChars?: number;
  /** Max total chars across all injected bootstrap files (default: 150000). */
  bootstrapTotalMaxChars?: number;
  /**
   * Agent-visible bootstrap truncation warning mode:
   * - off: do not inject warning text
   * - once: inject once per unique truncation signature (default)
   * - always: inject on every run with truncation
   */
  bootstrapPromptTruncationWarning?: "off" | "once" | "always";
  /** Optional IANA timezone for the user (used in system prompt; defaults to host timezone). */
  userTimezone?: string;
  /** Time format in system prompt: auto (OS preference), 12-hour, or 24-hour. */
  timeFormat?: "auto" | "12" | "24";
  /**
   * Envelope timestamp timezone: "utc" pins UTC; any other value, or none, prints
   * the operator's zone (their contact card) for their own agents and UTC for the
   * rest, never the host's (`auto-reply/envelope.ts`).
   */
  envelopeTimezone?: string;
  /**
   * Include absolute timestamps in message envelopes ("on" | "off", default: "on").
   */
  envelopeTimestamp?: "on" | "off";
  /**
   * Include elapsed time in message envelopes ("on" | "off", default: "on").
   */
  envelopeElapsed?: "on" | "off";
  /** Optional context window cap (used for runtime estimates + status %). */
  contextTokens?: number;
  /** Optional CLI backends for text-only fallback (claude-cli, etc.). */
  cliBackends?: Record<string, CliBackendConfig>;
  /** Compaction tuning and legacy memory-reminder compatibility. */
  compaction?: AgentCompactionConfig;
  /** Embedded Pi runner hardening and compatibility controls. */
  embeddedPi?: {
    /**
     * How embedded Pi should trust workspace-local `.pi/config/settings.json`.
     * - sanitize (default): apply project settings except shellPath/shellCommandPrefix
     * - ignore: ignore project settings entirely
     * - trusted: trust project settings as-is
     */
    projectSettingsPolicy?: "trusted" | "sanitize" | "ignore";
  };
  /** Default thinking level when no /think directive is present. */
  thinkingDefault?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive";
  /** Default verbose level when no /verbose directive is present. */
  verboseDefault?: "off" | "on" | "full";
  /** Default elevated level when no /elevated directive is present. */
  elevatedDefault?: "off" | "on" | "ask" | "full";
  /** Default block streaming level when no override is present. */
  blockStreamingDefault?: "off" | "on";
  /**
   * Block streaming boundary:
   * - "text_end": end of each assistant text content block (before tool calls)
   * - "message_end": end of the whole assistant message (may include tool blocks)
   */
  blockStreamingBreak?: "text_end" | "message_end";
  /** Soft block chunking for streamed replies (min/max chars, prefer paragraph/newline). */
  blockStreamingChunk?: BlockStreamingChunkConfig;
  /**
   * Block reply coalescing (merge streamed chunks before send).
   * idleMs: wait time before flushing when idle.
   */
  blockStreamingCoalesce?: BlockStreamingCoalesceConfig;
  /** Human-like delay between block replies. */
  humanDelay?: HumanDelayConfig;
  timeoutSeconds?: number;
  /** Max inbound media size in MB for agent-visible attachments (text note or future image attach). */
  mediaMaxMb?: number;
  /**
   * Max image side length (pixels) when sanitizing base64 image payloads in transcripts/tool results.
   * Default: 1200.
   */
  imageMaxDimensionPx?: number;
  typingIntervalSeconds?: number;
  /** Typing indicator start mode (never|instant|thinking|message). */
  typingMode?: TypingMode;
  /** Periodic background sentry runs. */
  sentry?: {
    /** Sentry interval (duration string, default unit: minutes; default: 30m). */
    every?: string;
    /** Optional active-hours window (local time); sentrys run only inside this window. */
    activeHours?: {
      /** Start time (24h, HH:MM). Inclusive. */
      start?: string;
      /** End time (24h, HH:MM). Exclusive. Use "24:00" for end-of-day. */
      end?: string;
      /** Timezone for the window ("user", "local", or IANA TZ id). Default: "user". */
      timezone?: string;
    };
    /** Sentry model override (provider/model). */
    model?: string;
    /** Session key for sentry runs ("main" or explicit session key). */
    session?: string;
    /** Delivery target ("last", "none", or a channel id). */
    target?: "last" | "none" | ChannelId;
    /** Direct/DM delivery policy. Default: "allow". */
    directPolicy?: "allow" | "block";
    /** Optional delivery override (E.164 for WhatsApp, chat id for Telegram). Supports :topic:NNN suffix for Telegram topics. */
    to?: string;
    /** Optional account id for multi-account channels. */
    accountId?: string;
    /** Override the sentry prompt body (default: "Read SENTRY.md if it exists (workspace context). Follow it strictly. Do not infer or repeat old tasks from prior chats. If nothing needs attention, reply SENTRY_OK."). */
    prompt?: string;
    /** Max chars allowed after SENTRY_OK before delivery (default: 30). */
    ackMaxChars?: number;
    /** Suppress tool error warning payloads during sentry runs. */
    suppressToolErrorWarnings?: boolean;
    /**
     * If true, run sentry turns with lightweight bootstrap context.
     * Lightweight mode keeps only SENTRY.md from workspace bootstrap files.
     */
    lightContext?: boolean;
    /**
     * If true, run sentry turns in an isolated session with no prior
     * conversation history. The sentry only sees its bootstrap context
     * (SENTRY.md when lightContext is also enabled). Dramatically reduces
     * per-sentry token cost by avoiding the full session transcript.
     */
    isolatedSession?: boolean;
    /**
     * When enabled, deliver the model's reasoning payload for sentry runs (when available)
     * as a separate message prefixed with `Reasoning:` (same as `/reasoning on`).
     *
     * Default: false (only the final sentry payload is delivered).
     */
    includeReasoning?: boolean;
  };
  /**
   * Width of the `main` lane. Binds only when `turnLimitMode` is "lanes";
   * under the one turn limit (the default) the lane is opened up and
   * `maxConcurrentTurns` is the limit. Default: 6.
   */
  maxConcurrent?: number;
  /**
   * The one limit on turns running at once, of every kind (chat, manager,
   * worker, cron, engram, a visitor's). Written once at first start from the
   * machine's memory and cores (config/turn-limit-table.ts) and kept as set
   * after: a restart never recomputes it. Hot-reloads. Under `turnLimitMode`
   * "lanes" it is the older optional budget: unset, it is derived from the
   * CPU limit (8 per core, floor 4), or none.
   */
  maxConcurrentTurns?: number;
  /**
   * "global" (default): `maxConcurrentTurns` is the one limit, the `main` and
   * `subagent` lane widths no longer bind, and every turn waits in the one
   * limit's queue, chat ahead of background work. "lanes": the older behaviour, the
   * lane widths bind and turns queue first in, first out. The off switch for
   * the one limit, by config alone; hot-reloads.
   */
  turnLimitMode?: TurnLimitMode;
  /** Sub-agent defaults (spawned via sessions_spawn). */
  subagents?: {
    /** Max concurrent sub-agent runs (global lane: "subagent"). Default: 15. */
    maxConcurrent?: number;
    /** Maximum depth allowed for sessions_spawn chains. Default: 8. */
    maxSpawnDepth?: number;
    /** Maximum active children a single requester session may spawn. Default: 12. */
    maxChildrenPerAgent?: number;
    /** Auto-archive sub-agent sessions after N minutes (default: 60, set 0 to disable). */
    archiveAfterMinutes?: number;
    /** Default model selection for spawned sub-agents (string or {primary,fallbacks}). */
    model?: AgentModelConfig;
    /** Default thinking level for spawned sub-agents (e.g. "off", "low", "medium", "high"). */
    thinking?: string;
    /** Default run timeout in seconds for spawned sub-agents (0 = no timeout). */
    runTimeoutSeconds?: number;
    /** Gateway timeout in ms for sub-agent announce delivery calls (default: 90000). */
    announceTimeoutMs?: number;
    /** Default allowlist of agent IDs that may be spawned. `["*"]` allows all. Per-agent override wins. */
    allowAgents?: string[];
  };
  /**
   * Default canonical `:subagent:` session keys that outside turns may relay to via team chat.
   * Per-agent `outsideRelayTargets` wins when set; non-subagent entries are ignored.
   */
  outsideRelayTargets?: string[];
  /** Optional sandbox settings for non-main sessions. */
  sandbox?: AgentSandboxConfig;
};

export type AgentCompactionMode = "default" | "safeguard";
export type AgentCompactionIdentifierPolicy = "strict" | "off" | "custom";
export type AgentCompactionQualityGuardConfig = {
  /** Enable compaction summary quality audits and regeneration retries. Default: false. */
  enabled?: boolean;
  /** Maximum regeneration retries after a failed quality audit. Default: 1 when enabled. */
  maxRetries?: number;
};

export type AgentCompactionConfig = {
  /** Compaction summarization mode. */
  mode?: AgentCompactionMode;
  /** Pi reserve tokens target before floor enforcement. */
  reserveTokens?: number;
  /** Pi keepRecentTokens budget used for cut-point selection. */
  keepRecentTokens?: number;
  /** When a session compacts, unless its own settings say otherwise (compaction-settings.ts). Default: 95%, or 65% for an arc's operator chat. */
  trigger?: CompactionTriggerSetting;
  /** The size the summary is asked to be, unless a session's own settings say otherwise. Default: 10,000 tokens. */
  summary?: CompactionSummarySetting;
  /** Whether a session compacts while idle, unless its own settings say otherwise. Default: on at 30% for a chat the operator uses directly. */
  idle?: CompactionIdleSetting;
  /** Soft output token target for the searchable compaction history artifact. */
  reportOutputAllowanceTokens?: number;
  /** Operator-owned content template for compaction history. Platform framing and citations remain fixed. */
  reportInstructions?: string;
  /** Explicitly opt in to OpenAI Responses server-side compaction. Default: false. */
  openaiServerCompaction?: boolean;
  /** Minimum reserve tokens enforced for Pi compaction (0 disables the floor). */
  reserveTokensFloor?: number;
  /** Max share of context window for history during safeguard pruning (0.1–0.9, default 0.5). */
  maxHistoryShare?: number;
  /** Additional compaction-summary instructions that can preserve language or persona continuity. */
  customInstructions?: string;
  /** Preserve bounded excerpts from this many most-recent user/assistant turns. */
  recentTurnsPreserve?: number;
  /** Identifier-preservation instruction policy for compaction summaries. */
  identifierPolicy?: AgentCompactionIdentifierPolicy;
  /** Custom identifier-preservation instructions used when identifierPolicy is "custom". */
  identifierInstructions?: string;
  /** Optional quality-audit retries for safeguard compaction summaries. */
  qualityGuard?: AgentCompactionQualityGuardConfig;
  /**
   * H2/H3 section names from AGENTS.md to inject after compaction.
   * Defaults to ["Session Startup", "Red Lines"] when unset.
   * Set to [] to disable post-compaction context injection entirely.
   */
  postCompactionSections?: string[];
  /**
   * @deprecated Retained for configuration compatibility and ignored.
   * Compaction uses the active candidate's provider, model, and context window.
   */
  model?: string;
  /** Maximum time in seconds for a single compaction operation (default: 900). */
  timeoutSeconds?: number;
  /**
   * @deprecated Retained for configuration compatibility and ignored.
   * Compaction always retains the full transcript.
   */
  truncateAfterCompaction?: boolean;
};
