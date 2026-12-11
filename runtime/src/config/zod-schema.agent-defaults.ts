import { z } from "zod";
import {
  COMPACTION_IDLE_PERCENT_RANGE,
  COMPACTION_SUMMARY_PERCENT_RANGE,
  COMPACTION_SUMMARY_TOKENS_RANGE,
  COMPACTION_TRIGGER_PERCENT_RANGE,
} from "./compaction-settings.js";
import { TURN_LIMIT_MODES } from "./turn-limit-mode.js";
import { SentrySchema, AgentSandboxSchema, AgentModelSchema } from "./zod-schema.agent-runtime.js";
import {
  BlockStreamingChunkSchema,
  BlockStreamingCoalesceSchema,
  CliBackendSchema,
  HumanDelaySchema,
  TypingModeSchema,
} from "./zod-schema.core.js";
import { ChainEntrySchema } from "./zod-schema.model-routing.js";

const integerIn = (range: { min: number; max: number }) => z.number().int().min(range.min).max(range.max);

// The one shape of a session's compaction settings (compaction-settings.ts):
// the ranges are its own, so this file, the session's record and sessions.patch
// check the same values.
const CompactionTriggerSchema = z.union([
  z.literal("full"),
  z.object({ percent: integerIn(COMPACTION_TRIGGER_PERCENT_RANGE) }).strict(),
]);
const CompactionSummarySchema = z.union([
  z.object({ tokens: integerIn(COMPACTION_SUMMARY_TOKENS_RANGE) }).strict(), // secret-scan-ok -- token count
  z.object({ percent: integerIn(COMPACTION_SUMMARY_PERCENT_RANGE) }).strict(),
]);
const CompactionIdleSchema = z
  .object({
    enabled: z.boolean().optional(),
    percent: integerIn(COMPACTION_IDLE_PERCENT_RANGE).optional(),
  })
  .strict();

