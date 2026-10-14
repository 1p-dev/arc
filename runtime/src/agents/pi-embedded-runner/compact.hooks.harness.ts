import { vi, type Mock } from "vitest";

type MockResolvedModel = {
  model: { provider: string; api: string; id: string; input: unknown[] };
  error: null;
  authStorage: { setRuntimeApiKey: Mock<(provider?: string, apiKey?: string) => void> };
  modelRegistry: Record<string, never>;
};
type MockMemorySearchManager = {
  manager: {
    sync: (params?: unknown) => Promise<void>;
  };
};

export const contextEngineCompactMock = vi.fn(async () => ({
  ok: true as boolean,
  compacted: true as boolean,
  reason: undefined as string | undefined,
  result: { summary: "engine-summary", tokensAfter: 50 } as { summary: string; tokensAfter: number } | undefined,
}));

export const hookRunner = {
  hasHooks: vi.fn<(hookName?: string) => boolean>(),
  runBeforePromptBuild: vi.fn<(event?: unknown, context?: unknown) => Promise<{ systemPrompt?: string } | undefined>>(
    async () => undefined,
  ),
  runBeforePromptBuildForPlugin: vi.fn<
    (pluginInstance?: unknown, event?: unknown, context?: unknown) => Promise<{ systemPrompt?: string } | undefined>
  >(async () => undefined),
  runBeforeCompaction: vi.fn(async () => undefined),
  runAfterCompaction: vi.fn(async () => undefined),
};

export const ensureRuntimePluginsLoaded: Mock<(params?: unknown) => void> = vi.fn();
export const assertEngramExecutionAdmissionMock = vi.fn();
export const resolveContextEngineMock = vi.fn(async () => ({
  info: { ownsCompaction: true as boolean },
  compact: contextEngineCompactMock,
}));
export const resolveModelMock: Mock<
  (provider?: string, modelId?: string, agentDir?: string, cfg?: unknown) => MockResolvedModel
> = vi.fn((_provider?: string, _modelId?: string, _agentDir?: string, _cfg?: unknown) => ({
  model: { provider: "openai", api: "responses", id: "fake", input: [] },
  error: null,
  authStorage: { setRuntimeApiKey: vi.fn() },
  modelRegistry: {},
}));
export const sessionCompactImpl = vi.fn<
  () => Promise<{
    summary: string;
    firstKeptEntryId: string;
    tokensBefore: number;
    details: unknown;
  }>
>(async () => ({
  summary: "summary",
  firstKeptEntryId: "entry-1",
  tokensBefore: 120,
  details: { ok: true },
}));
export const triggerInternalHook: Mock<(event?: unknown) => void> = vi.fn();
export const sanitizeSessionHistoryMock = vi.fn(async (params: { messages: unknown[] }) => params.messages);
export const getMemorySearchManagerMock: Mock<(params?: unknown) => Promise<MockMemorySearchManager>> = vi.fn(
  async () => ({
    manager: {
      sync: vi.fn(async (_params?: unknown) => {}),
    },
  }),
);
export const resolveMemorySearchConfigMock = vi.fn(() => ({
  sources: ["sessions"],
  sync: {
    sessions: {
      postCompactionForce: true,
    },
  },
}));
export const resolveSessionAgentIdMock = vi.fn(() => "main");
export const estimateTokensMock = vi.fn((_message?: unknown) => 10);
export const getCompactionReserveTokensMock = vi.fn(() => 1_000);
export const getCompactionKeepRecentTokensMock = vi.fn(() => 20_000);
export const applyCompactionSettingsOverridesMock = vi.fn();
/** The session-store row compact.ts reads for the thread's measuring model. */
export const getSessionEntryMock = vi.fn((): unknown => undefined);
export const sessionMessages: unknown[] = [
  { role: "user", content: "hello", timestamp: 1 },
  { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 2 },
  {
    role: "toolResult",
    toolCallId: "t1",
    toolName: "exec",
    content: [{ type: "text", text: "output" }],
    isError: false,
    timestamp: 3,
  },
];
export const sessionAbortCompactionMock: Mock<(reason?: unknown) => void> = vi.fn();
export const sessionManagerRef: { current?: Record<string, unknown> } = {};
export const truncateSessionAfterCompactionMock = vi.fn(async () => ({
  truncated: true,
  entriesRemoved: 1,
}));
/**
 * The account compaction resolves. Today's default (an env key, no profile)
 * unless a suite sets one: the account-plan cost suite resolves a profile to
 * check that compaction under an account on a plan is priced zero.
 */
