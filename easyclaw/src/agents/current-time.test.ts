import { describe, expect, it } from "vitest";
import {
  areAgentTimeContextsInSameMinute,
  buildAgentReplyTimeContext,
  buildAgentRequestTimeContext,
  buildAgentTurnPromptWithTimeContext,
  formatAgentRequestTime,
} from "./current-time.js";

describe("agent request time", () => {
  const minuteStart = Date.UTC(2026, 6, 6, 13, 30, 0, 0);

  it("uses the compact UTC format", () => {
    expect(formatAgentRequestTime(minuteStart)).toBe("1:30:00pm 6/Jul/2026 UTC");
    expect(buildAgentRequestTimeContext(minuteStart)).toBe(
      "[system] time: 1:30:00pm 6/Jul/2026 UTC [/system]",
    );
  });

  it("shows seconds while retaining minute-level comparison", () => {
    expect(formatAgentRequestTime(minuteStart + 59_999)).toBe("1:30:59pm 6/Jul/2026 UTC");
    expect(formatAgentRequestTime(minuteStart + 60_000)).toBe("1:31:00pm 6/Jul/2026 UTC");
    expect(
      areAgentTimeContextsInSameMinute(
        "[system] time: 1:30pm 6/Jul/2026 UTC [/system]",
        "[system] time: 1:30:59pm 6/Jul/2026 UTC [/system]",
      ),
    ).toBe(true);
  });

  it("always dates the opening reply", () => {
    expect(
      buildAgentReplyTimeContext({
        previousTimestampMs: minuteStart,
        replyTimestampMs: minuteStart + 20_000,
        force: true,
      }),
    ).toBe("[system] time: 1:30:20pm 6/Jul/2026 UTC [/system]");
  });

  it("dates later replies only after the minute changes", () => {
    expect(
      buildAgentReplyTimeContext({
        previousTimestampMs: minuteStart,
        replyTimestampMs: minuteStart + 59_999,
      }),
    ).toBeUndefined();
    expect(
      buildAgentReplyTimeContext({
        previousTimestampMs: minuteStart,
        replyTimestampMs: minuteStart + 60_000,
      }),
    ).toBe("[system] time: 1:31:00pm 6/Jul/2026 UTC [/system]");
  });

  it("keeps opening timestamps in the newest prompt suffix, outside the base prompt", () => {
    const context = buildAgentRequestTimeContext(minuteStart);
    const replyContext = buildAgentRequestTimeContext(minuteStart + 20_000);
    expect(
      buildAgentTurnPromptWithTimeContext({
        requestSystemContext: context,
        prompt: "hello",
        requestTimestampMs: minuteStart,
        replyTimestampMs: minuteStart + 20_000,
        forceReplyTimestamp: true,
      }),
    ).toBe(`${context}\n\nhello\n\n${replyContext}`);
    expect(
      buildAgentTurnPromptWithTimeContext({
        requestSystemContext: context,
        prompt: "next",
        requestTimestampMs: minuteStart,
        replyTimestampMs: minuteStart + 20_000,
      }),
    ).toBe(`${context}\n\nnext`);
  });
});
