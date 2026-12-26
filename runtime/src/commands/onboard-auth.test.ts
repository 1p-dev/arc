import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OAuthCredentials } from "@earendil-works/pi-ai";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { applyKimiCodeConfig } from "../../extensions/kimi-coding/onboard.js";
import { applyMinimaxApiConfig, applyMinimaxApiProviderConfig } from "../../extensions/minimax/onboard.js";
import { applyMistralConfig, applyMistralProviderConfig } from "../../extensions/mistral/onboard.js";
import { applyMoonshotConfig } from "../../extensions/moonshot/onboard.js";
import { applyOpencodeGoConfig, applyOpencodeGoProviderConfig } from "../../extensions/opencode-go/onboard.js";
import { applyOpencodeZenConfig, applyOpencodeZenProviderConfig } from "../../extensions/opencode/onboard.js";
import { applyOpenrouterConfig, applyOpenrouterProviderConfig } from "../../extensions/openrouter/onboard.js";
import { applySyntheticConfig } from "../../extensions/synthetic/onboard.js";
import { applyXaiConfig, applyXaiProviderConfig } from "../../extensions/xai/onboard.js";
import { applyZaiConfig, applyZaiProviderConfig } from "../../extensions/zai/onboard.js";
import { realCatalogue } from "../../test/helpers/models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveAgentModelFallbackValues, resolveAgentModelPrimaryValue } from "../config/model-input.js";
import type { ModelApi } from "../config/types.models.js";
import { applyAuthProfileConfig } from "../plugins/provider-auth-helpers.js";
import { setMinimaxApiKey, writeOAuthCredentials } from "../plugins/provider-auth-storage.js";
import { ZAI_CODING_CN_BASE_URL, ZAI_GLOBAL_BASE_URL } from "../plugins/provider-model-definitions.js";
import { applyLitellmProviderConfig } from "./onboard-auth.config-litellm.js";
import { createAuthTestLifecycle, readAuthProfilesForAgent, setupAuthTestEnv } from "./test-wizard-helpers.js";

type StoredOAuthCredentials = OAuthCredentials & {
  type?: string;
  provider?: string;
  oauthRef?: { source: string; provider: string; id: string };
};

const previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

afterAll(() => {
  if (previousSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
  }
});

function createLegacyProviderConfig(params: {
  providerId: string;
  api: ModelApi;
  modelId?: string;
  modelName?: string;
  baseUrl?: string;
}): PlayerOneConfig {
  return {
    models: {
      providers: {
        [params.providerId]: {
          baseUrl: params.baseUrl ?? "https://old.example.com",
          api: params.api,
          models: [
            {
              id: params.modelId ?? "old-model",
              name: params.modelName ?? "Old",
              reasoning: false,
              input: ["text"],
              cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 1000,
              maxTokens: 100,
            },
          ],
        },
      },
    },
  } as PlayerOneConfig;
}

const EXPECTED_FALLBACKS = ["anthropic/claude-opus-4-5"] as const;

function createConfigWithFallbacks() {
  return {
    agents: {
      defaults: {
        model: { fallbacks: [...EXPECTED_FALLBACKS] },
      },
    },
  };
}

function expectFallbacksPreserved(cfg: ReturnType<typeof applyMinimaxApiConfig>) {
  expect(resolveAgentModelFallbackValues(cfg.agents?.defaults?.model)).toEqual([...EXPECTED_FALLBACKS]);
}

function expectPrimaryModelPreserved(cfg: ReturnType<typeof applyMinimaxApiProviderConfig>) {
  expect(resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model)).toBe("anthropic/claude-opus-4-5");
}

function expectAllowlistContains(cfg: ReturnType<typeof applyOpenrouterProviderConfig>, key: string) {
  const models = cfg.agents?.defaults?.models ?? {};
  expect(Object.keys(models)).toContain(key);
}

function expectAliasPreserved(cfg: ReturnType<typeof applyOpenrouterProviderConfig>, key: string, alias: string) {
  expect(cfg.agents?.defaults?.models?.[key]?.alias).toBe(alias);
}

