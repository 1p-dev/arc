import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(() => ({ marker: "config" })),
  resolveRoute: vi.fn(() => ({ primary: { provider: "anthropic", model: "test-model" } })),
  loadProviderUsageSummaryCached: vi.fn(async () => ({ updatedAt: 1, providers: [] })),
}));

import { evaluateEngramCapacity, getEngramCapacityDecision } from "./capacity.js";

beforeEach(() => {
  mocks.loadConfig.mockClear();
  mocks.resolveRoute.mockClear();
  mocks.loadProviderUsageSummaryCached.mockClear();
});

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

  it("checks capacity against the same agent and scope used by Engram runs", async () => {
    await expect(getEngramCapacityDecision(10, {
      loadConfig: mocks.loadConfig as never,
      resolveRoute: mocks.resolveRoute as never,
      loadProviderUsageSummaryCached: mocks.loadProviderUsageSummaryCached as never,
    })).resolves.toEqual({
      paused: false,
      provider: "anthropic",
      reason: null,
    });
    expect(mocks.resolveRoute).toHaveBeenCalledWith({
      cfg: { marker: "config" },
      context: { agentId: "engram", scope: "sleep" },
    });
  });
});
