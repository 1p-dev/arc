import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { ensureCustomApiRegistered, getCustomApiRegistrySourceId } from "./custom-api-registry.js";
import { completeSimple, resetApiProviders, streamSimple, unregisterApiProviders } from "./pi-api-registry.js";

/**
 * #683: moonshot/kimi-k3 ended a reply on mai with a literal `<|eos|>`. The
 * boundary these run against is the api registry: whatever a provider adapter
 * streams, the runtime hands on text with no special tokens in it.
 */
const API = "test-683-api";
const MODEL = { api: API, provider: "moonshot", id: "kimi-k3" };

type Recorded = {
  deltas: string[];
  endContent: string | undefined;
  lastPartialText: string | undefined;
};

function scriptedProvider(deltas: string[]): () => ReturnType<typeof createAssistantMessageEventStream> {
  return () => {
    const stream = createAssistantMessageEventStream();
    const block = { type: "text" as const, text: "" };
    const message = {
      role: "assistant" as const,
      content: [block],
      api: API,
      provider: "moonshot",
      model: "kimi-k3",
      usage: { input: 0, output: 0 },
      stopReason: "stop" as const,
      timestamp: 0,
    };
    const drive = async () => {
      stream.push({ type: "start", partial: message } as never);
      stream.push({ type: "text_start", contentIndex: 0, partial: message } as never);
      for (const delta of deltas) {
        await Promise.resolve();
        block.text += delta;
        stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message } as never);
      }
      await Promise.resolve();
      stream.push({ type: "text_end", contentIndex: 0, content: block.text, partial: message } as never);
      stream.push({ type: "done", reason: "stop", message } as never);
    };
    void drive();
    return stream;
  };
}

async function readStream(deltas: string[]): Promise<Recorded & { final: string }> {
  ensureCustomApiRegistered(API, scriptedProvider(deltas) as never);
  const stream = streamSimple(MODEL as never, { messages: [] } as never);
  const recorded: Recorded = { deltas: [], endContent: undefined, lastPartialText: undefined };
  for await (const event of stream) {
    const record = event as unknown as {
      type: string;
      delta?: string;
      content?: string;
      partial?: { content?: Array<{ type?: string; text?: string }> };
    };
    if (record.type === "text_delta") {
      recorded.deltas.push(record.delta ?? "");
      recorded.lastPartialText = record.partial?.content?.[0]?.text;
    }
    if (record.type === "text_end") {
      recorded.endContent = record.content;
      recorded.lastPartialText = record.partial?.content?.[0]?.text;
    }
  }
  const final = await stream.result();
  const block = (final.content as Array<{ type?: string; text?: string }>)[0];
  return { ...recorded, final: block?.text ?? "" };
}

describe("special tokens at the provider stream boundary", () => {
  afterEach(() => {
    unregisterApiProviders(getCustomApiRegistrySourceId(API));
    resetApiProviders();
  });

  it("drops a trailing end-of-sequence token from the streamed and the final text", async () => {
    const read = await readStream(["Checking that the two vault items", " actually landed. ", "<|eos|>"]);
    const streamed = read.deltas.join("");
    expect(streamed).toBe("Checking that the two vault items actually landed. ");
    expect(streamed).not.toContain("<|eos|>");
    expect(read.endContent).toBe("Checking that the two vault items actually landed. ");
    expect(read.lastPartialText).toBe("Checking that the two vault items actually landed. ");
    expect(read.final).toBe("Checking that the two vault items actually landed. ");
  });

  it("never emits a token split across two deltas", async () => {
    const read = await readStream(["Landed.", " <", "|eos", "|>"]);
    expect(read.deltas.join("")).toBe("Landed. ");
    for (const delta of read.deltas) {
      expect(delta).not.toContain("<|");
    }
  });

  it("stops at a mid-text end-of-sequence token and never streams the invented turn", async () => {
    const read = await readStream(["Both items are in the vault.", "<|im_end|>", "<|im_start|>user\nAnd now?"]);
    expect(read.deltas.join("")).toBe("Both items are in the vault.");
    expect(read.final).toBe("Both items are in the vault.");
    expect(read.endContent).toBe("Both items are in the vault.");
  });

  it("strips a non-terminal token in place, keeping the text either side", async () => {
    const read = await readStream(["Here is the plan.", "<|assistant|>", "Step one."]);
    expect(read.deltas.join("")).toBe("Here is the plan. Step one.");
    expect(read.final).toBe("Here is the plan. Step one.");
  });

  it("cleans the message for a non-streamed read that never iterates the stream", async () => {
    ensureCustomApiRegistered(API, scriptedProvider(["Vault write confirmed. ", "<|eos|>"]) as never);
    const message = await completeSimple(MODEL as never, { messages: [] } as never);
    const block = (message.content as Array<{ type?: string; text?: string }>)[0];
    expect(block?.text).toBe("Vault write confirmed. ");
  });

  it("leaves an ordinary reply and the provider's own stream object untouched", async () => {
    const provider = scriptedProvider(["All ", "done."]);
    let handedBack: unknown;
    ensureCustomApiRegistered(API, ((...args: unknown[]) => {
      handedBack = (provider as (...a: unknown[]) => unknown)(...args);
      return handedBack;
    }) as never);
    const stream = streamSimple(MODEL as never, { messages: [] } as never);
    expect(stream).toBe(handedBack);
    const deltas: string[] = [];
    for await (const event of stream) {
      const record = event as unknown as { type: string; delta?: string };
      if (record.type === "text_delta") {
        deltas.push(record.delta ?? "");
      }
    }
    expect(deltas).toEqual(["All ", "done."]);
  });
});
