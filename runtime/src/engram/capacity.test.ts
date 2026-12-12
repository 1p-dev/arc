import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageSummary } from "../infra/provider-usage.types.js";

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(() => ({ marker: "config" })),
  resolveRoute: vi.fn(() => ({
    primary: { provider: "anthropic", model: "test-model" },
    fallbacks: [] as string[],
    source: "platform",
  })),
  resolveAgentDir: vi.fn(() => "/state/agents/engram/agent"),
  hasAvailableAuthForProvider: vi.fn(async (_params: { provider: string }) => false),
  loadProviderUsageSummaryCached: vi.fn(async (): Promise<UsageSummary> => ({ updatedAt: 1, providers: [] })),
}));

vi.mock("../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-scope.js")>()),
  resolveAgentDir: mocks.resolveAgentDir,
}));
vi.mock("../agents/model-auth.js", () => ({
  hasAvailableAuthForProvider: mocks.hasAvailableAuthForProvider,
}));

import {
  ENGRAM_DEFAULT_CONTEXT_WINDOW_TOKENS,
  evaluateEngramCapacity,
  getEngramCapacityDecision,
  getEngramProviderReadinessDecision,
  getEngramRouteContextWindowTokens,
} from "./capacity.js";

beforeEach(() => {
  mocks.loadConfig.mockClear();
  mocks.resolveRoute.mockClear();
  mocks.resolveAgentDir.mockClear();
  mocks.hasAvailableAuthForProvider.mockReset().mockResolvedValue(false);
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

    expect(evaluateEngramCapacity({ provider: "anthropic", reservePercent: 10, summary })).toEqual({
      paused: true,
      provider: "anthropic",
      reason: "Every metered anthropic account for Engram's primary route is inside the 10% reserve.",
    });
    summary.providers[1].windows[0].usedPercent = 89;
    expect(evaluateEngramCapacity({ provider: "anthropic", reservePercent: 10, summary })).toEqual({
      paused: false,
      provider: "anthropic",
      reason: null,
    });
  });

  it("fails open for unknown, errored or unmetered usage", () => {
    const base = { updatedAt: 1, providers: [] };
    expect(evaluateEngramCapacity({ provider: "openrouter", reservePercent: 10, summary: base })).toEqual({
      paused: false,
      provider: "openrouter",
      reason: null,
    });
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
    await expect(
      getEngramCapacityDecision(10, {
        loadConfig: mocks.loadConfig as never,
        resolveRoute: mocks.resolveRoute as never,
        loadProviderUsageSummaryCached: mocks.loadProviderUsageSummaryCached as never,
      }),
    ).resolves.toEqual({
      paused: false,
      provider: "anthropic",
      reason: null,
    });
    expect(mocks.resolveRoute).toHaveBeenCalledWith({
      cfg: { marker: "config" },
      context: { agentId: "engram", scope: "sleep" },
    });
  });

  it("protects the primary route reserve even when a fallback has spare capacity", async () => {
    mocks.resolveRoute.mockReturnValueOnce({
      primary: { provider: "anthropic", model: "test-model" },
      fallbacks: ["openai-codex/gpt-5.3-codex"],
      source: "default",
    });
    mocks.loadProviderUsageSummaryCached.mockResolvedValueOnce({
      updatedAt: 1,
      providers: [
        {
          provider: "anthropic",
          displayName: "Claude",
          windows: [{ label: "five-hour", usedPercent: 95 }],
        },
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          windows: [{ label: "five-hour", usedPercent: 20 }],
        },
      ],
    });

    await expect(
      getEngramCapacityDecision(10, {
        loadConfig: mocks.loadConfig as never,
        resolveRoute: mocks.resolveRoute as never,
        loadProviderUsageSummaryCached: mocks.loadProviderUsageSummaryCached as never,
      }),
    ).resolves.toEqual({
      paused: true,
      provider: "anthropic",
      reason: "Every metered anthropic account for Engram's primary route is inside the 10% reserve.",
    });
  });

  it("waits when the resolved route has no usable provider authentication", async () => {
    await expect(
      getEngramProviderReadinessDecision({
        loadConfig: mocks.loadConfig as never,
        resolveRoute: mocks.resolveRoute as never,
        resolveAgentDir: mocks.resolveAgentDir as never,
        hasAvailableAuthForProvider: mocks.hasAvailableAuthForProvider as never,
      }),
    ).resolves.toEqual({
      ready: false,
      provider: null,
      reason: "Engram is waiting for a connected model provider.",
    });
    expect(mocks.resolveRoute).toHaveBeenCalledWith({
      cfg: { marker: "config" },
      context: { agentId: "engram", scope: "sleep" },
    });
    expect(mocks.hasAvailableAuthForProvider).toHaveBeenCalledWith({
      provider: "anthropic",
      cfg: { marker: "config" },
      agentDir: "/state/agents/engram/agent",
    });
  });

  it("accepts the first authenticated fallback in the normal Engram route", async () => {
    mocks.resolveRoute.mockReturnValueOnce({
      primary: { provider: "anthropic", model: "test-model" },
      fallbacks: ["openai-codex/gpt-5.3-codex"],
      source: "default",
    });
    mocks.hasAvailableAuthForProvider.mockImplementation(async ({ provider }) => provider === "openai-codex");

    await expect(
      getEngramProviderReadinessDecision({
        loadConfig: mocks.loadConfig as never,
        resolveRoute: mocks.resolveRoute as never,
        resolveAgentDir: mocks.resolveAgentDir as never,
        hasAvailableAuthForProvider: mocks.hasAvailableAuthForProvider as never,
      }),
    ).resolves.toEqual({ ready: true, provider: "openai-codex", reason: null });
    expect(mocks.hasAvailableAuthForProvider.mock.calls.map(([call]) => call.provider)).toEqual([
      "anthropic",
      "openai-codex",
    ]);
  });

  it("uses the smallest context window across primary and fallback models and falls back to 200k when unknown", () => {
    expect(
      getEngramRouteContextWindowTokens({
        loadConfig: () => ({}) as never,
        resolveRoute: () => ({
          primary: { provider: "anthropic", model: "claude-opus-5-5" },
          fallbacks: ["openai-codex/gpt-5.3-codex", "anthropic/claude-sonnet-4-5"],
          source: "default",
        }),
        resolveContextTokensForModel: ({ model }) => {
          if (model === "claude-opus-5-5") {
            return 1_000_000;
          }
          if (model === "gpt-5.3-codex") {
            return 400_000;
          }
          return 128_000;
        },
      }),
    ).toBe(128_000);

    // Unknown fallback uses the conservative 200k default rather than gambling on the 1M primary.
    expect(
      getEngramRouteContextWindowTokens({
        loadConfig: () => ({}) as never,
        resolveRoute: () => ({
          primary: { provider: "anthropic", model: "claude-opus-5-5" },
          fallbacks: ["custom/unknown-model"],
          source: "default",
        }),
        resolveContextTokensForModel: ({ model, fallbackContextTokens }) =>
          model === "claude-opus-5-5" ? 1_000_000 : fallbackContextTokens,
      }),
    ).toBe(ENGRAM_DEFAULT_CONTEXT_WINDOW_TOKENS);

    // No route falls back to 200k.
    expect(
      getEngramRouteContextWindowTokens({
        loadConfig: () => ({}) as never,
        resolveRoute: () => ({ fallbacks: [], source: "none", reason: "no provider connected" }),
      }),
    ).toBe(ENGRAM_DEFAULT_CONTEXT_WINDOW_TOKENS);
  });
});
