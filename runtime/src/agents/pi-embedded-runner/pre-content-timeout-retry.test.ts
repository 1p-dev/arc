import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent/core/agent-session";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runWithModelFallback } from "../model-fallback.js";
import { createTestModelRuntime } from "../test-helpers/pi-test-model-runtime.js";
import { wrapStreamFnLoopbackConnectRetry } from "./loopback-connect-retry.js";
import {
  attachRetryBudgetRestore,
  createAttemptRetryBudgetCoordinator,
  isFastUpstreamTimeoutError,
  isPreContentTransientNetworkError,
  wrapStreamFnPreContentTimeoutRetry,
} from "./pre-content-timeout-retry.js";
import {
  formatProviderFirstContentStallMessage,
  formatProviderStreamStallMessage,
  PROVIDER_STREAM_STALL_TIMEOUT_MS,
  wrapStreamFnFirstContentTimeout,
} from "./provider-first-content-timeout.js";
import { continueAgentRun } from "./run/continue-agent-run.js";

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const model: Model<"openai-completions"> = {
  id: "gemini-4-neon-xhigh",
  name: "Test primary model",
  api: "openai-completions",
  provider: "1p-provider-openai",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

function makeAssistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason: "stop",
    timestamp: 1,
    ...overrides,
  };
}

function makeErrorStream(errorMessage: string, content: AssistantMessage["content"] = []): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  stream.push({
    type: "error",
    reason: "error",
    error: makeAssistantMessage({
      content,
      stopReason: "error",
      errorMessage,
    }),
  });
  stream.end();
  return stream;
}

function makeTextStream(text: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const partial = makeAssistantMessage({ content: [{ type: "text", text }] });
  stream.push({ type: "start", partial: makeAssistantMessage() });
  stream.push({ type: "text_start", contentIndex: 0, partial: makeAssistantMessage() });
  stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial });
  stream.push({ type: "text_end", contentIndex: 0, content: text, partial });
  stream.push({ type: "done", reason: "stop", message: partial });
  stream.end();
  return stream;
}

function makeToolCallOnlyMessage(toolName = "probe_tool"): AssistantMessage {
  return makeAssistantMessage({
    content: [{ type: "toolCall", id: "call-1", name: toolName, arguments: {} }],
    stopReason: "toolUse",
  });
}

async function collectEvents(stream: AssistantMessageEventStream | Promise<AssistantMessageEventStream>) {
  const events: AssistantMessageEvent[] = [];
  for await (const event of await stream) {
    events.push(event);
  }
  return events;
}