describe("writeOAuthCredentials", () => {
  const lifecycle = createAuthTestLifecycle([
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_AGENT_DIR",
    "PI_CODING_AGENT_DIR",
    "PLAYER_ONE_OAUTH_DIR",
  ]);

  let tempStateDir: string;
  const authProfilePathFor = (dir: string) => path.join(dir, "auth-profiles.json");

  afterEach(async () => {
    await lifecycle.cleanup();
  });

  it("writes auth-profiles.json under PLAYER_ONE_AGENT_DIR when set", async () => {
    const env = await setupAuthTestEnv("player-one-oauth-");
    lifecycle.setStateDir(env.stateDir);

    const creds = {
      refresh: "refresh-token",
      access: "access-token",
      expires: Date.now() + 60_000,
    } satisfies OAuthCredentials;

    await writeOAuthCredentials("openai-codex", creds);

    const parsed = await readAuthProfilesForAgent<{
      profiles?: Record<string, StoredOAuthCredentials>;
    }>(env.agentDir);
    expect(parsed.profiles?.["openai-codex:default"]).toMatchObject({
      type: "oauth",
      provider: "openai-codex",
      oauthRef: { source: "vault", provider: "player-one" },
    });

    await expect(
      fs.readFile(path.join(env.stateDir, "agents", "main", "agent", "auth-profiles.json"), "utf8"),
    ).rejects.toThrow();
  });

  it("never keys a row by the sign-in email: first account :default, second an opaque id", async () => {
    const env = await setupAuthTestEnv("player-one-oauth-email-");
    lifecycle.setStateDir(env.stateDir);
    const expires = Date.now() + 60_000;

    const first = await writeOAuthCredentials("openai-codex", {
      refresh: "refresh-one",
      access: "access-one",
      expires,
      email: "sam@example.com",
    });
    const second = await writeOAuthCredentials("openai-codex", {
      refresh: "refresh-two",
      access: "access-two",
      expires,
      email: "alex@example.com",
    });

    expect(first).toBe("openai-codex:default");
    expect(second).toMatch(/^openai-codex:acct-[0-9a-f]{8}$/);
    const parsed = await readAuthProfilesForAgent<{ profiles?: Record<string, StoredOAuthCredentials> }>(env.agentDir);
    expect(Object.keys(parsed.profiles ?? {}).toSorted()).toEqual([second, "openai-codex:default"].toSorted());
    expect(JSON.stringify(Object.keys(parsed.profiles ?? {}))).not.toContain("example");
  });

  it("writes OAuth credentials to all sibling agent dirs when syncSiblingAgents=true", async () => {
    tempStateDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-oauth-sync-"));
    process.env.PLAYER_ONE_STATE_DIR = tempStateDir;

    const mainAgentDir = path.join(tempStateDir, "agents", "main", "agent");
    const kidAgentDir = path.join(tempStateDir, "agents", "kid", "agent");
    const workerAgentDir = path.join(tempStateDir, "agents", "worker", "agent");
    await fs.mkdir(mainAgentDir, { recursive: true });
    await fs.mkdir(kidAgentDir, { recursive: true });
    await fs.mkdir(workerAgentDir, { recursive: true });

    process.env.PLAYER_ONE_AGENT_DIR = kidAgentDir;
    process.env.PI_CODING_AGENT_DIR = kidAgentDir;

    const creds = {
      refresh: "refresh-sync",
      access: "access-sync",
      expires: Date.now() + 60_000,
    } satisfies OAuthCredentials;

    await writeOAuthCredentials("openai-codex", creds, undefined, {
      syncSiblingAgents: true,
    });

    for (const dir of [mainAgentDir, kidAgentDir, workerAgentDir]) {
      const raw = await fs.readFile(authProfilePathFor(dir), "utf8");
      const parsed = JSON.parse(raw) as {
        profiles?: Record<string, StoredOAuthCredentials>;
      };
      expect(parsed.profiles?.["openai-codex:default"]).toMatchObject({
        type: "oauth",
        provider: "openai-codex",
        oauthRef: { source: "vault", provider: "player-one" },
      });
    }
  });

  it("writes OAuth credentials only to target dir by default", async () => {
    tempStateDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-oauth-nosync-"));
    process.env.PLAYER_ONE_STATE_DIR = tempStateDir;

    const mainAgentDir = path.join(tempStateDir, "agents", "main", "agent");
    const kidAgentDir = path.join(tempStateDir, "agents", "kid", "agent");
    await fs.mkdir(mainAgentDir, { recursive: true });
    await fs.mkdir(kidAgentDir, { recursive: true });

    process.env.PLAYER_ONE_AGENT_DIR = kidAgentDir;
    process.env.PI_CODING_AGENT_DIR = kidAgentDir;

    const creds = {
      refresh: "refresh-kid",
      access: "access-kid",
      expires: Date.now() + 60_000,
    } satisfies OAuthCredentials;

    await writeOAuthCredentials("openai-codex", creds, kidAgentDir);

    const kidRaw = await fs.readFile(authProfilePathFor(kidAgentDir), "utf8");
    const kidParsed = JSON.parse(kidRaw) as {
      profiles?: Record<string, StoredOAuthCredentials>;
    };
    expect(kidParsed.profiles?.["openai-codex:default"]).toMatchObject({
      type: "oauth",
      provider: "openai-codex",
      oauthRef: { source: "vault", provider: "player-one" },
    });

    await expect(fs.readFile(authProfilePathFor(mainAgentDir), "utf8")).rejects.toThrow();
  });

  it("syncs siblings from explicit agentDir outside PLAYER_ONE_STATE_DIR", async () => {
    tempStateDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-oauth-external-"));
    process.env.PLAYER_ONE_STATE_DIR = tempStateDir;

    // Create standard-layout agents tree *outside* PLAYER_ONE_STATE_DIR
    const externalRoot = path.join(tempStateDir, "external", "agents");
    const extMain = path.join(externalRoot, "main", "agent");
    const extKid = path.join(externalRoot, "kid", "agent");
    const extWorker = path.join(externalRoot, "worker", "agent");
    await fs.mkdir(extMain, { recursive: true });
    await fs.mkdir(extKid, { recursive: true });
    await fs.mkdir(extWorker, { recursive: true });

    const creds = {
      refresh: "refresh-ext",
      access: "access-ext",
      expires: Date.now() + 60_000,
    } satisfies OAuthCredentials;

    await writeOAuthCredentials("openai-codex", creds, extKid, {
      syncSiblingAgents: true,
    });

    // All siblings under the external root should have credentials
    for (const dir of [extMain, extKid, extWorker]) {
      const raw = await fs.readFile(authProfilePathFor(dir), "utf8");
      const parsed = JSON.parse(raw) as {
        profiles?: Record<string, StoredOAuthCredentials>;
      };
      expect(parsed.profiles?.["openai-codex:default"]).toMatchObject({
        type: "oauth",
        provider: "openai-codex",
        oauthRef: { source: "vault", provider: "player-one" },
      });
    }

    // Global state dir should NOT have credentials written
    const globalMain = path.join(tempStateDir, "agents", "main", "agent");
    await expect(fs.readFile(authProfilePathFor(globalMain), "utf8")).rejects.toThrow();
  });
});

