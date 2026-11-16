// The auth single-store auto-detects ON from the dev box's real
// ~/.1p auth-profiles.json, so a test using a temp agentDir silently
// reads and writes the canonical HOME store: seeded profiles never resolve and
// the real store accumulates leaks. The decision is memoised per process, so
// this must run before the first path resolution -- module scope, above the
// imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import { mkdtempSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { MINIMAX_OAUTH_MARKER, NON_ENV_SECRETREF_MARKER, OLLAMA_LOCAL_AUTH_MARKER } from "./model-auth-markers.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";

type ProvidersMap = Awaited<ReturnType<typeof resolveImplicitProvidersForTest>>;
type ExplicitProviders = NonNullable<NonNullable<PlayerOneConfig["models"]>["providers"]>;
type MatrixCase = {
  name: string;
  env?: NodeJS.ProcessEnv;
  authProfiles?: Record<string, unknown>;
  explicitProviders?: ExplicitProviders;
  assertProviders: (providers: ProvidersMap) => void;
};

async function writeAuthProfiles(agentDir: string, profiles: Record<string, unknown> | undefined): Promise<void> {
  if (!profiles) {
    return;
  }

  await writeFile(join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }, null, 2), "utf8");
}

const CONNECTION_KEY = "fixture-connection-key"; // secret-scan-ok: inert fixture

const MATRIX_CASES: MatrixCase[] = [
  {
    name: "api_key profile injects a simple provider",
    env: {},
    authProfiles: {
      "nvidia:default": { type: "api_key", provider: "nvidia", key: CONNECTION_KEY },
    },
    assertProviders(providers) {
      expect(providers?.nvidia?.apiKey).toBe(CONNECTION_KEY);
      expect(providers?.nvidia?.baseUrl).toBe("https://integrate.api.nvidia.com/v1");
      expect(providers?.nvidia?.models?.length).toBeGreaterThan(0);
    },
  },
  {
    name: "api_key profile injects paired plan providers",
    env: {},
    authProfiles: {
      "volcengine:default": { type: "api_key", provider: "volcengine", key: CONNECTION_KEY },
    },
    assertProviders(providers) {
      // Per-token Ark has no curated rows until the catalogue carries CNY prices, so only the Coding Plan is listed.
      expect(providers?.volcengine).toBeUndefined();
      expect(providers?.["volcengine-plan"]?.apiKey).toBe(CONNECTION_KEY);
      expect(providers?.["volcengine-plan"]?.api).toBe("openai-completions");
    },
  },
  {
    name: "env api keys alone inject nothing: a key in the environment is no connection",
    env: {
      NVIDIA_API_KEY: "test-nvidia-key", // secret-scan-ok: inert fixture
      VOLCANO_ENGINE_API_KEY: "test-volcengine-key", // secret-scan-ok: inert fixture
    },
    assertProviders(providers) {
      expect(providers?.nvidia).toBeUndefined();
      expect(providers?.["volcengine-plan"]).toBeUndefined();
    },
  },
  {
    // Operator, 2026-11-13: a profile that only references the environment is no connection.
    name: "profiles that only reference the environment register nothing",
    env: {},
    authProfiles: {
      "together:default": {
        type: "token",
        provider: "together",
        tokenRef: { source: "env", provider: "default", id: "TOGETHER_API_KEY" },
      },
    },
    assertProviders(providers) {
      expect(providers?.together).toBeUndefined();
    },
  },
  {
    name: "non-env secret refs preserve compatibility markers",
    env: {},
    authProfiles: {
      "byteplus:default": {
        type: "api_key",
        provider: "byteplus",
        key: "runtime-byteplus-key",
        keyRef: { source: "file", provider: "vault", id: "/byteplus/apiKey" },
      },
    },
    assertProviders(providers) {
      expect(providers?.byteplus?.apiKey).toBe(NON_ENV_SECRETREF_MARKER);
      expect(providers?.["byteplus-plan"]?.apiKey).toBe(NON_ENV_SECRETREF_MARKER);
    },
  },
  {
    name: "oauth profiles still inject compatibility providers",
    env: {},
    authProfiles: {
      "openai-codex:default": {
        type: "oauth",
        provider: "openai-codex",
        access: "codex-access-token",
        refresh: "codex-refresh-token",
        expires: Date.now() + 60_000,
      },
      "minimax-portal:default": {
        type: "oauth",
        provider: "minimax-portal",
        access: "minimax-access-token",
        refresh: "minimax-refresh-token",
        expires: Date.now() + 60_000,
      },
    },
    assertProviders(providers) {
      expect(providers?.["openai-codex"]).toMatchObject({
        baseUrl: "https://chatgpt.com/backend-api",
        api: "openai-codex-responses",
        models: [],
      });
      expect(providers?.["openai-codex"]).not.toHaveProperty("apiKey");
      expect(providers?.["minimax-portal"]?.apiKey).toBe(MINIMAX_OAUTH_MARKER);
    },
  },
  {
    name: "explicit vllm config suppresses implicit vllm injection",
    env: {},
    authProfiles: {
      "vllm:default": { type: "api_key", provider: "vllm", key: CONNECTION_KEY },
    },
    explicitProviders: {
      vllm: {
        baseUrl: "http://127.0.0.1:8000/v1",
        api: "openai-completions",
        models: [],
      },
    },
    assertProviders(providers) {
      expect(providers?.vllm).toBeUndefined();
    },
  },
  {
    name: "explicit ollama models still normalize the returned provider",
    env: {},
    explicitProviders: {
      ollama: {
        baseUrl: "http://remote-ollama:11434/v1",
        models: [
          {
            id: "gpt-oss:20b",
            name: "GPT-OSS 20B",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 8192,
            maxTokens: 81920,
          },
        ],
      },
    },
    assertProviders(providers) {
      expect(providers?.ollama?.baseUrl).toBe("http://remote-ollama:11434");
      expect(providers?.ollama?.api).toBe("ollama");
      expect(providers?.ollama?.apiKey).toBe(OLLAMA_LOCAL_AUTH_MARKER);
      expect(providers?.ollama?.models).toHaveLength(1);
    },
  },
];

describe("implicit provider resolution matrix", () => {
  it.each(MATRIX_CASES)("$name", async ({ env, authProfiles, explicitProviders, assertProviders }) => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await writeAuthProfiles(agentDir, authProfiles);

    const providers = await resolveImplicitProvidersForTest({
      agentDir,
      env,
      explicitProviders,
    });

    assertProviders(providers);
  });
});
