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
import { realCatalogue } from "../../test/helpers/models.js";
import { curatedProviderAccount, curatedRowsForProvider } from "../catalog/curated-models.js";
import { withEnvAsync } from "../test-utils/env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { resolveApiKeyForProvider } from "./model-auth.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";
import { buildNvidiaProvider } from "./models-config.providers.js";

const CONNECTION_KEY = "fixture-connection-key"; // secret-scan-ok: inert fixture

// A provider is connected only through the credential store (plan
// one-provider-connection, phase 7): an api_key profile in the agent dir.
function connectWithApiKey(agentDir: string, provider: string): void {
  saveAuthProfileStore(
    { version: 1, profiles: { [`${provider}:default`]: { type: "api_key", provider, key: CONNECTION_KEY } } },
    agentDir,
  );
}

describe("NVIDIA provider", () => {
  it("includes nvidia when it is connected with an auth profile", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    connectWithApiKey(agentDir, "nvidia");
    const providers = await resolveImplicitProvidersForTest({ agentDir });
    expect(providers?.nvidia).toBeDefined();
    expect(providers?.nvidia?.models?.length).toBeGreaterThan(0);
  });

  it("does not include nvidia on NVIDIA_API_KEY alone: a key in the environment is no connection", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const environment = { NVIDIA_API_KEY: "test-key" }; // secret-scan-ok: inert fixture
    await withEnvAsync(environment, async () => {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.nvidia).toBeUndefined();
    });
  });

  it("refuses the nvidia api key from env", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const environment = { NVIDIA_API_KEY: "nvidia-test-api-key" }; // secret-scan-ok: inert fixture
    await withEnvAsync(environment, async () => {
      await expect(resolveApiKeyForProvider({ provider: "nvidia", agentDir })).rejects.toThrow(/No API key found/);
    });
  });

  it("resolves the nvidia api key from its connection, with an env key present and unused", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    connectWithApiKey(agentDir, "nvidia");
    const environment = { NVIDIA_API_KEY: "nvidia-test-api-key" }; // secret-scan-ok: inert fixture
    await withEnvAsync(environment, async () => {
      const auth = await resolveApiKeyForProvider({
        provider: "nvidia",
        agentDir,
      });

      expect(auth.apiKey).toBe(CONNECTION_KEY);
      expect(auth.mode).toBe("api-key");
      expect(auth.profileId).toBe("nvidia:default");
    });
  });

  it("should build nvidia provider with correct configuration", () => {
    const provider = buildNvidiaProvider();
    expect(provider.baseUrl).toBe("https://integrate.api.nvidia.com/v1");
    expect(provider.api).toBe("openai-completions");
    expect(provider.models).toBeDefined();
    expect(provider.models.length).toBeGreaterThan(0);
  });

  it("builds its models from the catalogue's nvidia rows, free on the trial API", () => {
    // The catalogue is NVIDIA's only model source: every dispatchable row, and
    // nothing else, at cost 0 (the hosted API is a free trial).
    const provider = buildNvidiaProvider();
    const dispatchable = curatedRowsForProvider("nvidia").filter((row) => row.api && row.cost);
    expect(dispatchable.length).toBeGreaterThan(0);
    expect(provider.models.map((m) => m.id)).toEqual(dispatchable.map((row) => row.id));
    for (const model of provider.models) {
      expect(model.cost, model.id).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    }
    expect(curatedProviderAccount("nvidia")?.billingNote).toBeTruthy();
  });
});

describe("MiniMax implicit provider (#15275)", () => {
  it("should use anthropic-messages API for API-key provider", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    connectWithApiKey(agentDir, "minimax");
    const providers = await resolveImplicitProvidersForTest({ agentDir });
    expect(providers?.minimax).toBeDefined();
    expect(providers?.minimax?.api).toBe("anthropic-messages");
    expect(providers?.minimax?.authHeader).toBe(true);
    expect(providers?.minimax?.baseUrl).toBe("https://api.minimax.io/anthropic");
  });

  it("should set authHeader for minimax portal provider", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await writeFile(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "minimax-portal:default": {
              type: "oauth",
              provider: "minimax-portal",
              access: "token",
              refresh: "refresh-token",
              expires: Date.now() + 60_000,
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const providers = await resolveImplicitProvidersForTest({ agentDir });
    expect(providers?.["minimax-portal"]?.authHeader).toBe(true);
  });

  it("should include minimax portal provider with its recommended model when it has a token profile", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "minimax-portal:default": { type: "token", provider: "minimax-portal", token: CONNECTION_KEY }, // secret-scan-ok: inert fixture
        },
      },
      agentDir,
    );
    const providers = await resolveImplicitProvidersForTest({ agentDir });
    expect(providers?.["minimax-portal"]).toBeDefined();
    expect(providers?.["minimax-portal"]?.authHeader).toBe(true);
    expect(providers?.["minimax-portal"]?.models?.map((m) => m.id)).toContain(
      realCatalogue.recommended("minimax-portal").id,
    );
  });
});

describe("vLLM provider", () => {
  it("should not include vllm when no API key is configured", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await withEnvAsync({ VLLM_API_KEY: undefined }, async () => {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.vllm).toBeUndefined();
    });
  });

  it("should include vllm when it is connected with an auth profile", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    connectWithApiKey(agentDir, "vllm");
    await withEnvAsync({ VLLM_API_KEY: undefined }, async () => {
      const providers = await resolveImplicitProvidersForTest({ agentDir });

      expect(providers?.vllm).toBeDefined();
      expect(providers?.vllm?.apiKey).toBe(CONNECTION_KEY);
      expect(providers?.vllm?.baseUrl).toBe("http://127.0.0.1:8000/v1");
      expect(providers?.vllm?.api).toBe("openai-completions");

      // Note: discovery is disabled in test environments (VITEST check)
      expect(providers?.vllm?.models).toEqual([]);
    });
  });
});
