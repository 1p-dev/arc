import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  createHeadlessAgentSession: vi.fn(),
  sessionManagerOpen: vi.fn(),
  sessionManager: null as Record<string, unknown> | null,
  /** The handle the run registers, which a mid-turn message is steered through. */
  setActiveEmbeddedRun: vi.fn(),
}));

vi.mock("@earendil-works/pi-coding-agent", () => {
  class AuthStorage {}
  class DefaultResourceLoader {
    async reload() {}
  }
  class ModelRegistry {}
  return {
    AuthStorage,
    DefaultResourceLoader,
    ModelRegistry,
    SessionManager: {
      open: (...args: unknown[]) => hoisted.sessionManagerOpen(...args),
    },
  };
});

vi.mock("../../pi-agent-session.runtime.js", () => ({
  createHeadlessAgentSession: (...args: unknown[]) => hoisted.createHeadlessAgentSession(...args),
}));
vi.mock("../../../sessions/session-manager-open.js", () => ({
  openSessionManagerOffLoop: async (...args: unknown[]) => ({
    manager: hoisted.sessionManagerOpen(...args),
    path: "preloaded" as const,
    loopMs: 0,
  }),
}));
vi.mock("../../session-tool-result-guard-wrapper.js", () => ({
  guardSessionManager: () => hoisted.sessionManager,
}));
vi.mock("../../sandbox.js", () => ({
  resolveSandboxContext: async () => null,
}));
vi.mock("../../sandbox/runtime-status.js", () => ({
  resolveSandboxRuntimeStatus: () => ({
    agentId: "main",
    sessionKey: "agent:main:main",
    mainSessionKey: "agent:main:main",
    mode: "off",
    sandboxed: false,
    toolPolicy: { allow: [], deny: [], sources: { allow: { key: "" }, deny: { key: "" } } },
  }),
}));
vi.mock("../../pi-embedded-subscribe.js", () => ({
  subscribeEmbeddedPiSession: () => ({
    assistantTexts: [],
    toolMetas: [],
    unsubscribe: () => {},
    waitForCompactionRetry: async () => {},
    getMessagingToolSentTexts: () => [],
    getMessagingToolSentMediaUrls: () => [],
    getMessagingToolSentTargets: () => [],
    getSuccessfulCronAdds: () => 0,
    didSendViaMessagingTool: () => false,
    didSendDeterministicApprovalPrompt: () => false,
    getLastToolError: () => undefined,
    getUsageTotals: () => undefined,
    getCompactionCount: () => 0,
    isCompacting: () => false,
  }),
}));
vi.mock("../../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => undefined,
  initializeGlobalHookRunner: () => {},
}));
vi.mock("../../../infra/machine-name.js", () => ({
  getMachineDisplayName: async () => "test-host",
}));
vi.mock("../../../infra/net/undici-global-dispatcher.js", () => ({
  ensureGlobalUndiciEnvProxyDispatcher: () => {},
  ensureGlobalUndiciStreamTimeouts: () => {},
  ensureBoundCredentialGuard: () => {},
}));
vi.mock("../../bootstrap-files.js", () => ({
  makeBootstrapWarn: () => () => {},
  resolveBootstrapContextForRun: async () => ({ bootstrapFiles: [], contextFiles: [] }),
}));
vi.mock("../../skills.js", () => ({
  applySkillEnvOverrides: () => () => {},
  applySkillEnvOverridesFromSnapshot: () => () => {},
  resolveSkillsPromptForRun: () => "",
}));
vi.mock("../skills-runtime.js", () => ({
  resolveEmbeddedRunSkillEntries: () => ({ shouldLoadSkillEntries: false, skillEntries: undefined }),
}));
vi.mock("../context-engine-maintenance.js", () => ({
  runContextEngineMaintenance: async () => undefined,
}));
vi.mock("../../pi-project-settings.js", () => ({
  createPreparedEmbeddedPiSettingsManager: () => ({
    getCompactionReserveTokens: () => 16_384,
    getCompactionKeepRecentTokens: () => 20_000,
    getCompactionEnabled: () => false,
  }),
}));
vi.mock("../../pi-settings.js", () => ({
  applyPiAutoCompactionGuard: () => {},
  isPlayerOneManagedCompactionMode: () => false,
}));
vi.mock("../extensions.js", () => ({
  buildEmbeddedExtensionFactories: () => [],
}));
vi.mock("../../session-file-repair.js", () => ({
  repairSessionFileIfNeeded: async () => {},
  refreshAndPersistSessionFileRepairWatermark: async () => {},
}));
vi.mock("../session-manager-cache.js", () => ({
  prewarmSessionFile: async () => {},
  trackSessionManagerAccess: () => {},
}));
vi.mock("../session-manager-init.js", () => ({
  prepareSessionManagerForRun: async () => {},
}));
vi.mock("../../session-write-lock.js", () => ({
  acquireSessionWriteLock: async () => ({ release: async () => {} }),
  resolveSessionLockMaxHoldFromTimeout: () => 1,
}));
vi.mock("../tool-result-context-guard.js", () => ({
  installToolResultContextGuard: () => () => {},
}));
vi.mock("../wait-for-idle-before-flush.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../wait-for-idle-before-flush.js")>();
  return {
    resolveTeardownIdleWaitMs: actual.resolveTeardownIdleWaitMs,
    flushPendingToolResultsAfterIdle: async () => {},
  };
});
vi.mock("../runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runs.js")>()),
  setActiveEmbeddedRun: (...args: unknown[]) => hoisted.setActiveEmbeddedRun(...args),
  clearActiveEmbeddedRun: () => {},
  updateActiveEmbeddedRunSnapshot: () => {},
}));
vi.mock("./images.js", () => ({
  detectAndLoadPromptImages: async () => ({ images: [], detectedRefs: [], loadedCount: 0, skippedCount: 0 }),
  imageReferenceText: (prompt: string) => prompt,
  inboundImagePaths: () => [],
}));
vi.mock("../../system-prompt-params.js", () => ({
  buildSystemPromptParams: () => ({
    runtimeInfo: {},
    userTimezone: "UTC",
    userTime: "00:00",
    userTimeFormat: "24h",
  }),
}));
vi.mock("../../system-prompt-report.js", () => ({
  buildSystemPromptReport: () => undefined,
}));
vi.mock("../system-prompt.js", () => ({
  applySystemPromptOverrideToSession: () => {},
  buildEmbeddedSystemPrompt: () => "system prompt",
  createSystemPromptOverride: (prompt: string) => () => prompt,
}));
vi.mock("../extra-params.js", () => ({
  applyExtraParamsToAgent: () => {},
  resolveExtraParams: () => undefined,
}));
vi.mock("../../openai-ws-stream.js", () => ({
  createOpenAIWebSocketStreamFn: vi.fn(),
  OPENAI_WEBSOCKET_CACHE_CALL_TRANSPORT: { name: "openai-websocket", wholeRequestOptions: { transport: "sse" } },
  releaseWsSession: () => {},
}));
vi.mock("../../anthropic-payload-log.js", () => ({
  createAnthropicPayloadLogger: () => undefined,
}));
vi.mock("../../cache-trace.js", () => ({
  createCacheTrace: () => undefined,
}));
vi.mock("../../pi-tools.js", () => ({
  createPlayerOneCodingTools: () => [],
  resolveToolLoopDetectionConfig: () => undefined,
}));
vi.mock("../../pi-bundle-mcp-tools.js", () => ({
  createBundleMcpToolRuntime: async () => undefined,
}));
vi.mock("../../pi-bundle-lsp-runtime.js", () => ({
  createBundleLspToolRuntime: async () => undefined,
}));
vi.mock("../../../image-generation/runtime.js", () => ({
  generateImage: vi.fn(),
  listRuntimeImageGenerationProviders: () => [],
}));
vi.mock("../../model-selection.js", () => ({
  normalizeProviderId: (providerId?: string) => providerId?.trim().toLowerCase() ?? "",
  resolveDefaultModelForAgent: () => ({ provider: "anthropic", model: "claude-opus-4-6" }),
}));
vi.mock("../../anthropic-vertex-stream.js", () => ({
  createAnthropicVertexStreamFnForModel: vi.fn(),
}));
vi.mock("../../custom-api-registry.js", () => ({
  ensureCustomApiRegistered: () => {},
}));
vi.mock("../../model-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../model-auth.js")>()),
  resolveModelAuthMode: () => undefined,
}));
vi.mock("../../model-tool-support.js", () => ({
  supportsModelTools: () => true,
}));
vi.mock("../../ollama-stream.js", () => ({
  createConfiguredOllamaStreamFn: vi.fn(),
}));
vi.mock("../../owner-display.js", () => ({
  resolveOwnerDisplaySetting: () => ({
    ownerDisplay: undefined,
    ownerDisplaySecret: undefined,
  }),
}));
vi.mock("../../tool-fs-policy.js", () => ({
  resolveEffectiveToolFsWorkspaceOnly: () => false,
}));
vi.mock("../../tool-policy.js", () => ({
  normalizeToolName: (name: string) => name,
}));
vi.mock("../compaction-runtime-context.js", () => ({
  buildEmbeddedCompactionRuntimeContext: () => ({}),
}));
vi.mock("../compaction-safety-timeout.js", () => ({
  resolveCompactionTimeoutMs: () => undefined,
}));
vi.mock("../message-action-discovery-input.js", () => ({
  buildEmbeddedMessageActionDiscoveryInput: () => undefined,
}));
vi.mock("../model.js", () => ({
  buildModelAliasLines: () => [],
}));
vi.mock("../sandbox-info.js", () => ({
  buildEmbeddedSandboxInfo: () => undefined,
}));
vi.mock("../../pi-model-discovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../pi-model-discovery.js")>()),
  ensureRuntimeAuthForModel: async () => {},
}));