describe("setMinimaxApiKey", () => {
  const lifecycle = createAuthTestLifecycle(["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AGENT_DIR", "PI_CODING_AGENT_DIR"]);

  afterEach(async () => {
    await lifecycle.cleanup();
  });

  it("writes to PLAYER_ONE_AGENT_DIR when set", async () => {
    const env = await setupAuthTestEnv("player-one-minimax-", { agentSubdir: "custom-agent" });
    lifecycle.setStateDir(env.stateDir);

    await setMinimaxApiKey("sk-minimax-test");

    const parsed = await readAuthProfilesForAgent<{
      profiles?: Record<
        string,
        {
          type?: string;
          provider?: string;
          keyRef?: { source: string; provider: string; id: string };
        }
      >;
    }>(env.agentDir);
    expect(parsed.profiles?.["minimax:default"]).toMatchObject({
      type: "api_key",
      provider: "minimax",
      keyRef: { source: "vault", provider: "player-one" },
    });

    await expect(
      fs.readFile(path.join(env.stateDir, "agents", "main", "agent", "auth-profiles.json"), "utf8"),
    ).rejects.toThrow();
  });
});

describe("applyAuthProfileConfig", () => {
  it("promotes the newly selected profile to the front of auth.order", () => {
    const next = applyAuthProfileConfig(
      {
        auth: {
          profiles: {
            "anthropic:default": { provider: "anthropic", mode: "api_key" },
          },
          order: { anthropic: ["anthropic:default"] },
        },
      },
      {
        profileId: "anthropic:work",
        provider: "anthropic",
        mode: "oauth",
      },
    );

    expect(next.auth?.order?.anthropic).toEqual(["anthropic:work", "anthropic:default"]);
  });

  it("creates provider order when switching from legacy oauth to api_key without explicit order", () => {
    const next = applyAuthProfileConfig(
      {
        auth: {
          profiles: {
            "kilocode:legacy": { provider: "kilocode", mode: "oauth" },
          },
        },
      },
      {
        profileId: "kilocode:default",
        provider: "kilocode",
        mode: "api_key",
      },
    );

    expect(next.auth?.order?.kilocode).toEqual(["kilocode:default", "kilocode:legacy"]);
  });

  it("keeps implicit round-robin when no mixed provider modes are present", () => {
    const next = applyAuthProfileConfig(
      {
        auth: {
          profiles: {
            "kilocode:legacy": { provider: "kilocode", mode: "api_key" },
          },
        },
      },
      {
        profileId: "kilocode:default",
        provider: "kilocode",
        mode: "api_key",
      },
    );

    expect(next.auth?.order).toBeUndefined();
  });
});

