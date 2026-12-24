import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyFailoverReason } from "../pi-embedded-helpers.js";
import {
  DEFAULT_PROVIDER_FIRST_CONTENT_TIMEOUT_MS,
  formatProviderFirstContentStallMessage,
  formatProviderStreamStallMessage,
  PROVIDER_STREAM_STALL_TIMEOUT_MS,
  wrapStreamFnFirstContentTimeout,
} from "./provider-first-content-timeout.js";

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const model: Model<"openai-completions"> = {
  id: "test-model",
  name: "Test model",
  api: "openai-completions",
  provider: "test-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

function assistantMessage(
  content: AssistantMessage["content"] = [],
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason,
    timestamp: 1,
  };
}

async function collectEvents(stream: AssistantMessageEventStream | Promise<AssistantMessageEventStream>) {
  const events: AssistantMessageEvent[] = [];
  for await (const event of await stream) {
    events.push(event);
  }
  return events;
}

function createHarness(timeoutMs = 25) {
  const upstream = createAssistantMessageEventStream();
  const onTimeout = vi.fn();
  const onStall = vi.fn();
  const onEvent = vi.fn();
  let signal: AbortSignal | undefined;
  const baseFn = vi.fn<StreamFn>((_model, _context, options) => {
    signal = options?.signal;
    signal?.addEventListener("abort", () => upstream.end(), { once: true });
    return upstream;
  });
  const wrapped = wrapStreamFnFirstContentTimeout(baseFn, { timeoutMs, onTimeout, onStall, onEvent });
  const output = wrapped(model, { messages: [] });
  return { onEvent, onStall, onTimeout, output, signal: () => signal, upstream };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("provider first-content timeout", () => {
  it("does not end a request at 180 seconds once thinking has begun", async () => {
    vi.useFakeTimers();
    const harness = createHarness(DEFAULT_PROVIDER_FIRST_CONTENT_TIMEOUT_MS);
    const eventsPromise = collectEvents(harness.output);
    const partial = assistantMessage();

    harness.upstream.push({ type: "start", partial });
    harness.upstream.push({ type: "thinking_start", contentIndex: 0, partial });

    await vi.advanceTimersByTimeAsync(DEFAULT_PROVIDER_FIRST_CONTENT_TIMEOUT_MS);

    expect(harness.onTimeout).not.toHaveBeenCalled();
    expect(harness.signal()?.aborted).toBe(false);

    const finalMessage = assistantMessage([{ type: "text", text: "answer" }]);
    harness.upstream.push({ type: "text_delta", contentIndex: 1, delta: "answer", partial: finalMessage });
    harness.upstream.push({ type: "done", reason: "stop", message: finalMessage });
    const events = await eventsPromise;

    expect(events.map((event) => event.type)).toEqual(["start", "thinking_start", "text_delta", "done"]);
    expect(harness.onTimeout).not.toHaveBeenCalled();
    expect(harness.onStall).not.toHaveBeenCalled();
  });

  it("still ends a request at 180 seconds when nothing has arrived", async () => {
    vi.useFakeTimers();
    const harness = createHarness(DEFAULT_PROVIDER_FIRST_CONTENT_TIMEOUT_MS);
    const eventsPromise = collectEvents(harness.output);

    await vi.advanceTimersByTimeAsync(DEFAULT_PROVIDER_FIRST_CONTENT_TIMEOUT_MS - 1);
    expect(harness.onTimeout).not.toHaveBeenCalled();
    expect(harness.signal()?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const events = await eventsPromise;

    const last = events.at(-1);
    expect(last?.type).toBe("error");
    if (last?.type === "error") {
      expect(last.error.errorMessage).toBe(
        formatProviderFirstContentStallMessage(DEFAULT_PROVIDER_FIRST_CONTENT_TIMEOUT_MS),
      );
    }
    expect(harness.onTimeout).toHaveBeenCalledOnce();
    expect(harness.signal()?.aborted).toBe(true);
  });

  it("does not treat empty deltas or empty block ends as content", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const eventsPromise = collectEvents(harness.output);
    const partial = assistantMessage();

    harness.upstream.push({ type: "start", partial });
    harness.upstream.push({ type: "text_start", contentIndex: 0, partial });
    harness.upstream.push({ type: "text_delta", contentIndex: 0, delta: "", partial });
    harness.upstream.push({ type: "text_end", contentIndex: 0, content: "", partial });

    await vi.advanceTimersByTimeAsync(25);
    await eventsPromise;

    expect(harness.onTimeout).toHaveBeenCalledOnce();
    expect(harness.signal()?.aborted).toBe(true);
  });

  it("removes the deadline after a non-empty content delta", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const eventsPromise = collectEvents(harness.output);
    const partial = assistantMessage();
    const contentPartial = assistantMessage([{ type: "text", text: "hello" }]);

    harness.upstream.push({ type: "start", partial });
    harness.upstream.push({ type: "text_start", contentIndex: 0, partial });
    harness.upstream.push({
      type: "text_delta",
      contentIndex: 0,
      delta: "hello",
      partial: contentPartial,
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(harness.onTimeout).not.toHaveBeenCalled();
    expect(harness.signal()?.aborted).toBe(false);

    const finalMessage = assistantMessage([{ type: "text", text: "hello" }]);
    harness.upstream.push({ type: "done", reason: "stop", message: finalMessage });
    const events = await eventsPromise;

    expect(events.at(-1)?.type).toBe("done");
    expect(harness.onTimeout).not.toHaveBeenCalled();
  });

  it("removes the deadline when a provider finishes with a tool call", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const eventsPromise = collectEvents(harness.output);
    const partial = assistantMessage();
    const toolMessage = assistantMessage(
      [{ type: "toolCall", id: "call-1", name: "slow_tool", arguments: {} }],
      "toolUse",
    );

    harness.upstream.push({ type: "start", partial });
    harness.upstream.push({ type: "done", reason: "toolUse", message: toolMessage });
    await eventsPromise;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(harness.onTimeout).not.toHaveBeenCalled();
    expect(harness.signal()?.aborted).toBe(false);
  });

  it("turns an instantly-closed empty stream into a retryable provider error", async () => {
    // pi 0.61.1 raised "... without sending any chunks" itself; pi 0.8x
    // completes with an empty success, so the wrapper restores the error.
    const harness = createHarness(60_000);
    const eventsPromise = collectEvents(harness.output);
    const empty = assistantMessage();
    empty.usage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };

    harness.upstream.push({ type: "done", reason: "stop", message: empty });
    const events = await eventsPromise;

    const last = events.at(-1);
    expect(last?.type).toBe("error");
    if (last?.type === "error") {
      expect(last.error.errorMessage).toContain("without sending any chunks");
      expect(last.error.stopReason).toBe("error");
    }
  });

  it("passes through a legitimately empty completion that carries usage", async () => {
    const harness = createHarness(60_000);
    const eventsPromise = collectEvents(harness.output);

    // Zero content but non-zero usage: the provider genuinely responded.
    harness.upstream.push({ type: "done", reason: "stop", message: assistantMessage() });
    const events = await eventsPromise;

    expect(events.at(-1)?.type).toBe("done");
  });
});