import { runEmbeddedAttempt } from "./attempt.js";

type TranscriptEntry = {
  type: "message";
  id: string;
  parentId: string | null;
  timestamp: string;
  message: AgentMessage;
};

function createInMemorySessionManager(initialMessages: AgentMessage[]) {
  const entries: TranscriptEntry[] = [];
  const byId = new Map<string, TranscriptEntry>();
  let nextId = 1;

  const appendMessage = (message: AgentMessage): string => {
    const id = `entry-${nextId++}`;
    const parentId = entries.length > 0 ? entries[entries.length - 1].id : null;
    const entry: TranscriptEntry = {
      type: "message",
      id,
      parentId,
      timestamp: new Date(1_765_231_200_000 + nextId * 1000).toISOString(),
      message,
    };
    entries.push(entry);
    byId.set(id, entry);
    return id;
  };

  for (const message of initialMessages) {
    appendMessage(message);
  }

  return {
    entries,
    getEntries: () => [...entries],
    getBranch: () => [...entries],
    getLeafId: () => (entries.length > 0 ? entries[entries.length - 1].id : null),
    getLeafEntry: () => (entries.length > 0 ? entries[entries.length - 1] : null),
    getEntry: (id: string) => byId.get(id),
    appendMessage,
    appendCustomEntry: vi.fn(),
    branch: vi.fn(),
    resetLeaf: vi.fn(),
    buildSessionContext: () => ({
      messages: entries.map((entry) => structuredClone(entry.message)),
    }),
  };
}

