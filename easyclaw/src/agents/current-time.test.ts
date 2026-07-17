import { describe, expect, it } from "vitest";
import { buildAgentRequestTimeContext, formatAgentRequestTime } from "./current-time.js";

describe("agent request time", () => {
  const minuteStart = Date.UTC(2026, 6, 6, 13, 30, 0, 0);

  it("uses the compact UTC format", () => {
    expect(formatAgentRequestTime(minuteStart)).toBe("1:30pm 6/Jul/2026 UTC");
    expect(buildAgentRequestTimeContext(minuteStart)).toBe(
      "[system] time: 1:30pm 6/Jul/2026 UTC [/system]",
    );
  });

  it("is byte-stable within a minute and changes at the next minute", () => {
    expect(formatAgentRequestTime(minuteStart + 59_999)).toBe(formatAgentRequestTime(minuteStart));
    expect(formatAgentRequestTime(minuteStart + 60_000)).toBe("1:31pm 6/Jul/2026 UTC");
  });
});