const defaultApiKeyForModel = async (
  _params?: unknown,
): Promise<{
  apiKey?: string;
  mode: string;
  profileId?: string;
  source?: string;
}> => ({ apiKey: "test", mode: "env" });
export const getApiKeyForModelMock = vi.fn(defaultApiKeyForModel);
export const createPlayerOneCodingToolsMock = vi.fn(() => []);
export const resolveBootstrapContextForRunMock = vi.fn(async () => ({ contextFiles: [] }));
export const createBundleMcpToolRuntimeMock = vi.fn(async () => ({
  tools: [],
  dispose: vi.fn(async () => {}),
}));
export const createBundleLspToolRuntimeMock = vi.fn(async () => ({
  tools: [],
  sessions: [],
  dispose: vi.fn(async () => {}),
}));
export const applySkillEnvOverridesMock = vi.fn(() => () => {});
export const applySkillEnvOverridesFromSnapshotMock = vi.fn(() => () => {});
export const loadWorkspaceSkillEntriesMock = vi.fn(() => []);
export const resolveSkillsPromptForRunMock = vi.fn(() => undefined);
export const buildEmbeddedSystemPromptMock = vi.fn(() => "");
export const createSystemPromptOverrideMock = vi.fn((prompt: string) => () => prompt.trim());
export const createTestHarnessContextWrapperMock = vi.fn((baseStreamFn: unknown) => baseStreamFn ?? vi.fn());

/**
 * The session `compact.ts` built, and the bare stream function it started from.
 *
 * A compaction's stream chain is assembled on the session, so the only way to
 * read what `compact.ts` installed is to hold the session it installed onto and
 * drive the chain it left behind.
 */
export const compactionSessionRef: {
  session?: { agent: { streamFunction: (...args: never[]) => unknown } };
  baseStreamFn?: Mock<(...args: never[]) => unknown>;
} = {};

async function createMockAgentSession() {
  const state = {
    messages: sessionMessages.map((message) =>
      typeof structuredClone === "function" ? structuredClone(message) : JSON.parse(JSON.stringify(message)),
    ),
  };
  const baseStreamFn = vi.fn();
  const session = {
    sessionId: "session-1",
    get messages() {
      return state.messages;
    },
    agent: {
      state,
      replaceMessages: vi.fn((messages: unknown[]) => {
        state.messages = [...messages];
      }),
      streamFunction: baseStreamFn,
      streamFn: vi.fn(),
    },
    compact: vi.fn(async () => {
      state.messages.splice(1);
      return await sessionCompactImpl();
    }),
    abortCompaction: sessionAbortCompactionMock,
    dispose: vi.fn(),
  };
  compactionSessionRef.session = session as unknown as NonNullable<typeof compactionSessionRef.session>;
  compactionSessionRef.baseStreamFn = baseStreamFn as unknown as NonNullable<typeof compactionSessionRef.baseStreamFn>;
  return { session };
}