describe("applyMinimaxApiConfig", () => {
  it("adds minimax provider with correct settings", () => {
    const cfg = applyMinimaxApiConfig({});
    expect(cfg.models?.providers?.minimax).toMatchObject({
      baseUrl: "https://api.minimax.io/anthropic",
      api: "anthropic-messages",
      authHeader: true,
    });
  });

  it("writes the connection only: the catalogue is MiniMax's model source", () => {
    const cfg = applyMinimaxApiConfig({});
    expect(cfg.models?.providers?.minimax?.models).toEqual([]);
  });

  it("preserves existing model params and alias on the default row", () => {
    const defaultRef = realCatalogue.recommended("minimax").ref;
    const cfg = applyMinimaxApiConfig({
      agents: {
        defaults: {
          models: {
            [defaultRef]: {
              alias: "MiniMax",
              params: { custom: "value" },
            },
          },
        },
      },
    });
    expect(cfg.agents?.defaults?.models?.[defaultRef]).toMatchObject({
      alias: "MiniMax",
      params: { custom: "value" },
    });
  });

  it("merges existing minimax provider models and drops the retired inline key", () => {
    const cfg = applyMinimaxApiConfig(
      createLegacyProviderConfig({
        providerId: "minimax",
        api: "openai-completions",
      }),
    );
    expect(cfg.models?.providers?.minimax?.baseUrl).toBe("https://api.minimax.io/anthropic");
    expect(cfg.models?.providers?.minimax?.api).toBe("anthropic-messages");
    expect(cfg.models?.providers?.minimax?.authHeader).toBe(true);
    // An older entry's inline key is retired: the provider's key is its connection's.
    expect(cfg.models?.providers?.minimax).not.toHaveProperty("apiKey");
    expect(cfg.models?.providers?.minimax?.models.map((m) => m.id)).toEqual(["old-model"]);
  });

  it("preserves other providers when adding minimax", () => {
    const cfg = applyMinimaxApiConfig({
      models: {
        providers: {
          anthropic: {
            baseUrl: "https://api.anthropic.com",
            api: "anthropic-messages",
            models: [
              {
                id: "claude-opus-4-5",
                name: "Claude Opus 4.5",
                reasoning: false,
                input: ["text"],
                cost: { input: 15, output: 75, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 200000,
                maxTokens: 8192,
              },
            ],
          },
        },
      },
    });
    expect(cfg.models?.providers?.anthropic).toBeDefined();
    expect(cfg.models?.providers?.minimax).toBeDefined();
  });

  it("preserves existing models mode", () => {
    const cfg = applyMinimaxApiConfig({
      models: { mode: "replace", providers: {} },
    });
    expect(cfg.models?.mode).toBe("replace");
  });
});

describe("provider config helpers", () => {
  it("does not overwrite existing primary model", () => {
    const providerConfigAppliers = [applyMinimaxApiProviderConfig, applyZaiProviderConfig];
    for (const applyConfig of providerConfigAppliers) {
      const cfg = applyConfig({
        agents: { defaults: { model: { primary: "anthropic/claude-opus-4-5" } } },
      });
      expectPrimaryModelPreserved(cfg);
    }
  });
});

describe("applyZaiConfig", () => {
  it("adds the Z.AI connection, copies no catalogue row, and defaults to the recommended row", () => {
    const cfg = applyZaiConfig({});
    expect(cfg.models?.providers?.zai).toMatchObject({
      // Default: general (non-coding) endpoint. Coding Plan endpoint is detected during setup.
      baseUrl: ZAI_GLOBAL_BASE_URL,
      api: "openai-completions",
    });
    // The catalogue is Z.AI's model source: an inline copy of a row would win
    // resolution and freeze its price and window against every refresh.
    expect(cfg.models?.providers?.zai?.models).toEqual([]);
    const recommended = realCatalogue.recommended("zai");
    expect(resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model)).toBe(recommended.ref);
    expect(cfg.agents?.defaults?.models?.[recommended.ref]?.alias).toBe("GLM");
  });

  it("supports the CN coding endpoint for the model detection verified", () => {
    const rows = realCatalogue.all().filter((model) => model.provider === "zai");
    expect(rows.length).toBeGreaterThan(0);
    for (const modelId of rows.map((model) => model.id)) {
      const cfg = applyZaiConfig({}, { endpoint: "coding-cn", modelId });
      expect(cfg.models?.providers?.zai?.baseUrl).toBe(ZAI_CODING_CN_BASE_URL);
      expect(resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model)).toBe(`zai/${modelId}`);
    }
  });
});