async function createRealPiRetrySession(params: {
  baseStreamFn: StreamFn;
  retrySettings?: { enabled?: boolean; maxRetries?: number; baseDelayMs?: number };
  customTools?: ToolDefinition[];
  firstContentTimeoutMs?: number;
  computeDelayMs?: (attempt: number) => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}) {
  const settingsManager = SettingsManager.inMemory({
    retry: {
      enabled: params.retrySettings?.enabled ?? true,
      maxRetries: params.retrySettings?.maxRetries ?? 2,
      baseDelayMs: params.retrySettings?.baseDelayMs ?? 1,
    },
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
  const sessionManager = SessionManager.inMemory("real-pi-fast-timeout-retry");
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    modelRuntime: (await createTestModelRuntime(model)).runtime,
    model,
    noTools: "builtin",
    ...(params.customTools ? { customTools: params.customTools } : {}),
    resourceLoader,
    sessionManager,
    settingsManager,
  });

  const retryBudget = createAttemptRetryBudgetCoordinator(settingsManager);
  const cleanupRestore = attachRetryBudgetRestore(session, retryBudget);
  const onRetry = vi.fn();
  const onRetryExhausted = vi.fn(() => retryBudget.suppressPiRetryForCurrentCall());
  const onTimeoutAfterOutput = vi.fn(() => retryBudget.suppressPiRetryForCurrentCall());

  const retryWrapped = wrapStreamFnPreContentTimeoutRetry(params.baseStreamFn, {
    maxRetries: retryBudget.maxFastTimeoutRetries,
    computeDelayMs: params.computeDelayMs ?? (() => 1),
    ...(params.sleep ? { sleep: params.sleep } : {}),
    onCallStart: () => retryBudget.restore(),
    onRetry,
    onRetryExhausted,
    onTimeoutAfterOutput,
  });
  const onTimeout = vi.fn();
  const onStall = vi.fn();
  session.agent.streamFunction = wrapStreamFnFirstContentTimeout(retryWrapped, {
    timeoutMs: params.firstContentTimeoutMs ?? 60_000,
    onTimeout,
    onStall,
  });

  const retryEvents: AgentSessionEvent[] = [];
  session.subscribe((event) => {
    if (event.type === "auto_retry_start" || event.type === "auto_retry_end") {
      retryEvents.push(event);
    }
  });

  const dispose = () => {
    cleanupRestore();
    retryBudget.restore();
    session.dispose();
  };

  return {
    session,
    settingsManager,
    retryBudget,
    retryEvents,
    onRetry,
    onRetryExhausted,
    onTimeoutAfterOutput,
    onTimeout,
    onStall,
    dispose,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("isFastUpstreamTimeoutError", () => {
  it("matches HTTP 408 and fast upstream request-timeout wording", () => {
    for (const message of [
      "408 Request timed out.",
      "408: Request timed out.",
      "OpenAI API error (408): Request timed out.",
      "HTTP 408 Request Timeout",
      "408 status code (no body)",
      "Request timed out.",
      "Request timed out: deadline exceeded.",
    ]) {
      expect(isFastUpstreamTimeoutError({ message, elapsedMs: 10_000 }), message).toBe(true);
    }

    const structured408 = Object.assign(new Error("Upstream timed out"), { status: 408 });
    expect(isFastUpstreamTimeoutError({ error: structured408, elapsedMs: 10_000 })).toBe(true);

    const timeoutErr = new Error("Request deadline");
    timeoutErr.name = "TimeoutError";
    expect(isFastUpstreamTimeoutError({ error: timeoutErr, elapsedMs: 5_000 })).toBe(true);
  });

  it("rejects both long stall guards and slow timeouts", () => {
    expect(
      isFastUpstreamTimeoutError({
        message: formatProviderFirstContentStallMessage(180_000),
        elapsedMs: 10_000,
      }),
    ).toBe(false);
    expect(
      isFastUpstreamTimeoutError({
        message: formatProviderStreamStallMessage(PROVIDER_STREAM_STALL_TIMEOUT_MS),
        elapsedMs: 10_000,
      }),
    ).toBe(false);
    expect(
      isFastUpstreamTimeoutError({
        message: "408 Request timed out.",
        elapsedMs: 61_000,
      }),
    ).toBe(false);
  });

  it("leaves non-timeout errors, transient 5xx, and generic network resets unchanged", () => {
    for (const message of [
      "LLM error: service unavailable",
      "429 Too Many Requests",
      "429 Request timed out",
      '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      "401 Unauthorized",
      "402 Payment Required",
      "403 Forbidden",
      "404 Not Found",
      "400 Bad Request",
      "prompt is too long: context length exceeded",
      "500 Internal Server Error",
      "502 Bad Gateway",
      "503 Service Unavailable",
      "504 Gateway Timeout",
      "OpenAI API error (504): Gateway Timeout",
      "524 A Timeout Occurred",
      "connect ECONNRESET",
      "connect ECONNREFUSED",
      "socket hang up",
      "fetch failed",
      "Request was aborted.",
    ]) {
      expect(isFastUpstreamTimeoutError({ message, elapsedMs: 10_000 }), message).toBe(false);
    }

    const abortErr = new Error("Request timed out.");
    abortErr.name = "AbortError";
    expect(isFastUpstreamTimeoutError({ error: abortErr, elapsedMs: 1_000 })).toBe(false);
  });
});

describe("createAttemptRetryBudgetCoordinator", () => {
  it("suppresses Pi retries only for the failing call and restores the exact original budget", () => {
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 3 } });
    const applySpy = vi.spyOn(settingsManager, "applyOverrides");
    const coordinator = createAttemptRetryBudgetCoordinator(settingsManager);

    expect(coordinator.maxFastTimeoutRetries).toBe(2);
    expect(applySpy).not.toHaveBeenCalled();

    coordinator.suppressPiRetryForCurrentCall();
    expect(settingsManager.getRetrySettings().maxRetries).toBe(0);

    coordinator.restore();
    expect(settingsManager.getRetrySettings().maxRetries).toBe(3);

    // Idempotent when not currently suppressed.
    const callsAfterRestore = applySpy.mock.calls.length;
    coordinator.restore();
    expect(applySpy).toHaveBeenCalledTimes(callsAfterRestore);
  });

  it("restores Pi retry budget on compaction_start and agent_settled lifecycle events", () => {
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 2 } });
    const coordinator = createAttemptRetryBudgetCoordinator(settingsManager);
    const listeners: Array<(event: { type?: string }) => void> = [];
    const unsubscribe = attachRetryBudgetRestore(
      {
        subscribe: (listener) => {
          listeners.push(listener);
          return () => {
            const index = listeners.indexOf(listener);
            if (index >= 0) {
              listeners.splice(index, 1);
            }
          };
        },
      },
      coordinator,
    );

    coordinator.suppressPiRetryForCurrentCall();
    expect(settingsManager.getRetrySettings().maxRetries).toBe(0);
    for (const listener of listeners) {
      listener({ type: "compaction_start" });
    }
    expect(settingsManager.getRetrySettings().maxRetries).toBe(2);

    coordinator.suppressPiRetryForCurrentCall();
    expect(settingsManager.getRetrySettings().maxRetries).toBe(0);
    for (const listener of listeners) {
      listener({ type: "agent_settled" });
    }
    expect(settingsManager.getRetrySettings().maxRetries).toBe(2);

    unsubscribe();
    expect(listeners).toHaveLength(0);
  });

  it("honors explicit disabled or zero retry settings", () => {
    expect(
      createAttemptRetryBudgetCoordinator({ getRetrySettings: () => ({ enabled: false, maxRetries: 2 }) })
        .maxFastTimeoutRetries,
    ).toBe(0);
    expect(
      createAttemptRetryBudgetCoordinator({ getRetrySettings: () => ({ enabled: true, maxRetries: 0 }) })
        .maxFastTimeoutRetries,
    ).toBe(0);
    expect(
      createAttemptRetryBudgetCoordinator({ getRetrySettings: () => ({ enabled: true, maxRetries: 1 }) })
        .maxFastTimeoutRetries,
    ).toBe(1);
  });
});

