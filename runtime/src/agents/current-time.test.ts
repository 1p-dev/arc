import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerOperatorCardFacts, resetOperatorCardFactsForTests } from "../infra/operator-card-facts.js";
import {
  appendCronStyleCurrentTimeLine,
  areAgentTimeContextsInSameMinute,
  buildAgentReplyTimeContext,
  buildAgentRequestTimeContext,
  buildAgentTurnPromptWithTimeContext,
  formatAgentRequestTime,
  resolveCronStyleNow,
} from "./current-time.js";

describe("agent request time", () => {
  const minuteStart = Date.UTC(2026, 6, 6, 13, 30, 0, 0);

  it("uses the compact UTC format", () => {
    expect(formatAgentRequestTime(minuteStart)).toBe("1:30:00pm 6/Jul/2026 UTC");
    expect(buildAgentRequestTimeContext(minuteStart)).toBe("[system] time: 1:30:00pm 6/Jul/2026 UTC [/system]");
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

describe("agent request time in a named zone", () => {
  const minuteStart = Date.UTC(2026, 6, 6, 13, 30, 0, 0);

  it("prints the zone it is given, named, instead of UTC", () => {
    expect(formatAgentRequestTime(minuteStart, "Europe/Malta")).toBe("3:30:00pm 6/Jul/2026 Europe/Malta");
    expect(buildAgentRequestTimeContext(minuteStart, "Europe/Malta")).toBe(
      "[system] time: 3:30:00pm 6/Jul/2026 Europe/Malta [/system]",
    );
    expect(
      buildAgentReplyTimeContext({
        previousTimestampMs: minuteStart,
        replyTimestampMs: minuteStart + 60_000,
        timeZone: "Europe/Malta",
      }),
    ).toBe("[system] time: 3:31:00pm 6/Jul/2026 Europe/Malta [/system]");
    expect(formatAgentRequestTime(Date.UTC(2026, 6, 6, 23, 30, 5), "Asia/Tokyo")).toBe(
      "8:30:05am 7/Jul/2026 Asia/Tokyo",
    );
  });

  it("stays UTC without a zone, whatever the operator's is: the caller decides who may know it", () => {
    registerOperatorCardFacts(() => ({ timezone: "Europe/Malta" }));
    try {
      expect(formatAgentRequestTime(minuteStart)).toBe("1:30:00pm 6/Jul/2026 UTC");
      expect(buildAgentRequestTimeContext(minuteStart)).toBe("[system] time: 1:30:00pm 6/Jul/2026 UTC [/system]");
    } finally {
      resetOperatorCardFactsForTests();
    }
  });

  it("compares minutes in a named zone, and treats a change of zone as a new minute", () => {
    expect(
      areAgentTimeContextsInSameMinute(
        "[system] time: 3:30pm 6/Jul/2026 Europe/Malta [/system]",
        "[system] time: 3:30:59pm 6/Jul/2026 Europe/Malta [/system]",
      ),
    ).toBe(true);
    expect(
      areAgentTimeContextsInSameMinute(
        "[system] time: 1:30:10pm 6/Jul/2026 UTC [/system]",
        "[system] time: 3:30:10pm 6/Jul/2026 Europe/Malta [/system]",
      ),
    ).toBe(false);
  });

  it("prints UTC for a zone Intl refuses", () => {
    expect(formatAgentRequestTime(minuteStart, "Not/AZone")).toBe("1:30:00pm 6/Jul/2026 UTC");
  });
});

describe("the Current time line a scheduled run starts with", () => {
  // The zone the caller passes (Pacific/Auckland), the host's (America/Chicago)
  // and the config's retired `userTimezone` (America/New_York) all differ.
  const previousTz = process.env.TZ;
  // 2026-03-03T14:00Z: Wed 4 Mar 03:00 in Auckland, Tue 3 Mar 08:00 in Chicago.
  const nowMs = Date.UTC(2026, 2, 3, 14, 0, 0);
  const cfg = { agents: { defaults: { userTimezone: "America/New_York", timeFormat: "12" as const } } };

  beforeEach(() => {
    process.env.TZ = "America/Chicago";
  });

  afterEach(() => {
    if (previousTz === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = previousTz;
    }
  });

  it("is in the zone the caller passes, and names it", () => {
    expect(resolveCronStyleNow(cfg, nowMs, "Pacific/Auckland").timeLine).toBe(
      "Current time: Wednesday, March 4th, 2026 \u2014 3:00 AM (Pacific/Auckland) / 2026-03-03 14:00 UTC",
    );
  });

  it("is UTC without a zone, never the host's or the config's", () => {
    const now = resolveCronStyleNow(cfg, nowMs);
    expect(now.timeLine).not.toMatch(/America\/(Chicago|New_York)/);
    expect(now.timeLine).toBe("Current time: Tuesday, March 3rd, 2026 \u2014 2:00 PM (UTC) / 2026-03-03 14:00 UTC");
    expect(appendCronStyleCurrentTimeLine("Check in.", cfg, nowMs)).toBe(`Check in.\n${now.timeLine}`);
    expect(appendCronStyleCurrentTimeLine("Check in.", cfg, nowMs, "Pacific/Auckland")).toContain(
      "(Pacific/Auckland) / 2026-03-03 14:00 UTC",
    );
  });
});