describe("primary model defaults", () => {
  it("sets correct primary model", () => {
    const configCases = [
      {
        getConfig: () => applyMinimaxApiConfig({}),
        primaryModel: realCatalogue.recommended("minimax").ref,
      },
      {
        getConfig: () => applyZaiConfig({}, { modelId: realCatalogue.recommended("zai").id }),
        primaryModel: realCatalogue.recommended("zai").ref,
      },
      {
        getConfig: () => applySyntheticConfig({}),
        primaryModel: realCatalogue.recommended("synthetic").ref,
      },
    ] as const;
    for (const { getConfig, primaryModel } of configCases) {
      const cfg = getConfig();
      expect(resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model)).toBe(primaryModel);
    }
  });
});

describe("applyXaiConfig", () => {
  it("adds the xAI connection and makes the catalogue's recommended row the default", () => {
    const cfg = applyXaiConfig({});
    expect(cfg.models?.providers?.xai?.baseUrl).toBe("https://api.x.ai/v1");
    // No API is written: dispatch reads the catalogue's, the one owner of
    // xAI's default, so a later change of default needs no migration (#867).
    expect(cfg.models?.providers?.xai).not.toHaveProperty("api");
    expect(resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model)).toBe(realCatalogue.recommended("xai").ref);
  });

  it("keeps an API the connection already names", () => {
    const cfg = applyXaiConfig(applyXaiProviderConfig({}));
    expect(cfg.models?.providers?.xai?.api).toBe("openai-completions");
  });
});

describe("applyXaiProviderConfig", () => {
  it("keeps existing provider overrides, drops the retired inline key and copies no catalogue row into config", () => {
    const cfg = applyXaiProviderConfig(
      createLegacyProviderConfig({
        providerId: "xai",
        api: "anthropic-messages",
        modelId: "custom-model",
        modelName: "Custom",
      }),
    );

    expect(cfg.models?.providers?.xai?.baseUrl).toBe("https://api.x.ai/v1");
    expect(cfg.models?.providers?.xai?.api).toBe("openai-completions");
    expect(cfg.models?.providers?.xai).not.toHaveProperty("apiKey");
    // The catalogue is xAI's model source: an inline copy of a row would win
    // resolution and freeze its price and window against every refresh.
    expect(cfg.models?.providers?.xai?.models.map((m) => m.id)).toEqual(["custom-model"]);
  });
});

describe("applyMistralConfig", () => {
  it("adds the Mistral connection and makes the catalogue's recommended row the default", () => {
    const cfg = applyMistralConfig({});
    expect(cfg.models?.providers?.mistral).toMatchObject({
      baseUrl: "https://api.mistral.ai/v1",
      api: "openai-completions",
    });
    expect(resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model)).toBe(realCatalogue.recommended("mistral").ref);
  });
});

describe("applyMistralProviderConfig", () => {
  it("keeps existing provider overrides, drops the retired inline key and copies no catalogue row into config", () => {
    const cfg = applyMistralProviderConfig(
      createLegacyProviderConfig({
        providerId: "mistral",
        api: "anthropic-messages",
        modelId: "custom-model",
        modelName: "Custom",
      }),
    );

    expect(cfg.models?.providers?.mistral?.baseUrl).toBe("https://api.mistral.ai/v1");
    expect(cfg.models?.providers?.mistral?.api).toBe("openai-completions");
    expect(cfg.models?.providers?.mistral).not.toHaveProperty("apiKey");
    // The catalogue is Mistral's model source: an inline copy of a row would
    // win resolution and freeze its price and window against every refresh.
    expect(cfg.models?.providers?.mistral?.models.map((m) => m.id)).toEqual(["custom-model"]);
  });
});

describe("fallback preservation helpers", () => {
  it("preserves existing model fallbacks", () => {
    const fallbackCases = [applyMinimaxApiConfig, applyXaiConfig, applyMistralConfig] as const;
    for (const applyConfig of fallbackCases) {
      const cfg = applyConfig(createConfigWithFallbacks());
      expectFallbacksPreserved(cfg);
    }
  });
});