describe("wrapStreamFnPreContentTimeoutRetry", () => {
  it("recovers on the same candidate after a fast pre-content 408 without duplicating start events", async () => {
    const delays: number[] = [];
    const onRetry = vi.fn();
    let callCount = 0;
    const baseFn = vi.fn<StreamFn>(() => {
      callCount += 1;
      if (callCount === 1) {
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "start", partial: makeAssistantMessage() });
        stream.push({ type: "text_delta", contentIndex: 0, delta: "", partial: makeAssistantMessage() });
        stream.push({
          type: "error",
          reason: "error",
          error: makeAssistantMessage({
            stopReason: "error",
            errorMessage: "408 Request timed out.",
          }),
        });
        stream.end();
        return stream;
      }
      return makeTextStream("RECOVERED_OK");
    });

    const wrapped = wrapStreamFnPreContentTimeoutRetry(baseFn, {
      computeDelayMs: (attempt) => attempt * 500,
      sleep: async (ms) => {
        delays.push(ms);
      },
      onRetry,
    });

    const events = await collectEvents(wrapped(model, { messages: [] }));
    expect(baseFn).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([500]);
    expect(onRetry).toHaveBeenCalledOnce();
    expect(events.filter((event) => event.type === "start")).toHaveLength(1);
    const done = events.at(-1);
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.message.content).toEqual([{ type: "text", text: "RECOVERED_OK" }]);
    }
  });

  it("exhausts its bounded retry budget (at most 3 calls) then triggers one normal model fallback", async () => {
    const delays: number[] = [];
    const onRetryExhausted = vi.fn();
    const baseFn = vi.fn<StreamFn>(() => makeErrorStream("408 Request timed out."));
    const wrapped = wrapStreamFnFirstContentTimeout(
      wrapStreamFnPreContentTimeoutRetry(baseFn, {
        maxRetries: 2,
        computeDelayMs: (attempt) => attempt * 500,
        sleep: async (ms) => {
          delays.push(ms);
        },
        onRetryExhausted,
      }),
      { timeoutMs: 60_000 },
    );

    const candidateCalls: string[] = [];
    const result = await runWithModelFallback({
      cfg: undefined,
      provider: model.provider,
      model: model.id,
      fallbacksOverride: ["fallback-provider/fallback-model"],
      run: async (provider, modelId) => {
        candidateCalls.push(`${provider}/${modelId}`);
        if (provider === "fallback-provider") {
          return "FALLBACK_OK";
        }
        const events = await collectEvents(wrapped(model, { messages: [] }));
        const last = events.at(-1);
        if (last?.type === "error") {
          throw new Error(last.error.errorMessage);
        }
        throw new Error("expected exhausted 408 error");
      },
    });

    expect(result.result).toBe("FALLBACK_OK");
    expect(candidateCalls).toEqual([`${model.provider}/${model.id}`, "fallback-provider/fallback-model"]);
    expect(baseFn).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([500, 1_000]);
    expect(onRetryExhausted).toHaveBeenCalledOnce();
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]).toMatchObject({
      provider: model.provider,
      model: model.id,
      reason: "timeout",
    });
  });

  it("adds no retry for the 180s provider-first-content-timeout stall guard", async () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const onRetry = vi.fn();
    const baseFn = vi.fn<StreamFn>((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: makeAssistantMessage() });
      options?.signal?.addEventListener("abort", () => stream.end(), { once: true });
      return stream;
    });

    const wrapped = wrapStreamFnFirstContentTimeout(
      wrapStreamFnPreContentTimeoutRetry(baseFn, {
        maxRetries: 2,
        onRetry,
      }),
      { timeoutMs: 180_000, onTimeout },
    );

    const eventsPromise = collectEvents(wrapped(model, { messages: [] }));
    await vi.advanceTimersByTimeAsync(180_000);
    const events = await eventsPromise;

    expect(baseFn).toHaveBeenCalledOnce();
    expect(onTimeout).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
    const last = events.at(-1);
    expect(last?.type).toBe("error");
    if (last?.type === "error") {
      expect(last.error.errorMessage).toBe(formatProviderFirstContentStallMessage(180_000));
    }
  });

  describe("thinking that has begun, behind the retry wrappers of a turn", () => {
    /** The wrappers in a turn's order (`run/attempt.ts`), around a stream the test feeds. */
    function turnStream(baseUrl: string) {
      const upstreams: AssistantMessageEventStream[] = [];
      const onTimeout = vi.fn();
      const onStall = vi.fn();
      const onRetry = vi.fn();
      const baseFn = vi.fn<StreamFn>((_model, _context, options) => {
        const stream = createAssistantMessageEventStream();
        options?.signal?.addEventListener("abort", () => stream.end(), { once: true });
        upstreams.push(stream);
        return stream;
      });
      const wrapped = wrapStreamFnFirstContentTimeout(
        wrapStreamFnPreContentTimeoutRetry(wrapStreamFnLoopbackConnectRetry(baseFn), {
          maxRetries: 2,
          computeDelayMs: () => 0,
          sleep: async () => {},
          onRetry,
        }),
        { timeoutMs: 180_000, onTimeout, onStall },
      );
      const events = collectEvents(wrapped({ ...model, baseUrl }, { messages: [] }));
      const beginThinking = (index = 0) => {
        const partial = makeAssistantMessage();
        upstreams[index]?.push({ type: "start", partial });
        upstreams[index]?.push({ type: "thinking_start", contentIndex: 0, partial });
      };
      return { upstreams, onTimeout, onStall, onRetry, baseFn, events, beginThinking };
    }

    const answer = (stream: AssistantMessageEventStream | undefined) => {
      const message = makeAssistantMessage({ content: [{ type: "text", text: "answer" }] });
      stream?.push({ type: "text_delta", contentIndex: 1, delta: "answer", partial: message });
      stream?.push({ type: "done", reason: "stop", message });
    };

    it.each([
      ["a provider's address", "https://example.invalid"],
      ["a router on this machine", "http://127.0.0.1:8317/v1"],
    ])("passes 180 seconds without text and is answered: %s", async (_name, baseUrl) => {
      vi.useFakeTimers();
      const turn = turnStream(baseUrl);
      await vi.advanceTimersByTimeAsync(0);
      turn.beginThinking();
      await vi.advanceTimersByTimeAsync(200_000);
      expect(turn.onTimeout).not.toHaveBeenCalled();
      answer(turn.upstreams[0]);
      expect((await turn.events).map((event) => event.type)).toEqual(["start", "thinking_start", "text_delta", "done"]);
      expect(turn.baseFn).toHaveBeenCalledOnce();
    });

    it("ends at the stall deadline when nothing follows", async () => {
      vi.useFakeTimers();
      const turn = turnStream("http://127.0.0.1:8317/v1");
      await vi.advanceTimersByTimeAsync(0);
      turn.beginThinking();
      await vi.advanceTimersByTimeAsync(PROVIDER_STREAM_STALL_TIMEOUT_MS - 1);
      expect(turn.onStall).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const last = (await turn.events).at(-1);
      expect(turn.onStall).toHaveBeenCalledOnce();
      expect(turn.onTimeout).not.toHaveBeenCalled();
      expect(turn.onRetry).not.toHaveBeenCalled();
      expect(last?.type === "error" && last.error.errorMessage).toBe(
        formatProviderStreamStallMessage(PROVIDER_STREAM_STALL_TIMEOUT_MS),
      );
    });

    it("is not cut while events without text keep arriving", async () => {
      vi.useFakeTimers();
      const turn = turnStream("https://example.invalid");
      await vi.advanceTimersByTimeAsync(0);
      turn.beginThinking();
      for (let i = 0; i < 3; i += 1) {
        await vi.advanceTimersByTimeAsync(200_000);
        turn.upstreams[0]?.push({
          type: "thinking_delta",
          contentIndex: 0,
          delta: "",
          partial: makeAssistantMessage(),
        });
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(turn.onStall).not.toHaveBeenCalled();
      answer(turn.upstreams[0]);
      expect((await turn.events).at(-1)?.type).toBe("done");
    });

    it("keeps its retry on the same account when the request then times out", async () => {
      vi.useFakeTimers();
      const turn = turnStream("https://example.invalid");
      await vi.advanceTimersByTimeAsync(0);
      turn.beginThinking();
      turn.upstreams[0]?.push({
        type: "error",
        reason: "error",
        error: makeAssistantMessage({ stopReason: "error", errorMessage: "408 Request timed out." }),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(turn.onRetry).toHaveBeenCalledOnce();
      expect(turn.baseFn).toHaveBeenCalledTimes(2);
      turn.beginThinking(1);
      answer(turn.upstreams[1]);
      expect((await turn.events).map((event) => event.type)).toEqual(["start", "thinking_start", "text_delta", "done"]);
    });
  });

  it("adds no retry for the 5-minute mid-stream silence stall guard", async () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const onRetry = vi.fn();
    const baseFn = vi.fn<StreamFn>((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      const partial = makeAssistantMessage({ content: [{ type: "text", text: "Half" }] });
      stream.push({ type: "start", partial: makeAssistantMessage() });
      stream.push({ type: "text_delta", contentIndex: 0, delta: "Half", partial });
      options?.signal?.addEventListener("abort", () => stream.end(), { once: true });
      return stream;
    });

    const wrapped = wrapStreamFnFirstContentTimeout(
      wrapStreamFnPreContentTimeoutRetry(baseFn, {
        maxRetries: 2,
        onRetry,
      }),
      { timeoutMs: 180_000, onStall },
    );

    const eventsPromise = collectEvents(wrapped(model, { messages: [] }));
    await vi.advanceTimersByTimeAsync(PROVIDER_STREAM_STALL_TIMEOUT_MS);
    const events = await eventsPromise;

    expect(baseFn).toHaveBeenCalledOnce();
    expect(onStall).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
    const last = events.at(-1);
    expect(last?.type).toBe("error");
    if (last?.type === "error") {
      expect(last.error.errorMessage).toBe(formatProviderStreamStallMessage(PROVIDER_STREAM_STALL_TIMEOUT_MS));
    }
  });

  it("never retries a 408 mid-stream in the same call after partial text output", async () => {
    const onRetry = vi.fn();
    const onTimeoutAfterOutput = vi.fn();
    const baseFn = vi.fn<StreamFn>(() => {
      const stream = createAssistantMessageEventStream();
      const partial = makeAssistantMessage({ content: [{ type: "text", text: "Partial " }] });
      stream.push({ type: "start", partial: makeAssistantMessage() });
      stream.push({ type: "text_delta", contentIndex: 0, delta: "Partial ", partial });
      stream.push({
        type: "error",
        reason: "error",
        error: makeAssistantMessage({
          content: [{ type: "text", text: "Partial " }],
          stopReason: "error",
          errorMessage: "408 Request timed out.",
        }),
      });
      stream.end();
      return stream;
    });

    const wrapped = wrapStreamFnPreContentTimeoutRetry(baseFn, {
      maxRetries: 2,
      onRetry,
      onTimeoutAfterOutput,
    });

    const events = await collectEvents(wrapped(model, { messages: [] }));
    expect(baseFn).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
    expect(onTimeoutAfterOutput).toHaveBeenCalledOnce();
    expect(events.at(-1)?.type).toBe("error");
  });

  it("never retries a 408 mid-stream in the same call after a tool call with no text", async () => {
    const onRetry = vi.fn();
    const onTimeoutAfterOutput = vi.fn();
    const toolPartial = makeToolCallOnlyMessage();
    const baseFn = vi.fn<StreamFn>(() => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: makeAssistantMessage() });
      stream.push({ type: "toolcall_start", contentIndex: 0, partial: toolPartial });
      stream.push({
        type: "error",
        reason: "error",
        error: makeAssistantMessage({
          content: toolPartial.content,
          stopReason: "error",
          errorMessage: "408 Request timed out.",
        }),
      });
      stream.end();
      return stream;
    });

    const wrapped = wrapStreamFnPreContentTimeoutRetry(baseFn, {
      maxRetries: 2,
      onRetry,
      onTimeoutAfterOutput,
    });

    const events = await collectEvents(wrapped(model, { messages: [] }));
    expect(baseFn).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
    expect(onTimeoutAfterOutput).toHaveBeenCalledOnce();
    expect(events.at(-1)?.type).toBe("error");
  });

  it("retries a fast pre-content 408 on call 2 after call 1 completed with text", async () => {
    const onRetry = vi.fn();
    const onTimeoutAfterOutput = vi.fn();
    let callCount = 0;
    const baseFn = vi.fn<StreamFn>(() => {
      callCount += 1;
      if (callCount === 1) {
        return makeTextStream("FIRST_DONE");
      }
      if (callCount === 2) {
        return makeErrorStream("408 Request timed out.");
      }
      return makeTextStream("SECOND_RECOVERED");
    });

    const wrapped = wrapStreamFnPreContentTimeoutRetry(baseFn, {
      maxRetries: 2,
      computeDelayMs: () => 1,
      sleep: async () => {},
      onRetry,
      onTimeoutAfterOutput,
    });

    const firstEvents = await collectEvents(wrapped(model, { messages: [] }));
    expect(firstEvents.at(-1)?.type).toBe("done");

    const secondEvents = await collectEvents(wrapped(model, { messages: [] }));
    const secondDone = secondEvents.at(-1);
    expect(secondDone?.type).toBe("done");
    if (secondDone?.type === "done") {
      expect(secondDone.message.content).toEqual([{ type: "text", text: "SECOND_RECOVERED" }]);
    }
    expect(baseFn).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onTimeoutAfterOutput).not.toHaveBeenCalled();
  });

  it("retries a fast pre-content 408 on call 2 after call 1 completed with a tool-call-only response and resets retry count on success", async () => {
    const onRetry = vi.fn();
    const onTimeoutAfterOutput = vi.fn();
    let callCount = 0;
    const baseFn = vi.fn<StreamFn>(() => {
      callCount += 1;
      // Call 1: 408 once, then succeeds with tool-call-only response (uses 1 retry, then resets).
      if (callCount === 1) {
        return makeErrorStream("408 Request timed out.");
      }
      if (callCount === 2) {
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "toolUse", message: makeToolCallOnlyMessage() });
        stream.end();
        return stream;
      }
      // Call 2: 408 twice, then succeeds on retry 2 (proving retry counter reset after call 1).
      if (callCount === 3 || callCount === 4) {
        return makeErrorStream("408 Request timed out.");
      }
      return makeTextStream("AFTER_TOOL_OK");
    });

    const wrapped = wrapStreamFnPreContentTimeoutRetry(baseFn, {
      maxRetries: 2,
      computeDelayMs: () => 1,
      sleep: async () => {},
      onRetry,
      onTimeoutAfterOutput,
    });

    const firstEvents = await collectEvents(wrapped(model, { messages: [] }));
    expect(firstEvents.at(-1)?.type).toBe("done");

    const secondEvents = await collectEvents(wrapped(model, { messages: [] }));
    const secondDone = secondEvents.at(-1);
    expect(secondDone?.type).toBe("done");
    if (secondDone?.type === "done") {
      expect(secondDone.message.content).toEqual([{ type: "text", text: "AFTER_TOOL_OK" }]);
    }
    expect(baseFn).toHaveBeenCalledTimes(5);
    expect(onRetry).toHaveBeenCalledTimes(3);
    expect(onTimeoutAfterOutput).not.toHaveBeenCalled();
  });

  it("cancels immediately during backoff without retrying or falling over", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const onRetry = vi.fn();
    const baseFn = vi.fn<StreamFn>(() => makeErrorStream("408 Request timed out."));

    const wrapped = wrapStreamFnFirstContentTimeout(
      wrapStreamFnPreContentTimeoutRetry(baseFn, {
        maxRetries: 2,
        computeDelayMs: () => 5_000,
        onRetry,
      }),
      { timeoutMs: 60_000 },
    );

    const eventsPromise = collectEvents(wrapped(model, { messages: [] }, { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(0);
    expect(onRetry).toHaveBeenCalledOnce();
    expect(baseFn).toHaveBeenCalledOnce();

    controller.abort(new Error("user stopped"));
    await vi.advanceTimersByTimeAsync(10_000);
    const events = await eventsPromise;

    expect(baseFn).toHaveBeenCalledOnce();
    const last = events.at(-1);
    expect(last?.type).toBe("error");
    if (last?.type === "error") {
      expect(last.reason).toBe("aborted");
      expect(last.error.stopReason).toBe("aborted");
    }
  });
});

