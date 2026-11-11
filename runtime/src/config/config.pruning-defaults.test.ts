import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withEnvAsync } from "../test-utils/env.js";
import { loadConfig } from "./config.js";
import { withTempHome } from "./test-helpers.js";

async function writeConfigForTest(home: string, config: unknown): Promise<void> {
  const configDir = path.join(home, ".1p");
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(path.join(configDir, "1p.json"), JSON.stringify(config, null, 2), "utf-8");
}

async function loadConfigForHome(config: unknown) {
  return await withTempHome(async (home) => {
    await writeConfigForTest(home, config);
    return loadConfig();
  });
}

/**
 * An Anthropic sign-in used to switch `cache-ttl` pruning on, which trimmed old
 * tool results once the provider's cache had expired. Operator, 2026-11-11:
 * nothing is trimmed by default. The sentry defaults it set stay.
 */
function expectNoPruningAndSentryDefaults(cfg: ReturnType<typeof loadConfig>, sentryEvery = "1h") {
  expect(cfg.agents?.defaults?.contextPruning).toBeUndefined();
  expect(cfg.agents?.defaults?.sentry?.every).toBe(sentryEvery);
  expect(cfg.agents?.defaults?.sentry?.isolatedSession).toBe(true);
}

describe("config pruning defaults", () => {
  it("does not enable contextPruning by default", async () => {
    await withEnvAsync({ ANTHROPIC_API_KEY: "", ANTHROPIC_OAUTH_TOKEN: "" }, async () => {
      await withTempHome(async (home) => {
        await writeConfigForTest(home, { agents: { defaults: {} } });

        const cfg = loadConfig();

        expect(cfg.agents?.defaults?.contextPruning?.mode).toBeUndefined();
      });
    });
  });

  it("leaves pruning off and sets the 1h sentry for an Anthropic OAuth sign-in", async () => {
    const cfg = await loadConfigForHome({
      auth: {
        profiles: {
          "anthropic:me": { provider: "anthropic", mode: "oauth", email: "me@example.com" },
        },
      },
      agents: { defaults: {} },
    });

    expectNoPruningAndSentryDefaults(cfg, "1h");
  });

  it("leaves pruning off for an Anthropic API key, without materialising model params", async () => {
    const cfg = await loadConfigForHome({
      auth: {
        profiles: {
          "anthropic:api": { provider: "anthropic", mode: "api_key" },
        },
      },
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-4-5" },
        },
      },
    });

    expectNoPruningAndSentryDefaults(cfg);
    expect(cfg.agents?.defaults?.models?.["anthropic/claude-opus-4-5"]?.params?.cacheRetention).toBeUndefined();
  });

  it("leaves dated Anthropic primary model params to the provider", async () => {
    const cfg = await loadConfigForHome({
      auth: {
        profiles: {
          "anthropic:api": { provider: "anthropic", mode: "api_key" },
        },
      },
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-sonnet-4-20250514" },
        },
      },
    });

    expectNoPruningAndSentryDefaults(cfg);
    expect(
      cfg.agents?.defaults?.models?.["anthropic/claude-sonnet-4-20250514"]?.params?.cacheRetention,
    ).toBeUndefined();
  });

  it("leaves Bedrock Claude model params to the provider", async () => {
    const cfg = await loadConfigForHome({
      auth: {
        profiles: {
          "anthropic:api": { provider: "anthropic", mode: "api_key" },
        },
      },
      agents: {
        defaults: {
          model: { primary: "amazon-bedrock/us.anthropic.claude-opus-4-6-v1" },
        },
      },
    });

    expect(
      cfg.agents?.defaults?.models?.["amazon-bedrock/us.anthropic.claude-opus-4-6-v1"]?.params?.cacheRetention,
    ).toBeUndefined();
  });

  it("does not add default cacheRetention for non-Anthropic Bedrock models", async () => {
    const cfg = await loadConfigForHome({
      auth: {
        profiles: {
          "anthropic:api": { provider: "anthropic", mode: "api_key" },
        },
      },
      agents: {
        defaults: {
          model: { primary: "amazon-bedrock/amazon.nova-micro-v1:0" },
        },
      },
    });

    expect(
      cfg.agents?.defaults?.models?.["amazon-bedrock/amazon.nova-micro-v1:0"]?.params?.cacheRetention,
    ).toBeUndefined();
  });

  it("preserves an explicit model cache setting", async () => {
    const cfg = await loadConfigForHome({
      auth: {
        profiles: {
          "anthropic:api": { provider: "anthropic", mode: "api_key" },
        },
      },
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-4-8" },
          models: {
            "anthropic/claude-opus-4-8": {
              params: { cacheRetention: "none" },
            },
          },
        },
      },
    });

    expect(cfg.agents?.defaults?.models?.["anthropic/claude-opus-4-8"]?.params?.cacheRetention).toBe("none");
  });

  it("keeps cache-ttl pruning where the operator switched it on", async () => {
    const cfg = await loadConfigForHome({
      auth: {
        profiles: {
          "anthropic:api": { provider: "anthropic", mode: "api_key" },
        },
      },
      agents: { defaults: { contextPruning: { mode: "cache-ttl", ttl: "30m" } } },
    });

    expect(cfg.agents?.defaults?.contextPruning).toEqual({ mode: "cache-ttl", ttl: "30m" });
  });

  it("does not override explicit contextPruning mode", async () => {
    const cfg = await loadConfigForHome({
      agents: { defaults: { contextPruning: { mode: "off" } } },
    });

    expect(cfg.agents?.defaults?.contextPruning?.mode).toBe("off");
  });
});