export function resetCompactHooksHarnessMocks(): void {
  delete sessionManagerRef.current;
  delete compactionSessionRef.session;
  delete compactionSessionRef.baseStreamFn;
  hookRunner.hasHooks.mockReset();
  hookRunner.hasHooks.mockReturnValue(false);
  hookRunner.runBeforePromptBuild.mockReset();
  hookRunner.runBeforePromptBuild.mockResolvedValue(undefined);
  hookRunner.runBeforePromptBuildForPlugin.mockReset();
  hookRunner.runBeforePromptBuildForPlugin.mockResolvedValue(undefined);
  hookRunner.runBeforeCompaction.mockReset();
  hookRunner.runBeforeCompaction.mockResolvedValue(undefined);
  hookRunner.runAfterCompaction.mockReset();
  hookRunner.runAfterCompaction.mockResolvedValue(undefined);

  ensureRuntimePluginsLoaded.mockReset();
  assertEngramExecutionAdmissionMock.mockReset();

  resolveContextEngineMock.mockReset();
  resolveContextEngineMock.mockResolvedValue({
    info: { ownsCompaction: true },
    compact: contextEngineCompactMock,
  });
  contextEngineCompactMock.mockReset();
  contextEngineCompactMock.mockResolvedValue({
    ok: true,
    compacted: true,
    reason: undefined,
    result: { summary: "engine-summary", tokensAfter: 50 },
  });

  getApiKeyForModelMock.mockReset();
  getApiKeyForModelMock.mockImplementation(defaultApiKeyForModel);

  resolveModelMock.mockReset();
  resolveModelMock.mockReturnValue({
    model: { provider: "openai", api: "responses", id: "fake", input: [] },
    error: null,
    authStorage: { setRuntimeApiKey: vi.fn() },
    modelRegistry: {},
  });

  sessionCompactImpl.mockReset();
  sessionCompactImpl.mockResolvedValue({
    summary: "summary",
    firstKeptEntryId: "entry-1",
    tokensBefore: 120,
    details: { ok: true },
  });

  triggerInternalHook.mockReset();
  sanitizeSessionHistoryMock.mockReset();
  sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
    return params.messages;
  });

  getMemorySearchManagerMock.mockReset();
  getMemorySearchManagerMock.mockResolvedValue({
    manager: {
      sync: vi.fn(async () => {}),
    },
  });
  resolveMemorySearchConfigMock.mockReset();
  resolveMemorySearchConfigMock.mockReturnValue({
    sources: ["sessions"],
    sync: {
      sessions: {
        postCompactionForce: true,
      },
    },
  });
  resolveSessionAgentIdMock.mockReset();
  resolveSessionAgentIdMock.mockReturnValue("main");
  estimateTokensMock.mockReset();
  estimateTokensMock.mockReturnValue(10);
  getCompactionReserveTokensMock.mockReset();
  getCompactionReserveTokensMock.mockReturnValue(1_000);
  getCompactionKeepRecentTokensMock.mockReset();
  getCompactionKeepRecentTokensMock.mockReturnValue(20_000);
  applyCompactionSettingsOverridesMock.mockReset();
  getSessionEntryMock.mockReset();
  getSessionEntryMock.mockReturnValue(undefined);
  sessionMessages.splice(
    0,
    sessionMessages.length,
    { role: "user", content: "hello", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 2 },
    {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "exec",
      content: [{ type: "text", text: "output" }],
      isError: false,
      timestamp: 3,
    },
  );
  sessionAbortCompactionMock.mockReset();
  truncateSessionAfterCompactionMock.mockReset();
  truncateSessionAfterCompactionMock.mockResolvedValue({
    truncated: true,
    entriesRemoved: 1,
  });
  createPlayerOneCodingToolsMock.mockReset();
  createPlayerOneCodingToolsMock.mockReturnValue([]);
  resolveBootstrapContextForRunMock.mockClear();
  createBundleMcpToolRuntimeMock.mockClear();
  createBundleLspToolRuntimeMock.mockClear();
  applySkillEnvOverridesMock.mockClear();
  applySkillEnvOverridesFromSnapshotMock.mockClear();
  loadWorkspaceSkillEntriesMock.mockClear();
  resolveSkillsPromptForRunMock.mockClear();
  buildEmbeddedSystemPromptMock.mockClear();
  createSystemPromptOverrideMock.mockClear();
  createTestHarnessContextWrapperMock.mockClear();
  ensureRuntimePluginsLoaded.mockClear();
}

