import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CURATED } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  __resetGatewayModelPricingCacheForTest,
  __setGatewayModelPricingForTest,
} from "../gateway/model-pricing-cache.js";
import {
  __resetUsageFormatCachesForTest,
  estimateUsageCost,
  formatTokenCount,
  formatUsd,
  resolveModelCostConfig,
} from "./usage-format.js";

describe("usage-format", () => {
  const originalAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
  let agentDir: string;

  beforeEach(async () => {
    agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-usage-format-"));
    process.env.PLAYER_ONE_AGENT_DIR = agentDir;
    __resetUsageFormatCachesForTest();
    __resetGatewayModelPricingCacheForTest();
  });

  afterEach(async () => {
    if (originalAgentDir === undefined) {
      delete process.env.PLAYER_ONE_AGENT_DIR;
    } else {
      process.env.PLAYER_ONE_AGENT_DIR = originalAgentDir;
    }
    __resetUsageFormatCachesForTest();
    __resetGatewayModelPricingCacheForTest();
    await fs.rm(agentDir, { recursive: true, force: true });
  });

  it("formats token counts", () => {
    expect(formatTokenCount(999)).toBe("999");
    expect(formatTokenCount(1234)).toBe("1.2k");
    expect(formatTokenCount(12000)).toBe("12k");
    expect(formatTokenCount(999_499)).toBe("999k");
    expect(formatTokenCount(999_500)).toBe("1.0m");
    expect(formatTokenCount(2_500_000)).toBe("2.5m");
  });

  it("formats USD values", () => {
    expect(formatUsd(1.234)).toBe("$1.23");
    expect(formatUsd(0.5)).toBe("$0.50");
    expect(formatUsd(0.0042)).toBe("$0.0042");
  });

  it("resolves model cost config and estimates usage cost", () => {
    const config = {
      models: {
        providers: {
          test: {
            models: [
              {
                id: "m1",
                cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 },
              },
            ],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    const cost = resolveModelCostConfig({
      provider: "test",
      model: "m1",
      config,
    });

    expect(cost).toEqual({
      input: 1,
      output: 2,
      cacheRead: 0.5,
      cacheWrite: 0,
    });

    const total = estimateUsageCost({
      usage: { input: 1000, output: 500, cacheRead: 2000 },
      cost,
    });

    expect(total).toBeCloseTo(0.003);
  });

  it("returns undefined when model pricing is not configured (and not curated)", () => {
    // Non-curated ids: no models.json, no config, no curated-catalogue cost and
    // no runtime pricing => undefined. (Curated ids now resolve from the
    // catalogue -- see the curated-fallback test below.)
    expect(
      resolveModelCostConfig({
        provider: "anthropic",
        model: "claude-2.1",
      }),
    ).toBeUndefined();

    expect(
      resolveModelCostConfig({
        provider: "openai",
        model: "gpt-3.5-turbo",
      }),
    ).toBeUndefined();
  });

  it("prefers models.json pricing over 1p config and cached pricing", async () => {
    const config = {
      models: {
        providers: {
          openai: {
            models: [
              {
                id: "gpt-5.4",
                cost: { input: 20, output: 21, cacheRead: 22, cacheWrite: 23 },
              },
            ],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    await fs.writeFile(
      path.join(agentDir, "models.json"),
      JSON.stringify(
        {
          providers: {
            openai: {
              models: [
                {
                  id: "gpt-5.4",
                  cost: { input: 10, output: 11, cacheRead: 12, cacheWrite: 13 },
                },
              ],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    __setGatewayModelPricingForTest([
      {
        provider: "openai",
        model: "gpt-5.4",
        pricing: { input: 30, output: 31, cacheRead: 32, cacheWrite: 33 },
      },
    ]);

    expect(
      resolveModelCostConfig({
        provider: "openai",
        model: "gpt-5.4",
        config,
      }),
    ).toEqual({
      input: 10,
      output: 11,
      cacheRead: 12,
      cacheWrite: 13,
    });
  });

  it("falls back to 1p config pricing when models.json is absent", () => {
    const config = {
      models: {
        providers: {
          anthropic: {
            models: [
              {
                id: "claude-sonnet-4-6",
                cost: { input: 9, output: 19, cacheRead: 0.9, cacheWrite: 1.9 },
              },
            ],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    __setGatewayModelPricingForTest([
      {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        pricing: { input: 3, output: 4, cacheRead: 0.3, cacheWrite: 0.4 },
      },
    ]);

    expect(
      resolveModelCostConfig({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        config,
      }),
    ).toEqual({
      input: 9,
      output: 19,
      cacheRead: 0.9,
      cacheWrite: 1.9,
    });
  });

  it("falls back to cached gateway pricing when no configured or curated cost exists", () => {
    // Non-curated id so the curated-catalogue fallback misses and runtime
    // pricing is reached.
    __setGatewayModelPricingForTest([
      {
        provider: "openai",
        model: "gpt-3.5-turbo",
        pricing: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
      },
    ]);

    expect(
      resolveModelCostConfig({
        provider: "openai",
        model: "gpt-3.5-turbo",
      }),
    ).toEqual({
      input: 2.5,
      output: 15,
      cacheRead: 0.25,
      cacheWrite: 0,
    });
  });

  it("resolves curated-catalogue cost when no models.json / config row exists", () => {
    // The model-system v2 fallback: after the scrub removes curated rows from
    // 1p.json / models.json, usage cost display still resolves from the
    // runtime catalogue, and it wins over runtime (OpenRouter) pricing for a
    // curated model.
    // The expected price comes from the catalogue row itself, not a literal:
    // curated prices are re-audited regularly (Opus cacheWrite moved 6.25 -> 10
    // when the 1h prompt cache became the default), and pinning a copy here only
    // records how stale the test is.
    const curated = CURATED.anthropic.find((model) => model.recommended) ?? CURATED.anthropic[0];
    if (!curated) {
      throw new Error("expected at least one curated anthropic model");
    }
    const curatedCost = curated.cost;
    expect(curatedCost).toBeTruthy();

    expect(resolveModelCostConfig({ provider: "anthropic", model: curated.id })).toEqual(curatedCost);

    __setGatewayModelPricingForTest([
      {
        provider: "anthropic",
        model: curated.id,
        pricing: { input: 999, output: 999, cacheRead: 999, cacheWrite: 999 },
      },
    ]);
    expect(resolveModelCostConfig({ provider: "anthropic", model: curated.id })).toEqual(curatedCost);
  });
});

describe("resolveModelCostConfig for a run served by an account on a plan", () => {
  const config = {
    models: {
      providers: {
        "player-one-fixture-l5-plan": {
          baseUrl: "https://fixture.invalid/v1",
          models: [
            {
              id: "plan-priced",
              name: "Fixture Plan Priced",
              reasoning: false,
              input: ["text"],
              cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
              contextWindow: 128_000,
              maxTokens: 8_000,
            },
          ],
        },
      },
    },
  } satisfies PlayerOneConfig;

  it("prices the run at zero, as its messages were", () => {
    expect(
      resolveModelCostConfig({
        provider: "player-one-fixture-l5-plan",
        model: "plan-priced",
        config,
        accountPlan: true,
      }),
    ).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("keeps the listed price when the account is not on a plan", () => {
    const listed = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
    expect(resolveModelCostConfig({ provider: "player-one-fixture-l5-plan", model: "plan-priced", config })).toEqual(
      listed,
    );
    expect(
      resolveModelCostConfig({
        provider: "player-one-fixture-l5-plan",
        model: "plan-priced",
        config,
        accountPlan: false,
      }),
    ).toEqual(listed);
  });
});
