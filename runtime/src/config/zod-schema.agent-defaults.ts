import { z } from "zod";
import { SentrySchema, AgentSandboxSchema, AgentModelSchema, MemorySearchSchema } from "./zod-schema.agent-runtime.js";
import {
  BlockStreamingChunkSchema,
  BlockStreamingCoalesceSchema,
  CliBackendSchema,
  HumanDelaySchema,
  TypingModeSchema,
} from "./zod-schema.core.js";
import { ChainEntrySchema } from "./zod-schema.model-routing.js";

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
    // The installation's judgement model, `provider/model`: the judge's choice when a
    // call pins none and that provider is usable. No catalogue check, as above.
    judgementModel: z
      .string()
      .trim()
      .regex(/^[^/\s]+\/\S+$/, "judgementModel must be provider/model")
      .optional(),
    pdfModel: AgentModelSchema.optional(),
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
    memorySearch: MemorySearchSchema,
    contextPruning: z
      .object({
        mode: z.union([z.literal("off"), z.literal("cache-ttl")]).optional(),
        ttl: z.string().optional(),
        keepLastAssistants: z.number().int().nonnegative().optional(),
        softTrimRatio: z.number().min(0).max(1).optional(),
        hardClearRatio: z.number().min(0).max(1).optional(),
        minPrunableToolChars: z.number().int().nonnegative().optional(),
        tools: z
          .object({
            allow: z.array(z.string()).optional(),
            deny: z.array(z.string()).optional(),
          })
          .strict()
          .optional(),
        softTrim: z
          .object({
            maxChars: z.number().int().nonnegative().optional(),
            headChars: z.number().int().nonnegative().optional(),
            tailChars: z.number().int().nonnegative().optional(),
          })
          .strict()
          .optional(),
        hardClear: z
          .object({
            enabled: z.boolean().optional(),
            placeholder: z.string().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    compaction: z
      .object({
        mode: z.union([z.literal("default"), z.literal("safeguard")]).optional(),
        reserveTokens: z.number().int().nonnegative().optional(),
        keepRecentTokens: z.number().int().positive().optional(),
        triggerTokens: z.number().int().nonnegative().optional(),
        checkpointOutputAllowanceTokens: z.number().int().positive().optional(),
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
        postIndexSync: z.enum(["off", "async", "await"]).optional(),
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
        "Global cap on concurrently-executing turn loops of every kind (chat, subagent, worker, cron, engram). Unset: derived from the CPU limit (8 per core, floor 4).",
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
    sandbox: AgentSandboxSchema,
  })
  .strict()
  .optional();