export async function loadCompactHooksHarness(): Promise<{
  compactEmbeddedPiSessionDirect: typeof import("./compact.js").compactEmbeddedPiSessionDirect;
  compactEmbeddedPiSession: typeof import("./compact.js").compactEmbeddedPiSession;
  __testing: typeof import("./compact.js").__testing;
  getApiProvider: typeof import("../pi-api-registry.js").getApiProvider;
  unregisterApiProviders: typeof import("../pi-api-registry.js").unregisterApiProviders;
  onSessionTranscriptUpdate: typeof import("../../sessions/transcript-events.js").onSessionTranscriptUpdate;
  /** The real policy resolver, wrapped so a test can read what compact.ts handed it. */
  resolveCompactionPolicySpy: ReturnType<
    typeof vi.fn<typeof import("../compaction-policy.js").resolveCompactionPolicy>
  >;
}> {
  resetCompactHooksHarnessMocks();
  vi.resetModules();

  const compactionPolicy = await vi.importActual<typeof import("../compaction-policy.js")>("../compaction-policy.js");
  const resolveCompactionPolicySpy = vi.fn(compactionPolicy.resolveCompactionPolicy);
  vi.doMock("../compaction-policy.js", () => ({
    ...compactionPolicy,
    resolveCompactionPolicy: resolveCompactionPolicySpy,
  }));

  vi.doMock("../../plugins/hook-runner-global.js", () => ({
    getGlobalHookRunner: () => hookRunner,
  }));

  // Original plus one override, never a hand-listed subset: this module has a
  // wide export surface that compact.ts's graph reads at load, and a partial
  // factory here is what broke the attempt harness on a widened graph.
  vi.doMock("../../config/sessions.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../config/sessions.js")>()),
    getSessionEntry: getSessionEntryMock,
  }));

  vi.doMock("../../engram/admission.js", () => ({
    assertEngramExecutionAdmission: assertEngramExecutionAdmissionMock,
  }));

  vi.doMock("../runtime-plugins.js", () => ({
    ensureRuntimePluginsLoaded,
  }));

  vi.doMock("../../hooks/internal-hooks.js", async () => {
    const actual = await vi.importActual<typeof import("../../hooks/internal-hooks.js")>(
      "../../hooks/internal-hooks.js",
    );
    return {
      ...actual,
      triggerInternalHook,
    };
  });

  vi.doMock("@earendil-works/pi-ai/oauth", async () => {
    const actual = await vi.importActual<typeof import("@earendil-works/pi-ai/oauth")>("@earendil-works/pi-ai/oauth");
    return {
      ...actual,
      getOAuthApiKey: vi.fn(),
      getOAuthProviders: vi.fn(() => []),
    };
  });

  vi.doMock("@earendil-works/pi-coding-agent", () => ({
    AuthStorage: class AuthStorage {},
    ModelRegistry: class ModelRegistry {},
    createEventBus: vi.fn(() => ({})),
    createAgentSession: vi.fn(createMockAgentSession),
    DefaultResourceLoader: class DefaultResourceLoader {},
    SessionManager: {
      open: vi.fn(() => {
        const sessionManager: Record<string, unknown> = {};
        sessionManagerRef.current = sessionManager;
        return sessionManager;
      }),
    },
    SettingsManager: {
      create: vi.fn(() => ({})),
    },
    estimateTokens: estimateTokensMock,
  }));

  vi.doMock("@earendil-works/pi-coding-agent/core/session-manager", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent/core/session-manager")>();
    return {
      ...actual,
      SessionManager: {
        open: vi.fn(() => {
          const sessionManager: Record<string, unknown> = {};
          sessionManagerRef.current = sessionManager;
          return sessionManager;
        }),
      },
    };
  });

  // Compaction's session load goes through this seam now
  // (`sessions/session-manager-open.ts`), so the double above would otherwise be
  // reached only through its own fallback -- a case passing for the wrong
  // reason. Routed to the same object the `SessionManager.open` double returns.
  vi.doMock("../../sessions/session-manager-open.js", () => ({
    openSessionManagerOffLoop: vi.fn(async () => {
      const sessionManager: Record<string, unknown> = {};
      sessionManagerRef.current = sessionManager;
      return { manager: sessionManager, path: "preloaded" as const, loopMs: 0 };
    }),
  }));

  vi.doMock("../pi-agent-session.runtime.js", () => ({
    createHeadlessAgentSession: vi.fn(createMockAgentSession),
  }));

  vi.doMock("../test-harness/stream-wrapper.js", () => ({
    createTestHarnessContextWrapper: createTestHarnessContextWrapperMock,
  }));

  vi.doMock("../session-tool-result-guard-wrapper.js", () => ({
    guardSessionManager: vi.fn((sessionManager: Record<string, unknown>) => {
      sessionManagerRef.current = sessionManager;
      sessionManager.flushPendingToolResults = vi.fn();
      return sessionManager;
    }),
  }));

  vi.doMock("../pi-settings.js", () => ({
    ensurePiCompactionReserveTokens: vi.fn(),
    isPlayerOneManagedCompactionMode: vi.fn((mode?: string) => mode === "safeguard"),
    resolveCompactionReserveTokensFloor: vi.fn(() => 0),
  }));

  vi.doMock("../models-config.js", () => ({
    ensurePlayerOneModelsJson: vi.fn(async () => {}),
  }));

  vi.doMock("../model-auth.js", () => ({
    applyLocalNoAuthHeaderOverride: vi.fn((model: unknown) => model),
    getApiKeyForModel: getApiKeyForModelMock,
    resolveModelAuthMode: vi.fn(() => "env"),
  }));

  vi.doMock("../../plugins/provider-runtime.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../plugins/provider-runtime.js")>();
    return {
      ...actual,
      prepareProviderRuntimeAuth: vi.fn(async () => undefined),
    };
  });

  vi.doMock("../sandbox.js", () => ({
    resolveSandboxContext: vi.fn(async () => null),
  }));

  vi.doMock("../session-file-repair.js", () => ({
    repairSessionFileIfNeeded: vi.fn(async () => {}),
  }));

  vi.doMock("../session-write-lock.js", () => ({
    acquireSessionWriteLock: vi.fn(async () => ({ release: vi.fn(async () => {}) })),
    resolveSessionLockMaxHoldFromTimeout: vi.fn(() => 0),
  }));

  vi.doMock("../../context-engine/index.js", () => ({
    ensureContextEnginesInitialized: vi.fn(),
    resolveContextEngine: resolveContextEngineMock,
  }));

  vi.doMock("../../process/command-queue.js", () => ({
    enqueueCommandInLane: vi.fn((_lane: unknown, task: () => unknown) => task()),
    clearCommandLane: vi.fn(() => 0),
  }));

  // Partial, same reason as run.overflow-compaction.harness.ts: a closed factory
  // here breaks every suite on this harness the moment lanes.ts gains an export.
  vi.doMock("./lanes.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./lanes.js")>()),
    resolveSessionLane: vi.fn(() => "test-session-lane"),
    resolveGlobalLane: vi.fn(() => "test-global-lane"),
  }));

  vi.doMock("../context-window-guard.js", () => ({
    // A function of its input, not a constant: compact.ts resolves TWO windows
    // (the compactor's, from the runtime model, and the agent's, from the
    // thread's measuring model), and a constant makes them indistinguishable
    // to every test. The fake runtime model carries no window, so the
    // compactor's call still lands on 128,000 exactly as before.
    resolveContextWindowInfo: vi.fn((params: { modelContextWindow?: number }) => ({
      tokens:
        typeof params?.modelContextWindow === "number" && params.modelContextWindow > 0
          ? params.modelContextWindow
          : 128_000,
    })),
  }));

  vi.doMock("../bootstrap-files.js", () => ({
    makeBootstrapWarn: vi.fn(() => () => {}),
    resolveBootstrapContextForRun: resolveBootstrapContextForRunMock,
  }));

  vi.doMock("../pi-bundle-mcp-tools.js", () => ({
    createBundleMcpToolRuntime: createBundleMcpToolRuntimeMock,
  }));

  vi.doMock("../pi-bundle-lsp-runtime.js", () => ({
    createBundleLspToolRuntime: createBundleLspToolRuntimeMock,
  }));

  vi.doMock("../channel-tools.js", () => ({
    listChannelSupportedActions: vi.fn(() => undefined),
    resolveChannelMessageToolHints: vi.fn(() => undefined),
  }));

  vi.doMock("../pi-tools.js", () => ({
    createPlayerOneCodingTools: createPlayerOneCodingToolsMock,
  }));

  vi.doMock("./google.js", () => ({
    logToolSchemasForGoogle: vi.fn(),
    sanitizeSessionHistory: sanitizeSessionHistoryMock,
    sanitizeToolsForGoogle: vi.fn(({ tools }: { tools: unknown[] }) => tools),
  }));

  vi.doMock("./tool-split.js", () => ({
    splitSdkTools: vi.fn(() => ({ builtInTools: [], customTools: [] })),
  }));

  vi.doMock("./compaction-safety-timeout.js", () => ({
    compactWithSafetyTimeout: vi.fn(
      async (
        compact: () => Promise<unknown>,
        _timeoutMs?: number,
        opts?: { abortSignal?: AbortSignal; onCancel?: () => void },
      ) => {
        const abortSignal = opts?.abortSignal;
        if (!abortSignal) {
          return await compact();
        }
        const cancelAndCreateError = () => {
          opts?.onCancel?.();
          const reason = "reason" in abortSignal ? abortSignal.reason : undefined;
          if (reason instanceof Error) {
            return reason;
          }
          const err = new Error("aborted");
          err.name = "AbortError";
          return err;
        };
        if (abortSignal.aborted) {
          throw cancelAndCreateError();
        }
        return await Promise.race([
          compact(),
          new Promise<never>((_, reject) => {
            abortSignal.addEventListener(
              "abort",
              () => {
                reject(cancelAndCreateError());
              },
              { once: true },
            );
          }),
        ]);
      },
    ),
    resolveCompactionTimeoutMs: vi.fn(() => 30_000),
  }));

  vi.doMock("./session-truncation.js", () => ({
    truncateSessionAfterCompaction: truncateSessionAfterCompactionMock,
  }));

  vi.doMock("./wait-for-idle-before-flush.js", () => ({
    flushPendingToolResultsAfterIdle: vi.fn(async () => {}),
  }));

  vi.doMock("../transcript-policy.js", () => ({
    resolveTranscriptPolicy: vi.fn(() => ({
      allowSyntheticToolResults: false,
      validateGeminiTurns: false,
      validateAnthropicTurns: false,
    })),
  }));

  vi.doMock("./extensions.js", () => ({
    buildEmbeddedExtensionFactories: vi.fn(() => []),
  }));

  vi.doMock("./history.js", () => ({
    getDmHistoryLimitFromSessionKey: vi.fn(() => undefined),
    limitHistoryTurns: vi.fn((msgs: unknown[]) => msgs.slice(0, 2)),
  }));

  vi.doMock("../skills.js", () => ({
    applySkillEnvOverrides: applySkillEnvOverridesMock,
    applySkillEnvOverridesFromSnapshot: applySkillEnvOverridesFromSnapshotMock,
    loadWorkspaceSkillEntries: loadWorkspaceSkillEntriesMock,
    resolveSkillsPromptForRun: resolveSkillsPromptForRunMock,
  }));

  vi.doMock("../agent-paths.js", () => ({
    resolvePlayerOneCodingAgentDir: vi.fn(() => "/tmp"),
  }));

  vi.doMock("../agent-scope.js", () => ({
    resolveAgentDir: vi.fn(() => "/tmp"),
    resolveAgentWorkspaceDir: vi.fn(() => "/tmp"),
    resolveSessionAgentId: resolveSessionAgentIdMock,
    resolveSessionAgentIds: vi.fn(() => ({
      defaultAgentId: "main",
      sessionAgentId: resolveSessionAgentIdMock(),
    })),
  }));

  vi.doMock("../compaction-status.js", async () => {
    // The durable writers stay stubbed, but the LIVE activity signal goes
    // through the real agent-event bus so tests can assert the manual path
    // actually tells attached clients a compaction started and ended.
    // Everything else (the state vocabulary the compaction service reads, the
    // entry builder) is the real module, so a partial double cannot fail a
    // test for the wrong reason when the service grows an import.
    const actual = await vi.importActual<typeof import("../compaction-status.js")>("../compaction-status.js");
    return {
      ...actual,
      appendCompactionStatusToLiveSession: vi.fn(() => ({ ok: true })),
      appendCompactionStatusToTranscript: vi.fn(() => ({ ok: true })),
    };
  });

  vi.doMock("../pi-model-discovery.js", () => ({
    ensureRuntimeAuthForModel: vi.fn(async () => {}),
    installRuntimeApiKeyResolver: vi.fn(),
  }));

  vi.doMock("../memory-search.js", () => ({
    resolveMemorySearchConfig: resolveMemorySearchConfigMock,
  }));

  vi.doMock("../../memory/index.js", () => ({
    getMemorySearchManager: getMemorySearchManagerMock,
  }));

  vi.doMock("../date-time.js", () => ({
    formatUserTime: vi.fn(() => ""),
    resolveUserTimeFormat: vi.fn(() => ""),
    resolveUserTimezone: vi.fn(() => ""),
  }));

  vi.doMock("../defaults.js", () => ({
    DEFAULT_CONTEXT_TOKENS: 128_000,
  }));

  // These suites compact without naming a model, as a caller does that leaves
  // it to the router: this stands in for the router's default, a fake model.
  vi.doMock("../model-selection.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../model-selection.js")>()),
    resolveRunModelRef: (params: { provider?: string; model?: string }) => ({
      provider: params.provider?.trim() || "openai",
      model: params.model?.trim() || "fake-model",
    }),
  }));

  vi.doMock("../utils.js", () => ({
    resolveUserPath: vi.fn((p: string) => p),
  }));

  vi.doMock("../../infra/machine-name.js", () => ({
    getMachineDisplayName: vi.fn(async () => "machine"),
  }));

  vi.doMock("../../config/channel-capabilities.js", () => ({
    resolveChannelCapabilities: vi.fn(() => undefined),
  }));

  vi.doMock("../../utils/message-channel.js", async () => {
    const actual = await vi.importActual<typeof import("../../utils/message-channel.js")>(
      "../../utils/message-channel.js",
    );
    return {
      ...actual,
      normalizeMessageChannel: vi.fn(() => undefined),
    };
  });

  vi.doMock("../pi-embedded-helpers.js", () => ({
    ensureSessionHeader: vi.fn(async () => {}),
    validateAnthropicTurns: vi.fn((m: unknown[]) => m),
    validateGeminiTurns: vi.fn((m: unknown[]) => m),
  }));

  vi.doMock("../pi-project-settings.js", () => ({
    createPreparedEmbeddedPiSettingsManager: vi.fn(() => ({
      getGlobalSettings: vi.fn(() => ({})),
      getCompactionReserveTokens: getCompactionReserveTokensMock, // secret-scan-ok -- token budget getter
      getCompactionKeepRecentTokens: getCompactionKeepRecentTokensMock, // secret-scan-ok -- token budget getter
      applyOverrides: applyCompactionSettingsOverridesMock,
    })),
  }));

  vi.doMock("./sandbox-info.js", () => ({
    buildEmbeddedSandboxInfo: vi.fn(() => undefined),
  }));

  vi.doMock("./model.js", () => ({
    buildModelAliasLines: vi.fn(() => []),
    resolveModel: resolveModelMock,
    resolveModelAsync: vi.fn(async (provider: string, modelId: string, agentDir?: string, cfg?: unknown) =>
      resolveModelMock(provider, modelId, agentDir, cfg),
    ),
  }));

  vi.doMock("./session-manager-cache.js", () => ({
    prewarmSessionFile: vi.fn(async () => {}),
    trackSessionManagerAccess: vi.fn(),
  }));

  vi.doMock("./system-prompt.js", () => ({
    applySystemPromptOverrideToSession: vi.fn(),
    buildEmbeddedSystemPrompt: buildEmbeddedSystemPromptMock,
    createSystemPromptOverride: createSystemPromptOverrideMock,
  }));

  vi.doMock("./utils.js", () => ({
    describeUnknownError: vi.fn((err: unknown) => String(err)),
    mapThinkingLevel: vi.fn(() => "off"),
    resolveExecToolDefaults: vi.fn(() => undefined),
  }));

  const [compactModule, transcriptEvents, apiRegistry] = await Promise.all([
    import("./compact.js"),
    import("../../sessions/transcript-events.js"),
    import("../pi-api-registry.js"),
  ]);

  return {
    ...compactModule,
    getApiProvider: apiRegistry.getApiProvider,
    unregisterApiProviders: apiRegistry.unregisterApiProviders,
    onSessionTranscriptUpdate: transcriptEvents.onSessionTranscriptUpdate,
    resolveCompactionPolicySpy,
  };
}
