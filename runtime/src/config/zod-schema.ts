import { z } from "zod";
import { MAX_PLACEMENT_STOP_PERCENT_LEFT } from "../canon/placement-stop.js";
import { parseByteSize } from "../cli/parse-bytes.js";
import { parseDurationMs } from "../cli/parse-duration.js";
import { parseSystemdAbsoluteMemoryBytes, SYSTEMD_ABSOLUTE_MEMORY_SIZE_RE } from "../infra/exec-systemd-scope.js";
import { INSTANCE_SIGNATURE_MCP_AUTH } from "../signed-requests/mcp-auth.js";
import { RETIRED_SPEECH_KEYS, RETIRED_VOICE_KEYS_NOTE } from "./retired-voice-keys.js";
import { ToolsSchema } from "./zod-schema.agent-runtime.js";
import { AgentsSchema, AudioSchema, BindingsSchema, BroadcastSchema } from "./zod-schema.agents.js";
import { ApprovalsSchema } from "./zod-schema.approvals.js";
import { ArcSchema } from "./zod-schema.arc.js";
import { HexColorSchema, ModelsConfigSchema, SecretInputSchema, SecretsConfigSchema } from "./zod-schema.core.js";
import { HookMappingSchema, HooksGmailSchema, InternalHooksSchema } from "./zod-schema.hooks.js";
import { PluginInstallRecordShape } from "./zod-schema.installs.js";
import { ChannelsSchema } from "./zod-schema.providers.js";
import { sensitive } from "./zod-schema.sensitive.js";
import { CommandsSchema, MessagesSchema, SessionSchema } from "./zod-schema.session.js";
import { SignedRequestsSchema } from "./zod-schema.signed-requests.js";

const BrowserSnapshotDefaultsSchema = z
  .object({
    mode: z.literal("efficient").optional(),
  })
  .strict()
  .optional();

const BROWSER_SCOPE_MEMORY_SIZE_RE = /^[1-9]\d*[KMGT]$/;
const DEFAULT_BROWSER_SCOPE_MEMORY_MAX_BYTES = 4 * 1024 ** 3;
const BROWSER_SCOPE_UNIT_BYTES: Record<string, number> = {
  K: 1024,
  M: 1024 ** 2,
  G: 1024 ** 3,
  T: 1024 ** 4,
};

function parseBrowserScopeMemoryBytes(raw: string): number {
  const unit = raw.slice(-1);
  return Number.parseInt(raw.slice(0, -1), 10) * (BROWSER_SCOPE_UNIT_BYTES[unit] ?? 0);
}

const BrowserScopeMemorySizeSchema = z
  .string()
  .regex(
    BROWSER_SCOPE_MEMORY_SIZE_RE,
    'Must be an absolute systemd memory size with a K, M, G, or T suffix (for example "3G" or "4096M"); percentages are not supported.',
  );

const BrowserScopeSchema = z
  .object({
    enabled: z.boolean().optional(),
    memoryHigh: BrowserScopeMemorySizeSchema.optional(),
    memoryMax: BrowserScopeMemorySizeSchema.optional(),
  })
  .strict()
  .refine(
    (value) => {
      if (!value.memoryHigh) {
        return true;
      }
      const highBytes = parseBrowserScopeMemoryBytes(value.memoryHigh);
      const maxBytes = value.memoryMax
        ? parseBrowserScopeMemoryBytes(value.memoryMax)
        : DEFAULT_BROWSER_SCOPE_MEMORY_MAX_BYTES;
      return highBytes <= maxBytes;
    },
    {
      message: "browser.scope.memoryHigh must not exceed browser.scope.memoryMax (default 4G)",
      path: ["memoryHigh"],
    },
  )
  .optional();

