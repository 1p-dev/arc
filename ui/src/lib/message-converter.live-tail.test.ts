import { describe, expect, it } from "vitest";
import { convertToThreadMessages, type RawChatMessage } from "./message-converter";

// The live-tail flag: the streamed overlay is the card's tail while the
// answer arrives; once the durable rows hold everything the flag is gone and
// the card re-converts (the flag is part of the cache key).

function row(liveTail: boolean): RawChatMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "Triage complete on 20 of 49 unread." }],
    createdAt: new Date("2026-09-05T06:57:33Z"),
    messageId: "live-tail-row",
    ...(liveTail ? { liveTail: true } : {}),
  } as RawChatMessage;
}

describe("the live-tail flag on a converted card", () => {
  it("rides the overlay-backed row into the card's metadata and leaves with it", () => {
    const [live] = convertToThreadMessages([row(true)]);
    expect((live?.metadata?.custom as { liveTail?: unknown })?.liveTail).toBe(true);
    const [durable] = convertToThreadMessages([row(false)]);
    expect((durable?.metadata?.custom as { liveTail?: unknown } | undefined)?.liveTail).toBeUndefined();
  });
});