describe("provider stream stall (#778)", () => {
  // A chat hung for ten hours: the provider stream started, then went silent,
  // and only the 48-hour run timeout bounded it, because the first-content
  // deadline clears on the first chunk.
  it("ends a stream that goes silent after its first chunk at five minutes, as a fallback-able error", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const eventsPromise = collectEvents(harness.output);
    const partial = assistantMessage([{ type: "text", text: "Hel" }]);

    harness.upstream.push({ type: "start", partial: assistantMessage() });
    harness.upstream.push({ type: "text_delta", contentIndex: 0, delta: "Hel", partial });
    await vi.advanceTimersByTimeAsync(PROVIDER_STREAM_STALL_TIMEOUT_MS - 1);

    expect(harness.onStall).not.toHaveBeenCalled();
    expect(harness.signal()?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const events = await eventsPromise;

    const last = events.at(-1);
    expect(last?.type).toBe("error");
    if (last?.type !== "error") {
      throw new Error("expected the stall to end the stream with an error");
    }
    const message = formatProviderStreamStallMessage(PROVIDER_STREAM_STALL_TIMEOUT_MS);
    expect(last.error.errorMessage).toBe(message);
    expect(last.error.stopReason).toBe("error");
    // What was already streamed stays on the failed message.
    expect(last.error.content).toEqual([{ type: "text", text: "Hel" }]);
    expect(harness.signal()?.aborted).toBe(true);
    expect(harness.onStall).toHaveBeenCalledOnce();
    expect(harness.onStall).toHaveBeenCalledWith({
      provider: model.provider,
      model: model.id,
      timeoutMs: PROVIDER_STREAM_STALL_TIMEOUT_MS,
      message,
    });
    expect(harness.onTimeout).not.toHaveBeenCalled();
    // Player One's fallback reads it as a timeout; Pi's own retry does not, so the
    // silent model is not tried again before the next candidate.
    expect(classifyFailoverReason(message)).toBe("timeout");
    expect(isRetryableAssistantError(last.error)).toBe(false);
  });

  it("never ends a slow stream whose events keep arriving, however long it runs", async () => {
    vi.useFakeTimers();
    // First-content deadline off: this is the stall deadline's case alone.
    const harness = createHarness(0);
    const eventsPromise = collectEvents(harness.output);
    const gap = PROVIDER_STREAM_STALL_TIMEOUT_MS - 1_000;

    harness.upstream.push({ type: "start", partial: assistantMessage() });
    // Thinking first, then text, each event just inside the stall deadline,
    // for over half an hour in total.
    for (let index = 0; index < 4; index += 1) {
      await vi.advanceTimersByTimeAsync(gap);
      harness.upstream.push({
        type: "thinking_delta",
        contentIndex: 0,
        delta: "hmm",
        partial: assistantMessage([{ type: "thinking", thinking: "hmm" }]),
      });
    }
    for (let index = 0; index < 4; index += 1) {
      await vi.advanceTimersByTimeAsync(gap);
      harness.upstream.push({
        type: "text_delta",
        contentIndex: 1,
        delta: "x",
        partial: assistantMessage([{ type: "text", text: "x" }]),
      });
    }
    await vi.advanceTimersByTimeAsync(gap);
    harness.upstream.push({ type: "done", reason: "stop", message: assistantMessage([{ type: "text", text: "x" }]) });
    const events = await eventsPromise;
    await vi.advanceTimersByTimeAsync(PROVIDER_STREAM_STALL_TIMEOUT_MS * 2);

    expect(events.at(-1)?.type).toBe("done");
    expect(harness.onStall).not.toHaveBeenCalled();
    expect(harness.signal()?.aborted).toBe(false);
    // Every upstream event reaches the progress observer.
    expect(harness.onEvent).toHaveBeenCalledTimes(10);
  });

  it("does not bound the wait for the first event: that is the first-content deadline's", async () => {
    vi.useFakeTimers();
    const harness = createHarness(0);
    const eventsPromise = collectEvents(harness.output);

    await vi.advanceTimersByTimeAsync(PROVIDER_STREAM_STALL_TIMEOUT_MS * 2);
    expect(harness.onStall).not.toHaveBeenCalled();

    harness.upstream.push({ type: "done", reason: "stop", message: assistantMessage([{ type: "text", text: "ok" }]) });
    expect((await eventsPromise).at(-1)?.type).toBe("done");
  });
});

