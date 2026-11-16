import fs from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import {
  installModelsConfigTestHooks,
  unsetEnv,
  withModelsTempHome as withTempHome,
  withTempEnv,
} from "./models-config.e2e-harness.js";
import { ensurePlayerOneModelsJson } from "./models-config.js";

installModelsConfigTestHooks();

const TEST_ENV_VAR = "PLAYER_ONE_MODELS_CONFIG_TEST_ENV";

// The openrouter entry the build wrote, if it wrote models.json at all.
async function readOpenrouterProvider(agentDir: string): Promise<{ apiKey?: string } | undefined> {
  const raw = await fs.readFile(`${agentDir}/models.json`, "utf8").catch(() => undefined);
  if (raw === undefined) {
    return undefined;
  }
  return (JSON.parse(raw) as { providers?: { openrouter?: { apiKey?: string } } }).providers?.openrouter;
}

// A key in the environment, the host's or the config's env.vars, never
// registers a provider (plan one-provider-connection, phase 7).
describe("models-config", () => {
  it("registers no provider from a config env.vars key, and does not mutate process.env", async () => {
    await withTempHome(async () => {
      await withTempEnv(["OPENROUTER_API_KEY", TEST_ENV_VAR], async () => {
        unsetEnv(["OPENROUTER_API_KEY", TEST_ENV_VAR]);
        const cfg: PlayerOneConfig = {
          models: { providers: {} },
          env: {
            vars: {
              OPENROUTER_API_KEY: "from-config", // pragma: allowlist secret
              [TEST_ENV_VAR]: "from-config",
            },
          },
        };

        const { agentDir } = await ensurePlayerOneModelsJson(cfg);

        expect(process.env.OPENROUTER_API_KEY).toBeUndefined();
        expect(process.env[TEST_ENV_VAR]).toBeUndefined();

        expect(await readOpenrouterProvider(agentDir)).toBeUndefined();
      });
    });
  });

  it("does not overwrite already-set host env vars, and registers no provider from them", async () => {
    await withTempHome(async () => {
      await withTempEnv(["OPENROUTER_API_KEY", TEST_ENV_VAR], async () => {
        process.env.OPENROUTER_API_KEY = "from-host"; // pragma: allowlist secret
        process.env[TEST_ENV_VAR] = "from-host";
        const cfg: PlayerOneConfig = {
          models: { providers: {} },
          env: {
            vars: {
              OPENROUTER_API_KEY: "from-config", // pragma: allowlist secret
              [TEST_ENV_VAR]: "from-config",
            },
          },
        };

        const { agentDir } = await ensurePlayerOneModelsJson(cfg);

        expect(await readOpenrouterProvider(agentDir)).toBeUndefined();
        expect(process.env.OPENROUTER_API_KEY).toBe("from-host");
        expect(process.env[TEST_ENV_VAR]).toBe("from-host");
      });
    });
  });
});
