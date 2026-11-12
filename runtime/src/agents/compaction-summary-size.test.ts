import { describe, expect, it } from "vitest";
import type { CompactionSummarySetting } from "../config/compaction-settings.js";
import { resolveCompactionSummarySize } from "./compaction-summary-size.js";

describe("resolveCompactionSummarySize", () => {
  // The table in private-repo/1p/plans/session-compaction-strategies/sections/04-summary-size.md.
  it.each<{ window: number; outputLimit: number; summary: CompactionSummarySetting; asked: number; room: number }>([
    { window: 200_000, outputLimit: 128_000, summary: { tokens: 10_000 }, asked: 10_000, room: 20_000 },
    { window: 200_000, outputLimit: 128_000, summary: { percent: 30 }, asked: 60_000, room: 70_000 },
    { window: 1_000_000, outputLimit: 128_000, summary: { percent: 10 }, asked: 100_000, room: 110_000 },
    { window: 1_000_000, outputLimit: 128_000, summary: { percent: 30 }, asked: 118_000, room: 128_000 },
  ])(
    "asks for $asked and leaves $room on a $window window with a $outputLimit output limit",
    ({ window, outputLimit, summary, asked, room }) => {
      const size = resolveCompactionSummarySize({ summary, contextWindowTokens: window, maxOutputTokens: outputLimit });

      expect({ asked: size.targetTokens, room: size.replyRoomTokens }).toEqual({ asked, room });
    },
  );

  it("asks a 30% summary on a large window for no more than the model can write in one reply", () => {
    const size = resolveCompactionSummarySize({
      summary: { percent: 30 },
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 128_000,
    });

    expect(size.requestedTokens).toBe(300_000);
    expect(size.cappedByOutputLimit).toBe(true);
    expect(size.targetTokens).toBeLessThan(128_000);
    expect(size.replyRoomTokens).toBeLessThanOrEqual(128_000);
  });

  it("keeps half the reply for the summary on a model that writes less than the thinking room", () => {
    const size = resolveCompactionSummarySize({
      summary: { tokens: 10_000 },
      contextWindowTokens: 128_000,
      maxOutputTokens: 8_192,
    });

    expect(size).toEqual({
      targetTokens: 4_096,
      replyRoomTokens: 8_192,
      requestedTokens: 10_000,
      cappedByOutputLimit: true,
    });
  });

  it("takes a share of the whole window, with no base offset", () => {
    const size = resolveCompactionSummarySize({ summary: { percent: 10 }, contextWindowTokens: 200_000 });

    expect(size.requestedTokens).toBe(20_000);
  });

  it("leaves the size as set where the model's output limit is not known", () => {
    expect(resolveCompactionSummarySize({ summary: { tokens: 40_000 }, contextWindowTokens: 200_000 })).toEqual({
      targetTokens: 40_000,
      replyRoomTokens: 50_000,
      requestedTokens: 40_000,
      cappedByOutputLimit: false,
    });
  });
});