// Router plan B-5c: a turn through a CLIProxyAPI router carries which account
// answered it (`routerTrace`). When this wrapper replaces the message with its
// own error, the router still answered, so the trace stays on it.
describe("provider first-content timeout keeps the router trace", () => {
  const trace = { authIndex: "ca70a1b2c3d4e5f6", requestId: "019c2a7e-4b1d-7f3a-9e2c-5d8b6a4f1e0c" };

  it("keeps it on the error that ends a stream gone silent after the headers", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const eventsPromise = collectEvents(harness.output);
    const partial = { ...assistantMessage([{ type: "text", text: "Hel" }]), routerTrace: trace };

    harness.upstream.push({ type: "start", partial });
    harness.upstream.push({ type: "text_delta", contentIndex: 0, delta: "Hel", partial });
    await vi.advanceTimersByTimeAsync(PROVIDER_STREAM_STALL_TIMEOUT_MS);
    const last = (await eventsPromise).at(-1);

    expect(last?.type).toBe("error");
    expect(last?.type === "error" ? (last.error as { routerTrace?: unknown }).routerTrace : undefined).toEqual(trace);
  });

  it("keeps it on the error that replaces an empty answer", async () => {
    const harness = createHarness(60_000);
    const eventsPromise = collectEvents(harness.output);
    const empty = {
      ...assistantMessage(),
      usage: { ...usage, input: 0, output: 0, totalTokens: 0 },
      routerTrace: trace,
    };

    harness.upstream.push({ type: "done", reason: "stop", message: empty });
    const last = (await eventsPromise).at(-1);

    expect(last?.type).toBe("error");
    expect(last?.type === "error" ? (last.error as { routerTrace?: unknown }).routerTrace : undefined).toEqual(trace);
  });

  it("adds none when the upstream message had none, or one of the wrong shape", async () => {
    for (const routerTrace of [undefined, { authIndex: "NOT-HEX", requestId: "x" }]) {
      vi.useFakeTimers();
      const harness = createHarness();
      const eventsPromise = collectEvents(harness.output);
      harness.upstream.push({ type: "start", partial: { ...assistantMessage(), routerTrace } as AssistantMessage });
      await vi.advanceTimersByTimeAsync(PROVIDER_STREAM_STALL_TIMEOUT_MS);
      const last = (await eventsPromise).at(-1);
      expect(last?.type).toBe("error");
      expect(last?.type === "error" ? last.error : {}).not.toHaveProperty("routerTrace");
      vi.useRealTimers();
    }
  });
});
