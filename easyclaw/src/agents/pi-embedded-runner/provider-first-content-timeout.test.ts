import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { wrapStreamFnFirstContentTimeout } from "./provider-first-content-timeout.js";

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

async function collectEvents(
  stream: AssistantMessageEventStream | Promise<AssistantMessageEventStream>,
) {
  const events: AssistantMessageEvent[] = [];
  for await (const event of await stream) {
    events.push(event);
  }
  return events;
}

function createHarness(timeoutMs = 25) {
  const upstream = createAssistantMessageEventStream();
  const onTimeout = vi.fn();
  let signal: AbortSignal | undefined;
  const baseFn = vi.fn<StreamFn>((_model, _context, options) => {
    signal = options?.signal;
    signal?.addEventListener("abort", () => upstream.end(), { once: true });
    return upstream;
  });
  const wrapped = wrapStreamFnFirstContentTimeout(baseFn, { timeoutMs, onTimeout });
  const output = wrapped(model, { messages: [] });
  return { onTimeout, output, signal: () => signal, upstream };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("provider first-content timeout", () => {
  it("still times out after start and an empty thinking_start event", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const eventsPromise = collectEvents(harness.output);
    const partial = assistantMessage();

    harness.upstream.push({ type: "start", partial });
    harness.upstream.push({ type: "thinking_start", contentIndex: 0, partial });

    await vi.advanceTimersByTimeAsync(25);
    const events = await eventsPromise;

    expect(events.map((event) => event.type)).toEqual(["start", "thinking_start", "error"]);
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
});
