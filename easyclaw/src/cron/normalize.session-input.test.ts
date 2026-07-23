import { describe, expect, it } from "vitest";
import { normalizeCronJobCreate } from "./normalize.js";

describe("session callback cron normalization", () => {
  it("preserves the private sessionInput payload casing and fields", () => {
    const normalized = normalizeCronJobCreate({
      name: "Timer",
      enabled: true,
      schedule: { kind: "at", at: "2026-07-23T12:01:00.000Z" },
      sessionTarget: "session:agent:main:test",
      sessionKey: "agent:main:test",
      wakeMode: "now",
      payload: {
        kind: "sessionInput",
        systemMessage: "  Check it.  ",
        uiMessage: "  Checking it  ",
        maxRuns: 1,
      },
    });

    expect(normalized?.payload).toEqual({
      kind: "sessionInput",
      systemMessage: "Check it.",
      uiMessage: "Checking it",
      maxRuns: 1,
    });
  });
});
