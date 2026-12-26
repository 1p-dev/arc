import { vi, type Mock } from "vitest";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import type {
  PluginHookAgentContext,
  PluginHookBeforeAgentStartResult,
  PluginHookBeforeModelResolveResult,
  PluginHookBeforePromptBuildResult,
} from "../../plugins/types.js";
import type { EmbeddedRunAttemptResult } from "./run/types.js";

type MockCompactionResult =
  | {
      ok: true;
      compacted: true;
      result: {
        summary: string;
        firstKeptEntryId?: string;
        tokensBefore?: number;
        tokensAfter?: number;
      };
      reason?: string;
    }
  | {
      ok: false;
      compacted: false;
      reason: string;
      result?: undefined;
    };

export const mockedGlobalHookRunner = {
  hasHooks: vi.fn((_hookName: string) => false),
  runBeforeAgentStart: vi.fn(
    async (
      _event: { prompt: string; messages?: unknown[] },
      _ctx: PluginHookAgentContext,
    ): Promise<PluginHookBeforeAgentStartResult | undefined> => undefined,
  ),
  runBeforePromptBuild: vi.fn(
    async (
      _event: { prompt: string; messages: unknown[] },
      _ctx: PluginHookAgentContext,
    ): Promise<PluginHookBeforePromptBuildResult | undefined> => undefined,
  ),
  runBeforePromptBuildForPlugin: vi.fn(
    async (
      _pluginInstance: unknown,
      _event: { prompt: string; messages: unknown[] },
      _ctx: PluginHookAgentContext,
    ): Promise<PluginHookBeforePromptBuildResult | undefined> => undefined,
  ),
  runBeforeModelResolve: vi.fn(
    async (
      _event: { prompt: string },
      _ctx: PluginHookAgentContext,
    ): Promise<PluginHookBeforeModelResolveResult | undefined> => undefined,
  ),
  runBeforeCompaction: vi.fn(async () => undefined),
  runAfterCompaction: vi.fn(async () => undefined),
};

export const mockedContextEngine = {
  info: { ownsCompaction: false as boolean },
  compact: vi.fn<(params: unknown) => Promise<MockCompactionResult>>(async () => ({
    ok: false as const,
    compacted: false as const,
    reason: "nothing to compact",
  })),
};

export const mockedContextEngineCompact = mockedContextEngine.compact;
export const mockedCompactDirect = mockedContextEngine.compact;
export const mockedEnsureRuntimePluginsLoaded = vi.fn<(params?: unknown) => void>();
export const mockedPrepareProviderRuntimeAuth = vi.fn(async () => undefined);
export const mockedRunEmbeddedAttempt = vi.fn<(params: unknown) => Promise<EmbeddedRunAttemptResult>>();
export const mockedEnqueueCommandInLane = vi.fn((_lane: string, task: () => unknown) => task());
export const mockedRunContextEngineMaintenance = vi.fn(async () => undefined);
export const mockedResolveRunWorkspaceDir = vi.fn((params: { workspaceDir: string; agentId?: string }) => ({
  workspaceDir: params.workspaceDir,
  usedFallback: false,
  fallbackReason: undefined,
  agentId: params.agentId ?? "main",
}));
export const mockedSessionLikelyHasOversizedToolResults = vi.fn(() => false);
export const mockedTruncateOversizedToolResultsInSession = vi.fn<() => Promise<MockTruncateOversizedToolResultsResult>>(
  async () => ({
    truncated: false,
    truncatedCount: 0,
    reason: "no oversized tool results",
  }),
);

type MockFailoverErrorDescription = {
  message: string;
  reason: string | undefined;
  status: number | undefined;
  code: string | undefined;
};

type MockCoerceToFailoverError = (
  err: unknown,
  params?: { provider?: string; model?: string; profileId?: string },
) => unknown;
type MockDescribeFailoverError = (err: unknown) => MockFailoverErrorDescription;
type MockResolveFailoverStatus = (reason: string) => number | undefined;
type MockTruncateOversizedToolResultsResult = {
  truncated: boolean;
  truncatedCount: number;
  reason?: string;
};