const anthropicModel = {
  id: "claude-opus-4-6",
  name: "Claude Opus 4.6",
  api: "anthropic-messages",
  provider: "anthropic",
  compat: {},
  contextWindow: 200_000,
  maxTokens: 16_384,
  input: ["text"],
} as unknown as Model<Api>;

describe("runEmbeddedAttempt: interrupted-turn closer runs before history repair (T-1208)", () => {
  const tempPaths: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    while (tempPaths.length > 0) {
      const target = tempPaths.pop();
      if (target) {
        await fs.rm(target, { recursive: true, force: true });
      }
    }
  });

  it("keeps out-of-order tool_result pairing repaired and consecutive user turns merged when closing a dangling user leaf", async () => {
    const orphanToolCallId = "toolu_019irNFDBNd519NbsUPPDdeC";
    const initialMessages: AgentMessage[] = [
      {
        role: "user",
        content: "Inspect both files.",
        timestamp: 1,
      },
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "toolu_01FirstCall", name: "read", arguments: { path: "a.ts" } },
          { type: "toolCall", id: orphanToolCallId, name: "read", arguments: { path: "b.ts" } },
        ],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-opus-4-6",
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: 2,
      } as AgentMessage,
      {
        role: "toolResult",
        toolCallId: "toolu_01FirstCall",
        toolName: "read",
        content: [{ type: "text", text: "contents of a.ts" }],
        isError: false,
        timestamp: 3,
      } as AgentMessage,
      // Mid-turn team-chat reply injected between tool result 1 and tool result 2.
      {
        role: "user",
        content: "[Team chat] mid-turn reply",
        timestamp: 4,
      },
      {
        role: "toolResult",
        toolCallId: orphanToolCallId,
        toolName: "read",
        content: [{ type: "text", text: "contents of b.ts" }],
        isError: false,
        timestamp: 5,
      } as AgentMessage,
      {
        role: "assistant",
        content: [{ type: "text", text: "Read both files." }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-opus-4-6",
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 6,
      } as AgentMessage,
      // Consecutive user turns followed by a dangling user leaf (e.g. after a limit refusal before any model call).
      {
        role: "user",
        content: "First consecutive user message",
        timestamp: 7,
      },
      {
        role: "user",
        content: "Second consecutive user message",
        timestamp: 8,
      },
      {
        role: "user",
        content: "Dangling user message refused by rate limit",
        timestamp: 9,
      },
    ];

    const sessionManager = createInMemorySessionManager(initialMessages);
    hoisted.sessionManager = sessionManager;
    hoisted.sessionManagerOpen.mockReturnValue(sessionManager);

    let capturedAtPrompt: AgentMessage[] | undefined;
    const state = {
      messages: sessionManager.buildSessionContext().messages,
      tools: [] as unknown[],
    };
    const fakeSession = {
      sessionId: "interrupted-turn-repair-session",
      get messages() {
        return state.messages;
      },
      isCompacting: false,
      isStreaming: false,
      agent: {
        state,
        streamFunction: vi.fn(),
        steeringQueue: { drain: () => [] },
        followUpQueue: { drain: () => [] },
        subscribe: () => () => {},
        replaceMessages: (messages: AgentMessage[]) => {
          state.messages = [...messages];
        },
        steer: vi.fn(),
      },
      prompt: async () => {
        capturedAtPrompt = structuredClone(state.messages);
        throw new Error("stop-after-capture");
      },
      abort: async () => {},
      dispose: () => {},
      steer: async () => {},
    };
    hoisted.createHeadlessAgentSession.mockResolvedValue({ session: fakeSession });

    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-interrupted-repair-ws-"));
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-interrupted-repair-agent-"));
    tempPaths.push(workspaceDir, agentDir);
    const sessionFile = path.join(workspaceDir, "interrupted-repair.jsonl");
    await fs.writeFile(sessionFile, "", "utf8");

    const result = await runEmbeddedAttempt({
      sessionId: "interrupted-turn-repair-session",
      sessionKey: "agent:main:main",
      sessionFile,
      workspaceDir,
      agentDir,
      config: {},
      prompt: "Retry after clearing the Claude limit",
      provider: "anthropic",
      modelId: "claude-opus-4-6",
      model: anthropicModel,
      authStorage: { hasConfiguredAuth: () => true } as never,
      modelRegistry: {
        authStorage: { hasConfiguredAuth: () => true },
        find: () => anthropicModel,
      } as never,
      thinkLevel: "off",
      timeoutMs: 10_000,
      runId: "run-after-limit-refusal",
      turnStartId: "turn-after-limit-refusal",
    });

    // The run's handle names its turn, which a limit counted per turn reads.
    expect(hoisted.setActiveEmbeddedRun).toHaveBeenCalledWith(
      "interrupted-turn-repair-session",
      expect.objectContaining({ runId: "run-after-limit-refusal", turnStartId: "turn-after-limit-refusal" }),
      "agent:main:main",
      undefined,
    );

    expect(capturedAtPrompt, `promptError=${String(result.promptError)}`).toBeDefined();
    const sent = capturedAtPrompt!;

    // 1. The assistant message with two tool calls must be immediately followed by BOTH toolResult blocks
    //    matching those two tool call IDs (with no intervening user message that would make Anthropic 400
    //    with "unexpected tool_use_id found in tool_result blocks").
    const extractToolCallIds = (msg: AgentMessage): string[] => {
      if (msg.role !== "assistant" || !Array.isArray(msg.content)) {
        return [];
      }
      return msg.content
        .filter(
          (block): block is { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> } =>
            typeof block === "object" &&
            block !== null &&
            "type" in block &&
            block.type === "toolCall" &&
            "id" in block &&
            typeof block.id === "string",
        )
        .map((block) => block.id);
    };
    const assistantToolIdx = sent.findIndex((msg) => extractToolCallIds(msg).length === 2);
    expect(assistantToolIdx).toBeGreaterThanOrEqual(0);
    const expectedToolCallIds = extractToolCallIds(sent[assistantToolIdx]);
    expect(expectedToolCallIds).toHaveLength(2);
    const immediateAfterToolCall = sent.slice(assistantToolIdx + 1, assistantToolIdx + 3);
    expect(immediateAfterToolCall.map((msg) => msg.role)).toEqual(["toolResult", "toolResult"]);
    expect(immediateAfterToolCall.map((msg) => (msg as { toolCallId?: string }).toolCallId)).toEqual(
      expectedToolCallIds,
    );

    // 2. Consecutive user turns must be merged (no adjacent user -> user pairs).
    for (let i = 1; i < sent.length; i += 1) {
      expect(
        !(sent[i - 1]?.role === "user" && sent[i]?.role === "user"),
        `found unmerged consecutive user messages at indices ${i - 1} and ${i}`,
      ).toBe(true);
    }

    // 3. The interrupted turn was closed with an assistant notice on disk, and the notice
    //    went through the normal history sanitization pipeline into the model-bound tail.
    const leaf = sessionManager.getLeafEntry();
    expect(leaf?.message.role).toBe("assistant");
    expect(JSON.stringify(leaf?.message)).toContain("Response interrupted");
    const lastBeforePrompt = sent.at(-1);
    expect(lastBeforePrompt).toBeDefined();
    expect(JSON.stringify(lastBeforePrompt)).toContain("Response interrupted");
    expect(JSON.stringify(lastBeforePrompt)).toContain("Dangling user message refused by rate limit");
  });
});