const NodeHostSchema = z
  .object({
    browserProxy: z
      .object({
        enabled: z.boolean().optional(),
        allowProfiles: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .optional();

const LoggingLevelSchema = z.union([
  z.literal("silent"),
  z.literal("fatal"),
  z.literal("error"),
  z.literal("warn"),
  z.literal("info"),
  z.literal("debug"),
  z.literal("trace"),
]);

const MemorySchema = z
  .object({
    citations: z.union([z.literal("auto"), z.literal("on"), z.literal("off")]).optional(),
  })
  .strict()
  .optional();

const HttpUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  }, "Expected http:// or https:// URL");

const ResponsesEndpointUrlFetchShape = {
  allowUrl: z.boolean().optional(),
  urlAllowlist: z.array(z.string()).optional(),
  allowedMimes: z.array(z.string()).optional(),
  maxBytes: z.number().int().positive().optional(),
  maxRedirects: z.number().int().nonnegative().optional(),
  timeoutMs: z.number().int().positive().optional(),
};

const SkillEntrySchema = z
  .object({
    enabled: z.boolean().optional(),
    apiKey: SecretInputSchema.optional().register(sensitive),
    env: z.record(z.string(), SecretInputSchema).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const PluginEntrySchema = z
  .object({
    enabled: z.boolean().optional(),
    hooks: z
      .object({
        allowPromptInjection: z.boolean().optional(),
      })
      .strict()
      .optional(),
    subagent: z
      .object({
        allowModelOverride: z.boolean().optional(),
        allowedModels: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

// Talk speaks on the provider's connection: a provider entry's apiKey and
// baseUrl are retired and removed on load (retired-voice-keys.ts). The entry
// takes other keys of a provider's own, so the two are refused by name, at
// their own path: a boot that must drop one drops that key, never the entry.
const TalkProviderEntrySchema = z
  .object({
    voiceId: z.string().optional(),
    voiceAliases: z.record(z.string(), z.string()).optional(),
    modelId: z.string().optional(),
    outputFormat: z.string().optional(),
  })
  .catchall(z.unknown())
  .superRefine((entry, ctx) => {
    for (const key of RETIRED_SPEECH_KEYS) {
      if (Object.hasOwn(entry, key)) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `talk.providers.*.${key} was retired (${RETIRED_VOICE_KEYS_NOTE}).`,
        });
      }
    }
  });

const TalkSchema = z
  .object({
    provider: z.string().optional(),
    providers: z.record(z.string(), TalkProviderEntrySchema).optional(),
    voiceId: z.string().optional(),
    voiceAliases: z.record(z.string(), z.string()).optional(),
    modelId: z.string().optional(),
    outputFormat: z.string().optional(),
    interruptOnSpeech: z.boolean().optional(),
    silenceTimeoutMs: z.number().int().positive().optional(),
  })
  .strict()
  .superRefine((talk, ctx) => {
    const provider = talk.provider?.trim().toLowerCase();
    const providers = talk.providers ? Object.keys(talk.providers) : [];

    if (provider && providers.length > 0 && !(provider in talk.providers!)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["provider"],
        message: `talk.provider must match a key in talk.providers (missing "${provider}")`,
      });
    }

    if (!provider && providers.length > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["provider"],
        message: "talk.provider is required when talk.providers defines multiple providers",
      });
    }
  });

const McpServerSchema = z
  .object({
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    cwd: z.string().optional(),
    workingDirectory: z.string().optional(),
    url: HttpUrlSchema.optional(),
    /** Sign every request with this instance's identity, for `destination` (agents/mcp-remote.ts). */
    auth: z.literal(INSTANCE_SIGNATURE_MCP_AUTH).optional(),
    destination: z.string().optional(),
    /** Attach this server's tools every turn instead of on load (agents/embedded-pi-mcp.ts). */
    resident: z.boolean().optional(),
  })
  .catchall(z.unknown());

const McpConfigSchema = z
  .object({
    servers: z.record(z.string(), McpServerSchema).optional(),
  })
  .strict()
  .optional();

export const PlayerOneSchema = z
  .object({
    $schema: z.string().optional(),
    meta: z
      .object({
        lastTouchedVersion: z.string().optional(),
        // Accept any string unchanged (backwards-compatible) and coerce numeric Unix
        // timestamps to ISO strings (agent file edits may write Date.now()).
        lastTouchedAt: z
          .union([
            z.string(),
            z.number().transform((n, ctx) => {
              const d = new Date(n);
              if (Number.isNaN(d.getTime())) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid timestamp" });
                return z.NEVER;
              }
              return d.toISOString();
            }),
          ])
          .optional(),
      })
      .strict()
      .optional(),
    env: z
      .object({
        shellEnv: z
          .object({
            enabled: z.boolean().optional(),
            timeoutMs: z.number().int().nonnegative().optional(),
          })
          .strict()
          .optional(),
        vars: z.record(z.string(), z.string()).optional(),
      })
      .catchall(z.string())
      .optional(),
    wizard: z
      .object({
        lastRunAt: z.string().optional(),
        lastRunVersion: z.string().optional(),
        lastRunCommit: z.string().optional(),
        lastRunCommand: z.string().optional(),
        lastRunMode: z.union([z.literal("local"), z.literal("remote")]).optional(),
      })
      .strict()
      .optional(),
    diagnostics: z
      .object({
        enabled: z.boolean().optional(),
        flags: z.array(z.string()).optional(),
        stuckSessionWarnMs: z.number().int().positive().optional(),
        otel: z
          .object({
            enabled: z.boolean().optional(),
            endpoint: z.string().optional(),
            protocol: z.union([z.literal("http/protobuf"), z.literal("grpc")]).optional(),
            headers: z.record(z.string(), z.string()).optional(),
            serviceName: z.string().optional(),
            traces: z.boolean().optional(),
            metrics: z.boolean().optional(),
            logs: z.boolean().optional(),
            sampleRate: z.number().min(0).max(1).optional(),
            flushIntervalMs: z.number().int().nonnegative().optional(),
          })
          .strict()
          .optional(),
        cacheTrace: z
          .object({
            enabled: z.boolean().optional(),
            filePath: z.string().optional(),
            includeMessages: z.boolean().optional(),
            includePrompt: z.boolean().optional(),
            includeSystem: z.boolean().optional(),
          })
          .strict()
          .optional(),
        promptCapture: z.boolean().optional(),
        reportOwner: z.string().optional(),
      })
      .strict()
      .optional(),
    logging: z
      .object({
        level: LoggingLevelSchema.optional(),
        file: z.string().optional(),
        maxFileBytes: z.number().int().positive().optional(),
        consoleLevel: LoggingLevelSchema.optional(),
        consoleStyle: z.union([z.literal("pretty"), z.literal("compact"), z.literal("json")]).optional(),
        redactSensitive: z.union([z.literal("off"), z.literal("tools")]).optional(),
        redactPatterns: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    cli: z
      .object({
        banner: z
          .object({
            taglineMode: z.union([z.literal("random"), z.literal("default"), z.literal("off")]).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    update: z
      .object({
        arc: z.union([z.literal("auto"), z.literal("notify"), z.literal("off")]).optional(),
        models: z.union([z.literal("auto"), z.literal("notify"), z.literal("off")]).optional(),
        choiceSetAt: z.string().min(1).optional(),
        // Legacy npm-era fields: accepted as ignored no-ops so existing 1p.json files
        // never fail strict schema validation on upgrade.
        channel: z.union([z.literal("stable"), z.literal("beta"), z.literal("dev")]).optional(),
        checkOnStart: z.boolean().optional(),
        auto: z
          .object({
            enabled: z.boolean().optional(),
            stableDelayHours: z.number().nonnegative().max(168).optional(),
            stableJitterHours: z.number().nonnegative().max(168).optional(),
            betaCheckIntervalHours: z.number().positive().max(24).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    browser: z
      .object({
        enabled: z.boolean().optional(),
        evaluateEnabled: z.boolean().optional(),
        cdpUrl: z.string().optional(),
        remoteCdpTimeoutMs: z.number().int().nonnegative().optional(),
        remoteCdpHandshakeTimeoutMs: z.number().int().nonnegative().optional(),
        color: z.string().optional(),
        executablePath: z.string().optional(),
        headless: z.boolean().optional(),
        noSandbox: z.boolean().optional(),
        attachOnly: z.boolean().optional(),
        cdpPortRangeStart: z.number().int().min(1).max(65535).optional(),
        defaultProfile: z.string().optional(),
        snapshotDefaults: BrowserSnapshotDefaultsSchema,
        ssrfPolicy: z
          .object({
            allowPrivateNetwork: z.boolean().optional(),
            dangerouslyAllowPrivateNetwork: z.boolean().optional(),
            allowedHostnames: z.array(z.string()).optional(),
            hostnameAllowlist: z.array(z.string()).optional(),
          })
          .strict()
          .optional(),
        idleFailsafe: z
          .object({
            enabled: z.boolean().optional(),
            idleHours: z.number().positive().optional(),
          })
          .strict()
          .optional(),
        watchdog: z
          .object({
            enabled: z.boolean().optional(),
            actionBudgetMs: z.number().int().positive().optional(),
            memoryCapMb: z.number().int().nonnegative().optional(),
          })
          .strict()
          .optional(),
        scope: BrowserScopeSchema,
        profiles: z
          .record(
            z.string().regex(/^[a-z0-9-]+$/, "Profile names must be alphanumeric with hyphens only"),
            z
              .object({
                cdpPort: z.number().int().min(1).max(65535).optional(),
                cdpUrl: z.string().optional(),
                userDataDir: z.string().optional(),
                driver: z.union([z.literal("player-one"), z.literal("existing-session")]).optional(),
                attachOnly: z.boolean().optional(),
                color: HexColorSchema,
              })
              .strict()
              .refine((value) => value.driver === "existing-session" || value.cdpPort || value.cdpUrl, {
                message: "Profile must set cdpPort or cdpUrl",
              })
              .refine((value) => value.driver === "existing-session" || !value.userDataDir, {
                message: 'Profile userDataDir is only supported with driver="existing-session"',
              }),
          )
          .optional(),
        extraArgs: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    ui: z
      .object({
        seamColor: HexColorSchema.optional(),
        frameAncestors: z.array(z.string().min(1).max(200)).max(10).optional(),
        assistant: z
          .object({
            name: z.string().max(50).optional(),
            avatar: z.string().max(200).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    secrets: SecretsConfigSchema,
    auth: z
      .object({
        profiles: z
          .record(
            z.string(),
            z
              .object({
                provider: z.string(),
                mode: z.union([z.literal("api_key"), z.literal("oauth"), z.literal("token")]),
                email: z.string().optional(),
              })
              .strict(),
          )
          .optional(),
        order: z.record(z.string(), z.array(z.string())).optional(),
        placement: z
          .object({
            strategy: z.union([z.literal("spread"), z.literal("fill"), z.literal("reserve")]).optional(),
            reserve: z.string().optional(),
            stopPercentLeft: z.number().int().min(0).max(MAX_PLACEMENT_STOP_PERCENT_LEFT).optional(),
          })
          .strict()
          .optional(),
        cooldowns: z
          .object({
            billingBackoffHours: z.number().positive().optional(),
            billingBackoffHoursByProvider: z.record(z.string(), z.number().positive()).optional(),
            billingMaxHours: z.number().positive().optional(),
            failureWindowHours: z.number().positive().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    acp: z
      .object({
        enabled: z.boolean().optional(),
        dispatch: z
          .object({
            enabled: z.boolean().optional(),
          })
          .strict()
          .optional(),
        backend: z.string().optional(),
        defaultAgent: z.string().optional(),
        allowedAgents: z.array(z.string()).optional(),
        maxConcurrentSessions: z.number().int().positive().optional(),
        stream: z
          .object({
            coalesceIdleMs: z.number().int().nonnegative().optional(),
            maxChunkChars: z.number().int().positive().optional(),
            repeatSuppression: z.boolean().optional(),
            deliveryMode: z.union([z.literal("live"), z.literal("final_only")]).optional(),
            hiddenBoundarySeparator: z
              .union([z.literal("none"), z.literal("space"), z.literal("newline"), z.literal("paragraph")])
              .optional(),
            maxOutputChars: z.number().int().positive().optional(),
            maxSessionUpdateChars: z.number().int().positive().optional(),
            tagVisibility: z.record(z.string(), z.boolean()).optional(),
          })
          .strict()
          .optional(),
        runtime: z
          .object({
            ttlMinutes: z.number().int().positive().optional(),
            processIdleMinutes: z.number().int().nonnegative().optional(),
            doneProcessIdleSeconds: z.number().int().nonnegative().optional(),
            installCommand: z.string().optional(),
          })
          .strict()
          .optional(),
        // Retired and unread (types.acp.ts): accepted so a stored config that still names it loads.
        logins: z.record(z.string(), z.string()).optional(),
      })
      .strict()
      .optional(),
    models: ModelsConfigSchema,
    nodeHost: NodeHostSchema,
    agents: AgentsSchema,
    tools: ToolsSchema,
    bindings: BindingsSchema,
    broadcast: BroadcastSchema,
    audio: AudioSchema,
    media: z
      .object({
        preserveFilenames: z.boolean().optional(),
        ttlHours: z
          .number()
          .int()
          .min(1)
          .max(24 * 7)
          .optional(),
      })
      .strict()
      .optional(),
    messages: MessagesSchema,
    commands: CommandsSchema,
    approvals: ApprovalsSchema,
    session: SessionSchema,
    cron: z
      .object({
        enabled: z.boolean().optional(),
        store: z.string().optional(),
        maxConcurrentRuns: z.number().int().positive().optional(),
        retry: z
          .object({
            maxAttempts: z.number().int().min(0).max(10).optional(),
            backoffMs: z.array(z.number().int().nonnegative()).min(1).max(10).optional(),
            retryOn: z
              .array(z.enum(["rate_limit", "overloaded", "network", "timeout", "server_error"]))
              .min(1)
              .optional(),
          })
          .strict()
          .optional(),
        webhook: HttpUrlSchema.optional(),
        webhookToken: SecretInputSchema.optional().register(sensitive),
        sessionRetention: z.union([z.string(), z.literal(false)]).optional(),
        runLog: z
          .object({
            maxBytes: z.union([z.string(), z.number()]).optional(),
            keepLines: z.number().int().positive().optional(),
          })
          .strict()
          .optional(),
        failureAlert: z
          .object({
            enabled: z.boolean().optional(),
            after: z.number().int().min(1).optional(),
            cooldownMs: z.number().int().min(0).optional(),
            mode: z.enum(["announce", "webhook"]).optional(),
            accountId: z.string().optional(),
          })
          .strict()
          .optional(),
        failureDestination: z
          .object({
            channel: z.string().optional(),
            to: z.string().optional(),
            accountId: z.string().optional(),
            mode: z.enum(["announce", "webhook"]).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .superRefine((val, ctx) => {
        if (val.sessionRetention !== undefined && val.sessionRetention !== false) {
          try {
            parseDurationMs(val.sessionRetention.trim(), { defaultUnit: "h" });
          } catch {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["sessionRetention"],
              message: "invalid duration (use ms, s, m, h, d)",
            });
          }
        }
        if (val.runLog?.maxBytes !== undefined) {
          try {
            parseByteSize(String(val.runLog.maxBytes).trim(), { defaultUnit: "b" });
          } catch {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["runLog", "maxBytes"],
              message: "invalid size (use b, kb, mb, gb, tb)",
            });
          }
        }
      })
      .optional(),
    resources: z
      .object({
        enabled: z.boolean().optional(),
        sampleSeconds: z.number().int().min(2).max(300).optional(),
        thresholds: z
          .object({
            elevated: z.number().gt(0).lt(1).optional(),
            high: z.number().gt(0).lt(1).optional(),
            critical: z.number().gt(0).lt(1).optional(),
          })
          .strict()
          .optional(),
        retention: z
          .object({
            rawHours: z.number().int().min(1).max(24).optional(),
            minuteHours: z
              .number()
              .int()
              .min(1)
              .max(24 * 14)
              .optional(),
            tenMinuteDays: z.number().int().min(1).max(365).optional(),
          })
          .strict()
          .optional(),
        alerts: z
          .object({
            enabled: z.boolean().optional(),
            openChatAtCritical: z.boolean().optional(),
            episodeCooldownMinutes: z
              .number()
              .int()
              .min(0)
              .max(24 * 60)
              .optional(),
          })
          .strict()
          .optional(),
        governor: z
          .object({
            enabled: z.boolean().optional(),
            mode: z.enum(["dark", "enforce"]).optional(),
          })
          .strict()
          .optional(),
        exec: z
          .object({
            enabled: z.boolean().optional(),
            memoryFraction: z.number().min(0.05).max(0.8).optional(),
            aggregateMemoryFraction: z.number().min(0.1).max(0.8).optional(),
            reserveFraction: z.number().min(0.1).max(0.8).optional(),
            minReserveMiB: z.number().int().min(128).max(65_536).optional(),
            minMemoryMiB: z.number().int().min(128).max(65_536).optional(),
            maxMemoryMiB: z.number().int().min(128).max(65_536).optional(),
            nodeHeapMiB: z.number().int().min(128).max(65_536).optional(),
            sampleMilliseconds: z.number().int().min(100).max(5000).optional(),
            scope: z
              .object({
                enabled: z.boolean().optional(),
                memoryHigh: z
                  .string()
                  .regex(
                    SYSTEMD_ABSOLUTE_MEMORY_SIZE_RE,
                    "Expected an absolute systemd memory size with K, M, G, or T suffix (no %)",
                  )
                  .optional(),
                memoryMax: z
                  .string()
                  .regex(
                    SYSTEMD_ABSOLUTE_MEMORY_SIZE_RE,
                    "Expected an absolute systemd memory size with K, M, G, or T suffix (no %)",
                  )
                  .optional(),
                sliceMemoryHigh: z
                  .string()
                  .regex(
                    SYSTEMD_ABSOLUTE_MEMORY_SIZE_RE,
                    "Expected an absolute systemd memory size with K, M, G, or T suffix (no %)",
                  )
                  .optional(),
                sliceMemoryMax: z
                  .string()
                  .regex(
                    SYSTEMD_ABSOLUTE_MEMORY_SIZE_RE,
                    "Expected an absolute systemd memory size with K, M, G, or T suffix (no %)",
                  )
                  .optional(),
                cpuWeight: z.number().int().min(1).max(10_000).optional(),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
        safeMode: z
          .object({
            enabled: z.boolean().optional(),
            holdMinutes: z
              .number()
              .int()
              .min(1)
              .max(24 * 60)
              .optional(),
          })
          .strict()
          .optional(),
        disk: z
          .object({
            enabled: z.boolean().optional(),
            sampleEveryTicks: z.number().int().min(1).max(360).optional(),
            thresholds: z
              .object({
                elevated: z.number().gt(0).lt(1).optional(),
                high: z.number().gt(0).lt(1).optional(),
                critical: z.number().gt(0).lt(1).optional(),
              })
              .strict()
              .optional(),
            paths: z.array(z.string().min(1)).max(8).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .superRefine((val, ctx) => {
        const t = val.thresholds;
        if (t) {
          const elevated = t.elevated ?? 0.75;
          const high = t.high ?? 0.85;
          const critical = t.critical ?? 0.92;
          if (!(elevated < high && high < critical)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["thresholds"],
              message: "thresholds must be ordered: elevated < high < critical",
            });
          }
        }
        const d = val.disk?.thresholds;
        if (d) {
          const elevated = d.elevated ?? 0.8;
          const high = d.high ?? 0.9;
          const critical = d.critical ?? 0.95;
          if (!(elevated < high && high < critical)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["disk", "thresholds"],
              message: "thresholds must be ordered: elevated < high < critical",
            });
          }
        }
        if (val.exec?.maxMemoryMiB !== undefined && (val.exec.minMemoryMiB ?? 384) > val.exec.maxMemoryMiB) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["exec"],
            message: "exec minMemoryMiB must not exceed maxMemoryMiB",
          });
        }
        if (val.exec && (val.exec.memoryFraction ?? 0.4) > (val.exec.aggregateMemoryFraction ?? 0.5)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["exec"],
            message: "exec memoryFraction must not exceed aggregateMemoryFraction",
          });
        }
        const scope = val.exec?.scope;
        if (scope) {
          const cmdHigh = parseSystemdAbsoluteMemoryBytes(scope.memoryHigh);
          const cmdMax = parseSystemdAbsoluteMemoryBytes(scope.memoryMax);
          const sliceHigh = parseSystemdAbsoluteMemoryBytes(scope.sliceMemoryHigh);
          const sliceMax = parseSystemdAbsoluteMemoryBytes(scope.sliceMemoryMax);
          if (cmdHigh !== null && cmdMax !== null && cmdHigh > cmdMax) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["exec", "scope"],
              message: "exec scope memoryHigh must not exceed memoryMax",
            });
          }
          if (sliceHigh !== null && sliceMax !== null && sliceHigh > sliceMax) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["exec", "scope"],
              message: "exec scope sliceMemoryHigh must not exceed sliceMemoryMax",
            });
          }
          if (cmdHigh !== null && sliceHigh !== null && cmdHigh > sliceHigh) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["exec", "scope"],
              message: "exec scope memoryHigh must not exceed sliceMemoryHigh",
            });
          }
          if (cmdMax !== null && sliceMax !== null && cmdMax > sliceMax) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["exec", "scope"],
              message: "exec scope memoryMax must not exceed sliceMemoryMax",
            });
          }
        }
      })
      .optional(),
    hooks: z
      .object({
        enabled: z.boolean().optional(),
        path: z.string().optional(),
        token: SecretInputSchema.optional().register(sensitive),
        defaultSessionKey: z.string().optional(),
        allowRequestSessionKey: z.boolean().optional(),
        allowedSessionKeyPrefixes: z.array(z.string()).optional(),
        allowedAgentIds: z.array(z.string()).optional(),
        maxBodyBytes: z.number().int().positive().optional(),
        ingressRateLimit: z
          .object({
            maxRequests: z.number().int().positive().optional(),
            windowMs: z.number().int().positive().optional(),
            maxInFlightPerIp: z.number().int().positive().optional(),
            maxInFlightPerEndpoint: z.number().int().positive().optional(),
            maxInFlightGlobal: z.number().int().positive().optional(),
            bodyReadTimeoutMs: z.number().int().positive().optional(),
          })
          .strict()
          .optional(),
        presets: z.array(z.string()).optional(),
        transformsDir: z.string().optional(),
        mappings: z.array(HookMappingSchema).optional(),
        gmail: HooksGmailSchema,
        internal: InternalHooksSchema,
      })
      .strict()
      .optional(),
    web: z
      .object({
        enabled: z.boolean().optional(),
        heartbeatSeconds: z.number().int().positive().optional(),
        reconnect: z
          .object({
            initialMs: z.number().positive().optional(),
            maxMs: z.number().positive().optional(),
            factor: z.number().positive().optional(),
            jitter: z.number().min(0).max(1).optional(),
            maxAttempts: z.number().int().min(0).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    channels: ChannelsSchema,
    discovery: z
      .object({
        wideArea: z
          .object({
            enabled: z.boolean().optional(),
            domain: z.string().optional(),
          })
          .strict()
          .optional(),
        mdns: z
          .object({
            mode: z.enum(["off", "minimal", "full"]).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    canvasHost: z
      .object({
        enabled: z.boolean().optional(),
        root: z.string().optional(),
        port: z.number().int().positive().optional(),
        liveReload: z.boolean().optional(),
      })
      .strict()
      .optional(),
    talk: TalkSchema.optional(),
    gateway: z
      .object({
        port: z.number().int().positive().optional(),
        mode: z.union([z.literal("local"), z.literal("remote")]).optional(),
        bind: z
          .union([
            z.literal("auto"),
            z.literal("lan"),
            z.literal("loopback"),
            z.literal("custom"),
            z.literal("tailnet"),
          ])
          .optional(),
        customBindHost: z.string().optional(),
        publicUrl: z.string().optional(),
        controlUi: z
          .object({
            enabled: z.boolean().optional(),
            basePath: z.string().optional(),
            root: z.string().optional(),
            assetOrigin: z.string().optional(),
            allowedOrigins: z.array(z.string()).optional(),
            dangerouslyAllowHostHeaderOriginFallback: z.boolean().optional(),
            allowInsecureAuth: z.boolean().optional(),
            dangerouslyDisableDeviceAuth: z.boolean().optional(),
          })
          .strict()
          .optional(),
        auth: z
          .object({
            mode: z
              .union([z.literal("none"), z.literal("token"), z.literal("password"), z.literal("trusted-proxy")])
              .optional(),
            token: SecretInputSchema.optional().register(sensitive),
            password: SecretInputSchema.optional().register(sensitive),
            allowTailscale: z.boolean().optional(),
            platformDeviceSignIn: z.boolean().optional(),
            rateLimit: z
              .object({
                maxAttempts: z.number().optional(),
                windowMs: z.number().optional(),
                lockoutMs: z.number().optional(),
                exemptLoopback: z.boolean().optional(),
              })
              .strict()
              .optional(),
            trustedProxy: z
              .object({
                userHeader: z.string().min(1, "userHeader is required for trusted-proxy mode"),
                requiredHeaders: z.array(z.string()).optional(),
                allowUsers: z.array(z.string()).optional(),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
        trustedProxies: z.array(z.string()).optional(),
        allowRealIpFallback: z.boolean().optional(),
        tools: z
          .object({
            deny: z.array(z.string()).optional(),
            allow: z.array(z.string()).optional(),
          })
          .strict()
          .optional(),
        channelHealthCheckMinutes: z.number().int().min(0).optional(),
        channelStaleEventThresholdMinutes: z.number().int().min(1).optional(),
        channelMaxRestartsPerHour: z.number().int().min(1).optional(),
        tailscale: z
          .object({
            mode: z.union([z.literal("off"), z.literal("serve"), z.literal("funnel")]).optional(),
            resetOnExit: z.boolean().optional(),
          })
          .strict()
          .optional(),
        remote: z
          .object({
            url: z.string().optional(),
            transport: z.union([z.literal("ssh"), z.literal("direct")]).optional(),
            token: SecretInputSchema.optional().register(sensitive),
            password: SecretInputSchema.optional().register(sensitive),
            tlsFingerprint: z.string().optional(),
            sshTarget: z.string().optional(),
            sshIdentity: z.string().optional(),
          })
          .strict()
          .optional(),
        reload: z
          .object({
            mode: z.union([z.literal("off"), z.literal("restart"), z.literal("hot"), z.literal("hybrid")]).optional(),
            debounceMs: z.number().int().min(0).optional(),
            deferralTimeoutMs: z.number().int().min(0).optional(),
          })
          .strict()
          .optional(),
        tls: z
          .object({
            enabled: z.boolean().optional(),
            autoGenerate: z.boolean().optional(),
            certPath: z.string().optional(),
            keyPath: z.string().optional(),
            caPath: z.string().optional(),
          })
          .optional(),
        http: z
          .object({
            endpoints: z
              .object({
                chatCompletions: z
                  .object({
                    enabled: z.boolean().optional(),
                    maxBodyBytes: z.number().int().positive().optional(),
                    maxImageParts: z.number().int().nonnegative().optional(),
                    maxTotalImageBytes: z.number().int().positive().optional(),
                    images: z
                      .object({
                        ...ResponsesEndpointUrlFetchShape,
                      })
                      .strict()
                      .optional(),
                  })
                  .strict()
                  .optional(),
                responses: z
                  .object({
                    enabled: z.boolean().optional(),
                    maxBodyBytes: z.number().int().positive().optional(),
                    maxUrlParts: z.number().int().nonnegative().optional(),
                    files: z
                      .object({
                        ...ResponsesEndpointUrlFetchShape,
                        maxChars: z.number().int().positive().optional(),
                        pdf: z
                          .object({
                            maxPages: z.number().int().positive().optional(),
                            maxPixels: z.number().int().positive().optional(),
                            minTextChars: z.number().int().nonnegative().optional(),
                          })
                          .strict()
                          .optional(),
                      })
                      .strict()
                      .optional(),
                    images: z
                      .object({
                        ...ResponsesEndpointUrlFetchShape,
                      })
                      .strict()
                      .optional(),
                  })
                  .strict()
                  .optional(),
              })
              .strict()
              .optional(),
            securityHeaders: z
              .object({
                strictTransportSecurity: z.union([z.string(), z.literal(false)]).optional(),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
        apiKeys: z
          .object({
            // Read by nothing; accepted so older configs still load (`types.gateway.ts`).
            seatKeys: z.boolean().optional(),
          })
          .strict()
          .optional(),
        push: z
          .object({
            apns: z
              .object({
                relay: z
                  .object({
                    baseUrl: z.string().optional(),
                    timeoutMs: z.number().int().positive().optional(),
                  })
                  .strict()
                  .optional(),
              })
              .strict()
              .optional(),
            fcm: z
              .object({
                relay: z
                  .object({
                    baseUrl: z.string().optional(),
                    timeoutMs: z.number().int().positive().optional(),
                  })
                  .strict()
                  .optional(),
              })
              .strict()
              .optional(),
            allowPreviews: z.boolean().optional(),
          })
          .strict()
          .optional(),
        notifications: z
          .object({
            replyAlerts: z
              .object({
                enabled: z.boolean().optional(),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
        nodes: z
          .object({
            browser: z
              .object({
                mode: z.union([z.literal("auto"), z.literal("manual"), z.literal("off")]).optional(),
                node: z.string().optional(),
              })
              .strict()
              .optional(),
            allowCommands: z.array(z.string()).optional(),
            denyCommands: z.array(z.string()).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .superRefine((gateway, ctx) => {
        const effectiveHealthCheckMinutes = gateway.channelHealthCheckMinutes ?? 5;
        if (
          gateway.channelStaleEventThresholdMinutes != null &&
          effectiveHealthCheckMinutes !== 0 &&
          gateway.channelStaleEventThresholdMinutes < effectiveHealthCheckMinutes
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["channelStaleEventThresholdMinutes"],
            message:
              "channelStaleEventThresholdMinutes should be >= channelHealthCheckMinutes to avoid delayed stale detection",
          });
        }
      })
      .optional(),
    memory: MemorySchema,
    mcp: McpConfigSchema,
    signedRequests: SignedRequestsSchema,
    arc: ArcSchema,
    workspaces: z
      .object({
        watchIgnore: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    skills: z
      .object({
        allowBundled: z.array(z.string()).optional(),
        load: z
          .object({
            extraDirs: z.array(z.string()).optional(),
            watch: z.boolean().optional(),
            watchDebounceMs: z.number().int().min(0).optional(),
          })
          .strict()
          .optional(),
        install: z
          .object({
            preferBrew: z.boolean().optional(),
            nodeManager: z.union([z.literal("npm"), z.literal("pnpm"), z.literal("yarn"), z.literal("bun")]).optional(),
          })
          .strict()
          .optional(),
        limits: z
          .object({
            maxCandidatesPerRoot: z.number().int().min(1).optional(),
            maxSkillsLoadedPerSource: z.number().int().min(1).optional(),
            maxSkillsInPrompt: z.number().int().min(0).optional(),
            maxSkillsPromptChars: z.number().int().min(0).optional(),
            maxSkillFileBytes: z.number().int().min(0).optional(),
          })
          .strict()
          .optional(),
        entries: z.record(z.string(), SkillEntrySchema).optional(),
      })
      .strict()
      .optional(),
    plugins: z
      .object({
        enabled: z.boolean().optional(),
        allow: z.array(z.string()).optional(),
        deny: z.array(z.string()).optional(),
        load: z
          .object({
            paths: z.array(z.string()).optional(),
          })
          .strict()
          .optional(),
        slots: z
          .object({
            memory: z.string().optional(),
            contextEngine: z.string().optional(),
          })
          .strict()
          .optional(),
        entries: z.record(z.string(), PluginEntrySchema).optional(),
        installs: z
          .record(
            z.string(),
            z
              .object({
                ...PluginInstallRecordShape,
              })
              .strict(),
          )
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const agents = cfg.agents?.list ?? [];
    if (agents.length === 0) {
      return;
    }
    const agentIds = new Set(agents.map((agent) => agent.id));

    const broadcast = cfg.broadcast;
    if (!broadcast) {
      return;
    }

    for (const [peerId, ids] of Object.entries(broadcast)) {
      if (peerId === "strategy") {
        continue;
      }
      if (!Array.isArray(ids)) {
        continue;
      }
      for (let idx = 0; idx < ids.length; idx += 1) {
        const agentId = ids[idx];
        if (!agentIds.has(agentId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["broadcast", peerId, idx],
            message: `Unknown agent id "${agentId}" (not in agents.list).`,
          });
        }
      }
    }
  });