export const mockedCoerceToFailoverError = vi.fn<MockCoerceToFailoverError>();
export const mockedDescribeFailoverError = vi.fn<MockDescribeFailoverError>(
  (err: unknown): MockFailoverErrorDescription => ({
    message: err instanceof Error ? err.message : String(err),
    reason: undefined,
    status: undefined,
    code: undefined,
  }),
);
export const mockedResolveFailoverStatus = vi.fn<MockResolveFailoverStatus>();

export const mockedLog: {
  debug: Mock<(...args: unknown[]) => void>;
  info: Mock<(...args: unknown[]) => void>;
  warn: Mock<(...args: unknown[]) => void>;
  error: Mock<(...args: unknown[]) => void>;
  isEnabled: Mock<(level?: string) => boolean>;
} = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  isEnabled: vi.fn(() => false),
};

export const mockedClassifyFailoverReason = vi.fn(() => null);
export const mockedExtractObservedOverflowTokenCount = vi.fn((msg?: string) => {
  const match = msg?.match(/prompt is too long:\s*([\d,]+)\s+tokens\s*>\s*[\d,]+\s+maximum/i);
  return match?.[1] ? Number(match[1].replaceAll(",", "")) : undefined;
});
export const mockedIsCompactionFailureError = vi.fn(() => false);
export const mockedIsLikelyContextOverflowError = vi.fn((msg?: string) => {
  const lower = (msg ?? "").toLowerCase();
  return (
    lower.includes("request_too_large") ||
    lower.includes("context window exceeded") ||
    lower.includes("prompt is too long")
  );
});
export const mockedPickFallbackThinkingLevel = vi.fn<(params?: unknown) => ThinkLevel | null>(() => null);

export const overflowBaseRunParams = {
  sessionId: "test-session",
  sessionKey: "test-key",
  sessionFile: "/tmp/session.json",
  workspaceDir: "/tmp/workspace",
  prompt: "hello",
  timeoutMs: 30000,
  runId: "run-1",
} as const;

