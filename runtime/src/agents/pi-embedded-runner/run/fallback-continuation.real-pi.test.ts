import { Agent, type AgentMessage, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent/core/agent-session";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSystemEntryMessage } from "../../../sessions/system-entry.js";
import { runWithModelFallback, type ModelFallbackTransition } from "../../model-fallback.js";
import { AuthProfilesCredentialStore, installRuntimeApiKeyResolver } from "../../pi-model-discovery.js";
import { createTestModelRuntime } from "../../test-helpers/pi-test-model-runtime.js";
import {
  PROVIDER_STREAM_STALL_TIMEOUT_MS,
  wrapStreamFnFirstContentTimeout,
} from "../provider-first-content-timeout.js";
import { wrapStreamFnSanitizeMalformedToolCalls } from "./attempt.js";
import {
  appendFallbackTransitionSystemEntry,
  continueFailedTurn,
  stageFallbackTransitionSystemEntriesForPrompt,
} from "./fallback-continuation.js";

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const fallbackModel: Model<"openai-completions"> = {
  id: "fallback-model",
  name: "Fallback model",
  api: "openai-completions",
  provider: "fallback-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

const userMessage = {
  role: "user",
  content: [{ type: "text", text: "original task" }],
  timestamp: 1,
} as AgentMessage;

const failedAssistant = {
  role: "assistant",
  content: [],
  stopReason: "error",
  errorMessage: "primary model failed",
  api: "openai-completions",
  provider: "primary-provider",
  model: "primary-model",
  usage,
  timestamp: 2,
} as AgentMessage;

const transition: ModelFallbackTransition = {
  fromProvider: "primary-provider",
  fromModel: "primary-model",
  toProvider: fallbackModel.provider,
  toModel: fallbackModel.id,
  reason: "primary model failed",
  attempt: 1,
};

function toolUseMessage(): AssistantMessage {
  return {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "fallback-probe-call",
        name: "fallback_probe",
        arguments: {},
      },
    ],
    stopReason: "toolUse",
    api: fallbackModel.api,
    provider: fallbackModel.provider,
    model: fallbackModel.id,
    usage,
    timestamp: 3,
  };
}

function stopMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: "stop",
    api: fallbackModel.api,
    provider: fallbackModel.provider,
    model: fallbackModel.id,
    usage,
    timestamp: 5,
  };
}

function stalledMessage(timeoutMs: number): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: `Provider response stalled before first content (${timeoutMs}ms).`,
    api: fallbackModel.api,
    provider: fallbackModel.provider,
    model: fallbackModel.id,
    usage,
    timestamp: 5,
  };
}

function completedStream(message: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    stream.push({ type: "error", reason: message.stopReason, error: message });
  } else {
    stream.push({ type: "done", reason: message.stopReason, message });
  }
  stream.end();
  return stream;
}

