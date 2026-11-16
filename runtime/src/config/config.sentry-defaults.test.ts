import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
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
 * An Anthropic sign-in sets the sentry defaults. It used to switch `cache-ttl`
 * pruning on as well; that option is removed (operator, 2026-11-11).
 */
function expectSentryDefaults(cfg: ReturnType<typeof loadConfig>, sentryEvery = "1h") {
  expect(cfg.agents?.defaults?.sentry?.every).toBe(sentryEvery);
  expect(cfg.agents?.defaults?.sentry?.isolatedSession).toBe(true);
}

describe("config sentry defaults", () => {
  it("sets the 1h sentry for an Anthropic OAuth sign-in", async () => {
    const cfg = await loadConfigForHome({
      auth: {
        profiles: {
          "anthropic:me": { provider: "anthropic", mode: "oauth", email: "me@example.com" },
        },
      },
      agents: { defaults: {} },
    });

    expectSentryDefaults(cfg, "1h");
  });

  it("sets the sentry for an Anthropic API key, without materialising model params", async () => {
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

    expectSentryDefaults(cfg);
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

    expectSentryDefaults(cfg);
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
});
