import { describe, expect, it } from "vitest";
import { TimeoutError } from "../../infra/timeout.js";
import {
  createBlockReplyContentKey,
  createBlockReplyPayloadKey,
  createBlockReplyPipeline,
} from "./block-reply-pipeline.js";

describe("createBlockReplyPayloadKey", () => {
  it("produces different keys for payloads differing only by replyToId", () => {
    const a = createBlockReplyPayloadKey({ text: "hello world", replyToId: "post-1" });
    const b = createBlockReplyPayloadKey({ text: "hello world", replyToId: "post-2" });
    const c = createBlockReplyPayloadKey({ text: "hello world" });
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
  });

  it("produces different keys for payloads with different text", () => {
    const a = createBlockReplyPayloadKey({ text: "hello" });
    const b = createBlockReplyPayloadKey({ text: "world" });
    expect(a).not.toBe(b);
  });

  it("produces different keys for payloads with different media", () => {
    const a = createBlockReplyPayloadKey({ text: "hello", mediaUrl: "file:///a.png" });
    const b = createBlockReplyPayloadKey({ text: "hello", mediaUrl: "file:///b.png" });
    expect(a).not.toBe(b);
  });

  it("trims whitespace from text for key comparison", () => {
    const a = createBlockReplyPayloadKey({ text: "  hello  " });
    const b = createBlockReplyPayloadKey({ text: "hello" });
    expect(a).toBe(b);
  });
});

describe("createBlockReplyContentKey", () => {
  it("produces the same key for payloads differing only by replyToId", () => {
    const a = createBlockReplyContentKey({ text: "hello world", replyToId: "post-1" });
    const b = createBlockReplyContentKey({ text: "hello world", replyToId: "post-2" });
    const c = createBlockReplyContentKey({ text: "hello world" });
    expect(a).toBe(b);
    expect(a).toBe(c);
  });
});

describe("createBlockReplyPipeline dedup with threading", () => {
  it("keeps separate deliveries for same text with different replyToId", async () => {
    const sent: Array<{ text?: string; replyToId?: string }> = [];
    const pipeline = createBlockReplyPipeline({
      onBlockReply: async (payload) => {
        sent.push({ text: payload.text, replyToId: payload.replyToId });
      },
      timeoutMs: 5000,
    });

    pipeline.enqueue({ text: "response text", replyToId: "thread-root-1" });
    pipeline.enqueue({ text: "response text", replyToId: undefined });
    await pipeline.flush();

    expect(sent).toEqual([
      { text: "response text", replyToId: "thread-root-1" },
      { text: "response text", replyToId: undefined },
    ]);
  });

  it("hasSentPayload matches regardless of replyToId", async () => {
    const pipeline = createBlockReplyPipeline({
      onBlockReply: async () => {},
      timeoutMs: 5000,
    });

    pipeline.enqueue({ text: "response text", replyToId: "thread-root-1" });
    await pipeline.flush();

    // Final payload with no replyToId should be recognized as already sent
    expect(pipeline.hasSentPayload({ text: "response text" })).toBe(true);
    expect(pipeline.hasSentPayload({ text: "response text", replyToId: "other-id" })).toBe(true);
  });
});

describe("createBlockReplyPipeline delivery deadline", () => {
  it("aborts a delivery that outlasts its deadline with a plain AbortError and skips the rest", async () => {
    const signals: AbortSignal[] = [];
    const sent: string[] = [];
    const pipeline = createBlockReplyPipeline({
      onBlockReply: async (payload, options) => {
        if (options?.abortSignal) {
          signals.push(options.abortSignal);
        }
        if (payload.text === "slow") {
          await new Promise(() => {});
        }
        sent.push(payload.text ?? "");
      },
      timeoutMs: 20,
    });

    pipeline.enqueue({ text: "slow" });
    pipeline.enqueue({ text: "after" });
    await pipeline.flush();

    expect(pipeline.isAborted()).toBe(true);
    expect(sent).toEqual([]);
    // The outbound queue acks an aborted send only when it is an AbortError.
    expect(signals[0]?.reason).toMatchObject({ name: "AbortError" });
  });

  it("goes on to the next block reply when a delivery fails with a timeout of its own", async () => {
    const sent: string[] = [];
    const pipeline = createBlockReplyPipeline({
      onBlockReply: async (payload) => {
        if (payload.text === "first") {
          throw new TimeoutError("channel send", 5);
        }
        sent.push(payload.text ?? "");
      },
      timeoutMs: 5000,
    });

    pipeline.enqueue({ text: "first" });
    pipeline.enqueue({ text: "second" });
    await pipeline.flush();

    expect(pipeline.isAborted()).toBe(false);
    expect(sent).toEqual(["second"]);
  });

  it("arms no deadline for a timeoutMs of 0", async () => {
    let release: (() => void) | undefined;
    const sent: string[] = [];
    const pipeline = createBlockReplyPipeline({
      onBlockReply: async (payload) => {
        await new Promise<void>((resolve) => {
          release = resolve;
          setTimeout(resolve, 50);
        });
        sent.push(payload.text ?? "");
      },
      timeoutMs: 0,
    });

    pipeline.enqueue({ text: "unhurried" });
    await pipeline.flush();

    expect(release).toBeTypeOf("function");
    expect(pipeline.isAborted()).toBe(false);
    expect(sent).toEqual(["unhurried"]);
  });
});