function messageText(message: unknown): string {
  if (!message || typeof message !== "object") {
    return "";
  }
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter(
      (block): block is { type: "text"; text: string } =>
        block !== null &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("\n");
}

function createRealPiHarness(baseStreamFn: StreamFn, onTimeout = vi.fn()) {
  const probeExecute = vi.fn(async () => ({
    content: [{ type: "text" as const, text: "PROBE_OK" }],
    details: {},
  }));
  const probeTool = {
    name: "fallback_probe",
    label: "fallback_probe",
    description: "Return a deterministic probe result",
    parameters: Type.Object({}),
    execute: probeExecute,
  } satisfies AgentTool;
  const streamFn = wrapStreamFnFirstContentTimeout(baseStreamFn, {
    timeoutMs: 50,
    onTimeout,
  });
  const agent = new Agent({
    initialState: {
      model: fallbackModel,
      tools: [probeTool],
      messages: [userMessage, failedAssistant],
    },
    streamFn,
  });
  const session = { agent } as unknown as AgentSession;
  const sessionManager = SessionManager.inMemory("real-pi-fallback-continuation");
  type PersistableMessage = Parameters<SessionManager["appendMessage"]>[0];
  sessionManager.appendMessage(userMessage as PersistableMessage);
  sessionManager.appendMessage(failedAssistant as PersistableMessage);
  const entry = appendFallbackTransitionSystemEntry({
    session,
    sessionManager,
    transition,
    runId: "real-pi-fallback-run",
    resumeFailedTurn: true,
    now: 3,
  });

  return { agent, entry, onTimeout, probeExecute, session };
}

async function testModelRuntime() {
  return (await createTestModelRuntime(fallbackModel)).runtime;
}

async function createRetryAwareSession(streamFn: StreamFn) {
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: process.cwd(),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  const sessionManager = SessionManager.inMemory("real-pi-stall-fallback");
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    modelRuntime: await testModelRuntime(),
    model: fallbackModel,
    tools: [],
    resourceLoader,
    sessionManager,
    settingsManager,
  });
  session.agent.streamFunction = streamFn;
  return session;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("fallback continuation with the real Pi agent loop", () => {
  it("persists a pre-prompt fallback after the user and before the answer", async () => {
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: process.cwd(),
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
    });
    const sessionManager = SessionManager.inMemory("real-pi-pre-prompt-fallback");
    const { session } = await createAgentSession({
      cwd: process.cwd(),
      modelRuntime: await testModelRuntime(),
      model: fallbackModel,
      tools: [],
      resourceLoader,
      sessionManager,
      settingsManager,
    });
    const contexts: Array<Array<{ role?: string; content?: unknown }>> = [];
    const streamFn = vi.fn<StreamFn>((_model, context) => {
      contexts.push(context.messages.map((message) => ({ ...message })));
      return completedStream(stopMessage("FINAL_OK"));
    });
    session.agent.streamFunction = streamFn;

    const [entry] = stageFallbackTransitionSystemEntriesForPrompt({
      session,
      sessionManager,
      transitions: [transition],
      runId: "real-pi-pre-prompt-run",
      now: 2,
    });

    expect(sessionManager.getEntries().filter((candidate) => candidate.type === "message")).toEqual([]);
    await session.prompt("original task");

    const messages = sessionManager
      .getEntries()
      .filter((candidate) => candidate.type === "message")
      .map((candidate) => candidate.message);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ role: "user" });
    expect(messages[0]).not.toHaveProperty("playerOneSystem");
    expect(messages[1]).toBe(entry);
    expect(messages[1]).toMatchObject({
      role: "user",
      provenance: { kind: "internal_system" },
      playerOneSystem: { type: "model-fallback" },
    });
    expect(messages[2]).toMatchObject({ role: "assistant", stopReason: "stop" });
    expect(
      messages.filter(
        (message) =>
          message.role === "user" &&
          (message as { provenance?: { kind?: string } }).provenance?.kind !== "internal_system",
      ),
    ).toHaveLength(1);

    const providerContext = contexts[0] ?? [];
    expect(providerContext.slice(-2).map((message) => message.role)).toEqual(["user", "user"]);
    expect(messageText(providerContext.at(-2))).toBe("original task");
    expect(messageText(providerContext.at(-1))).toContain("Fallen back to");
    expect(streamFn).toHaveBeenCalledOnce();
    session.dispose();
  });

  it("reads a rotated runtime key for the model call after a tool result", async () => {
    const credentials = new AuthProfilesCredentialStore({});
    credentials.setRuntimeApiKey(fallbackModel.provider, "old-runtime-key"); // secret-scan-ok: fake test key
    const settingsManager = SettingsManager.inMemory({
      retry: { enabled: false },
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: process.cwd(),
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
    });
    const sessionManager = SessionManager.inMemory("real-pi-runtime-key-rotation");
    let releaseTool!: () => void;
    let markToolStarted!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      markToolStarted = resolve;
    });
    const toolCanFinish = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    const probeExecute = vi.fn(async () => {
      markToolStarted();
      await toolCanFinish;
      return {
        content: [{ type: "text" as const, text: "PROBE_OK" }],
        details: {},
      };
    });
    const probeTool = {
      name: "fallback_probe",
      label: "fallback_probe",
      description: "Return a deterministic probe result",
      parameters: Type.Object({}),
      execute: async () => await probeExecute(),
    } satisfies ToolDefinition;
    const { session } = await createAgentSession({
      cwd: process.cwd(),
      modelRuntime: (await createTestModelRuntime(fallbackModel, credentials)).runtime,
      model: fallbackModel,
      // pi 0.8x: tools is an allowlist; an empty one would disable the custom
      // probe tool too. Disable only the built-in coding tools.
      noTools: "builtin",
      customTools: [probeTool],
      resourceLoader,
      sessionManager,
      settingsManager,
    });
    // Production (attempt.ts) wires getApiKey to the injected credential
    // store; mirror that wiring so the rotation contract is what dispatch sees.
    installRuntimeApiKeyResolver(session.agent, credentials);
    const observedApiKeys: Array<string | undefined> = []; // secret-scan-ok: fake test keys
    let callCount = 0;
    const streamFn = vi.fn<StreamFn>((_model, _context, options) => {
      observedApiKeys.push(options?.apiKey);
      callCount += 1;
      return completedStream(callCount === 1 ? toolUseMessage() : stopMessage("FINAL_OK"));
    });
    session.agent.streamFunction = streamFn;

    const prompt = session.prompt("original task");
    await toolStarted;
    credentials.setRuntimeApiKey(fallbackModel.provider, "fresh-runtime-key");
    releaseTool();
    await prompt;

    expect(observedApiKeys).toEqual(["old-runtime-key", "fresh-runtime-key"]);
    expect(probeExecute).toHaveBeenCalledOnce();
    expect(streamFn).toHaveBeenCalledTimes(2);
    const messages = sessionManager
      .getEntries()
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message);
    expect(messages.filter((message) => message.role === "user")).toHaveLength(1);
    expect(messages.filter((message) => message.role === "toolResult")).toHaveLength(1);
    expect(messageText(messages.at(-1))).toBe("FINAL_OK");
    session.dispose();
  });

  it("continues through a tool result and requests the final answer", async () => {
    const contexts: Array<Array<{ role?: string; content?: unknown }>> = [];
    let callCount = 0;
    const baseStreamFn = vi.fn<StreamFn>((_model, context) => {
      callCount += 1;
      contexts.push(context.messages.map((message) => ({ ...message })));
      return completedStream(callCount === 1 ? toolUseMessage() : stopMessage("FINAL_OK"));
    });
    const harness = createRealPiHarness(baseStreamFn);

    await continueFailedTurn(harness.session, harness.entry.idempotencyKey);

    expect(baseStreamFn).toHaveBeenCalledTimes(2);
    expect(harness.probeExecute).toHaveBeenCalledOnce();
    expect(harness.onTimeout).not.toHaveBeenCalled();
    expect(harness.agent.state.isStreaming).toBe(false);
    expect(messageText(harness.agent.state.messages.at(-1))).toBe("FINAL_OK");

    const followUpContext = contexts[1] ?? [];
    expect(followUpContext.slice(-2).map((message) => message.role)).toEqual(["assistant", "toolResult"]);
    expect(messageText(followUpContext.at(-1))).toContain("PROBE_OK");
    expect(
      harness.agent.state.messages.filter(
        (message) =>
          message.role === "user" &&
          (message as { provenance?: { kind?: string } }).provenance?.kind !== "internal_system",
      ),
    ).toHaveLength(1);
  });

  // A turn that waited out a router's rest: its notice row stands after the failed reply, which is then not the last
  // message, so it stays in the session's state and is dropped at the provider seam instead.
  it("sends the person's message once, and no failed reply, past a notice written after the failure", async () => {
    const contexts: Array<Array<{ role?: string; stopReason?: string; content?: unknown }>> = [];
    const agent = new Agent({
      initialState: {
        model: fallbackModel,
        tools: [],
        messages: [
          userMessage,
          failedAssistant,
          buildSystemEntryMessage({
            type: "usage-notice",
            text: "ChatGPT is overloaded. Arc will try again in about a minute.",
            now: 3,
          }),
        ],
      },
      streamFn: wrapStreamFnSanitizeMalformedToolCalls((_model, context) => {
        contexts.push(context.messages.map((message) => ({ ...message })));
        return completedStream(stopMessage("ANSWERED"));
      }),
    });

    await continueFailedTurn({ agent } as unknown as AgentSession);

    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.some((message) => message.role === "assistant")).toBe(false);
    const sent = (contexts[0] ?? []).map(messageText).join("\n");
    expect(sent.split("original task")).toHaveLength(2);
    expect(messageText(agent.state.messages.at(-1))).toBe("ANSWERED");
  });

  it("aborts a silent provider subcall after the tool result", async () => {
    vi.useFakeTimers();
    let callCount = 0;
    let silentSignal: AbortSignal | undefined;
    let markSecondCallStarted: (() => void) | undefined;
    const secondCallStarted = new Promise<void>((resolve) => {
      markSecondCallStarted = resolve;
    });
    const baseStreamFn = vi.fn<StreamFn>((_model, _context, options) => {
      callCount += 1;
      if (callCount === 1) {
        return completedStream(toolUseMessage());
      }

      const stream = createAssistantMessageEventStream();
      silentSignal = options?.signal;
      stream.push({ type: "start", partial: stopMessage("") });
      silentSignal?.addEventListener(
        "abort",
        () => {
          stream.push({
            type: "error",
            reason: "error",
            error: stalledMessage(50),
          });
          stream.end();
        },
        { once: true },
      );
      markSecondCallStarted?.();
      return stream;
    });
    const onTimeout = vi.fn();
    const harness = createRealPiHarness(baseStreamFn, onTimeout);

    const continuation = continueFailedTurn(harness.session, harness.entry.idempotencyKey);
    await secondCallStarted;
    expect(harness.probeExecute).toHaveBeenCalledOnce();
    expect(silentSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(50);
    await expect(continuation).resolves.toBeUndefined();

    expect(baseStreamFn).toHaveBeenCalledTimes(2);
    expect(onTimeout).toHaveBeenCalledOnce();
    expect(onTimeout).toHaveBeenCalledWith({
      provider: fallbackModel.provider,
      model: fallbackModel.id,
      timeoutMs: 50,
      message: expect.stringContaining("stalled before first content"),
    });
    expect(silentSignal?.aborted).toBe(true);
    expect(harness.agent.state.isStreaming).toBe(false);
    expect(harness.agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "error",
      errorMessage: expect.stringContaining("stalled before first content"),
    });
  });

  it("hands a first-content stall to Player One fallback without Pi auto-retrying", async () => {
    const baseStreamFn = vi.fn<StreamFn>((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: stopMessage("") });
      options?.signal?.addEventListener("abort", () => stream.end(), { once: true });
      return stream;
    });
    const onTimeout = vi.fn();
    const streamFn = wrapStreamFnFirstContentTimeout(baseStreamFn, {
      timeoutMs: 20,
      onTimeout,
    });
    const candidateCalls: string[] = [];
    const retryEvents: AgentSessionEvent[] = [];

    const result = await runWithModelFallback({
      cfg: undefined,
      provider: fallbackModel.provider,
      model: fallbackModel.id,
      fallbacksOverride: ["next-provider/next-model"],
      run: async (provider, model) => {
        candidateCalls.push(`${provider}/${model}`);
        if (provider === "next-provider" && model === "next-model") {
          return "NEXT_OK";
        }

        const session = await createRetryAwareSession(streamFn);
        let resolveRetryEnded: (() => void) | undefined;
        const retryEnded = new Promise<void>((resolve) => {
          resolveRetryEnded = resolve;
        });
        const agentEnded = new Promise<void>((resolve) => {
          session.subscribe((event) => {
            if (event.type === "auto_retry_start" || event.type === "auto_retry_end") {
              retryEvents.push(event);
            }
            if (event.type === "auto_retry_end") {
              resolveRetryEnded?.();
            }
            if (event.type === "agent_end") {
              resolve();
            }
          });
        });
        try {
          await session.agent.prompt("original task");
          await agentEnded;
          if (session.isRetrying) {
            await retryEnded;
          }
          const lastMessage = session.agent.state.messages.at(-1);
          if (lastMessage?.role === "assistant" && lastMessage.stopReason === "error") {
            throw new Error(lastMessage.errorMessage);
          }
          throw new Error("expected the provider stall to finish the Pi attempt with an error");
        } finally {
          session.dispose();
        }
      },
    });

    expect(result.result).toBe("NEXT_OK");
    expect(candidateCalls).toEqual([`${fallbackModel.provider}/${fallbackModel.id}`, "next-provider/next-model"]);
    expect(result.attempts).toMatchObject([
      {
        provider: fallbackModel.provider,
        model: fallbackModel.id,
        reason: "timeout",
      },
    ]);
    expect(baseStreamFn).toHaveBeenCalledOnce();
    expect(onTimeout).toHaveBeenCalledOnce();
    expect(retryEvents).toEqual([]);
  });

  it("hands a stream that goes silent after its first chunk to Player One fallback at five minutes (#778)", async () => {
    // Only the timers: the Pi session reads its resources through real I/O,
    // which a real setImmediate lets through while the clock stands still.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const baseStreamFn = vi.fn<StreamFn>((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: stopMessage("") });
      stream.push({ type: "text_delta", contentIndex: 0, delta: "Half an ans", partial: stopMessage("Half an ans") });
      options?.signal?.addEventListener("abort", () => stream.end(), { once: true });
      return stream;
    });
    const onStall = vi.fn();
    const streamFn = wrapStreamFnFirstContentTimeout(baseStreamFn, { timeoutMs: 20, onStall });
    const candidateCalls: string[] = [];
    const retryEvents: AgentSessionEvent[] = [];

    const resultPromise = runWithModelFallback({
      cfg: undefined,
      provider: fallbackModel.provider,
      model: fallbackModel.id,
      fallbacksOverride: ["next-provider/next-model"],
      run: async (provider, model) => {
        candidateCalls.push(`${provider}/${model}`);
        if (provider === "next-provider" && model === "next-model") {
          return "NEXT_OK";
        }

        const session = await createRetryAwareSession(streamFn);
        const agentEnded = new Promise<void>((resolve) => {
          session.subscribe((event) => {
            if (event.type === "auto_retry_start" || event.type === "auto_retry_end") {
              retryEvents.push(event);
            }
            if (event.type === "agent_end") {
              resolve();
            }
          });
        });
        try {
          await session.agent.prompt("original task");
          await agentEnded;
          const lastMessage = session.agent.state.messages.at(-1);
          if (lastMessage?.role === "assistant" && lastMessage.stopReason === "error") {
            throw new Error(lastMessage.errorMessage);
          }
          throw new Error("expected the stall to finish the Pi attempt with an error");
        } finally {
          session.dispose();
        }
      },
    });

    while (baseStreamFn.mock.calls.length === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await vi.advanceTimersByTimeAsync(PROVIDER_STREAM_STALL_TIMEOUT_MS - 1);
    expect(onStall).not.toHaveBeenCalled();
    expect(candidateCalls).toEqual([`${fallbackModel.provider}/${fallbackModel.id}`]);

    await vi.advanceTimersByTimeAsync(1);
    const result = await resultPromise;

    expect(result.result).toBe("NEXT_OK");
    expect(candidateCalls).toEqual([`${fallbackModel.provider}/${fallbackModel.id}`, "next-provider/next-model"]);
    expect(result.attempts).toMatchObject([
      {
        provider: fallbackModel.provider,
        model: fallbackModel.id,
        reason: "timeout",
      },
    ]);
    expect(baseStreamFn).toHaveBeenCalledOnce();
    expect(onStall).toHaveBeenCalledOnce();
    expect(retryEvents).toEqual([]);
  });
});