export const AgentDefaultsSchema = z
  .object({
    // DEPRECATED, unread: superseded by `models.routing` (the Model Router).
    // Kept parseable so a failed routing migration can never crash-loop boot;
    // the boot migration removes it on success. Do not add new readers.
    model: AgentModelSchema.optional(),
    imageModel: AgentModelSchema.optional(),
    imageGenerationModel: AgentModelSchema.optional(),
    // The installation's voice models per purpose, each { [voice provider]: model id }:
    // read between an agent's own voice setting and the model catalogue's default.
    // No catalogue check here, so a catalogue change can never fail a config load;
    // config writes refuse a live transcription model that does not stream.
    voiceModels: z
      .object({
        speech: z.record(z.string(), z.string()).optional(),
        narration: z.record(z.string(), z.string()).optional(),
        realtimeTranscription: z.record(z.string(), z.string()).optional(),
        realtimeVoice: z.record(z.string(), z.string()).optional(),
      })
      .strict()
      .optional(),
    // The installation's call mode, for an agent with none of its own (voice routing plan, section 02): chained
    // (listening, thinking and speaking apart) unless set to realtime (one speech-to-speech model).
    callMode: z.enum(["chained", "realtime"]).optional(),
    // How long a caller may pause before a call takes their words as finished (voice/turn-end.ts); normal unless set.
    callTurnPause: z.enum(["short", "normal", "long"]).optional(),
    modelPicks: z
      .object({
        fast: ChainEntrySchema.optional(),
        cheap: ChainEntrySchema.optional(),
      })
      .strict()
      .optional(),
    pdfMaxBytesMb: z.number().positive().optional(),
    pdfMaxPages: z.number().int().positive().optional(),
    models: z
      .record(
        z.string(),
        z
          .object({
            alias: z.string().optional(),
            /** Provider-specific API parameters (e.g., GLM-4.7 thinking mode). */
            params: z.record(z.string(), z.unknown()).optional(),
            /** Enable streaming for this model (default: true, false for Ollama to avoid SDK issue #1205). */
            streaming: z.boolean().optional(),
          })
          .strict(),
      )
      .optional(),
    workspace: z.string().optional(),
    repoRoot: z.string().optional(),
    skipBootstrap: z.boolean().optional(),
    bootstrapMaxChars: z.number().int().positive().optional(),
    bootstrapTotalMaxChars: z.number().int().positive().optional(),
    bootstrapPromptTruncationWarning: z.union([z.literal("off"), z.literal("once"), z.literal("always")]).optional(),
    userTimezone: z.string().optional(),
    timeFormat: z.union([z.literal("auto"), z.literal("12"), z.literal("24")]).optional(),
    envelopeTimezone: z.string().optional(),
    envelopeTimestamp: z.union([z.literal("on"), z.literal("off")]).optional(),
    envelopeElapsed: z.union([z.literal("on"), z.literal("off")]).optional(),
    contextTokens: z.number().int().positive().optional(),
    cliBackends: z.record(z.string(), CliBackendSchema).optional(),
    compaction: z
      .object({
        mode: z.union([z.literal("default"), z.literal("safeguard")]).optional(),
        reserveTokens: z.number().int().nonnegative().optional(),
        keepRecentTokens: z.number().int().positive().optional(),
        trigger: CompactionTriggerSchema.optional(),
        summary: CompactionSummarySchema.optional(),
        idle: CompactionIdleSchema.optional(),
        reportOutputAllowanceTokens: z.number().int().positive().optional(),
        reportInstructions: z.string().max(4000).optional(),
        openaiServerCompaction: z.boolean().optional(),
        reserveTokensFloor: z.number().int().nonnegative().optional(),
        maxHistoryShare: z.number().min(0.1).max(0.9).optional(),
        customInstructions: z.string().optional(),
        identifierPolicy: z.union([z.literal("strict"), z.literal("off"), z.literal("custom")]).optional(),
        identifierInstructions: z.string().optional(),
        recentTurnsPreserve: z.number().int().min(0).max(12).optional(),
        qualityGuard: z
          .object({
            enabled: z.boolean().optional(),
            maxRetries: z.number().int().nonnegative().optional(),
          })
          .strict()
          .optional(),
        postCompactionSections: z.array(z.string()).optional(),
        /** @deprecated Retained for configuration compatibility and ignored. */
        model: z.string().optional().meta({ deprecated: true }),
        timeoutSeconds: z.number().int().positive().optional(),
        /** @deprecated Retained for configuration compatibility and ignored. */
        truncateAfterCompaction: z.boolean().optional().meta({ deprecated: true }),
      })
      .strict()
      .optional(),
    embeddedPi: z
      .object({
        projectSettingsPolicy: z.union([z.literal("trusted"), z.literal("sanitize"), z.literal("ignore")]).optional(),
      })
      .strict()
      .optional(),
    thinkingDefault: z
      .union([
        z.literal("off"),
        z.literal("minimal"),
        z.literal("low"),
        z.literal("medium"),
        z.literal("high"),
        z.literal("xhigh"),
        z.literal("max"),
        z.literal("adaptive"),
      ])
      .optional(),
    verboseDefault: z.union([z.literal("off"), z.literal("on"), z.literal("full")]).optional(),
    elevatedDefault: z.union([z.literal("off"), z.literal("on"), z.literal("ask"), z.literal("full")]).optional(),
    blockStreamingDefault: z.union([z.literal("off"), z.literal("on")]).optional(),
    blockStreamingBreak: z.union([z.literal("text_end"), z.literal("message_end")]).optional(),
    blockStreamingChunk: BlockStreamingChunkSchema.optional(),
    blockStreamingCoalesce: BlockStreamingCoalesceSchema.optional(),
    humanDelay: HumanDelaySchema.optional(),
    timeoutSeconds: z.number().int().positive().optional(),
    mediaMaxMb: z.number().positive().optional(),
    imageMaxDimensionPx: z.number().int().positive().optional(),
    typingIntervalSeconds: z.number().int().positive().optional(),
    typingMode: TypingModeSchema.optional(),
    sentry: SentrySchema,
    // Legacy alias: accept old "heartbeat" key so pre-rename configs still load.
    heartbeat: SentrySchema,
    maxConcurrent: z.number().int().positive().optional(),
    maxConcurrentTurns: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'The one limit on turns running at once, of every kind (chat, manager, worker, cron, engram). Written once at first start from the machine\'s memory and cores, then kept as set. Under turnLimitMode "lanes", unset means derived from the CPU limit (8 per core, floor 4).',
      ),
    turnLimitMode: z
      .enum(TURN_LIMIT_MODES)
      .optional()
      .describe(
        '"global" (default): maxConcurrentTurns is the one limit, the main and subagent lane widths no longer bind, and every turn waits in one queue. "lanes": the older per-lane widths bind, first in, first out.',
      ),
    subagents: z
      .object({
        maxConcurrent: z.number().int().positive().optional(),
        maxSpawnDepth: z
          .number()
          .int()
          .min(1)
          .max(16)
          .optional()
          .describe(
            "Maximum nesting depth for sub-agent spawning (default: 8). 1 = no nesting, 2 = sub-agents can spawn sub-sub-agents.",
          ),
        maxChildrenPerAgent: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe("Maximum number of active children a single agent session can spawn (default: 12)."),
        archiveAfterMinutes: z.number().int().min(0).optional(),
        model: AgentModelSchema.optional(),
        thinking: z.string().optional(),
        runTimeoutSeconds: z.number().int().min(0).optional(),
        announceTimeoutMs: z.number().int().positive().optional(),
        allowAgents: z
          .array(z.string())
          .optional()
          .describe('Allowlist of agent IDs that may be spawned as subagents. `["*"]` allows all.'),
      })
      .strict()
      .optional(),
    outsideRelayTargets: z
      .array(z.string())
      .optional()
      .describe(
        "Default canonical `:subagent:` session keys outside turns may relay to via team chat. Per-agent `outsideRelayTargets` overrides when set; non-subagent entries are ignored.",
      ),
    sandbox: AgentSandboxSchema,
  })
  .strict()
  .optional();
