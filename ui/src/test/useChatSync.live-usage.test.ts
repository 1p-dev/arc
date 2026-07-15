/** @vitest-environment jsdom */

import { describe, expect, it } from "vitest";
import { attachLiveUsageAccounting } from "@/hooks/useChatSync";
import type { RawChatMessage } from "@/lib/message-converter";

function assistant(
  id: string,
  seq: number,
  usage: NonNullable<RawChatMessage["usage"]>,
): RawChatMessage {
  return {
    role: "assistant",
    content: id,
    messageId: id,
    transcriptSeqs: [seq],
    usage,
  };
}

describe("attachLiveUsageAccounting", () => {
  it("accounts the first live assistant row in a v1 session", () => {
    const [result] = attachLiveUsageAccounting(
      [],
      [assistant("first", 1, { input: 2_000, output: 40, cacheRead: 8_000, cacheWrite: 100 })],
      1,
    );

    expect(result.usageAccounting).toEqual({
      version: 1,
      epoch: 0,
      sinceCompaction: { input: 2_000, output: 40, cacheRead: 8_000, cacheWrite: 100 },
    });
  });

  it("adds a second model call around a tool result to the current segment", () => {
    const [first] = attachLiveUsageAccounting(
      [],
      [assistant("call-1", 1, { input: 2_000, output: 40, cacheRead: 8_000, cacheWrite: 100 })],
      1,
    );
    const toolResult: RawChatMessage = {
      role: "toolResult",
      content: "Found it.",
      messageId: "tool-1",
      transcriptSeqs: [2],
      toolCallId: "tool-1",
      toolName: "lookup",
    };
    const [second] = attachLiveUsageAccounting(
      [first, toolResult],
      [assistant("call-2", 3, { input: 50, output: 10, cacheRead: 9_950, cacheWrite: 0 })],
      1,
    );

    expect(second.usageAccounting?.sinceCompaction).toEqual({
      input: 2_050,
      output: 50,
      cacheRead: 17_950,
      cacheWrite: 100,
    });
  });

  it("does not count a duplicate replacement twice", () => {
    const [first] = attachLiveUsageAccounting(
      [],
      [assistant("call-1", 1, { input: 100, output: 20, cacheRead: 900, cacheWrite: 0 })],
      1,
    );
    const secondRaw = assistant("call-2", 2, {
      input: 5,
      output: 2,
      cacheRead: 10,
      cacheWrite: 0,
    });
    const [second] = attachLiveUsageAccounting([first], [secondRaw], 1);
    const [replacement] = attachLiveUsageAccounting([first, second], [secondRaw], 1);

    expect(replacement.usageAccounting?.sinceCompaction).toEqual({
      input: 105,
      output: 22,
      cacheRead: 910,
      cacheWrite: 0,
    });
  });

  it("resets after the latest compaction boundary", () => {
    const before = assistant("before", 1, {
      input: 100,
      output: 20,
      cacheRead: 900,
      cacheWrite: 0,
    });
    before.usageAccounting = {
      version: 1,
      epoch: 2,
      sinceCompaction: { input: 1_000, output: 200, cacheRead: 9_000, cacheWrite: 0 },
    };
    const compaction: RawChatMessage = {
      role: "system",
      content: "Compaction",
      messageId: "compaction-3",
      transcriptSeqs: [2],
      compaction: { id: "compaction-3" },
    };
    const [after] = attachLiveUsageAccounting(
      [before, compaction],
      [assistant("after", 3, { input: 80, output: 12, cacheRead: 920, cacheWrite: 5 })],
      1,
    );

    expect(after.usageAccounting).toEqual({
      version: 1,
      epoch: 3,
      sinceCompaction: { input: 80, output: 12, cacheRead: 920, cacheWrite: 5 },
    });
  });

  it("does not expose accounting without a supported session version", () => {
    const [legacy] = attachLiveUsageAccounting(
      [],
      [assistant("legacy", 1, { input: 100, output: 20, cacheRead: 900, cacheWrite: 0 })],
      undefined,
    );

    expect(legacy.usage).toBeDefined();
    expect(legacy.usageAccounting).toBeUndefined();
  });
});