export function resetRunOverflowCompactionHarnessMocks(): void {
  mockedGlobalHookRunner.hasHooks.mockReset();
  mockedGlobalHookRunner.hasHooks.mockReturnValue(false);
  mockedGlobalHookRunner.runBeforeAgentStart.mockReset();
  mockedGlobalHookRunner.runBeforeAgentStart.mockResolvedValue(undefined);
  mockedGlobalHookRunner.runBeforePromptBuild.mockReset();
  mockedGlobalHookRunner.runBeforePromptBuild.mockResolvedValue(undefined);
  mockedGlobalHookRunner.runBeforePromptBuildForPlugin.mockReset();
  mockedGlobalHookRunner.runBeforePromptBuildForPlugin.mockResolvedValue(undefined);
  mockedGlobalHookRunner.runBeforeModelResolve.mockReset();
  mockedGlobalHookRunner.runBeforeModelResolve.mockResolvedValue(undefined);
  mockedGlobalHookRunner.runBeforeCompaction.mockReset();
  mockedGlobalHookRunner.runBeforeCompaction.mockResolvedValue(undefined);
  mockedGlobalHookRunner.runAfterCompaction.mockReset();
  mockedGlobalHookRunner.runAfterCompaction.mockResolvedValue(undefined);

  mockedContextEngine.info.ownsCompaction = false;
  mockedContextEngineCompact.mockReset();
  mockedContextEngineCompact.mockResolvedValue({
    ok: false,
    compacted: false,
    reason: "nothing to compact",
  });

  mockedEnsureRuntimePluginsLoaded.mockReset();
  mockedPrepareProviderRuntimeAuth.mockReset();
  mockedPrepareProviderRuntimeAuth.mockResolvedValue(undefined);
  mockedRunEmbeddedAttempt.mockReset();
  mockedEnqueueCommandInLane.mockReset();
  mockedEnqueueCommandInLane.mockImplementation((_lane: string, task: () => unknown) => task());
  mockedRunContextEngineMaintenance.mockReset();
  mockedRunContextEngineMaintenance.mockResolvedValue(undefined);
  mockedResolveRunWorkspaceDir.mockReset();
  mockedResolveRunWorkspaceDir.mockImplementation((params: { workspaceDir: string; agentId?: string }) => ({
    workspaceDir: params.workspaceDir,
    usedFallback: false,
    fallbackReason: undefined,
    agentId: params.agentId ?? "main",
  }));
  mockedSessionLikelyHasOversizedToolResults.mockReset();
  mockedSessionLikelyHasOversizedToolResults.mockReturnValue(false);
  mockedTruncateOversizedToolResultsInSession.mockReset();
  mockedTruncateOversizedToolResultsInSession.mockResolvedValue({
    truncated: false,
    truncatedCount: 0,
    reason: "no oversized tool results",
  });

  mockedCoerceToFailoverError.mockReset();
  mockedCoerceToFailoverError.mockReturnValue(null);
  mockedDescribeFailoverError.mockReset();
  mockedDescribeFailoverError.mockImplementation(
    (err: unknown): MockFailoverErrorDescription => ({
      message: err instanceof Error ? err.message : String(err),
      reason: undefined,
      status: undefined,
      code: undefined,
    }),
  );
  mockedResolveFailoverStatus.mockReset();
  mockedResolveFailoverStatus.mockReturnValue(undefined);

  mockedLog.debug.mockReset();
  mockedLog.info.mockReset();
  mockedLog.warn.mockReset();
  mockedLog.error.mockReset();
  mockedLog.isEnabled.mockReset();
  mockedLog.isEnabled.mockReturnValue(false);

  mockedClassifyFailoverReason.mockReset();
  mockedClassifyFailoverReason.mockReturnValue(null);
  mockedExtractObservedOverflowTokenCount.mockReset();
  mockedExtractObservedOverflowTokenCount.mockImplementation((msg?: string) => {
    const match = msg?.match(/prompt is too long:\s*([\d,]+)\s+tokens\s*>\s*[\d,]+\s+maximum/i);
    return match?.[1] ? Number(match[1].replaceAll(",", "")) : undefined;
  });
  mockedIsCompactionFailureError.mockReset();
  mockedIsCompactionFailureError.mockReturnValue(false);
  mockedIsLikelyContextOverflowError.mockReset();
  mockedIsLikelyContextOverflowError.mockImplementation((msg?: string) => {
    const lower = (msg ?? "").toLowerCase();
    return (
      lower.includes("request_too_large") ||
      lower.includes("context window exceeded") ||
      lower.includes("prompt is too long")
    );
  });
  mockedPickFallbackThinkingLevel.mockReset();
  mockedPickFallbackThinkingLevel.mockReturnValue(null);
}

