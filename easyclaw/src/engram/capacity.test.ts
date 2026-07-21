import { describe, expect, it } from "vitest";
import { evaluateEngramCapacity } from "./capacity.js";

describe("Engram provider capacity", () => {
  it("pauses only when every metered account is inside the reserve", () => {
    const summary = {
      updatedAt: 1,
      providers: [
        {
          provider: "anthropic" as const,
          displayName: "Claude work",
          profileId: "anthropic:work",
          windows: [{ label: "five-hour", usedPercent: 95 }],
        },
        {
          provider: "anthropic" as const,
          displayName: "Claude personal",
          profileId: "anthropic:personal",
          windows: [{ label: "five-hour", usedPercent: 91 }],
        },
      ],
    };

    expect(
      evaluateEngramCapacity({ provider: "anthropic", reservePercent: 10, summary }),
    ).toMatchObject({ paused: true, provider: "anthropic" });
    summary.providers[1]!.windows[0]!.usedPercent = 89;
    expect(evaluateEngramCapacity({ provider: "anthropic", reservePercent: 10, summary })).toEqual({
      paused: false,
      provider: "anthropic",
      reason: null,
    });
  });

  it("fails open for unknown, errored or unmetered usage", () => {
    const base = { updatedAt: 1, providers: [] };
    expect(
      evaluateEngramCapacity({ provider: "openrouter", reservePercent: 10, summary: base }),
    ).toEqual({ paused: false, provider: "openrouter", reason: null });
    expect(
      evaluateEngramCapacity({
        provider: "anthropic",
        reservePercent: 10,
        summary: {
          updatedAt: 1,
          providers: [
            {
              provider: "anthropic",
              displayName: "Claude",
              windows: [],
              error: "unavailable",
            },
          ],
        },
      }),
    ).toEqual({ paused: false, provider: "anthropic", reason: null });
  });
});
