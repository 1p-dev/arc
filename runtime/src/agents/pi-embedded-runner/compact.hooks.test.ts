import { resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ENGRAM_COMPLETION_ONLY_SYSTEM_PROMPT } from "../../engram/runtime-policy.js";
import { estimateCompactionImmutablePromptTokens } from "../compaction-boundaries.js";
import { resolveCompactionCharsPerToken } from "../compaction.js";
import { getCustomApiRegistrySourceId } from "../custom-api-registry.js";
import {
  applySkillEnvOverridesFromSnapshotMock,
  applySkillEnvOverridesMock,
  applyCompactionSettingsOverridesMock,
  assertEngramExecutionAdmissionMock,
  buildEmbeddedSystemPromptMock,
  contextEngineCompactMock,
  createBundleLspToolRuntimeMock,
  createBundleMcpToolRuntimeMock,
  createPlayerOneCodingToolsMock,
  createSystemPromptOverrideMock,
  createTestHarnessContextWrapperMock,
  ensureRuntimePluginsLoaded,
  estimateTokensMock,
  getSessionEntryMock,
  hookRunner,
  loadWorkspaceSkillEntriesMock,
  loadCompactHooksHarness,
  resolveBootstrapContextForRunMock,
  resolveContextEngineMock,
  resolveModelMock,
  resolveSandboxContextMock,
  resolveSkillsPromptForRunMock,
  resolveSessionAgentIdMock,
  resetCompactHooksHarnessMocks,
  sanitizeSessionHistoryMock,
  sessionAbortCompactionMock,
  sessionManagerRef,
  sessionMessages,
  sessionCompactImpl,
  triggerInternalHook,
} from "./compact.hooks.harness.js";

let compactEmbeddedPiSessionDirect: typeof import("./compact.js").compactEmbeddedPiSessionDirect;
let compactEmbeddedPiSession: typeof import("./compact.js").compactEmbeddedPiSession;
let compactTesting: typeof import("./compact.js").__testing;
let getApiProvider: typeof import("../pi-api-registry.js").getApiProvider;
let unregisterApiProviders: typeof import("../pi-api-registry.js").unregisterApiProviders;
let onSessionTranscriptUpdate: typeof import("../../sessions/transcript-events.js").onSessionTranscriptUpdate;
let embeddedLogger: typeof import("./logger.js").log;
let resolveCompactionPolicySpy: Awaited<ReturnType<typeof loadCompactHooksHarness>>["resolveCompactionPolicySpy"];

const TEST_SESSION_ID = "session-1";
const TEST_SESSION_KEY = "agent:main:session-1";
const TEST_SESSION_FILE = "/tmp/session.jsonl";
const TEST_WORKSPACE_DIR = "/tmp";
const TEST_CUSTOM_INSTRUCTIONS = "focus on decisions";
type SessionHookEvent = {
  type?: string;
  action?: string;
  sessionKey?: string;
  context?: Record<string, unknown>;
};
type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

function mockResolvedModel() {
  resolveModelMock.mockReset();
  resolveModelMock.mockReturnValue({
    model: { provider: "openai", api: "responses", id: "fake", input: [] },
    error: null,
    authStorage: { setRuntimeApiKey: vi.fn() },
    modelRegistry: {},
  });
}

function wrappedCompactionArgs(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: TEST_SESSION_ID,
    sessionKey: TEST_SESSION_KEY,
    sessionFile: TEST_SESSION_FILE,
    workspaceDir: TEST_WORKSPACE_DIR,
    customInstructions: TEST_CUSTOM_INSTRUCTIONS,
    enqueue: async <T>(task: () => Promise<T> | T) => await task(),
    ...overrides,
  };
}

const sessionHook = (action: string): SessionHookEvent | undefined =>
  triggerInternalHook.mock.calls.find((call) => {
    const event = call[0] as SessionHookEvent | undefined;
    return event?.type === "session" && event.action === action;
  })?.[0] as SessionHookEvent | undefined;

beforeAll(async () => {
  const loaded = await loadCompactHooksHarness();
  compactEmbeddedPiSessionDirect = loaded.compactEmbeddedPiSessionDirect;
  compactEmbeddedPiSession = loaded.compactEmbeddedPiSession;
  compactTesting = loaded.__testing;
  getApiProvider = loaded.getApiProvider;
  unregisterApiProviders = loaded.unregisterApiProviders;
  onSessionTranscriptUpdate = loaded.onSessionTranscriptUpdate;
  embeddedLogger = (await import("./logger.js")).log;
  resolveCompactionPolicySpy = loaded.resolveCompactionPolicySpy;
});

beforeEach(() => {
  resetCompactHooksHarnessMocks();
});

