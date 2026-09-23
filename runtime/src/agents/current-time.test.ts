import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerOperatorCardFacts, resetOperatorCardFactsForTests } from "../infra/operator-card-facts.js";
import { resetOperatorTimeZoneForTests, setOperatorTimeZoneHint } from "../infra/operator-time-zone.js";
import { restoreStateDirEnv, setStateDirEnv, snapshotStateDirEnv } from "../test-helpers/state-dir-env.js";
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

describe("agent request time in the operator's zone", () => {
  const minuteStart = Date.UTC(2026, 6, 6, 13, 30, 0, 0);

  afterEach(() => {
    resetOperatorCardFactsForTests();
    resetOperatorTimeZoneForTests();
  });

  it("prints the card's zone, named, instead of UTC", () => {
    registerOperatorCardFacts(() => ({ timezone: "Europe/Malta" }));
    expect(formatAgentRequestTime(minuteStart)).toBe("3:30:00pm 6/Jul/2026 Europe/Malta");
    expect(buildAgentRequestTimeContext(minuteStart)).toBe(
      "[system] time: 3:30:00pm 6/Jul/2026 Europe/Malta [/system]",
    );
    expect(
      buildAgentReplyTimeContext({ previousTimestampMs: minuteStart, replyTimestampMs: minuteStart + 60_000 }),
    ).toBe("[system] time: 3:31:00pm 6/Jul/2026 Europe/Malta [/system]");
  });

  it("prints the browser's hint while the card has none, across a date line", () => {
    const snapshot = snapshotStateDirEnv();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "current-time-"));
    setStateDirEnv(stateDir);
    try {
      registerOperatorCardFacts(() => ({}));
      setOperatorTimeZoneHint("Asia/Tokyo");
      expect(formatAgentRequestTime(Date.UTC(2026, 6, 6, 23, 30, 5))).toBe("8:30:05am 7/Jul/2026 Asia/Tokyo");
    } finally {
      restoreStateDirEnv(snapshot);
      fs.rmSync(stateDir, { recursive: true, force: true });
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

  it("an explicit zone wins, and a zone Intl refuses prints UTC", () => {
    registerOperatorCardFacts(() => ({ timezone: "Europe/Malta" }));
    expect(formatAgentRequestTime(minuteStart, "America/New_York")).toBe("9:30:00am 6/Jul/2026 America/New_York");
    expect(formatAgentRequestTime(minuteStart, "Not/AZone")).toBe("1:30:00pm 6/Jul/2026 UTC");
  });
});