describe("provider alias defaults", () => {
  it("adds expected alias for provider defaults", () => {
    const aliasCases = [
      {
        applyConfig: () => applyMinimaxApiConfig({}),
        modelRef: realCatalogue.recommended("minimax").ref,
        alias: "Minimax",
      },
      {
        applyConfig: () => applyXaiProviderConfig({}),
        modelRef: realCatalogue.recommended("xai").ref,
        alias: "Grok",
      },
      {
        applyConfig: () => applyMistralProviderConfig({}),
        modelRef: realCatalogue.recommended("mistral").ref,
        alias: "Mistral",
      },
    ] as const;
    for (const testCase of aliasCases) {
      const cfg = testCase.applyConfig();
      expect(cfg.agents?.defaults?.models?.[testCase.modelRef]?.alias).toBe(testCase.alias);
    }
  });
});

describe("Kimi API and Kimi Code onboarding", () => {
  it("label their defaults apart, write the connection only, and default to each recommended row", () => {
    const cfg = applyKimiCodeConfig(applyMoonshotConfig({}));
    const moonshot = realCatalogue.recommended("moonshot").ref;
    const kimiCode = realCatalogue.recommended("kimi").ref;
    expect(cfg.agents?.defaults?.models?.[moonshot]?.alias).toBe("Kimi");
    expect(cfg.agents?.defaults?.models?.[kimiCode]?.alias).toBe("Kimi Code");
    expect(cfg.models?.providers?.moonshot?.models).toEqual([]);
    expect(cfg.models?.providers?.kimi?.models).toEqual([]);
    expect(resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model)).toBe(kimiCode);
  });
});

describe("allowlist provider helpers", () => {
  it("adds allowlist entry and preserves alias", () => {
    const providerCases = [
      {
        applyConfig: applyOpencodeZenProviderConfig,
        modelRef: realCatalogue.recommended("opencode").ref,
        alias: "My Opus",
      },
      {
        applyConfig: applyOpencodeGoProviderConfig,
        modelRef: realCatalogue.recommended("opencode-go").ref,
        alias: "Kimi",
      },
      {
        applyConfig: applyOpenrouterProviderConfig,
        modelRef: realCatalogue.recommended("openrouter").ref,
        alias: "Router",
      },
    ] as const;
    for (const { applyConfig, modelRef, alias } of providerCases) {
      const withDefault = applyConfig({});
      expectAllowlistContains(withDefault, modelRef);

      const withAlias = applyConfig({
        agents: {
          defaults: {
            models: {
              [modelRef]: { alias },
            },
          },
        },
      });
      expectAliasPreserved(withAlias, modelRef, alias);
    }
  });
});

describe("applyLitellmProviderConfig", () => {
  it("preserves existing baseUrl and models, carries no key, and seeds no default model", () => {
    const cfg = applyLitellmProviderConfig(
      createLegacyProviderConfig({
        providerId: "litellm",
        api: "anthropic-messages",
        modelId: "custom-model",
        modelName: "Custom",
        baseUrl: "https://litellm.example/v1",
      }),
    );

    expect(cfg.models?.providers?.litellm?.baseUrl).toBe("https://litellm.example/v1");
    expect(cfg.models?.providers?.litellm?.api).toBe("openai-completions");
    expect(cfg.models?.providers?.litellm).not.toHaveProperty("apiKey");
    expect(cfg.models?.providers?.litellm?.models.map((m) => m.id)).toEqual(["custom-model"]);
    expect(cfg.agents?.defaults?.model).toBeUndefined();
  });
});

describe("default-model config helpers", () => {
  it("sets primary model and preserves existing model fallbacks", () => {
    const configCases = [
      {
        applyConfig: applyOpencodeZenConfig,
        primaryModel: realCatalogue.recommended("opencode").ref,
      },
      {
        applyConfig: applyOpencodeGoConfig,
        primaryModel: realCatalogue.recommended("opencode-go").ref,
      },
      {
        applyConfig: applyOpenrouterConfig,
        primaryModel: realCatalogue.recommended("openrouter").ref,
      },
    ] as const;
    for (const { applyConfig, primaryModel } of configCases) {
      const cfg = applyConfig({});
      expect(resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model)).toBe(primaryModel);

      const cfgWithFallbacks = applyConfig(createConfigWithFallbacks());
      expectFallbacksPreserved(cfgWithFallbacks);
    }
  });
});
