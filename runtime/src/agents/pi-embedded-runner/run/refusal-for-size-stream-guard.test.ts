import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { guardStreamAfterRefusalForSize } from "./refusal-for-size-stream-guard.js";

const model = {
  api: "anthropic-messages",
  provider: "anthropic",
  id: "claude-test",
} as unknown as Model<"anthropic-messages">;
const REFUSAL = "400 prompt is too long: 1006581 tokens > 1000000 maximum";

function reply(stopReason: AssistantMessage["stopReason"], errorMessage?: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: 1,
  };
}

/** A provider that answers each call with the next reply, and counts the calls that reach it. */
function provider(replies: AssistantMessage[]) {
  const sent: number[] = [];
  const streamFn: StreamFn = () => {
    sent.push(sent.length);
    const message = replies[Math.min(sent.length - 1, replies.length - 1)];
    const stream = createAssistantMessageEventStream();
    if (message.stopReason === "error") {
      stream.push({ type: "error", reason: "error", error: message });
    } else {
      stream.push({ type: "done", reason: "stop", message });
    }
    stream.end();
    return stream;
  };
  return { streamFn, sent };
}

async function call(streamFn: StreamFn): Promise<AssistantMessage> {
  const stream = await streamFn(model, { messages: [] });
  for await (const _event of stream) {
    // Read through, as pi-agent-core does, before the result.
  }
  return await stream.result();
}

describe("guardStreamAfterRefusalForSize", () => {
  it("answers every later call with the refusal, without sending it", async () => {
    const inner = provider([reply("error", REFUSAL), reply("stop")]);
    const guarded = guardStreamAfterRefusalForSize(inner.streamFn, { passes: () => false });

    expect(await call(guarded)).toMatchObject({ stopReason: "error", errorMessage: REFUSAL });
    expect(await call(guarded)).toMatchObject({ stopReason: "error", errorMessage: REFUSAL });
    expect(inner.sent).toHaveLength(1);
  });

  it("lets the attempt's compaction call through after a refusal", async () => {
    let compacting = false;
    const inner = provider([reply("error", REFUSAL), reply("stop")]);
    const guarded = guardStreamAfterRefusalForSize(inner.streamFn, { passes: () => compacting });

    await call(guarded);
    compacting = true;
    expect(await call(guarded)).toMatchObject({ stopReason: "stop" });
    expect(inner.sent).toHaveLength(2);
  });

  it("sends again after any other error, which may not recur", async () => {
    const inner = provider([reply("error", "529 overloaded"), reply("stop")]);
    const guarded = guardStreamAfterRefusalForSize(inner.streamFn, { passes: () => false });

    await call(guarded);
    expect(await call(guarded)).toMatchObject({ stopReason: "stop" });
    expect(inner.sent).toHaveLength(2);
  });
});
