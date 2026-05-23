import { describe, it, expect } from "vitest";
import { convertToThreadMessages, type RawChatMessage } from "@/lib/message-converter";

describe("message-converter compaction handling", () => {
  it("routes a compaction marker to a system divider item carrying the entry id", () => {
    const msgs: RawChatMessage[] = [
      { role: "user", content: "hello", messageId: "u1", transcriptSeqs: [1] },
      {
        role: "system",
        content: "Compaction",
        compaction: { id: "comp-abc" },
        messageId: "comp-abc",
        transcriptSeqs: [2],
      },
      { role: "assistant", content: "after compaction", messageId: "a1", transcriptSeqs: [3] },
    ];

    const out = convertToThreadMessages(msgs);

    const divider = out.find((m) => m.role === "system");
    expect(divider).toBeDefined();
    const custom = divider!.metadata?.custom as { compaction?: { id?: string } } | undefined;
    expect(custom?.compaction?.id).toBe("comp-abc");
    // The divider renders its own UI; the text content is intentionally empty.
    expect(divider!.content).toBe("");
    // It must not collapse the surrounding user/assistant turns.
    expect(out.some((m) => m.role === "user")).toBe(true);
    expect(out.some((m) => m.role === "assistant")).toBe(true);
  });

  it("still renders a plain (non-compaction) system message as text", () => {
    const out = convertToThreadMessages([
      { role: "system", content: "plain notice", messageId: "s9", transcriptSeqs: [99] },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].role).toBe("system");
    expect(out[0].content).toBe("plain notice");
    const custom = out[0].metadata?.custom as { compaction?: unknown } | undefined;
    expect(custom?.compaction).toBeUndefined();
  });

  it("gives two compaction markers distinct identities", () => {
    const out = convertToThreadMessages([
      { role: "system", content: "Compaction", compaction: { id: "c1" }, messageId: "c1", transcriptSeqs: [4] },
      { role: "assistant", content: "mid", messageId: "am", transcriptSeqs: [5] },
      { role: "system", content: "Compaction", compaction: { id: "c2" }, messageId: "c2", transcriptSeqs: [6] },
    ]);
    const ids = out
      .filter((m) => m.role === "system")
      .map((m) => (m.metadata?.custom as { compaction?: { id?: string } } | undefined)?.compaction?.id);
    expect(ids).toEqual(["c1", "c2"]);
  });
});
