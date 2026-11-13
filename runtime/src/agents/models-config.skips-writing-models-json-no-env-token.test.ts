// The auth single-store auto-detects ON from the dev box's real
// ~/.1p auth-profiles.json, so a test using a temp agentDir silently
// reads and writes the canonical HOME store: seeded profiles never resolve and
// the real store accumulates leaks. The decision is memoised per process, so
// this must run before the first path resolution -- module scope, above the
// imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { curatedRowsForProvider } from "../catalog/curated-models.js";
import { resolvePlayerOneCodingAgentDir } from "./agent-paths.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import {
  CUSTOM_PROXY_MODELS_CONFIG,
  installModelsConfigTestHooks,
  MODELS_CONFIG_IMPLICIT_ENV_VARS,
  unsetEnv,
  withTempEnv,
  withModelsTempHome as withTempHome,
} from "./models-config.e2e-harness.js";
import { ensurePlayerOneModelsJson } from "./models-config.js";

installModelsConfigTestHooks();

const CONNECTION_KEY = "fixture-connection-key"; // secret-scan-ok: inert fixture

type ProviderConfig = {
  baseUrl?: string;
  apiKey?: string;
  models?: Array<{ id: string }>;
};

// A provider is connected only through the credential store (plan
// one-provider-connection, phase 7): an api_key profile in the agent dir.
async function runConnectedProviderCase(params: {
  providerKey: "minimax" | "synthetic";
  expectedBaseUrl: string;
  expectedModelIds: string[];
}) {
  const agentDir = resolvePlayerOneCodingAgentDir();
  await fs.mkdir(agentDir, { recursive: true });
  saveAuthProfileStore(
    {
      version: 1,
      profiles: {
        [`${params.providerKey}:default`]: { type: "api_key", provider: params.providerKey, key: CONNECTION_KEY },
      },
    },
    agentDir,
  );
  await ensurePlayerOneModelsJson({});

  const modelPath = path.join(agentDir, "models.json");
  const raw = await fs.readFile(modelPath, "utf8");
  const parsed = JSON.parse(raw) as { providers: Record<string, ProviderConfig> };
  const provider = parsed.providers[params.providerKey];
  expect(provider?.baseUrl).toBe(params.expectedBaseUrl);
  expect(provider?.apiKey).toBe(CONNECTION_KEY);
  const ids = provider?.models?.map((model) => model.id) ?? [];
  for (const expectedId of params.expectedModelIds) {
    expect(ids).toContain(expectedId);
  }
}

describe("models-config", () => {
  it("skips writing models.json when no env token or profile exists", async () => {
    await withTempHome(async (home) => {
      await withTempEnv([...MODELS_CONFIG_IMPLICIT_ENV_VARS, "KIMI_API_KEY"], async () => {
        unsetEnv([...MODELS_CONFIG_IMPLICIT_ENV_VARS, "KIMI_API_KEY"]);

        const agentDir = path.join(home, "agent-empty");
        // ensureAuthProfileStore merges the main auth store into non-main dirs; point main at our temp dir.
        process.env.PLAYER_ONE_AGENT_DIR = agentDir;
        process.env.PI_CODING_AGENT_DIR = agentDir;

        const result = await ensurePlayerOneModelsJson(
          {
            models: { providers: {} },
          },
          agentDir,
        );

        await expect(fs.stat(path.join(agentDir, "models.json"))).rejects.toThrow();
        expect(result.wrote).toBe(false);
      });
    });
  });

  it("skips writing models.json on env keys alone: a key in the environment is no connection", async () => {
    await withTempHome(async (home) => {
      await withTempEnv([...MODELS_CONFIG_IMPLICIT_ENV_VARS, "KIMI_API_KEY"], async () => {
        unsetEnv([...MODELS_CONFIG_IMPLICIT_ENV_VARS, "KIMI_API_KEY"]);
        process.env.MINIMAX_API_KEY = "sk-minimax-test"; // secret-scan-ok: inert fixture
        process.env.SYNTHETIC_API_KEY = "sk-synthetic-test"; // secret-scan-ok: inert fixture

        const agentDir = path.join(home, "agent-env-only");
        // ensureAuthProfileStore merges the main auth store into non-main dirs; point main at our temp dir.
        process.env.PLAYER_ONE_AGENT_DIR = agentDir;
        process.env.PI_CODING_AGENT_DIR = agentDir;

        const result = await ensurePlayerOneModelsJson({ models: { providers: {} } }, agentDir);

        await expect(fs.stat(path.join(agentDir, "models.json"))).rejects.toThrow();
        expect(result.wrote).toBe(false);
      });
    });
  });

  it("writes models.json for configured providers", async () => {
    await withTempHome(async () => {
      await ensurePlayerOneModelsJson(CUSTOM_PROXY_MODELS_CONFIG);

      const modelPath = path.join(resolvePlayerOneCodingAgentDir(), "models.json");
      const raw = await fs.readFile(modelPath, "utf8");
      const parsed = JSON.parse(raw) as {
        providers: Record<
          string,
          {
            baseUrl?: string;
            models?: Array<{
              id?: string;
              cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
            }>;
          }
        >;
      };

      expect(parsed.providers["custom-proxy"]?.baseUrl).toBe("http://localhost:4000/v1");
      expect(parsed.providers["custom-proxy"]?.models?.[0]).toMatchObject({
        id: "llama-3.1-8b",
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      });
    });
  });

  it("adds minimax provider when minimax is connected with an auth profile", async () => {
    await withTempHome(async () => {
      await runConnectedProviderCase({
        providerKey: "minimax",
        expectedBaseUrl: "https://api.minimax.io/anthropic",
        expectedModelIds: curatedRowsForProvider("minimax").map((row) => row.id),
      });
    });
  });

  it("adds synthetic provider when synthetic is connected with an auth profile", async () => {
    await withTempHome(async () => {
      await runConnectedProviderCase({
        providerKey: "synthetic",
        expectedBaseUrl: "https://api.synthetic.new/openai/v1",
        expectedModelIds: curatedRowsForProvider("synthetic").map((row) => row.id),
      });
    });
  });
});
