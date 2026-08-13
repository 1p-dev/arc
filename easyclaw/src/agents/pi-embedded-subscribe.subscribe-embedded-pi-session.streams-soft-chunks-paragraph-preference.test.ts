import { describe, expect, it, vi } from "vitest";
import {
  flushBlockReplies,
  createParagraphChunkedBlockReplyHarness,
  emitAssistantTextDeltaAndEnd,
} from "./pi-embedded-subscribe.e2e-harness.js";

describe("subscribeEmbeddedPiSession", () => {
  it("streams soft chunks with paragraph preference", async () => {
    const onBlockReply = vi.fn();
    const { emit, subscription } = createParagraphChunkedBlockReplyHarness({
      onBlockReply,
      chunking: {
        minChars: 5,
        maxChars: 25,
      },
    });

    const text = "First block line\n\nSecond block line";

    emitAssistantTextDeltaAndEnd({ emit, text });

    await flushBlockReplies();

    await flushBlockReplies();

    expect(onBlockReply).toHaveBeenCalledTimes(2);
    await flushBlockReplies();
    expect(onBlockReply.mock.calls[0][0].text).toBe("First block line");
    await flushBlockReplies();
    expect(onBlockReply.mock.calls[1][0].text).toBe("Second block line");
    expect(subscription.assistantTexts).toEqual(["First block line", "Second block line"]);
  });
  it("avoids splitting inside fenced code blocks", async () => {
    const onBlockReply = vi.fn();
    const { emit } = createParagraphChunkedBlockReplyHarness({
      onBlockReply,
      chunking: {
        minChars: 5,
        maxChars: 25,
      },
    });

    const text = "Intro\n\n```bash\nline1\nline2\n```\n\nOutro";

    emitAssistantTextDeltaAndEnd({ emit, text });

    await flushBlockReplies();

    expect(onBlockReply).toHaveBeenCalledTimes(3);
    await flushBlockReplies();
    expect(onBlockReply.mock.calls[0][0].text).toBe("Intro");
    await flushBlockReplies();
    expect(onBlockReply.mock.calls[1][0].text).toBe("```bash\nline1\nline2\n```");
    await flushBlockReplies();
    expect(onBlockReply.mock.calls[2][0].text).toBe("Outro");
  });
});