export async function loadRunOverflowCompactionHarness(): Promise<{
  runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;
}> {
  resetRunOverflowCompactionHarnessMocks();
  vi.resetModules();

  vi.doMock("../../plugins/hook-runner-global.js", () => ({
    getGlobalHookRunner: vi.fn(() => mockedGlobalHookRunner),
  }));

  vi.doMock("../../engram/admission.js", () => ({
    assertEngramExecutionAdmission: vi.fn(),
  }));

  vi.doMock("../../context-engine/index.js", () => ({
    ensureContextEnginesInitialized: vi.fn(),
    LegacyContextEngine: class LegacyContextEngine {
      readonly info = mockedContextEngine.info;
      readonly compact = mockedContextEngine.compact;
    },
    resolveContextEngine: vi.fn(async () => mockedContextEngine),
  }));

  vi.doMock("../runtime-plugins.js", () => ({
    ensureRuntimePluginsLoaded: mockedEnsureRuntimePluginsLoaded,
  }));

  vi.doMock("../../plugins/provider-runtime.js", () => ({
    prepareProviderRuntimeAuth: mockedPrepareProviderRuntimeAuth,
    prepareProviderExtraParams: vi.fn(() => undefined),
    resolveProviderCapabilitiesWithPlugin: vi.fn(() => undefined),
    resolveProviderMessagesForward: vi.fn(() => undefined),
    wrapProviderStreamFn: vi.fn(() => undefined),
    readProviderPlacementProfileWithPlugin: vi.fn(() => undefined),
  }));

  vi.doMock("../auth-profiles.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../auth-profiles.js")>()),
    formatUsageCooldownMessage: vi.fn(() => null),
    isProfileInCooldown: vi.fn(() => false),
    isProfileInUsageCooldown: vi.fn(() => false),
    listProfilesForProvider: vi.fn(() => []),
    listActiveUsageCooldowns: vi.fn(() => []),
    loadAuthProfileStoreForRuntime: vi.fn(() => ({ version: 1, profiles: {} })),
    markAuthProfileFailure: vi.fn(async () => {}),
    markAuthProfileGood: vi.fn(async () => {}),
    markAuthProfileUsed: vi.fn(async () => {}),
    resolveProfilesUnavailableReason: vi.fn(() => undefined),
    selectAuthProfile: vi.fn(() => ({ profileId: undefined, allInCooldown: false })),
  }));

  vi.doMock("../usage.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../usage.js")>()),
    normalizeUsage: vi.fn((usage?: unknown) => (usage && typeof usage === "object" ? usage : undefined)),
    derivePromptTokens: vi.fn((usage?: { input?: number; cacheRead?: number; cacheWrite?: number }) =>
      usage
        ? (() => {
            const sum = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
            return sum > 0 ? sum : undefined;
          })()
        : undefined,
    ),
  }));

  vi.doMock("../workspace-run.js", () => ({
    resolveRunWorkspaceDir: mockedResolveRunWorkspaceDir,
    redactRunIdentifier: vi.fn((value?: string) => value ?? ""),
  }));

  vi.doMock("../pi-embedded-helpers.js", () => ({
    formatBillingErrorMessage: vi.fn(() => ""),
    classifyFailoverReason: mockedClassifyFailoverReason,
    extractObservedOverflowTokenCount: mockedExtractObservedOverflowTokenCount,
    formatAssistantErrorText: vi.fn(() => ""),
    isAuthAssistantError: vi.fn(() => false),
    isBillingAssistantError: vi.fn(() => false),
    isCompactionFailureError: mockedIsCompactionFailureError,
    isLikelyContextOverflowError: mockedIsLikelyContextOverflowError,
    isFailoverAssistantError: vi.fn(() => false),
    isFailoverErrorMessage: vi.fn(() => false),
    parseImageSizeError: vi.fn(() => null),
    parseImageDimensionError: vi.fn(() => null),
    isRateLimitAssistantError: vi.fn(() => false),
    isTimeoutErrorMessage: vi.fn(() => false),
    pickFallbackThinkingLevel: mockedPickFallbackThinkingLevel,
  }));

  vi.doMock("./run/attempt.js", () => ({
    runEmbeddedAttempt: mockedRunEmbeddedAttempt,
  }));

  vi.doMock("./context-engine-maintenance.js", () => ({
    runContextEngineMaintenance: mockedRunContextEngineMaintenance,
  }));

  vi.doMock("./model.js", () => ({
    resolveModelAsync: vi.fn(async () => ({
      model: {
        id: "test-model",
        provider: "anthropic",
        contextWindow: 200000,
        api: "messages",
      },
      error: null,
      authStorage: {
        setRuntimeApiKey: vi.fn(),
      },
      modelRegistry: {},
    })),
  }));

  vi.doMock("../model-auth.js", () => ({
    applyLocalNoAuthHeaderOverride: vi.fn((model: unknown) => model),
    ensureAuthProfileStore: vi.fn(() => ({})),
    getApiKeyForModel: vi.fn(async () => ({
      apiKey: "test-key",
      profileId: "test-profile",
      source: "test",
    })),
    resolveAuthProfileOrder: vi.fn(() => []),
  }));

  vi.doMock("../models-config.js", () => ({
    ensurePlayerOneModelsJson: vi.fn(async () => {}),
  }));

  vi.doMock("../context-window-guard.js", () => ({
    CONTEXT_WINDOW_HARD_MIN_TOKENS: 1000,
    CONTEXT_WINDOW_WARN_BELOW_TOKENS: 5000,
    evaluateContextWindowGuard: vi.fn(() => ({
      shouldWarn: false,
      shouldBlock: false,
      tokens: 200000,
      source: "model",
    })),
    resolveContextWindowInfo: vi.fn(() => ({
      tokens: 200000,
      source: "model",
    })),
  }));

  vi.doMock("../../process/command-queue.js", async () => {
    const actual = await vi.importActual<typeof import("../../process/command-queue.js")>(
      "../../process/command-queue.js",
    );
    return {
      clearCommandLane: vi.fn(),
      enqueueCommandInLane: mockedEnqueueCommandInLane,
      isCommandLaneCancelled: vi.fn(() => false),
      CommandLaneWithdrawnError: actual.CommandLaneWithdrawnError,
      // A run that fails asks this, and so does the model walk around it.
      isGatewayDrainingError: actual.isGatewayDrainingError,
    };
  });

  vi.doMock("../../utils/message-channel.js", async () => {
    const actual = await vi.importActual<typeof import("../../utils/message-channel.js")>(
      "../../utils/message-channel.js",
    );
    return {
      ...actual,
      isMarkdownCapableMessageChannel: vi.fn(() => true),
    };
  });

  vi.doMock("../agent-paths.js", () => ({
    resolvePlayerOneCodingAgentDir: vi.fn(() => "/tmp/agent-dir"),
  }));

  vi.doMock("../defaults.js", () => ({
    DEFAULT_CONTEXT_TOKENS: 200000,
  }));

  // These suites run without naming a model, as a caller does that leaves it
  // to the router: this stands in for the router's default, a fake model.
  vi.doMock("../model-selection.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../model-selection.js")>()),
    resolveRunModelRef: (params: { provider?: string; model?: string }) => ({
      provider: params.provider?.trim() || "anthropic",
      model: params.model?.trim() || "test-model",
    }),
  }));

  // Partial, like lanes.js below: a closed factory died at import with "No
  // export is defined on the mock" when the reporter began reading
  // `providerRefusalCode` (the v0.3.282 shakedown's organisation refusal).
  vi.doMock("../failover-error.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../failover-error.js")>()),
    FailoverError: class extends Error {
      readonly reason?: string;
      readonly retryAfterMs?: number;
      readonly code?: string;
      readonly profileId?: string;
      constructor(
        message: string,
        opts?: { reason?: string; retryAfterMs?: number; code?: string; profileId?: string },
      ) {
        super(message);
        this.reason = opts?.reason;
        this.retryAfterMs = opts?.retryAfterMs;
        this.code = opts?.code;
        this.profileId = opts?.profileId;
      }
    },
    // run.ts raises the no-provider refusal through model-fallback-failure,
    // which reads this; none of these suites runs without a model.
    isFailoverError: vi.fn(() => false),
    coerceToFailoverError: mockedCoerceToFailoverError,
    describeFailoverError: mockedDescribeFailoverError,
    resolveFailoverStatus: mockedResolveFailoverStatus,
  }));

  // Partial: a closed factory here listed only these two, and when 2b79cee4b
  // (#223) added turnClassForRun to lanes.ts -- imported by run.ts:118 -- every
  // suite built on this harness died at import with "No export is defined on the
  // mock", reporting as ordinary failures rather than as the mock defect it was.
  // lanes.ts has one value import, so spreading the original is cheap.
  vi.doMock("./lanes.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./lanes.js")>()),
    resolveSessionLane: vi.fn(() => "session-lane"),
    resolveGlobalLane: vi.fn(() => "global-lane"),
  }));

  vi.doMock("./logger.js", () => ({
    log: mockedLog,
  }));

  vi.doMock("./run/payloads.js", () => ({
    buildEmbeddedRunPayloads: vi.fn(() => []),
  }));

  vi.doMock("./tool-result-truncation.js", () => ({
    truncateOversizedToolResultsInSession: mockedTruncateOversizedToolResultsInSession,
    sessionLikelyHasOversizedToolResults: mockedSessionLikelyHasOversizedToolResults,
  }));

  vi.doMock("./utils.js", () => ({
    describeUnknownError: vi.fn((err: unknown) => {
      if (err instanceof Error) {
        return err.message;
      }
      return String(err);
    }),
  }));

  const { runEmbeddedPiAgent } = await import("./run.js");
  return { runEmbeddedPiAgent };
}