describe("compactEmbeddedPiSessionDirect hooks", () => {
  beforeEach(() => {
    ensureRuntimePluginsLoaded.mockReset();
    triggerInternalHook.mockClear();
    hookRunner.hasHooks.mockReset();
    hookRunner.runBeforeCompaction.mockReset();
    hookRunner.runAfterCompaction.mockReset();
    mockResolvedModel();
    sessionCompactImpl.mockReset();
    sessionCompactImpl.mockResolvedValue({
      summary: "summary",
      firstKeptEntryId: "entry-1",
      tokensBefore: 120,
      details: { ok: true },
    });
    sanitizeSessionHistoryMock.mockReset();
    sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
      return params.messages;
    });
    resolveSessionAgentIdMock.mockReset();
    resolveSessionAgentIdMock.mockReturnValue("main");
    estimateTokensMock.mockReset();
    estimateTokensMock.mockReturnValue(10);
    sessionAbortCompactionMock.mockReset();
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
    unregisterApiProviders(getCustomApiRegistrySourceId("ollama"));
  });

  it("checks the generation inside the transcript lock before direct transcript access", async () => {
    const beforeSessionAccess = vi.fn(async () => {
      throw new Error("session generation changed");
    });

    const result = await compactEmbeddedPiSessionDirect({
      sessionId: TEST_SESSION_ID,
      sessionKey: TEST_SESSION_KEY,
      sessionFile: TEST_SESSION_FILE,
      workspaceDir: TEST_WORKSPACE_DIR,
      beforeSessionAccess,
    });

    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringContaining("generation changed"),
    });
    expect(beforeSessionAccess).toHaveBeenCalledOnce();
    expect(sessionManagerRef.current).toBeUndefined();
    expect(sessionCompactImpl).not.toHaveBeenCalled();
  });

  it("bootstraps runtime plugins with the resolved workspace", async () => {
    // This assertion only cares about bootstrap wiring, so stop before the
    // rest of the compaction pipeline can pull in unrelated runtime surfaces.
    resolveModelMock.mockReturnValue({
      model: undefined,
      error: "stop after bootstrap",
      authStorage: { setRuntimeApiKey: vi.fn() },
      modelRegistry: {},
    } as never);

    await compactEmbeddedPiSessionDirect({
      sessionId: "session-1",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp/workspace",
    });

    expect(ensureRuntimePluginsLoaded).toHaveBeenCalledWith({
      config: undefined,
      workspaceDir: resolve("/tmp/workspace"),
    });
  });

  it("forwards gateway subagent binding opt-in during compaction bootstrap", async () => {
    // Coding-tool forwarding is covered elsewhere; this compaction test only
    // owns the runtime bootstrap wiring.
    resolveModelMock.mockReturnValue({
      model: undefined,
      error: "stop after bootstrap",
      authStorage: { setRuntimeApiKey: vi.fn() },
      modelRegistry: {},
    } as never);

    await compactEmbeddedPiSessionDirect({
      sessionId: "session-1",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp/workspace",
      allowGatewaySubagentBinding: true,
    });

    expect(ensureRuntimePluginsLoaded).toHaveBeenCalledWith({
      config: undefined,
      workspaceDir: resolve("/tmp/workspace"),
      allowGatewaySubagentBinding: true,
    });
  });

  it("keeps managed compaction base-promptless and free of ordinary runtime resources", async () => {
    const result = await compactEmbeddedPiSessionDirect(
      wrappedCompactionArgs({
        config: {
          agents: { defaults: { compaction: { mode: "safeguard" } } },
          skills: {
            entries: {
              goplaces: {
                enabled: false,
                apiKey: {
                  source: "file",
                  provider: "default",
                  id: "/disabled/goplaces/apiKey",
                },
              },
            },
          },
        },
      }),
    );

    expect(result.ok).toBe(true);
    expect(ensureRuntimePluginsLoaded).not.toHaveBeenCalled();
    expect(resolveBootstrapContextForRunMock).not.toHaveBeenCalled();
    expect(loadWorkspaceSkillEntriesMock).not.toHaveBeenCalled();
    expect(applySkillEnvOverridesMock).not.toHaveBeenCalled();
    expect(applySkillEnvOverridesFromSnapshotMock).not.toHaveBeenCalled();
    expect(resolveSkillsPromptForRunMock).not.toHaveBeenCalled();
    expect(createPlayerOneCodingToolsMock).not.toHaveBeenCalled();
    expect(createBundleMcpToolRuntimeMock).not.toHaveBeenCalled();
    expect(createBundleLspToolRuntimeMock).not.toHaveBeenCalled();
    expect(buildEmbeddedSystemPromptMock).not.toHaveBeenCalled();
    expect(createSystemPromptOverrideMock).toHaveBeenCalledWith("");
  });

  it("does not spawn host MCP or LSP bundles during compaction for a sandboxed session", async () => {
    resolveSandboxContextMock.mockResolvedValue({ enabled: true, workspaceDir: TEST_WORKSPACE_DIR });
    const sandboxedResult = await compactEmbeddedPiSessionDirect(
      wrappedCompactionArgs({
        config: { agents: { defaults: { compaction: { mode: "default" } } } },
      }),
    );
    expect(sandboxedResult.ok).toBe(true);
    expect(createBundleMcpToolRuntimeMock).not.toHaveBeenCalled();
    expect(createBundleLspToolRuntimeMock).not.toHaveBeenCalled();

    // Control: unsandboxed non-standalone compaction still builds bundle runtimes.
    resolveSandboxContextMock.mockResolvedValue(null);
    const unsandboxedResult = await compactEmbeddedPiSessionDirect(
      wrappedCompactionArgs({
        config: { agents: { defaults: { compaction: { mode: "default" } } } },
      }),
    );
    expect(unsandboxedResult.ok).toBe(true);
    expect(createBundleMcpToolRuntimeMock).toHaveBeenCalledTimes(1);
    expect(createBundleLspToolRuntimeMock).toHaveBeenCalledTimes(1);
  });

  it("rejects direct Engram compaction before runtime bootstrap without active admission", async () => {
    resolveSessionAgentIdMock.mockReturnValue("engram");
    assertEngramExecutionAdmissionMock.mockImplementation(() => {
      throw new Error("engram_coordinator_admission_required");
    });

    await expect(
      compactEmbeddedPiSessionDirect({
        sessionId: "engram-session-1",
        sessionKey: "agent:engram:sleep:test-memory:queue-1",
        sessionFile: "/tmp/engram-session.jsonl",
        workspaceDir: "/tmp/engram",
      }),
    ).rejects.toThrow("engram_coordinator_admission_required");

    expect(assertEngramExecutionAdmissionMock).toHaveBeenCalledWith({
      agentId: "engram",
      sessionKey: "agent:engram:sleep:test-memory:queue-1",
    });
    expect(ensureRuntimePluginsLoaded).not.toHaveBeenCalled();
  });

  it.each([
    ["verified canonical prompt", "canonical compact Engram"],
    ["completion-only fallback", ENGRAM_COMPLETION_ONLY_SYSTEM_PROMPT],
  ])("uses the Engram %s instead of building an ordinary compaction prompt", (_label, prompt) => {
    const buildOrdinary = vi.fn(() => "ordinary compact prompt");

    expect(
      compactTesting.resolveCompactionSystemPrompt({
        engramPromptBuild: {
          canonicalPromptAvailable: prompt !== ENGRAM_COMPLETION_ONLY_SYSTEM_PROMPT,
          systemPrompt: prompt,
        },
        buildOrdinary,
      }),
    ).toBe(prompt);
    expect(buildOrdinary).not.toHaveBeenCalled();
  });

  it("emits internal + plugin compaction hooks with counts", async () => {
    hookRunner.hasHooks.mockReturnValue(true);
    const originalMessages = sessionMessages.slice(1) as AgentMessage[];
    const currentMessages = sessionMessages.slice(1) as AgentMessage[];
    const beforeMetrics = compactTesting.buildBeforeCompactionHookMetrics({
      originalMessages,
      currentMessages,
      estimateTokensFn: estimateTokensMock as (message: AgentMessage) => number,
    });
    const { hookSessionKey, missingSessionKey } = await compactTesting.runBeforeCompactionHooks({
      hookRunner,
      sessionId: "session-1",
      sessionKey: "agent:main:session-1",
      sessionAgentId: "main",
      workspaceDir: "/tmp",
      messageProvider: "telegram",
      metrics: beforeMetrics,
    });
    await compactTesting.runAfterCompactionHooks({
      hookRunner,
      sessionId: "session-1",
      sessionAgentId: "main",
      hookSessionKey,
      missingSessionKey,
      workspaceDir: "/tmp",
      messageProvider: "telegram",
      messageCountAfter: 1,
      tokensAfter: 10,
      compactedCount: 1,
      sessionFile: "/tmp/session.jsonl",
      summaryLength: "summary".length,
      tokensBefore: 120,
      firstKeptEntryId: "entry-1",
    });

    expect(sessionHook("compact:before")).toMatchObject({
      type: "session",
      action: "compact:before",
    });
    const beforeContext = sessionHook("compact:before")?.context;
    const afterContext = sessionHook("compact:after")?.context;

    expect(beforeContext).toMatchObject({
      messageCount: 2,
      tokenCount: 20,
      messageCountOriginal: 2,
      tokenCountOriginal: 20,
    });
    expect(afterContext).toMatchObject({
      messageCount: 1,
      compactedCount: 1,
    });
    expect(afterContext?.compactedCount).toBe(
      (beforeContext?.messageCountOriginal as number) - (afterContext?.messageCount as number),
    );

    expect(hookRunner.runBeforeCompaction).toHaveBeenCalledWith(
      expect.objectContaining({
        messageCount: 2,
        tokenCount: 20,
      }),
      expect.objectContaining({ sessionKey: "agent:main:session-1", messageProvider: "telegram" }),
    );
    expect(hookRunner.runAfterCompaction).toHaveBeenCalledWith(
      {
        messageCount: 1,
        tokenCount: 10,
        compactedCount: 1,
        sessionFile: "/tmp/session.jsonl",
      },
      expect.objectContaining({ sessionKey: "agent:main:session-1", messageProvider: "telegram" }),
    );
  });

  it("uses sessionId as hook session key fallback when sessionKey is missing", async () => {
    hookRunner.hasHooks.mockReturnValue(true);
    const originalMessages = sessionMessages.slice(1) as AgentMessage[];
    const currentMessages = sessionMessages.slice(1) as AgentMessage[];
    const beforeMetrics = compactTesting.buildBeforeCompactionHookMetrics({
      originalMessages,
      currentMessages,
      estimateTokensFn: estimateTokensMock as (message: AgentMessage) => number,
    });
    const { hookSessionKey, missingSessionKey } = await compactTesting.runBeforeCompactionHooks({
      hookRunner,
      sessionId: "session-1",
      sessionAgentId: "main",
      workspaceDir: "/tmp",
      metrics: beforeMetrics,
    });
    await compactTesting.runAfterCompactionHooks({
      hookRunner,
      sessionId: "session-1",
      sessionAgentId: "main",
      hookSessionKey,
      missingSessionKey,
      workspaceDir: "/tmp",
      messageCountAfter: 1,
      tokensAfter: 10,
      compactedCount: 1,
      sessionFile: "/tmp/session.jsonl",
    });

    expect(sessionHook("compact:before")?.sessionKey).toBe("session-1");
    expect(sessionHook("compact:after")?.sessionKey).toBe("session-1");
    expect(hookRunner.runBeforeCompaction).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ sessionKey: "session-1" }),
    );
    expect(hookRunner.runAfterCompaction).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ sessionKey: "session-1" }),
    );
  });

  it("applies validated transcript before hooks even when it becomes empty", async () => {
    hookRunner.hasHooks.mockReturnValue(true);
    const beforeMetrics = compactTesting.buildBeforeCompactionHookMetrics({
      originalMessages: [],
      currentMessages: [],
      estimateTokensFn: estimateTokensMock as (message: AgentMessage) => number,
    });
    await compactTesting.runBeforeCompactionHooks({
      hookRunner,
      sessionId: "session-1",
      sessionKey: "agent:main:session-1",
      sessionAgentId: "main",
      workspaceDir: "/tmp",
      metrics: beforeMetrics,
    });

    const beforeContext = sessionHook("compact:before")?.context;
    expect(beforeContext).toMatchObject({
      messageCountOriginal: 0,
      tokenCountOriginal: 0,
      messageCount: 0,
      tokenCount: 0,
    });
  });
  it("emits a transcript update after successful compaction", async () => {
    const listener = vi.fn();
    const cleanup = onSessionTranscriptUpdate(listener);

    try {
      await compactTesting.runPostCompactionSideEffects({
        sessionKey: "agent:main:session-1",
        sessionFile: "  /tmp/session.jsonl  ",
      });

      expect(listener).toHaveBeenCalledTimes(1);
      // The push names its session, so no listener has to work it out from the
      // file path -- that fallback loads the combined session store and walks
      // every key in it (e4f684338, and the 0.3.201 shakedown's surviving
      // system-entry:tail hold). Canonical, so it is the key the resolver
      // would have returned.
      expect(listener).toHaveBeenCalledWith({
        sessionFile: "/tmp/session.jsonl",
        sessionKey: "agent:main:session-1",
      });
    } finally {
      cleanup();
    }
  });

  it("preserves tokensAfter when full-session context exceeds result.tokensBefore", async () => {
    estimateTokensMock.mockImplementation((message: unknown) => {
      const role = (message as { role?: string }).role;
      if (role === "user") {
        return 30;
      }
      if (role === "assistant") {
        return 20;
      }
      return 5;
    });
    const tokensAfter = compactTesting.estimateTokensAfterCompaction({
      messagesAfter: [{ role: "user", content: "kept ask" }] as AgentMessage[],
      fullSessionTokensBefore: 55,
      estimateTokensFn: estimateTokensMock as (message: AgentMessage) => number,
    });

    expect(tokensAfter).toBe(30);
  });

  it("includes immutable prompt occupancy in tokensAfter", () => {
    estimateTokensMock.mockReturnValue(30);
    const tokensAfter = compactTesting.estimateTokensAfterCompaction({
      messagesAfter: [{ role: "user", content: "kept ask" }] as AgentMessage[],
      immutablePromptTokens: 25,
      fullSessionTokensBefore: 100,
      estimateTokensFn: estimateTokensMock as (message: AgentMessage) => number,
    });

    expect(tokensAfter).toBe(55);
  });

  it("treats pre-compaction token estimation failures as a no-op sanity check", async () => {
    estimateTokensMock.mockImplementation((message: unknown) => {
      const role = (message as { role?: string }).role;
      if (role === "assistant") {
        throw new Error("legacy message");
      }
      if (role === "user") {
        return 30;
      }
      return 5;
    });
    const beforeMetrics = compactTesting.buildBeforeCompactionHookMetrics({
      originalMessages: sessionMessages as AgentMessage[],
      currentMessages: sessionMessages as AgentMessage[],
      estimateTokensFn: estimateTokensMock as (message: AgentMessage) => number,
    });
    const tokensAfter = compactTesting.estimateTokensAfterCompaction({
      messagesAfter: [{ role: "user", content: "kept ask" }] as AgentMessage[],
      fullSessionTokensBefore: 0,
      estimateTokensFn: estimateTokensMock as (message: AgentMessage) => number,
    });

    expect(beforeMetrics.tokenCountOriginal).toBeUndefined();
    expect(beforeMetrics.tokenCountBefore).toBeUndefined();
    expect(tokensAfter).toBe(30);
  });

  it("skips compaction when the transcript only contains boilerplate replies and tool output", async () => {
    const messages = [
      { role: "user", content: "<b>HEARTBEAT_OK</b>", timestamp: 1 },
      {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "exec",
        content: [{ type: "text", text: "checked" }],
        isError: false,
        timestamp: 2,
      },
    ] as AgentMessage[];

    expect(compactTesting.containsRealConversationMessages(messages)).toBe(false);
  });

  it("skips compaction when the transcript only contains heartbeat boilerplate and reasoning blocks", async () => {
    const messages = [
      { role: "user", content: "<b>HEARTBEAT_OK</b>", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "checking" }],
        timestamp: 2,
      },
    ] as AgentMessage[];

    expect(compactTesting.containsRealConversationMessages(messages)).toBe(false);
  });

  it("does not treat assistant-only tool-call blocks as meaningful conversation", () => {
    expect(
      compactTesting.hasMeaningfulConversationContent({
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "exec", arguments: {} }],
      } as AgentMessage),
    ).toBe(false);
  });

  it("counts tool output as real only when a meaningful user ask exists in the lookback window", () => {
    const heartbeatToolResultWindow = [
      { role: "user", content: "<b>HEARTBEAT_OK</b>" },
      {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "exec",
        content: [{ type: "text", text: "checked" }],
      },
    ] as AgentMessage[];
    expect(compactTesting.hasRealConversationContent(heartbeatToolResultWindow[1], heartbeatToolResultWindow, 1)).toBe(
      false,
    );

    const realAskToolResultWindow = [
      { role: "assistant", content: "NO_REPLY" },
      { role: "user", content: "please inspect the failing PR" },
      {
        role: "toolResult",
        toolCallId: "t2",
        toolName: "exec",
        content: [{ type: "text", text: "checked" }],
      },
    ] as AgentMessage[];
    expect(compactTesting.hasRealConversationContent(realAskToolResultWindow[2], realAskToolResultWindow, 2)).toBe(
      true,
    );
  });

  it("registers the Ollama api provider before compaction", async () => {
    resolveModelMock.mockReturnValue({
      model: {
        provider: "ollama",
        api: "ollama",
        id: "qwen3:8b",
        input: ["text"],
        baseUrl: "http://127.0.0.1:11434",
        headers: { Authorization: "Bearer ollama-cloud" },
      },
      error: null,
      authStorage: { setRuntimeApiKey: vi.fn() },
      modelRegistry: {},
    } as never);
    sessionCompactImpl.mockImplementation(async () => {
      expect(getApiProvider("ollama" as Parameters<typeof getApiProvider>[0])).toBeDefined();
      return {
        summary: "summary",
        firstKeptEntryId: "entry-1",
        tokensBefore: 120,
        details: { ok: true },
      };
    });

    const result = await compactEmbeddedPiSessionDirect({
      sessionId: "session-1",
      sessionKey: "agent:main:session-1",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      customInstructions: "focus on decisions",
    });

    expect(result.ok, JSON.stringify(result)).toBe(true);
  });

  it("binds the exact operation id only while session.compact is active", async () => {
    const clearOperationId = vi.fn();
    const bindOperationId = vi.fn(() => clearOperationId);
    compactTesting.setActiveCompactionOperationIdForTest(bindOperationId);
    sessionCompactImpl.mockImplementation(async () => {
      expect(bindOperationId).toHaveBeenCalledWith(expect.anything(), "run-1:diag-1", {
        forcedFirstKeptEntryId: undefined,
        compactorSourceUntrusted: false,
        keptPartMinimumTokens: 20_000, // secret-scan-ok -- token count
      });
      expect(clearOperationId).not.toHaveBeenCalled();
      return {
        summary: "summary",
        firstKeptEntryId: "entry-1",
        tokensBefore: 120,
        details: { ok: true },
      };
    });

    try {
      const result = await compactEmbeddedPiSessionDirect({
        sessionId: "session-1",
        runId: "run-1",
        diagId: "diag-1",
        sessionKey: "agent:main:session-1",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(clearOperationId).toHaveBeenCalledOnce();
    } finally {
      compactTesting.setActiveCompactionOperationIdForTest();
    }
  });

  it("attaches the isolated compactor call to the harness session and run", async () => {
    sessionCompactImpl.mockImplementation(async () => {
      expect(createTestHarnessContextWrapperMock).toHaveBeenCalledWith(expect.any(Function), {
        sessionKey: TEST_SESSION_KEY,
        runId: "run-1",
      });
      return {
        summary: "summary",
        firstKeptEntryId: "entry-1",
        tokensBefore: 120,
        details: { ok: true },
      };
    });

    const result = await compactEmbeddedPiSessionDirect({
      sessionId: TEST_SESSION_ID,
      runId: "run-1",
      sessionKey: TEST_SESSION_KEY,
      sessionFile: TEST_SESSION_FILE,
      workspaceDir: TEST_WORKSPACE_DIR,
    });

    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(createTestHarnessContextWrapperMock).toHaveBeenCalledOnce();
  });

  it("clears the in-flight compaction mark even when compaction throws", async () => {
    // The registry's whole risk is a mark that never clears: it would pin a
    // "compacting" indicator on an idle session. The clear lives in a finally
    // precisely so success, refusal, failure and THROW all clear it.
    const { isSessionCompacting, resetCompactingSessionsForTest } = await import("../../gateway/session-activity.js");
    resetCompactingSessionsForTest();
    const sessionKey = "agent:main:aa:throwing-compaction";
    sanitizeSessionHistoryMock.mockImplementation(async () => {
      throw new Error("sanitise exploded mid-compaction");
    });

    const result = await compactEmbeddedPiSessionDirect({
      sessionId: "session-throw",
      runId: "session-throw",
      diagId: "manual-throw",
      sessionKey,
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      trigger: "manual",
      force: true,
      tokenBudget: 32_000,
    });

    expect(result.compacted).toBe(false);
    expect(isSessionCompacting(sessionKey)).toBe(false);
  });

  it("binds the canonical session key so the live activity can be routed", async () => {
    // The emission alone is not enough: clients filter agent events by EXACT
    // session key. On the manual path runId is the session id, which no chat
    // run registered, so the runtime fell back to a store lookup returning the
    // agent-REQUEST form ("aa:<chatId>") and every frame was silently
    // discarded -- wire-measured emitted=2, routableToSession=0. Registering
    // the canonical key makes the resolver's first branch hit instead.
    const { getAgentRunContext } = await import("../../infra/agent-events.js");
    const branch = [
      {
        type: "message",
        id: "turn-1-user",
        parentId: null,
        timestamp: 1,
        message: { role: "user", content: "first request", timestamp: 1 },
      },
      {
        type: "message",
        id: "turn-1-assistant",
        parentId: "turn-1-user",
        timestamp: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "first answer" }],
          stopReason: "stop",
          timestamp: 2,
        },
      },
      {
        type: "message",
        id: "turn-2-user",
        parentId: "turn-1-assistant",
        timestamp: 3,
        message: { role: "user", content: "second request", timestamp: 3 },
      },
      {
        type: "message",
        id: "turn-2-assistant",
        parentId: "turn-2-user",
        timestamp: 4,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "second answer" }],
          stopReason: "stop",
          timestamp: 4,
        },
      },
    ];
    sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
      Object.assign(sessionManagerRef.current ?? {}, {
        getBranch: vi.fn(() => branch),
      });
      return params.messages;
    });
    sessionCompactImpl.mockResolvedValue({
      summary: "summary",
      firstKeptEntryId: "turn-2-user",
      tokensBefore: 120,
      details: { ok: true },
    });

    const result = await compactEmbeddedPiSessionDirect({
      sessionId: "session-canonical",
      runId: "session-canonical",
      diagId: "manual-routing",
      sessionKey: "agent:main:aa:canonical-chat-id",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      trigger: "manual",
      force: true,
      tokenBudget: 32_000,
    });

    expect(result.ok, JSON.stringify(result)).toBe(true);
    // The FULL key, prefix intact -- not the "aa:<chatId>" request form.
    expect(getAgentRunContext("session-canonical")?.sessionKey).toBe("agent:main:aa:canonical-chat-id");
  });

  it.each([
    ["the agent's own request is recorded as the agent's", "agent" as const, "agent", undefined, undefined, undefined],
    ["the runtime's own decision stays the runtime's", undefined, "auto", undefined, undefined, undefined],
    // The compaction service only latches; the executor writes who asked (compaction-request.ts).
    [
      "the operator's request is recorded as the operator's, with who asked",
      "user" as const,
      "user",
      "operator-1",
      undefined,
      undefined,
    ],
    // What started it, for the session's list of compactions (gateway/compaction-report-facts.ts).
    ["the runtime's own decision carries why it asked", undefined, "auto", undefined, "trigger" as const, "trigger"],
    [
      "no cause is recorded for a request someone made",
      "agent" as const,
      "agent",
      undefined,
      "trigger" as const,
      undefined,
    ],
  ])(
    "on the in-run path, %s on the episode's requested entry",
    async (_rule, requestSource, recorded, requestedBy, autoCause, recordedCause) => {
      // oc_subagents action compact reaches this executor through run.ts with
      // the same trigger as every in-run compaction; only who asked differs.
      const status = await import("../compaction-status.js");
      const writeLive = vi.mocked(status.appendCompactionStatusToLiveSession);
      writeLive.mockClear();
      const turn = (n: number, parentId: string | null) => [
        {
          type: "message",
          id: `turn-${n}-user`,
          parentId,
          timestamp: n * 2 - 1,
          message: { role: "user", content: `request ${n}`, timestamp: n * 2 - 1 },
        },
        {
          type: "message",
          id: `turn-${n}-assistant`,
          parentId: `turn-${n}-user`,
          timestamp: n * 2,
          message: {
            role: "assistant",
            content: [{ type: "text", text: `answer ${n}` }],
            stopReason: "stop",
            timestamp: n * 2,
          },
        },
      ];
      const branch = [...turn(1, null), ...turn(2, "turn-1-assistant")];
      sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
        Object.assign(sessionManagerRef.current ?? {}, { getBranch: vi.fn(() => branch) });
        return params.messages;
      });
      sessionCompactImpl.mockResolvedValue({
        summary: "summary",
        firstKeptEntryId: "turn-2-user",
        tokensBefore: 120,
        details: { ok: true },
      });

      const result = await compactEmbeddedPiSessionDirect({
        sessionId: "session-agent-request",
        runId: "run-agent-request",
        diagId: "agent-request",
        sessionKey: "agent:main:aa:agent-request",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        trigger: "local_player_one",
        ...(requestSource ? { requestSource } : {}),
        ...(requestedBy ? { requestedBy } : {}),
        ...(autoCause ? { autoCause } : {}),
        force: true,
        tokenBudget: 32_000,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      const requested = writeLive.mock.calls.map(([params]) => params).find((params) => params.state === "requested");
      expect(requested).toMatchObject({
        trigger: "local_player_one",
        request: { requestSource: recorded, ...(requestedBy ? { requestedBy } : {}) },
      });
      expect(requested?.request?.autoCause).toBe(recordedCause);
    },
  );

  it("records an overflow's compaction as a request that did not fit when the caller names no cause", async () => {
    const status = await import("../compaction-status.js");
    const writeLive = vi.mocked(status.appendCompactionStatusToLiveSession);
    writeLive.mockClear();
    const branch = [
      {
        type: "message",
        id: "turn-1-user",
        parentId: null,
        timestamp: 1,
        message: { role: "user", content: "request 1", timestamp: 1 },
      },
      {
        type: "message",
        id: "turn-1-assistant",
        parentId: "turn-1-user",
        timestamp: 2,
        message: { role: "assistant", content: [{ type: "text", text: "answer 1" }], stopReason: "stop", timestamp: 2 },
      },
      {
        type: "message",
        id: "turn-2-user",
        parentId: "turn-1-assistant",
        timestamp: 3,
        message: { role: "user", content: "request 2", timestamp: 3 },
      },
    ];
    sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
      Object.assign(sessionManagerRef.current ?? {}, { getBranch: vi.fn(() => branch) });
      return params.messages;
    });
    sessionCompactImpl.mockResolvedValue({
      summary: "summary",
      firstKeptEntryId: "turn-2-user",
      tokensBefore: 120,
      details: { ok: true },
    });

    await compactEmbeddedPiSessionDirect({
      sessionId: "session-overflow",
      runId: "run-overflow",
      diagId: "overflow",
      sessionKey: "agent:main:aa:overflow",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      trigger: "overflow",
      force: true,
      tokenBudget: 32_000,
    });

    const requested = writeLive.mock.calls.map(([params]) => params).find((params) => params.state === "requested");
    expect(requested?.request).toMatchObject({ requestSource: "auto", autoCause: "overflow" });
  });

  it("passes due pre-compaction pins to the completed notice on asked-for and unreminded auto compactions, and omits them when reminded", async () => {
    const status = await import("../compaction-status.js");
    const writeLive = vi.mocked(status.appendCompactionStatusToLiveSession);
    const duePin = {
      id: "file:a1b2c3d4",
      kind: "file" as const,
      value: "arc/WORKING.md",
      by: { operator: true as const },
      at: 1_000,
      triggers: ["pre-compaction" as const],
    };
    const baseBranch = [
      {
        type: "message",
        id: "t1-u",
        parentId: null,
        timestamp: 1,
        message: { role: "user", content: "request 1", timestamp: 1 },
      },
      {
        type: "message",
        id: "t1-a",
        parentId: "t1-u",
        timestamp: 2,
        message: { role: "assistant", content: [{ type: "text", text: "answer 1" }], stopReason: "stop", timestamp: 2 },
      },
      {
        type: "message",
        id: "t2-u",
        parentId: "t1-a",
        timestamp: 3,
        message: { role: "user", content: "request 2", timestamp: 3 },
      },
      {
        type: "message",
        id: "t2-a",
        parentId: "t2-u",
        timestamp: 4,
        message: { role: "assistant", content: [{ type: "text", text: "answer 2" }], stopReason: "stop", timestamp: 4 },
      },
    ];
    const remindedBranch = [
      baseBranch[0],
      baseBranch[1],
      {
        type: "message",
        id: "n-80",
        parentId: "t1-a",
        timestamp: 2.5,
        message: {
          role: "user",
          content: "[system] [Context notice]",
          playerOneSystem: {
            type: "context-notice",
            severity: "info",
            forwardToModel: true,
            data: { mark: 80, triggeredPins: [duePin.id] },
          },
        },
      },
      { ...baseBranch[2], parentId: "n-80" },
      baseBranch[3],
    ];
    sessionCompactImpl.mockResolvedValue({
      summary: "summary",
      firstKeptEntryId: "t2-u",
      tokensBefore: 120,
      details: { ok: true },
    });

    const runCase = async (opts: {
      requestSource: "user" | "agent" | "auto";
      trigger: "manual" | "local_player_one";
      branch: unknown[];
      confirmedPins?: string[];
    }) => {
      writeLive.mockClear();
      getSessionEntryMock.mockReturnValue({
        sessionId: "session-due-pins",
        pins: [duePin],
        loadedTools: ["journal"],
      });
      sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
        Object.assign(sessionManagerRef.current ?? {}, { getBranch: vi.fn(() => opts.branch) });
        return params.messages;
      });
      const result = await compactEmbeddedPiSessionDirect({
        sessionId: "session-due-pins",
        runId: `run-${opts.requestSource}`,
        diagId: `diag-${opts.requestSource}`,
        sessionKey: "agent:main:aa:due-pins",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        trigger: opts.trigger,
        requestSource: opts.requestSource,
        ...(opts.confirmedPins ? { confirmedPins: opts.confirmedPins } : {}),
        force: true,
        tokenBudget: 32_000,
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      return writeLive.mock.calls.map(([params]) => params).find((params) => params.state === "completed");
    };

    // Asked-for (user /compact or button): names due pins even if an 80% notice existed earlier.
    const userCompleted = await runCase({ requestSource: "user", trigger: "manual", branch: remindedBranch });
    expect(userCompleted?.duePreCompactionPins).toEqual([duePin]);

    // Asked-for (agent oc_subagents compact) after confirming its pins at the gate: omits confirmed pins.
    const agentConfirmed = await runCase({
      requestSource: "agent",
      trigger: "local_player_one",
      branch: baseBranch,
      confirmedPins: [duePin.id],
    });
    expect(agentConfirmed?.duePreCompactionPins).toBeUndefined();

    // Asked-for (agent) with an unconfirmed pin: still names it.
    const agentUnconfirmed = await runCase({
      requestSource: "agent",
      trigger: "local_player_one",
      branch: baseBranch,
    });
    expect(agentUnconfirmed?.duePreCompactionPins).toEqual([duePin]);

    // Auto with no reminder (lowered ceiling or idle): names due pins.
    const autoUnreminded = await runCase({ requestSource: "auto", trigger: "local_player_one", branch: baseBranch });
    expect(autoUnreminded?.duePreCompactionPins).toEqual([duePin]);

    // Auto with an 80% reminder followed by an assistant reply: omits due pins.
    const autoReminded = await runCase({ requestSource: "auto", trigger: "local_player_one", branch: remindedBranch });
    expect(autoReminded?.duePreCompactionPins).toBeUndefined();
  });

  it("emits the live compaction activity from the manual direct path", async () => {
    // A manual /compact takes THIS path, not the in-run one. The 2026-08-08
    // liveness work missed it, so the durable notice appeared with no banner
    // and no activity bars until a reload. Every outcome must pair one start
    // with one terminal end so the indicator can never latch.
    const { onAgentEvent } = await import("../../infra/agent-events.js");
    const seen: Array<{ phase?: string; completed?: boolean }> = [];
    const unsubscribe = onAgentEvent((event) => {
      if (event.stream === "compaction") {
        seen.push(event.data as { phase?: string; completed?: boolean });
      }
    });
    const branch = [
      {
        type: "message",
        id: "turn-1-user",
        parentId: null,
        timestamp: 1,
        message: { role: "user", content: "first request", timestamp: 1 },
      },
      {
        type: "message",
        id: "turn-1-assistant",
        parentId: "turn-1-user",
        timestamp: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "first answer" }],
          stopReason: "stop",
          timestamp: 2,
        },
      },
      {
        type: "message",
        id: "turn-2-user",
        parentId: "turn-1-assistant",
        timestamp: 3,
        message: { role: "user", content: "second request", timestamp: 3 },
      },
      {
        type: "message",
        id: "turn-2-assistant",
        parentId: "turn-2-user",
        timestamp: 4,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "second answer" }],
          stopReason: "stop",
          timestamp: 4,
        },
      },
    ];
    sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
      Object.assign(sessionManagerRef.current ?? {}, {
        getBranch: vi.fn(() => branch),
      });
      return params.messages;
    });
    sessionCompactImpl.mockResolvedValue({
      summary: "summary",
      firstKeptEntryId: "turn-2-user",
      tokensBefore: 120,
      details: { ok: true },
    });

    try {
      const result = await compactEmbeddedPiSessionDirect({
        sessionId: "session-1",
        runId: "run-1",
        diagId: "manual-live-signal",
        sessionKey: "agent:main:session-1",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        trigger: "manual",
        force: true,
        tokenBudget: 32_000,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      const phases = seen.map((event) => event.phase);
      expect(phases[0]).toBe("start");
      expect(phases.at(-1)).toBe("end");
      // Exactly one start and one end -- a skip or retry must never stack them.
      expect(phases.filter((phase) => phase === "start")).toHaveLength(1);
      expect(phases.filter((phase) => phase === "end")).toHaveLength(1);
      expect(seen.at(-1)?.completed).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  it("hands a single-turn thread to pi's intra-turn cut instead of refusing", async () => {
    // A background run is one kickoff message followed by tool calls with no
    // further external input, so it is exactly ONE turn. Player One's cuts land on
    // turn boundaries, so it has none to offer and used to refuse with
    // newest_turn_exceeds_model_window -- permanently, since the condition can
    // never improve. Pi's findCutPoint can split the turn, so the fix is to
    // bind NO forced cut and let it decide.
    const bigText = "x".repeat(400_000);
    const branch = [
      {
        type: "message",
        id: "job-kickoff",
        parentId: null,
        timestamp: 1,
        message: { role: "user", content: "run the long job", timestamp: 1 },
      },
      {
        type: "message",
        id: "call-1",
        parentId: "job-kickoff",
        timestamp: 2,
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "c1", name: "exec", arguments: {} }],
          stopReason: "toolUse",
          timestamp: 2,
        },
      },
      {
        type: "message",
        id: "result-1",
        parentId: "call-1",
        timestamp: 3,
        message: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "exec",
          content: [{ type: "text", text: bigText }],
          timestamp: 3,
        },
      },
    ];
    sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
      Object.assign(sessionManagerRef.current ?? {}, {
        getBranch: vi.fn(() => branch),
      });
      return params.messages;
    });
    sessionCompactImpl.mockResolvedValue({
      summary: "summary",
      firstKeptEntryId: "call-1",
      tokensBefore: 120,
      details: { ok: true },
    });
    const clearOperationId = vi.fn();
    const bindOperationId = vi.fn(
      (_sessionManager: unknown, _operationId: string, _opts?: { forcedFirstKeptEntryId?: string }) => clearOperationId,
    );
    compactTesting.setActiveCompactionOperationIdForTest(bindOperationId);

    try {
      const result = await compactEmbeddedPiSessionDirect({
        sessionId: "session-1",
        runId: "run-1",
        diagId: "single-turn",
        sessionKey: "agent:main:session-1",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        trigger: "manual",
        force: true,
        tokenBudget: 32_000,
      });

      // It compacts rather than skipping.
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result.compacted).toBe(true);
      // No forced cut: pi owns the cut point, which is what lets it split.
      const bindArgs = bindOperationId.mock.calls[0]?.[2] as { forcedFirstKeptEntryId?: string } | undefined;
      expect(bindArgs?.forcedFirstKeptEntryId).toBeUndefined();
    } finally {
      compactTesting.setActiveCompactionOperationIdForTest();
    }
  });

  it("hands the policy the immutable prompt in the compacting family's tokens, not in bytes", async () => {
    // private-repo/1p/plans/compaction/: this call site passed Buffer.byteLength(systemPrompt)
    // as immutablePromptTokens -- a byte count as a token count -- and the
    // resolver ate the window before any history was considered.
    const systemPrompt = "x".repeat(4_000);
    buildEmbeddedSystemPromptMock.mockReturnValue(systemPrompt);
    const branch = [
      {
        type: "message",
        id: "turn-1-user",
        parentId: null,
        timestamp: 1,
        message: { role: "user", content: "first request", timestamp: 1 },
      },
      {
        type: "message",
        id: "turn-1-assistant",
        parentId: "turn-1-user",
        timestamp: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "first answer" }],
          stopReason: "stop",
          timestamp: 2,
        },
      },
      {
        type: "message",
        id: "turn-2-user",
        parentId: "turn-1-assistant",
        timestamp: 3,
        message: { role: "user", content: "second request", timestamp: 3 },
      },
      {
        type: "message",
        id: "turn-2-assistant",
        parentId: "turn-2-user",
        timestamp: 4,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "second answer" }],
          stopReason: "stop",
          timestamp: 4,
        },
      },
    ];
    sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
      Object.assign(sessionManagerRef.current ?? {}, {
        getBranch: vi.fn(() => branch),
      });
      return params.messages;
    });
    sessionCompactImpl.mockResolvedValue({
      summary: "summary",
      firstKeptEntryId: "turn-2-user",
      tokensBefore: 120,
      details: { ok: true },
    });
    resolveCompactionPolicySpy.mockClear();

    const result = await compactEmbeddedPiSessionDirect({
      sessionId: "session-1",
      runId: "run-1",
      diagId: "prompt-currency",
      sessionKey: "agent:main:session-1",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      trigger: "manual",
      force: true,
      tokenBudget: 32_000,
    });

    expect(result.ok, JSON.stringify(result)).toBe(true);
    const handed = resolveCompactionPolicySpy.mock.calls.at(-1)?.[0];
    expect(handed).toBeDefined();
    const expected = estimateCompactionImmutablePromptTokens({
      systemPrompt,
      tools: [],
      charsPerToken: resolveCompactionCharsPerToken({ provider: "openai", id: "fake" }),
    });
    expect(handed?.immutablePromptTokens).toBe(expected);
    expect(handed?.immutablePromptTokens).toBeLessThan(Buffer.byteLength(systemPrompt, "utf8"));
    // The harness session carries no measuring model: an absent verdict is trusted.
    expect(handed?.observedMeasurementTrusted).toBe(true);
  });

  it("sizes the cut with the provider's own prefix count when the path cannot estimate one", async () => {
    // old tracker #634. On the managed path `systemPromptOverride()` is the
    // compactor's base-promptless prompt with tools shed, so the estimate is
    // structurally 0 -- as it was before #630's fix too, since the byte count
    // of "" is also 0. The cross-family residual used to be the only non-zero
    // source and it was wrong by ~4x. The provider's count of the first
    // request is exact and in the agent's own tokeniser: all of it, the
    // uncached input as well as the cache write.
    const assistant = sessionMessages.find((message) => (message as { role?: string }).role === "assistant") as {
      usage?: unknown;
    };
    assistant.usage = { input: 10, output: 20, cacheRead: 0, cacheWrite: 35_248 };
    const branch = [
      {
        type: "message",
        id: "turn-1-user",
        parentId: null,
        timestamp: 1,
        message: { role: "user", content: "first request", timestamp: 1 },
      },
      {
        type: "message",
        id: "turn-1-assistant",
        parentId: "turn-1-user",
        timestamp: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "first answer" }],
          stopReason: "stop",
          timestamp: 2,
        },
      },
      {
        type: "message",
        id: "turn-2-user",
        parentId: "turn-1-assistant",
        timestamp: 3,
        message: { role: "user", content: "second request", timestamp: 3 },
      },
      {
        type: "message",
        id: "turn-2-assistant",
        parentId: "turn-2-user",
        timestamp: 4,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "second answer" }],
          stopReason: "stop",
          timestamp: 4,
        },
      },
    ];
    sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
      Object.assign(sessionManagerRef.current ?? {}, { getBranch: vi.fn(() => branch) });
      return params.messages;
    });
    sessionCompactImpl.mockResolvedValue({
      summary: "summary",
      firstKeptEntryId: "turn-2-user",
      tokensBefore: 120,
      details: { ok: true },
    });
    resolveCompactionPolicySpy.mockClear();

    const result = await compactEmbeddedPiSessionDirect({
      ...wrappedCompactionArgs({
        config: { agents: { defaults: { compaction: { mode: "safeguard" } } } },
      }),
      trigger: "manual",
      force: true,
      tokenBudget: 32_000,
    });

    expect(result.ok, JSON.stringify(result)).toBe(true);
    const handed = resolveCompactionPolicySpy.mock.calls.at(-1)?.[0];
    expect(handed?.immutablePromptTokens).toBe(35_258);
    // The managed prompt really is empty: the estimate alone would be 0.
    expect(createSystemPromptOverrideMock).toHaveBeenCalledWith("");
  });

  it("ignores stale accumulated currentTokenCount on an already-poisoned row so compaction heals instead of refusing", async () => {
    // Repro of an already-poisoned sessions.db row from T-1211: totalTokensFresh
    // is false while input+cacheRead+cacheWrite holds an 11.5M multi-call sum.
    // On the next turn, fallback compaction passes 11,548,729 as currentTokenCount.
    // Compaction must ignore that stale projection instead of computing
    // immutablePrompt = 11.5M - transcript and refusing with base_prompt_exceeds_model_window.
    getSessionEntryMock.mockReturnValue({
      sessionId: TEST_SESSION_ID,
      updatedAt: Date.now(),
      totalTokens: undefined,
      totalTokensFresh: false,
      inputTokens: 250,
      outputTokens: 449_485,
      lastCallOutputTokens: 0,
      cacheRead: 11_317_345,
      cacheWrite: 231_134,
      usageModelProvider: "anthropic",
      usageModel: "claude-opus-5-5",
      contextTokens: 1_000_000,
    });
    const assistant = sessionMessages.find((message) => (message as { role?: string }).role === "assistant") as {
      usage?: unknown;
    };
    assistant.usage = { input: 10, output: 20, cacheRead: 0, cacheWrite: 35_248 };
    const branch = [
      {
        type: "message",
        id: "turn-1-user",
        parentId: null,
        timestamp: 1,
        message: { role: "user", content: "first request", timestamp: 1 },
      },
      {
        type: "message",
        id: "turn-1-assistant",
        parentId: "turn-1-user",
        timestamp: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "first answer" }],
          stopReason: "stop",
          timestamp: 2,
        },
      },
      {
        type: "message",
        id: "turn-2-user",
        parentId: "turn-1-assistant",
        timestamp: 3,
        message: { role: "user", content: "second request", timestamp: 3 },
      },
      {
        type: "message",
        id: "turn-2-assistant",
        parentId: "turn-2-user",
        timestamp: 4,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "second answer" }],
          stopReason: "stop",
          timestamp: 4,
        },
      },
    ];
    sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
      Object.assign(sessionManagerRef.current ?? {}, { getBranch: vi.fn(() => branch) });
      return params.messages;
    });
    sessionCompactImpl.mockResolvedValue({
      summary: "summary",
      firstKeptEntryId: "turn-2-user",
      tokensBefore: 249_499,
      details: { ok: true },
    });
    resolveCompactionPolicySpy.mockClear();

    const result = await compactEmbeddedPiSessionDirect({
      ...wrappedCompactionArgs({
        provider: "anthropic",
        model: "claude-opus-5-5",
        config: { agents: { defaults: { compaction: { mode: "safeguard" } } } },
      }),
      trigger: "local_player_one",
      force: true,
      currentTokenCount: 11_548_729,
      tokenBudget: 1_000_000,
    });

    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.compacted, JSON.stringify(result)).toBe(true);
    const handed = resolveCompactionPolicySpy.mock.calls.at(-1)?.[0];
    expect(handed?.observedContextTokens).toBeUndefined();
    expect(handed?.immutablePromptTokens).toBe(35_258);
    expect(result.result?.tokensAfter).toBeDefined();
    expect(result.result?.tokensAfter).toBeLessThan(1_000_000);
  });

  it("ignores the MAX_SAFE_INTEGER unknown-occupancy sentinel in currentTokenCount", async () => {
    const assistant = sessionMessages.find((message) => (message as { role?: string }).role === "assistant") as {
      usage?: unknown;
    };
    assistant.usage = { input: 10, output: 20, cacheRead: 0, cacheWrite: 35_248 };
    const branch = [
      {
        type: "message",
        id: "turn-1-user",
        parentId: null,
        timestamp: 1,
        message: { role: "user", content: "first request", timestamp: 1 },
      },
      {
        type: "message",
        id: "turn-1-assistant",
        parentId: "turn-1-user",
        timestamp: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "first answer" }],
          stopReason: "stop",
          timestamp: 2,
        },
      },
      {
        type: "message",
        id: "turn-2-user",
        parentId: "turn-1-assistant",
        timestamp: 3,
        message: { role: "user", content: "second request", timestamp: 3 },
      },
      {
        type: "message",
        id: "turn-2-assistant",
        parentId: "turn-2-user",
        timestamp: 4,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "second answer" }],
          stopReason: "stop",
          timestamp: 4,
        },
      },
    ];
    sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
      Object.assign(sessionManagerRef.current ?? {}, { getBranch: vi.fn(() => branch) });
      return params.messages;
    });
    sessionCompactImpl.mockResolvedValue({
      summary: "summary",
      firstKeptEntryId: "turn-2-user",
      tokensBefore: 120,
      details: { ok: true },
    });
    resolveCompactionPolicySpy.mockClear();

    const result = await compactEmbeddedPiSessionDirect({
      ...wrappedCompactionArgs({
        config: { agents: { defaults: { compaction: { mode: "safeguard" } } } },
      }),
      trigger: "local_player_one",
      force: true,
      currentTokenCount: Number.MAX_SAFE_INTEGER,
      tokenBudget: 1_000_000,
    });

    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.compacted, JSON.stringify(result)).toBe(true);
    const handed = resolveCompactionPolicySpy.mock.calls.at(-1)?.[0];
    expect(handed?.observedContextTokens).toBeUndefined();
  });

  it("still uses provider-reported currentTokenCount on genuine overflow even if the stored row is stale", async () => {
    getSessionEntryMock.mockReturnValue({
      sessionId: TEST_SESSION_ID,
      updatedAt: Date.now(),
      totalTokensFresh: false,
      usageModelProvider: "anthropic",
      usageModel: "claude-opus-5-5",
    });
    const assistant = sessionMessages.find((message) => (message as { role?: string }).role === "assistant") as {
      usage?: unknown;
    };
    assistant.usage = { input: 10, output: 20, cacheRead: 0, cacheWrite: 35_248 };
    const branch = [
      {
        type: "message",
        id: "turn-1-user",
        parentId: null,
        timestamp: 1,
        message: { role: "user", content: "first request", timestamp: 1 },
      },
      {
        type: "message",
        id: "turn-1-assistant",
        parentId: "turn-1-user",
        timestamp: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "first answer" }],
          stopReason: "stop",
          timestamp: 2,
        },
      },
      {
        type: "message",
        id: "turn-2-user",
        parentId: "turn-1-assistant",
        timestamp: 3,
        message: { role: "user", content: "second request", timestamp: 3 },
      },
      {
        type: "message",
        id: "turn-2-assistant",
        parentId: "turn-2-user",
        timestamp: 4,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "second answer" }],
          stopReason: "stop",
          timestamp: 4,
        },
      },
    ];
    sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
      Object.assign(sessionManagerRef.current ?? {}, { getBranch: vi.fn(() => branch) });
      return params.messages;
    });
    sessionCompactImpl.mockResolvedValue({
      summary: "summary",
      firstKeptEntryId: "turn-2-user",
      tokensBefore: 120,
      details: { ok: true },
    });
    resolveCompactionPolicySpy.mockClear();

    const result = await compactEmbeddedPiSessionDirect({
      ...wrappedCompactionArgs({
        provider: "anthropic",
        model: "claude-opus-5-5",
        config: { agents: { defaults: { compaction: { mode: "safeguard" } } } },
      }),
      trigger: "overflow",
      force: true,
      currentTokenCount: 250_000,
      tokenBudget: 1_000_000,
    });

    expect(result.ok, JSON.stringify(result)).toBe(true);
    const handed = resolveCompactionPolicySpy.mock.calls.at(-1)?.[0];
    expect(handed?.observedContextTokens).toBe(250_000);
  });

  it("reports the size after compaction with the measured fixed prompt, not observed minus the estimate (#82)", async () => {
    // The overflow on mai: 1,084,448 tokens observed against a 566k transcript
    // estimate, so the policy took 518k as the fixed prompt. Reused after the
    // compaction, that phantom read as 523k of a 1M window in use, and the next
    // request measured 63k.
    const assistant = sessionMessages.find((message) => (message as { role?: string }).role === "assistant") as {
      usage?: unknown;
    };
    assistant.usage = { input: 10, output: 20, cacheRead: 0, cacheWrite: 35_248 };
    const branch = [
      {
        type: "message",
        id: "turn-1-user",
        parentId: null,
        timestamp: 1,
        message: { role: "user", content: "first request", timestamp: 1 },
      },
      {
        type: "message",
        id: "turn-1-assistant",
        parentId: "turn-1-user",
        timestamp: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "first answer" }],
          stopReason: "stop",
          timestamp: 2,
        },
      },
      {
        type: "message",
        id: "turn-2-user",
        parentId: "turn-1-assistant",
        timestamp: 3,
        message: { role: "user", content: "second request", timestamp: 3 },
      },
      {
        type: "message",
        id: "turn-2-assistant",
        parentId: "turn-2-user",
        timestamp: 4,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "second answer" }],
          stopReason: "stop",
          timestamp: 4,
        },
      },
    ];
    sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
      Object.assign(sessionManagerRef.current ?? {}, { getBranch: vi.fn(() => branch) });
      return params.messages;
    });
    sessionCompactImpl.mockResolvedValue({
      summary: "summary",
      firstKeptEntryId: "turn-2-user",
      tokensBefore: 120,
      details: { ok: true },
    });
    resolveCompactionPolicySpy.mockClear();

    const result = await compactEmbeddedPiSessionDirect({
      ...wrappedCompactionArgs({
        config: { agents: { defaults: { compaction: { mode: "safeguard" } } } },
      }),
      trigger: "manual",
      force: true,
      tokenBudget: 1_000_000,
      currentTokenCount: 600_000,
    });

    expect(result.ok, JSON.stringify(result)).toBe(true);
    const policy = resolveCompactionPolicySpy.mock.results.at(-1)?.value as
      | { immutablePromptTokens: number; immutablePromptSource: string }
      | undefined;
    // The policy still sizes its cut with the larger figure: that stays safe.
    expect(policy?.immutablePromptSource).toBe("observed_minus_transcript");
    expect(policy?.immutablePromptTokens).toBeGreaterThan(500_000);
    const tokensAfter = result.result?.tokensAfter;
    expect(tokensAfter).toBeGreaterThanOrEqual(35_248);
    expect(tokensAfter).toBeLessThan(40_000);
  });

  it("applies the Player One turn cut to forced manual compaction", async () => {
    const branch = [
      {
        type: "message",
        id: "turn-1-user",
        parentId: null,
        timestamp: 1,
        message: { role: "user", content: "first request", timestamp: 1 },
      },
      {
        type: "message",
        id: "turn-1-assistant",
        parentId: "turn-1-user",
        timestamp: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "first answer" }],
          stopReason: "stop",
          timestamp: 2,
        },
      },
      {
        type: "message",
        id: "turn-2-user",
        parentId: "turn-1-assistant",
        timestamp: 3,
        message: { role: "user", content: "second request", timestamp: 3 },
      },
      {
        type: "message",
        id: "turn-2-assistant",
        parentId: "turn-2-user",
        timestamp: 4,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "second answer" }],
          stopReason: "stop",
          timestamp: 4,
        },
      },
    ];
    sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
      Object.assign(sessionManagerRef.current ?? {}, {
        getBranch: vi.fn(() => branch),
      });
      return params.messages;
    });
    sessionCompactImpl.mockResolvedValue({
      summary: "summary",
      firstKeptEntryId: "turn-2-user",
      tokensBefore: 120,
      details: { ok: true },
    });
    const clearOperationId = vi.fn();
    const bindOperationId = vi.fn(() => clearOperationId);
    compactTesting.setActiveCompactionOperationIdForTest(bindOperationId);

    try {
      const result = await compactEmbeddedPiSessionDirect({
        sessionId: "session-1",
        runId: "run-1",
        diagId: "manual-policy",
        sessionKey: "agent:main:session-1",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        trigger: "manual",
        force: true,
        tokenBudget: 32_000,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result.compacted).toBe(true);
      expect(applyCompactionSettingsOverridesMock).toHaveBeenCalledWith({
        compaction: {
          reserveTokens: 1_000,
          keepRecentTokens: expect.any(Number), // secret-scan-ok -- token count assertion
        },
      });
      const keepRecentTokens = (
        applyCompactionSettingsOverridesMock.mock.calls[0]?.[0] as {
          compaction?: { keepRecentTokens?: number };
        }
      )?.compaction?.keepRecentTokens;
      expect(keepRecentTokens).toBeGreaterThan(0);
      expect(keepRecentTokens).toBeLessThan(20_000);
      expect(bindOperationId).toHaveBeenCalledWith(expect.anything(), "run-1:manual-policy", {
        forcedFirstKeptEntryId: "turn-2-user",
        compactorSourceUntrusted: false,
        keptPartMinimumTokens: 7_700, // secret-scan-ok -- token count: a quarter of the room in this small window, below the configured 20,000
      });
      expect(clearOperationId).toHaveBeenCalledOnce();
    } finally {
      compactTesting.setActiveCompactionOperationIdForTest();
    }
  });

  /**
   * A live attempt can make the summary itself, from the turn's own request
   * (private-repo/1p/plans/compaction-cache-reuse). Its checkpoint names the
   * entry the kept part starts at, which may be one of the model's replies.
   */
  describe("with a checkpoint the live attempt already made", () => {
    const branch = [
      {
        type: "message",
        id: "turn-1-user",
        parentId: null,
        timestamp: 1,
        message: { role: "user", content: "first request", timestamp: 1 },
      },
      {
        type: "message",
        id: "turn-1-assistant",
        parentId: "turn-1-user",
        timestamp: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "first answer" }],
          stopReason: "stop",
          timestamp: 2,
        },
      },
      {
        type: "message",
        id: "turn-2-user",
        parentId: "turn-1-assistant",
        timestamp: 3,
        message: { role: "user", content: "second request", timestamp: 3 },
      },
      {
        type: "message",
        id: "turn-2-assistant",
        parentId: "turn-2-user",
        timestamp: 4,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "second answer" }],
          stopReason: "stop",
          timestamp: 4,
        },
      },
    ];

    async function compactWithCheckpoint(firstKeptEntryId: string) {
      sanitizeSessionHistoryMock.mockImplementation(async (params: { messages: unknown[] }) => {
        Object.assign(sessionManagerRef.current ?? {}, {
          getBranch: vi.fn(() => branch),
        });
        return params.messages;
      });
      sessionCompactImpl.mockResolvedValue({
        summary: "## Goal\n- from the attempt",
        firstKeptEntryId,
        tokensBefore: 120, // secret-scan-ok -- token count
        details: { ok: true },
      });
      const bindOperationId = vi.fn(() => vi.fn());
      compactTesting.setActiveCompactionOperationIdForTest(bindOperationId);
      try {
        const result = await compactEmbeddedPiSessionDirect({
          sessionId: "session-1",
          runId: "run-1",
          diagId: "cache-call",
          sessionKey: "agent:main:session-1",
          sessionFile: "/tmp/session.jsonl",
          workspaceDir: "/tmp",
          trigger: "local_player_one",
          force: true,
          tokenBudget: 32_000, // secret-scan-ok -- token count
          cacheCallCheckpoint: { summary: "## Goal\n- from the attempt", firstKeptEntryId },
        });
        return { result, bindOperationId };
      } finally {
        compactTesting.setActiveCompactionOperationIdForTest();
      }
    }

    it("forces the checkpoint's cut, in the middle of a turn, and hands its summary to the safeguard", async () => {
      const { result, bindOperationId } = await compactWithCheckpoint("turn-2-assistant");

      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(bindOperationId).toHaveBeenCalledWith(expect.anything(), "run-1:cache-call", {
        forcedFirstKeptEntryId: "turn-2-assistant",
        compactorSourceUntrusted: false,
        precomputedSummary: "## Goal\n- from the attempt",
        // The minimum, for the safeguard to move a cut that keeps less.
        keptPartMinimumTokens: 7_700, // secret-scan-ok -- token count: a quarter of the room in this small window, below the configured 20,000
      });
      // Pi prepares its own cut first: it is given the same kept part, and the turn policy is not consulted.
      expect(applyCompactionSettingsOverridesMock).toHaveBeenCalledWith({
        compaction: { keepRecentTokens: expect.any(Number) }, // secret-scan-ok -- token count assertion
      });
    });

    it("ignores a checkpoint whose entry is not on the branch, and cuts by the turn policy as before", async () => {
      const { result, bindOperationId } = await compactWithCheckpoint("not-on-the-branch");

      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(bindOperationId).toHaveBeenCalledWith(expect.anything(), "run-1:cache-call", {
        forcedFirstKeptEntryId: "turn-2-user",
        compactorSourceUntrusted: false,
        keptPartMinimumTokens: 7_700, // secret-scan-ok -- token count: a quarter of the room in this small window, below the configured 20,000
      });
    });
  });

  it("builds the coding tools for the session's own agent, named, not derived from the key", async () => {
    // A key without an agent prefix (the session id fallback) names the default
    // agent, so a jailed agent's compaction could be built with another
    // agent's tool decisions, sandbox_search's regex offer among them.
    resolveSessionAgentIdMock.mockReturnValue("helper");

    await compactEmbeddedPiSessionDirect({
      sessionId: TEST_SESSION_ID,
      sessionKey: "agent:helper:session-1",
      sessionFile: TEST_SESSION_FILE,
      workspaceDir: TEST_WORKSPACE_DIR,
    });

    expect(createPlayerOneCodingToolsMock).toHaveBeenCalledWith(expect.objectContaining({ agentId: "helper" }));
  });

  it("writes the compaction report row with startedBy into compaction_reports immediately on compaction end", async () => {
    const { getCompactionReport } = await import("../../gateway/compaction-reports-store.js");
    const sessionKey = "agent:general:subagent:a2a-8501ed9e-7732-41ac-b314-4ffbe39f4423";
    const operationId = "cmp-idle-write-through";
    const persistedEntry = {
      type: "compaction",
      id: "cmp-entry-8501",
      parentId: "prior-1",
      timestamp: "2026-12-02T00:18:52.500Z",
      summary: "Idle compaction summary persisted immediately.",
      firstKeptEntryId: "entry-1",
      tokensBefore: 194_300,
      details: {
        operationId,
        coveredRange: {
          firstEntryId: "e-1",
          lastEntryId: "e-20",
          firstTurnNo: 1,
          lastTurnNo: 5,
          fromTs: 1_000,
          toTs: 5_000,
        },
      },
    };
    sanitizeSessionHistoryMock.mockImplementationOnce(async (params: { messages: unknown[] }) => {
      Object.assign(sessionManagerRef.current ?? {}, {
        getBranch: vi.fn(() => [persistedEntry]),
        getEntries: vi.fn(() => [persistedEntry]),
      });
      return params.messages;
    });
    sessionCompactImpl.mockResolvedValueOnce({
      summary: persistedEntry.summary,
      firstKeptEntryId: persistedEntry.firstKeptEntryId,
      tokensBefore: persistedEntry.tokensBefore,
      details: persistedEntry.details,
    });
    const result = await compactEmbeddedPiSessionDirect({
      sessionId: TEST_SESSION_ID,
      runId: `compact-${operationId}`,
      operationId,
      sessionKey,
      sessionFile: TEST_SESSION_FILE,
      workspaceDir: TEST_WORKSPACE_DIR,
      trigger: "manual",
      requestSource: "auto",
      autoCause: "idle",
    });
    expect(result.ok && result.compacted).toBe(true);
    const saved = getCompactionReport(sessionKey, operationId);
    expect(saved).toMatchObject({
      sessionKey,
      operationId,
      compactionEntryId: "cmp-entry-8501",
      report: persistedEntry.summary,
      startedBy: "idle",
    });
  });

  it("logs trigger=idle mechanism=manual in compaction-diag for idle compactions and keeps manual for operator compactions", async () => {
    const enabledSpy = vi.spyOn(embeddedLogger, "isEnabled").mockReturnValue(true);
    const debugSpy = vi.spyOn(embeddedLogger, "debug").mockImplementation(() => {});
    const warnSpy = vi.spyOn(embeddedLogger, "warn").mockImplementation(() => {});
    try {
      await compactEmbeddedPiSessionDirect({
        sessionId: TEST_SESSION_ID,
        runId: "compact-cmp-idle-1",
        sessionKey: TEST_SESSION_KEY,
        sessionFile: TEST_SESSION_FILE,
        workspaceDir: TEST_WORKSPACE_DIR,
        trigger: "manual",
        requestSource: "auto",
        autoCause: "idle",
      });
      const idleLines = debugSpy.mock.calls.map(([line]) => String(line));
      expect(
        idleLines.some(
          (line) =>
            line.includes("[compaction-diag] start runId=compact-cmp-idle-1") &&
            line.includes("trigger=idle mechanism=manual"),
        ),
      ).toBe(true);
      expect(
        idleLines.some(
          (line) =>
            line.includes("[compaction-diag] end runId=compact-cmp-idle-1") &&
            line.includes("trigger=idle mechanism=manual"),
        ),
      ).toBe(true);

      debugSpy.mockClear();
      await compactEmbeddedPiSessionDirect({
        sessionId: TEST_SESSION_ID,
        runId: "compact-cmp-manual-1",
        sessionKey: TEST_SESSION_KEY,
        sessionFile: TEST_SESSION_FILE,
        workspaceDir: TEST_WORKSPACE_DIR,
        trigger: "manual",
        requestSource: "user",
      });
      const manualLines = debugSpy.mock.calls.map(([line]) => String(line));
      expect(
        manualLines.some(
          (line) =>
            line.includes("[compaction-diag] start runId=compact-cmp-manual-1") &&
            line.includes("trigger=manual mechanism=manual"),
        ),
      ).toBe(true);
      expect(
        manualLines.some(
          (line) =>
            line.includes("[compaction-diag] end runId=compact-cmp-manual-1") &&
            line.includes("trigger=manual mechanism=manual"),
        ),
      ).toBe(true);

      warnSpy.mockClear();
      resolveModelMock.mockReturnValueOnce({
        model: null,
        error: "Unknown model: openai/fake",
        authStorage: { setRuntimeApiKey: vi.fn() },
        modelRegistry: {},
      });
      await compactEmbeddedPiSessionDirect({
        sessionId: TEST_SESSION_ID,
        runId: "compact-cmp-idle-fail",
        sessionKey: TEST_SESSION_KEY,
        sessionFile: TEST_SESSION_FILE,
        workspaceDir: TEST_WORKSPACE_DIR,
        trigger: "manual",
        requestSource: "auto",
        autoCause: "idle",
      });
      const failLines = warnSpy.mock.calls.map(([line]) => String(line));
      expect(
        failLines.some(
          (line) =>
            line.includes("[compaction-diag] end runId=compact-cmp-idle-fail") &&
            line.includes("trigger=idle mechanism=manual") &&
            line.includes("outcome=failed"),
        ),
      ).toBe(true);
    } finally {
      enabledSpy.mockRestore();
      debugSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("aborts in-flight compaction when the caller abort signal fires", async () => {
    const { compactWithSafetyTimeout } = await vi.importActual<typeof import("./compaction-safety-timeout.js")>(
      "./compaction-safety-timeout.js",
    );
    const controller = new AbortController();
    const compactStarted = createDeferred<void>();

    const resultPromise = compactWithSafetyTimeout(
      async () => {
        compactStarted.resolve(undefined);
        return await new Promise<never>(() => {});
      },
      30_000,
      {
        abortSignal: controller.signal,
        onCancel: () => {
          sessionAbortCompactionMock();
        },
      },
    );

    await compactStarted.promise;
    controller.abort(new Error("request timed out"));

    await expect(resultPromise).rejects.toThrow("request timed out");
    expect(sessionAbortCompactionMock).toHaveBeenCalledTimes(1);
  });
});

describe("compactEmbeddedPiSession hooks (ownsCompaction engine)", () => {
  beforeEach(() => {
    hookRunner.hasHooks.mockReset();
    hookRunner.runBeforeCompaction.mockReset();
    hookRunner.runAfterCompaction.mockReset();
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
    mockResolvedModel();
  });

  it("checks the generation under the transcript lock before engine-owned compaction", async () => {
    const beforeSessionAccess = vi.fn(async () => {
      throw new Error("session generation changed");
    });

    await expect(compactEmbeddedPiSession(wrappedCompactionArgs({ beforeSessionAccess }))).rejects.toThrow(
      "session generation changed",
    );

    expect(beforeSessionAccess).toHaveBeenCalledOnce();
    expect(contextEngineCompactMock).not.toHaveBeenCalled();
  });

  it("fires before_compaction with sentinel -1 and after_compaction on success", async () => {
    hookRunner.hasHooks.mockReturnValue(true);

    const result = await compactEmbeddedPiSession(
      wrappedCompactionArgs({
        messageChannel: "telegram",
      }),
    );

    expect(result.ok).toBe(true);
    expect(result.compacted).toBe(true);

    expect(hookRunner.runBeforeCompaction).toHaveBeenCalledWith(
      { messageCount: -1, sessionFile: TEST_SESSION_FILE },
      expect.objectContaining({
        sessionKey: TEST_SESSION_KEY,
        messageProvider: "telegram",
      }),
    );
    expect(hookRunner.runAfterCompaction).toHaveBeenCalledWith(
      {
        messageCount: -1,
        compactedCount: -1,
        tokenCount: 50,
        sessionFile: TEST_SESSION_FILE,
      },
      expect.objectContaining({
        sessionKey: TEST_SESSION_KEY,
        messageProvider: "telegram",
      }),
    );
  });

  it("emits a transcript update on the engine-owned path", async () => {
    const listener = vi.fn();
    const cleanup = onSessionTranscriptUpdate(listener);

    try {
      const result = await compactEmbeddedPiSession(
        wrappedCompactionArgs({
          sessionFile: `  ${TEST_SESSION_FILE}  `,
        }),
      );

      expect(result.ok).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);
      // Same contract on the engine-owned path.
      expect(listener).toHaveBeenCalledWith({ sessionFile: TEST_SESSION_FILE, sessionKey: TEST_SESSION_KEY });
    } finally {
      cleanup();
    }
  });

  it("runs maintain after successful compaction with a transcript rewrite helper", async () => {
    const maintain = vi.fn(async (_params?: unknown) => ({
      changed: false,
      bytesFreed: 0,
      rewrittenEntries: 0,
    }));
    resolveContextEngineMock.mockResolvedValue({
      info: { ownsCompaction: true },
      compact: contextEngineCompactMock,
      maintain,
    } as never);

    const result = await compactEmbeddedPiSession(wrappedCompactionArgs());

    expect(result.ok).toBe(true);
    expect(maintain).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: TEST_SESSION_KEY,
        sessionFile: TEST_SESSION_FILE,
        runtimeContext: expect.objectContaining({
          workspaceDir: TEST_WORKSPACE_DIR,
        }),
      }),
    );
    const runtimeContext = (maintain.mock.calls[0]?.[0] as { runtimeContext?: Record<string, unknown> } | undefined)
      ?.runtimeContext;
    expect(typeof runtimeContext?.rewriteTranscriptEntries).toBe("function");
  });

  it("does not fire after_compaction when compaction fails", async () => {
    hookRunner.hasHooks.mockReturnValue(true);
    contextEngineCompactMock.mockResolvedValue({
      ok: false,
      compacted: false,
      reason: "nothing to compact",
      result: undefined,
    });

    const result = await compactEmbeddedPiSession(wrappedCompactionArgs());

    expect(result.ok).toBe(false);
    expect(hookRunner.runBeforeCompaction).toHaveBeenCalled();
    expect(hookRunner.runAfterCompaction).not.toHaveBeenCalled();
  });

  it("does not duplicate transcript updates in the wrapper when the engine delegates compaction", async () => {
    const listener = vi.fn();
    const cleanup = onSessionTranscriptUpdate(listener);
    resolveContextEngineMock.mockResolvedValue({
      info: { ownsCompaction: false },
      compact: contextEngineCompactMock,
    });

    try {
      const result = await compactEmbeddedPiSession(wrappedCompactionArgs());

      expect(result.ok).toBe(true);
      expect(listener).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("catches and logs hook exceptions without aborting compaction", async () => {
    hookRunner.hasHooks.mockReturnValue(true);
    hookRunner.runBeforeCompaction.mockRejectedValue(new Error("hook boom"));

    const result = await compactEmbeddedPiSession(wrappedCompactionArgs());

    expect(result.ok).toBe(true);
    expect(result.compacted).toBe(true);
    expect(contextEngineCompactMock).toHaveBeenCalled();
  });
});
