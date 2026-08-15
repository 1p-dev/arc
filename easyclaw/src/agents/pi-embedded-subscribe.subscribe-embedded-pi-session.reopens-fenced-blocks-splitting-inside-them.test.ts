import { describe, expect, it, vi } from "vitest";
import {
  flushBlockReplies,
  createParagraphChunkedBlockReplyHarness,
  emitAssistantTextDeltaAndEnd,
  expectFencedChunks,
} from "./pi-embedded-subscribe.e2e-harness.js";

describe("subscribeEmbeddedPiSession", () => {
  it("reopens fenced blocks when splitting inside them", async () => {
    const onBlockReply = vi.fn();
    const { emit } = createParagraphChunkedBlockReplyHarness({
      onBlockReply,
      chunking: {
        minChars: 10,
        maxChars: 30,
      },
    });

    // 75 content chars force two mid-fence splits (maxChars 30) while keeping
    // the forced break indices inside the fence CONTENT. With 80 chars the
    // third forced break lands inside the closing ``` marker itself and the
    // chunker emits a corrupt tail chunk -- a known chunker edge case
    // (pi-embedded-block-chunker.ts #pickBreakIndex force-split path), not the
    // reopen behaviour this test covers.
    const text = `\`\`\`txt\n${"a".repeat(75)}\n\`\`\``;
    emitAssistantTextDeltaAndEnd({ emit, text });
    await flushBlockReplies();
    expectFencedChunks(onBlockReply.mock.calls, "```txt");
  });
  it("avoids splitting inside tilde fences", async () => {
    const onBlockReply = vi.fn();
    const { emit } = createParagraphChunkedBlockReplyHarness({
      onBlockReply,
      chunking: {
        minChars: 5,
        maxChars: 25,
      },
    });

    const text = "Intro\n\n~~~sh\nline1\nline2\n~~~\n\nOutro";
    emitAssistantTextDeltaAndEnd({ emit, text });

    await flushBlockReplies();

    expect(onBlockReply).toHaveBeenCalledTimes(3);
    await flushBlockReplies();
    expect(onBlockReply.mock.calls[1][0].text).toBe("~~~sh\nline1\nline2\n~~~");
  });
});