describe("bounded retries across layers with real Pi AgentSession", () => {
  it("bounds total calls per candidate to at most 3 on persistent fast 408, falls over once, and restores Pi budget", async () => {
    const baseStreamFn = vi.fn<StreamFn>(() => makeErrorStream("408 Request timed out."));
    const candidateCalls: string[] = [];
    let observedRetryEvents: AgentSessionEvent[] = [];
    let maxRetriesAfterPrompt: number | undefined;

    const result = await runWithModelFallback({
      cfg: undefined,
      provider: model.provider,
      model: model.id,
      fallbacksOverride: ["fallback-provider/fallback-model"],
      run: async (provider, modelId) => {
        candidateCalls.push(`${provider}/${modelId}`);
        if (provider === "fallback-provider") {
          return "FALLBACK_OK";
        }
        const harness = await createRealPiRetrySession({
          baseStreamFn,
          retrySettings: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
        });
        try {
          await harness.session.prompt("hello");
          observedRetryEvents = harness.retryEvents;
          // agent_settled restores Pi's budget right after _prepareRetry declines.
          maxRetriesAfterPrompt = harness.settingsManager.getRetrySettings().maxRetries;
          const lastMessage = harness.session.agent.state.messages.at(-1);
          if (lastMessage?.role === "assistant" && lastMessage.stopReason === "error") {
            throw new Error(lastMessage.errorMessage);
          }
          throw new Error("expected exhausted 408 error");
        } finally {
          harness.dispose();
        }
      },
    });

    expect(result.result).toBe("FALLBACK_OK");
    expect(candidateCalls).toEqual([`${model.provider}/${model.id}`, "fallback-provider/fallback-model"]);
    // 1 initial + 2 fast-timeout retries = 3 total calls (never multiplied by Pi's auto-retry).
    expect(baseStreamFn).toHaveBeenCalledTimes(3);
    expect(observedRetryEvents).toEqual([]);
    expect(maxRetriesAfterPrompt).toBe(2);
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]).toMatchObject({
      provider: model.provider,
      model: model.id,
      reason: "timeout",
    });
  });

  it("prevents Pi AgentSession from silently replaying a 408 mid-stream after partial text, then restores Pi budget", async () => {
    const baseStreamFn = vi.fn<StreamFn>(() => {
      const stream = createAssistantMessageEventStream();
      const partial = makeAssistantMessage({ content: [{ type: "text", text: "Half answer" }] });
      stream.push({ type: "start", partial: makeAssistantMessage() });
      stream.push({ type: "text_delta", contentIndex: 0, delta: "Half answer", partial });
      stream.push({
        type: "error",
        reason: "error",
        error: makeAssistantMessage({
          content: [{ type: "text", text: "Half answer" }],
          stopReason: "error",
          errorMessage: "408 Request timed out.",
        }),
      });
      stream.end();
      return stream;
    });

    const harness = await createRealPiRetrySession({
      baseStreamFn,
      retrySettings: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
    });
    try {
      await harness.session.prompt("hello");
      expect(baseStreamFn).toHaveBeenCalledOnce();
      expect(harness.onRetry).not.toHaveBeenCalled();
      expect(harness.onTimeoutAfterOutput).toHaveBeenCalledOnce();
      expect(harness.retryEvents).toEqual([]);
      expect(harness.settingsManager.getRetrySettings().maxRetries).toBe(2);
    } finally {
      harness.dispose();
    }
  });

  it("retries a pre-content 408 on call 2 after a completed tool-call-only call 1 without replaying the tool", async () => {
    const probeExecute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "TOOL_DONE" }],
      details: {},
    }));
    const probeTool = {
      name: "probe_tool",
      label: "probe_tool",
      description: "Deterministic tool call",
      parameters: Type.Object({}),
      execute: async () => await probeExecute(),
    } satisfies ToolDefinition;

    let callCount = 0;
    const baseStreamFn = vi.fn<StreamFn>(() => {
      callCount += 1;
      if (callCount === 1) {
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "toolUse", message: makeToolCallOnlyMessage("probe_tool") });
        stream.end();
        return stream;
      }
      if (callCount === 2) {
        return makeErrorStream("408 Request timed out.");
      }
      return makeTextStream("FINAL_AFTER_TOOL_OK");
    });

    const harness = await createRealPiRetrySession({
      baseStreamFn,
      customTools: [probeTool],
      retrySettings: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
    });
    try {
      await harness.session.prompt("run probe");
      expect(probeExecute).toHaveBeenCalledOnce();
      expect(baseStreamFn).toHaveBeenCalledTimes(3);
      expect(harness.onRetry).toHaveBeenCalledOnce();
      expect(harness.onTimeoutAfterOutput).not.toHaveBeenCalled();
      expect(harness.retryEvents).toEqual([]);
      expect(harness.settingsManager.getRetrySettings().maxRetries).toBe(2);
      expect(harness.session.agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "FINAL_AFTER_TOOL_OK" }],
      });
    } finally {
      harness.dispose();
    }
  });

  it("gives a later 429 Pi's full 2 retries after an earlier call recovered via wrapper retry", async () => {
    const probeExecute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "TOOL_DONE" }],
      details: {},
    }));
    const probeTool = {
      name: "probe_tool",
      label: "probe_tool",
      description: "Deterministic tool call",
      parameters: Type.Object({}),
      execute: async () => await probeExecute(),
    } satisfies ToolDefinition;

    let callCount = 0;
    const baseStreamFn = vi.fn<StreamFn>(() => {
      callCount += 1;
      // Call 1: fast 408 recovered via wrapper retry -> emits tool call.
      if (callCount === 1) {
        return makeErrorStream("408 Request timed out.");
      }
      if (callCount === 2) {
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "toolUse", message: makeToolCallOnlyMessage("probe_tool") });
        stream.end();
        return stream;
      }
      // Call 2: transient 429 twice -> Pi AgentSession must still have its full 2 retries.
      if (callCount === 3 || callCount === 4) {
        return makeErrorStream("429 Too Many Requests");
      }
      return makeTextStream("RECOVERED_AFTER_429_PI_RETRIES");
    });

    const harness = await createRealPiRetrySession({
      baseStreamFn,
      customTools: [probeTool],
      retrySettings: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
    });
    try {
      await harness.session.prompt("run probe");
      expect(probeExecute).toHaveBeenCalledOnce();
      expect(baseStreamFn).toHaveBeenCalledTimes(5);
      expect(harness.onRetry).toHaveBeenCalledOnce();
      expect(harness.onRetryExhausted).not.toHaveBeenCalled();
      expect(harness.settingsManager.getRetrySettings().maxRetries).toBe(2);
      const retryStarts = harness.retryEvents.filter((event) => event.type === "auto_retry_start");
      expect(retryStarts).toHaveLength(2);
      expect(retryStarts).toMatchObject([
        { type: "auto_retry_start", attempt: 1, maxAttempts: 2 },
        { type: "auto_retry_start", attempt: 2, maxAttempts: 2 },
      ]);
      expect(harness.session.agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "RECOVERED_AFTER_429_PI_RETRIES" }],
      });
    } finally {
      harness.dispose();
    }
  });

  it("recovers on the same candidate during continueAgentRun (inputSystemEntry / fallback continuation path)", async () => {
    let callCount = 0;
    const baseStreamFn = vi.fn<StreamFn>(() => {
      callCount += 1;
      if (callCount === 1) {
        return makeErrorStream("408 Request timed out.");
      }
      return makeTextStream("CONTINUED_OK");
    });

    const harness = await createRealPiRetrySession({
      baseStreamFn,
      retrySettings: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
    });
    try {
      harness.session.agent.state.messages = [
        {
          role: "user",
          content: [{ type: "text", text: "system input turn" }],
          timestamp: 1,
        },
      ];
      await continueAgentRun(harness.session);
      expect(baseStreamFn).toHaveBeenCalledTimes(2);
      expect(harness.onRetry).toHaveBeenCalledOnce();
      const last = harness.session.agent.state.messages.at(-1);
      expect(last).toMatchObject({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "CONTINUED_OK" }],
      });
    } finally {
      harness.dispose();
    }
  });

  it("leaves non-timeout retryable errors (e.g. HTTP 500) on Pi's existing auto-retry path", async () => {
    let callCount = 0;
    const baseStreamFn = vi.fn<StreamFn>(() => {
      callCount += 1;
      if (callCount === 1) {
        return makeErrorStream("500 Internal Server Error");
      }
      return makeTextStream("PI_RETRY_OK");
    });

    const harness = await createRealPiRetrySession({
      baseStreamFn,
      retrySettings: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
    });
    try {
      await harness.session.prompt("hello");
      expect(baseStreamFn).toHaveBeenCalledTimes(2);
      expect(harness.onRetry).not.toHaveBeenCalled();
      expect(harness.onRetryExhausted).not.toHaveBeenCalled();
      expect(harness.onTimeoutAfterOutput).not.toHaveBeenCalled();
      expect(harness.retryEvents.map((event) => event.type)).toEqual(["auto_retry_start", "auto_retry_end"]);
    } finally {
      harness.dispose();
    }
  });

  it("matches pre-content transient network/stream-drop errors while excluding slow drops, HTTP statuses, ECONNREFUSED, and stall guards", () => {
    for (const message of [
      "Connection error.",
      "terminated",
      "LLM request failed: network connection error.",
      "connect ECONNRESET",
      "socket hang up",
      "fetch failed",
      "Anthropic stream ended before message_stop",
      "Provider anthropic response ended without sending any chunks.",
    ]) {
      expect(isPreContentTransientNetworkError({ message, elapsedMs: 10_000 }), message).toBe(true);
    }

    expect(isPreContentTransientNetworkError({ message: "Connection error.", elapsedMs: 61_000 })).toBe(false);
    expect(isPreContentTransientNetworkError({ message: "terminated", elapsedMs: 61_000 })).toBe(false);
    expect(isPreContentTransientNetworkError({ message: "connect ECONNRESET", elapsedMs: 61_000 })).toBe(false);

    for (const message of [
      formatProviderFirstContentStallMessage(180_000),
      formatProviderStreamStallMessage(PROVIDER_STREAM_STALL_TIMEOUT_MS),
      "connect ECONNREFUSED",
      "403 terminated",
      "The process was terminated.",
      "429 Too Many Requests",
      "401 Unauthorized",
      "402 Payment Required",
      "500 Internal Server Error",
      "502 Bad Gateway",
      "503 Service Unavailable",
      "Request was aborted.",
    ]) {
      expect(isPreContentTransientNetworkError({ message, elapsedMs: 10_000 }), message).toBe(false);
    }
  });

  it("does not retry Connection error. in the stream wrapper once elapsedMs exceeds maxElapsedMs (61s)", async () => {
    let clock = 0;
    const baseFn = vi.fn<StreamFn>(() => {
      clock += 61_000;
      return makeErrorStream("Connection error.");
    });
    const onRetry = vi.fn();
    const wrapped = wrapStreamFnPreContentTimeoutRetry(baseFn, {
      maxRetries: 2,
      now: () => clock,
      sleep: vi.fn(async () => {}),
      onRetry,
    });

    const stream = await wrapped(model, { messages: [] } as never, {});
    const result = await stream.result();
    expect(result.stopReason).toBe("error");
    expect(baseFn).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("suppresses both wrapper and Pi auto-retries on prompt() when a cooling probe sets maxRetries=0 and suppresses Pi budget", async () => {
    for (const errorMessage of ["408 Request timed out.", "Connection error."]) {
      const baseStreamFn = vi.fn<StreamFn>(() => makeErrorStream(errorMessage));
      const harness = await createRealPiRetrySession({
        baseStreamFn,
        retrySettings: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
      });
      try {
        const probeCoordinator = createAttemptRetryBudgetCoordinator(harness.settingsManager);
        probeCoordinator.suppressPiRetryForCurrentCall();
        harness.session.agent.streamFunction = wrapStreamFnPreContentTimeoutRetry(baseStreamFn, {
          maxRetries: 0,
          sleep: vi.fn(async () => {}),
          onRetry: harness.onRetry,
        });

        await harness.session.prompt("probe turn");
        expect(baseStreamFn, errorMessage).toHaveBeenCalledTimes(1);
        expect(harness.onRetry, errorMessage).not.toHaveBeenCalled();
        expect(harness.retryEvents, errorMessage).toEqual([]);

        probeCoordinator.restore();
        expect(harness.settingsManager.getRetrySettings().maxRetries).toBe(2);
      } finally {
        harness.dispose();
      }
    }
  });

  it("recovers on the same candidate during continueAgentRun after Connection error., ECONNRESET, and premature stream drop", async () => {
    for (const errorMessage of [
      "Connection error.",
      "connect ECONNRESET",
      "Anthropic stream ended before message_stop",
    ]) {
      let callCount = 0;
      const baseStreamFn = vi.fn<StreamFn>(() => {
        callCount += 1;
        if (callCount === 1) {
          return makeErrorStream(errorMessage);
        }
        return makeTextStream(`RECOVERED:${errorMessage}`);
      });

      const harness = await createRealPiRetrySession({
        baseStreamFn,
        retrySettings: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
      });
      try {
        harness.session.agent.state.messages = [
          {
            role: "user",
            content: [{ type: "text", text: "post-restart continuation turn" }],
            timestamp: 1,
          },
        ];
        await continueAgentRun(harness.session);
        expect(baseStreamFn).toHaveBeenCalledTimes(2);
        expect(harness.onRetry).toHaveBeenCalledOnce();
        expect(harness.session.agent.state.messages.at(-1)).toMatchObject({
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: `RECOVERED:${errorMessage}` }],
        });
      } finally {
        harness.dispose();
      }
    }
  });

  it("skips retrying when shouldSkipRetry reports inner loopback retries already exhausted", async () => {
    const baseFn = vi.fn<StreamFn>(() => makeErrorStream("Connection error."));
    const onRetry = vi.fn();
    const wrapped = wrapStreamFnPreContentTimeoutRetry(baseFn, {
      maxRetries: 2,
      shouldSkipRetry: () => true,
      sleep: vi.fn(async () => {}),
      onRetry,
    });

    const stream = await wrapped(model, { messages: [] } as never, {});
    const result = await stream.result();
    expect(result.stopReason).toBe("error");
    expect(baseFn).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });
});
