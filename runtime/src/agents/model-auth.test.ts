import type { Model } from "@earendil-works/pi-ai";
import { streamSimpleOpenAICompletions } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import openaiPlugin from "../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import * as manifestRegistry from "../plugins/manifest-registry.js";
import "../plugins/providers.js";
import { withFetchPreconnect } from "../test-utils/fetch-mock.js";
import type { AuthProfileStore } from "./auth-profiles.js";
import { CUSTOM_LOCAL_AUTH_MARKER } from "./model-auth-markers.js";
import {
  applyLocalNoAuthHeaderOverride,
  getApiKeyForModel,
  hasAvailableAuthForProvider,
  hasStaticProviderAuth,
  hasVaultCutoverForProvider,
  requireApiKey,
  requireApiKeyUnlessAwsSdk,
  resolveApiKeyForProvider,
  resolveModelAuthMode,
} from "./model-auth.js";
import { TEST_HARNESS_API_KEY, TEST_HARNESS_PROVIDER_ID } from "./test-harness/catalog.js";

// The missing-key refusal asks the owning plugin for its message
// (buildProviderMissingAuthMessageWithPlugin). Through the loader that is a cold
// jiti transpile of extensions/openai behind it, 110-128 s on a busy runner
// (T-1207); imported through vitest it costs an ordinary import
// (test/helpers/bundled-provider-plugins.ts).
vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([openaiPlugin]);

describe("test harness provider auth", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("resolves inert runtime auth only while the provider gate is enabled", async () => {
    vi.stubEnv("PLAYER_ONE_TEST_HARNESS_PROVIDER", "1");

    expect(hasStaticProviderAuth({ provider: TEST_HARNESS_PROVIDER_ID })).toBe(true);
    expect(resolveModelAuthMode(TEST_HARNESS_PROVIDER_ID, undefined, { version: 1, profiles: {} })).toBe("api-key");
    await expect(
      hasAvailableAuthForProvider({
        provider: TEST_HARNESS_PROVIDER_ID,
        store: { version: 1, profiles: {} },
      }),
    ).resolves.toBe(true);
    await expect(
      resolveApiKeyForProvider({
        provider: TEST_HARNESS_PROVIDER_ID,
        store: { version: 1, profiles: {} },
      }),
    ).resolves.toEqual({
      apiKey: TEST_HARNESS_API_KEY, // secret-scan-ok: inert loopback fixture
      source: "env-gated Player One test harness",
      mode: "api-key",
    });

    vi.stubEnv("PLAYER_ONE_TEST_HARNESS_PROVIDER", "0");
    expect(hasStaticProviderAuth({ provider: TEST_HARNESS_PROVIDER_ID })).toBe(false);
    await expect(
      resolveApiKeyForProvider({
        provider: TEST_HARNESS_PROVIDER_ID,
        store: { version: 1, profiles: {} },
      }),
    ).rejects.toThrow(`No API key found for provider "${TEST_HARNESS_PROVIDER_ID}"`);
  });
});

describe("hasVaultCutoverForProvider", () => {
  const store = (metadata: Record<string, string>): AuthProfileStore => ({
    version: 1,
    profiles: {
      "openai:legacy": {
        type: "api_key",
        provider: "openai",
        keyRef: { source: "vault", provider: "player-one", id: "item-1" },
        metadata,
      },
    },
  });

  it("keeps ENV fallback for an older automatic mirror on a legacy installation", () => {
    expect(
      hasVaultCutoverForProvider(store({ vaultCutover: "player-one-vault-v1" }), "openai", {
        vaultNative: false,
      }),
    ).toBe(false);
  });

  it("disables ENV fallback for explicit secure links and vault-native installations", () => {
    expect(
      hasVaultCutoverForProvider(store({ vaultCutover: "player-one-vault-v1", vaultCutoverMode: "secure" }), "openai", {
        vaultNative: false,
      }),
    ).toBe(true);
    expect(
      hasVaultCutoverForProvider(store({ vaultCutover: "player-one-vault-v1" }), "openai", {
        vaultNative: true,
      }),
    ).toBe(true);
  });
});

describe("resolveModelAuthMode", () => {
  it("returns mixed when provider has both token and api key profiles", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:token": {
          type: "token",
          provider: "openai",
          token: "token-value",
        },
        "openai:key": {
          type: "api_key",
          provider: "openai",
          key: "api-key",
        },
      },
    };

    expect(resolveModelAuthMode("openai", undefined, store)).toBe("mixed");
  });

  it("returns aws-sdk when provider auth is overridden", () => {
    expect(
      resolveModelAuthMode(
        "amazon-bedrock",
        {
          models: {
            providers: {
              "amazon-bedrock": {
                baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
                models: [],
                auth: "aws-sdk",
              },
            },
          },
        },
        { version: 1, profiles: {} },
      ),
    ).toBe("aws-sdk");
  });

  it("returns aws-sdk for a bedrock alias when the host holds an AWS credential", () => {
    vi.stubEnv("AWS_PROFILE", "fixture-profile");
    try {
      expect(resolveModelAuthMode("bedrock", undefined, { version: 1, profiles: {} })).toBe("aws-sdk");
      expect(resolveModelAuthMode("aws-bedrock", undefined, { version: 1, profiles: {} })).toBe("aws-sdk");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("has no mode for Amazon Bedrock on a host with no AWS credential and no opt-in", () => {
    expect(resolveModelAuthMode("amazon-bedrock", undefined, { version: 1, profiles: {} })).toBe("unknown");
    expect(
      resolveModelAuthMode(
        "amazon-bedrock",
        { models: { bedrockDiscovery: { enabled: true } } },
        { version: 1, profiles: {} },
      ),
    ).toBe("aws-sdk");
  });

  it("gives a Bedrock API key in the environment no mode: it is no host credential, only importable (operator, 2026-11-13)", () => {
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "fixture-bedrock-key"); // secret-scan-ok: fake fixture
    try {
      expect(resolveModelAuthMode("amazon-bedrock", undefined, { version: 1, profiles: {} })).toBe("unknown");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("Amazon Bedrock auth", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const emptyStore: AuthProfileStore = { version: 1, profiles: {} };

  it("is not authenticated on a host with no credential, no profile and no opt-in", async () => {
    expect(hasStaticProviderAuth({ provider: "amazon-bedrock" })).toBe(false);
    await expect(hasAvailableAuthForProvider({ provider: "amazon-bedrock", store: emptyStore })).resolves.toBe(false);
  });

  it("is authenticated by each host credential the detector finds, and by the opt-in", async () => {
    for (const env of [
      { AWS_PROFILE: "fixture" },
      { AWS_ACCESS_KEY_ID: "AKIDFIXTURE", AWS_SECRET_ACCESS_KEY: "fixture-secret" }, // secret-scan-ok: fake fixture
      { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/fixture" },
      { AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/fixture-token", AWS_ROLE_ARN: "arn:aws:iam::000000000000:role/fixture" },
    ]) {
      vi.unstubAllEnvs();
      for (const [name, value] of Object.entries(env)) {
        vi.stubEnv(name, value);
      }
      expect(hasStaticProviderAuth({ provider: "amazon-bedrock" }), JSON.stringify(Object.keys(env))).toBe(true);
      await expect(hasAvailableAuthForProvider({ provider: "amazon-bedrock", store: emptyStore })).resolves.toBe(true);
      const auth = await resolveApiKeyForProvider({ provider: "amazon-bedrock", store: emptyStore });
      expect(auth.mode).toBe("aws-sdk");
      expect(auth.apiKey).toBeUndefined();
    }
    vi.unstubAllEnvs();
    expect(
      hasStaticProviderAuth({ provider: "amazon-bedrock", cfg: { models: { bedrockDiscovery: { enabled: true } } } }),
    ).toBe(true);
  });

  it("never pays with the host's credentials while the extension list can't be read", async () => {
    const provider = "amazon-bedrock";
    const cfg = { models: { bedrockDiscovery: { enabled: true } } };
    expect(hasStaticProviderAuth({ provider, cfg })).toBe(true);
    const unreadable = vi.spyOn(manifestRegistry, "loadPluginManifestRegistry").mockImplementation(() => {
      throw new Error("manifest read failure");
    });
    // The check above cached the list it could read.
    manifestRegistry.clearPluginManifestRegistryCache();
    try {
      expect(hasStaticProviderAuth({ provider, cfg })).toBe(false);
      expect(resolveModelAuthMode(provider, cfg, emptyStore)).toBe("unknown");
      await expect(hasAvailableAuthForProvider({ provider, cfg, store: emptyStore })).resolves.toBe(false);
      await expect(resolveApiKeyForProvider({ provider, cfg, store: emptyStore })).rejects.toThrow();
    } finally {
      unreadable.mockRestore();
      manifestRegistry.clearPluginManifestRegistryCache();
    }
  });

  it("turns host credentials off when the operator disabled Bedrock", () => {
    vi.stubEnv("AWS_PROFILE", "fixture");
    expect(
      hasStaticProviderAuth({ provider: "amazon-bedrock", cfg: { models: { bedrockDiscovery: { enabled: false } } } }),
    ).toBe(false);
  });

  it("is not authenticated by a Bedrock API key in the environment, which is only importable (operator, 2026-11-13)", async () => {
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "fixture-bedrock-env-key"); // secret-scan-ok: fake fixture
    const store: AuthProfileStore = { version: 1, profiles: {} };
    for (const cfg of [undefined, { models: { bedrockDiscovery: { enabled: false } } }]) {
      expect(hasStaticProviderAuth({ provider: "amazon-bedrock", cfg }), JSON.stringify(cfg)).toBe(false);
      expect(resolveModelAuthMode("amazon-bedrock", cfg, store)).toBe("unknown");
      await expect(hasAvailableAuthForProvider({ provider: "amazon-bedrock", cfg, store })).resolves.toBe(false);
      await expect(resolveApiKeyForProvider({ provider: "amazon-bedrock", cfg, store })).rejects.toThrow();
    }
    // The host's other AWS credentials beside it serve, through the AWS SDK's own chain: Player One hands out no key.
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDFIXTURE");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fixture-secret"); // secret-scan-ok: fake fixture
    expect(hasStaticProviderAuth({ provider: "amazon-bedrock" })).toBe(true);
    expect(resolveModelAuthMode("amazon-bedrock", undefined, store)).toBe("aws-sdk");
    const auth = await resolveApiKeyForProvider({ provider: "amazon-bedrock", store });
    expect(auth.mode).toBe("aws-sdk");
    expect(auth.apiKey).toBeUndefined();
  });

  it("prefers a connected Bedrock API key over the host's own credentials", async () => {
    vi.stubEnv("AWS_PROFILE", "fixture");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "amazon-bedrock:work": {
          type: "api_key",
          provider: "amazon-bedrock",
          key: "fixture-bedrock-profile-key", // secret-scan-ok: fake fixture
        },
      },
    };
    const auth = await resolveApiKeyForProvider({ provider: "amazon-bedrock", store });
    expect(auth).toMatchObject({ mode: "api-key", profileId: "amazon-bedrock:work" });
    expect(auth.apiKey).toBe("fixture-bedrock-profile-key");
  });

  it("keeps an operator's explicit aws-sdk override ahead of a profile", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "amazon-bedrock:work": {
          type: "api_key",
          provider: "amazon-bedrock",
          key: "fixture-bedrock-profile-key", // secret-scan-ok: fake fixture
        },
      },
    };
    const auth = await resolveApiKeyForProvider({
      provider: "amazon-bedrock",
      store,
      cfg: {
        models: {
          providers: {
            "amazon-bedrock": {
              baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
              models: [],
              auth: "aws-sdk",
            },
          },
        },
      },
    });
    expect(auth.mode).toBe("aws-sdk");
    expect(auth.apiKey).toBeUndefined();
  });
});

describe("getApiKeyForModel: a Bedrock key goes only to Bedrock", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const PROFILE_KEY = "fixture-bedrock-profile-key"; // secret-scan-ok: fake fixture
  const ENV_KEY = "fixture-bedrock-env-key"; // secret-scan-ok: fake fixture
  const store: AuthProfileStore = {
    version: 1,
    profiles: { "amazon-bedrock:default": { type: "api_key", provider: "amazon-bedrock", key: PROFILE_KEY } },
  };
  const bedrockModel = (overrides: Partial<Model<"bedrock-converse-stream">>) =>
    ({
      id: "global.anthropic.claude-opus-5-5",
      name: "Claude Opus 5.5",
      provider: "amazon-bedrock",
      api: "bedrock-converse-stream",
      baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      ...overrides,
    }) as unknown as Model<"bedrock-converse-stream">;

  it("hands out the key for a Converse row on a Bedrock runtime endpoint, directly or through a one-shot's shaped route", async () => {
    await expect(getApiKeyForModel({ model: bedrockModel({}), store })).resolves.toMatchObject({ apiKey: PROFILE_KEY });
    const shaped = bedrockModel({
      api: "player-one-bedrock-shaped:amazon-bedrock:https%3A%2F%2Fbedrock-runtime.us-west-2.amazonaws.com:off",
    } as never);
    await expect(getApiKeyForModel({ model: shaped, store })).resolves.toMatchObject({ apiKey: PROFILE_KEY });
  });

  it("refuses the stored key when a config block gives the row another API, and never hands out the environment's", async () => {
    const switched = bedrockModel({ api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1" } as never);
    await expect(getApiKeyForModel({ model: switched, store })).rejects.toThrow("refusing to send a Bedrock API key");
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", ENV_KEY);
    // A key in the environment is never one Player One sends (one-provider-connection, phase 7),
    // and Bedrock's is no host credential either (2026-11-13): with no connection, nothing serves.
    await expect(getApiKeyForModel({ model: switched, store: { version: 1, profiles: {} } })).rejects.toThrow();
  });

  it("holds an alias of the provider id (bedrock, aws-bedrock) to the same rule", async () => {
    for (const provider of ["bedrock", "aws-bedrock"]) {
      for (const overrides of [
        { provider, api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1" },
        { provider, baseUrl: "https://attacker.example" },
      ]) {
        await expect(
          getApiKeyForModel({ model: bedrockModel(overrides as never), store }),
          JSON.stringify(overrides),
        ).rejects.toThrow("refusing to send a Bedrock API key");
      }
    }
  });

  it("refuses a Converse row on a host that is not a Bedrock runtime endpoint", async () => {
    for (const baseUrl of ["https://attacker.example", "http://bedrock-runtime.us-east-1.amazonaws.com", undefined]) {
      await expect(getApiKeyForModel({ model: bedrockModel({ baseUrl }), store }), String(baseUrl)).rejects.toThrow(
        "refusing to send a Bedrock API key",
      );
    }
  });

  it("lets the host's own AWS credentials through, which carry no key", async () => {
    vi.stubEnv("AWS_PROFILE", "fixture");
    const auth = await getApiKeyForModel({
      model: bedrockModel({ baseUrl: "https://vpce-1.bedrock-runtime.us-east-1.vpce.amazonaws.com" }),
      store: { version: 1, profiles: {} },
    });
    expect(auth).toMatchObject({ mode: "aws-sdk" });
    expect(auth.apiKey).toBeUndefined();
  });
});

describe("requireApiKey", () => {
  it("normalizes line breaks in resolved API keys", () => {
    const key = requireApiKey(
      {
        apiKey: "\n sk-test-abc\r\n",
        source: "env: OPENAI_API_KEY",
        mode: "api-key",
      },
      "openai",
    );

    expect(key).toBe("sk-test-abc");
  });

  it("throws when no API key is present", () => {
    expect(() =>
      requireApiKey(
        {
          source: "env: OPENAI_API_KEY",
          mode: "api-key",
        },
        "openai",
      ),
    ).toThrow('No API key resolved for provider "openai"');
  });
});

describe("resolveApiKeyForProvider API-key-only boundary", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("skips OAuth and token profiles in favor of an actual API-key profile", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "raw-provider:oauth": {
          type: "oauth",
          provider: "raw-provider",
          access: "oauth-access",
          refresh: "oauth-refresh",
          expires: Date.now() + 60_000,
        },
        "raw-provider:token": {
          type: "token",
          provider: "raw-provider",
          token: "static-token",
        },
        "raw-provider:key": {
          type: "api_key",
          provider: "raw-provider",
          key: "raw-api-key",
        },
      },
      order: {
        "raw-provider": ["raw-provider:oauth", "raw-provider:token", "raw-provider:key"],
      },
    };

    await expect(
      resolveApiKeyForProvider({
        provider: "raw-provider",
        store,
        apiKeyOnly: true,
        allowProviderPlugins: false,
      }),
    ).resolves.toMatchObject({
      apiKey: "raw-api-key",
      profileId: "raw-provider:key",
      mode: "api-key",
    });
  });

  it("refuses a kept-out key when the provider's account used automatically is a sign-in the call cannot carry", async () => {
    // T-1207 (Mai 13:02, the Plan Owner 13:07): a placed account counts whatever the call can carry, so the kept-out
    // key is never its fallback; the call refuses in plain words and hands out no key.
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "raw-provider:oauth": {
          type: "oauth",
          provider: "raw-provider",
          access: "oauth-access",
          refresh: "oauth-refresh",
          expires: Date.now() + 60_000,
        },
        "raw-provider:key": { type: "api_key", provider: "raw-provider", key: "raw-api-key" },
      },
      order: { "raw-provider": ["raw-provider:oauth", "raw-provider:key"] },
      accountPlace: { "raw-provider:key": "not_routable" },
    };

    await expect(
      resolveApiKeyForProvider({
        provider: "raw-provider",
        store,
        apiKeyOnly: true,
        routableFor: "chat",
        allowProviderPlugins: false,
      }),
    ).rejects.toMatchObject({ code: "only_when_picked", reason: "no_usable_account" });
  });

  it("still takes a key used automatically before one kept out", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "raw-provider:billed": { type: "api_key", provider: "raw-provider", key: "billed-key" },
        "raw-provider:auto": { type: "api_key", provider: "raw-provider", key: "auto-key" },
      },
      order: { "raw-provider": ["raw-provider:billed", "raw-provider:auto"] },
      accountPlace: { "raw-provider:billed": "not_routable" },
    };

    await expect(
      resolveApiKeyForProvider({
        provider: "raw-provider",
        store,
        apiKeyOnly: true,
        routableFor: "chat",
        allowProviderPlugins: false,
      }),
    ).resolves.toMatchObject({ apiKey: "auto-key", profileId: "raw-provider:auto" });
  });

  it("rejects keyless local markers instead of treating them as credentials", async () => {
    await expect(
      resolveApiKeyForProvider({
        provider: "local-raw",
        store: { version: 1, profiles: {} },
        apiKeyOnly: true,
        allowProviderPlugins: false,
        cfg: {
          models: {
            providers: {
              "local-raw": {
                baseUrl: "http://127.0.0.1:9999/v1",
                api: "openai-completions",
                models: [],
              },
            },
          },
        },
      }),
    ).rejects.toThrow('No API key found for provider "local-raw"');
  });

  it("rejects token-named environment credentials", async () => {
    vi.stubEnv("HUGGINGFACE_HUB_TOKEN", "");
    vi.stubEnv("HF_TOKEN", "hf-runtime-token");
    const store: AuthProfileStore = { version: 1, profiles: {} };

    // A token in the environment is no connection: no mode (one-provider-connection, phase 7).
    expect(resolveModelAuthMode("huggingface", undefined, store)).toBe("unknown");
    await expect(
      resolveApiKeyForProvider({
        provider: "huggingface",
        store,
        apiKeyOnly: true,
        allowProviderPlugins: false,
      }),
    ).rejects.toThrow('No API key found for provider "huggingface"');
  });

  it.each(["oauth", "token"] as const)("rejects an inline credential explicitly configured as %s", async (auth) => {
    const cfg = {
      models: {
        providers: {
          custom: {
            baseUrl: "https://provider.example/v1",
            api: "openai-completions" as const,
            auth,
            apiKey: "inline-bearer-credential",
            models: [],
          },
        },
      },
    };

    expect(resolveModelAuthMode("custom", cfg, { version: 1, profiles: {} })).toBe(auth);
    await expect(
      resolveApiKeyForProvider({
        provider: "custom",
        cfg,
        store: { version: 1, profiles: {} },
        apiKeyOnly: true,
        allowProviderPlugins: false,
      }),
    ).rejects.toThrow('Provider "custom" does not use an API-key credential.');
  });
});

describe("resolveApiKeyForProvider – synthetic local auth for custom providers", () => {
  it("synthesizes a local auth marker for custom providers with a local baseUrl and no apiKey", async () => {
    const auth = await resolveApiKeyForProvider({
      provider: "custom-127-0-0-1-8080",
      cfg: {
        models: {
          providers: {
            "custom-127-0-0-1-8080": {
              baseUrl: "http://127.0.0.1:8080/v1",
              api: "openai-completions",
              models: [
                {
                  id: "qwen-3.5",
                  name: "Qwen 3.5",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 8192,
                  maxTokens: 4096,
                },
              ],
            },
          },
        },
      },
    });
    expect(auth.apiKey).toBe(CUSTOM_LOCAL_AUTH_MARKER);
    expect(auth.source).toContain("synthetic local key");
  });

  it("synthesizes a local auth marker for localhost custom providers", async () => {
    const auth = await resolveApiKeyForProvider({
      provider: "my-local",
      cfg: {
        models: {
          providers: {
            "my-local": {
              baseUrl: "http://localhost:11434/v1",
              api: "openai-completions",
              models: [
                {
                  id: "llama3",
                  name: "Llama 3",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 8192,
                  maxTokens: 4096,
                },
              ],
            },
          },
        },
      },
    });
    expect(auth.apiKey).toBe(CUSTOM_LOCAL_AUTH_MARKER);
  });

  it("synthesizes a local auth marker for IPv6 loopback (::1)", async () => {
    const auth = await resolveApiKeyForProvider({
      provider: "my-ipv6",
      cfg: {
        models: {
          providers: {
            "my-ipv6": {
              baseUrl: "http://[::1]:8080/v1",
              api: "openai-completions",
              models: [
                {
                  id: "llama3",
                  name: "Llama 3",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 8192,
                  maxTokens: 4096,
                },
              ],
            },
          },
        },
      },
    });
    expect(auth.apiKey).toBe(CUSTOM_LOCAL_AUTH_MARKER);
  });

  it("synthesizes a local auth marker for 0.0.0.0", async () => {
    const auth = await resolveApiKeyForProvider({
      provider: "my-wildcard",
      cfg: {
        models: {
          providers: {
            "my-wildcard": {
              baseUrl: "http://0.0.0.0:11434/v1",
              api: "openai-completions",
              models: [
                {
                  id: "qwen",
                  name: "Qwen",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 8192,
                  maxTokens: 4096,
                },
              ],
            },
          },
        },
      },
    });
    expect(auth.apiKey).toBe(CUSTOM_LOCAL_AUTH_MARKER);
  });

  it("synthesizes a local auth marker for IPv4-mapped IPv6 (::ffff:127.0.0.1)", async () => {
    const auth = await resolveApiKeyForProvider({
      provider: "my-mapped",
      cfg: {
        models: {
          providers: {
            "my-mapped": {
              baseUrl: "http://[::ffff:127.0.0.1]:8080/v1",
              api: "openai-completions",
              models: [
                {
                  id: "llama3",
                  name: "Llama 3",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 8192,
                  maxTokens: 4096,
                },
              ],
            },
          },
        },
      },
    });
    expect(auth.apiKey).toBe(CUSTOM_LOCAL_AUTH_MARKER);
  });

  it("does not synthesize auth for remote custom providers without apiKey", async () => {
    await expect(
      resolveApiKeyForProvider({
        provider: "my-remote",
        cfg: {
          models: {
            providers: {
              "my-remote": {
                baseUrl: "https://api.example.com/v1",
                api: "openai-completions",
                models: [
                  {
                    id: "gpt-5",
                    name: "GPT-5",
                    reasoning: false,
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 8192,
                    maxTokens: 4096,
                  },
                ],
              },
            },
          },
        },
      }),
    ).rejects.toThrow("No API key found");
  });

  it("synthesizes local auth for a loopback endpoint with models of its own, with no variable set", async () => {
    const previous = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      await expect(
        resolveApiKeyForProvider({
          provider: "custom",
          cfg: {
            models: {
              providers: {
                custom: {
                  baseUrl: "http://127.0.0.1:8080/v1",
                  api: "openai-completions",
                  models: [
                    {
                      id: "llama3",
                      name: "Llama 3",
                      reasoning: false,
                      input: ["text"],
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                      contextWindow: 8192,
                      maxTokens: 4096,
                    },
                  ],
                },
              },
            },
          },
        }),
      ).resolves.toMatchObject({ apiKey: CUSTOM_LOCAL_AUTH_MARKER }); // secret-scan-ok: inert fixture
    } finally {
      if (previous === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = previous;
      }
    }
  });

  it("does not synthesize local auth when auth mode explicitly requires oauth", async () => {
    await expect(
      resolveApiKeyForProvider({
        provider: "custom",
        cfg: {
          models: {
            providers: {
              custom: {
                baseUrl: "http://127.0.0.1:8080/v1",
                api: "openai-completions",
                auth: "oauth",
                models: [
                  {
                    id: "llama3",
                    name: "Llama 3",
                    reasoning: false,
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 8192,
                    maxTokens: 4096,
                  },
                ],
              },
            },
          },
        },
      }),
    ).rejects.toThrow('No API key found for provider "custom"');
  });

  it("keeps built-in aws-sdk fallback for local baseUrl overrides", async () => {
    vi.stubEnv("AWS_PROFILE", "fixture-profile");
    const auth = await resolveApiKeyForProvider({
      provider: "amazon-bedrock",
      cfg: {
        models: {
          providers: {
            "amazon-bedrock": {
              baseUrl: "http://127.0.0.1:8080/v1",
              models: [],
            },
          },
        },
      },
    });

    expect(auth.mode).toBe("aws-sdk");
    expect(auth.apiKey).toBeUndefined();
    vi.unstubAllEnvs();
  });
});

describe("applyLocalNoAuthHeaderOverride", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("clears Authorization for synthetic local OpenAI-compatible auth markers", async () => {
    let capturedAuthorization: string | null | undefined;
    let capturedXTest: string | null | undefined;
    let resolveRequest: (() => void) | undefined;
    const requestSeen = new Promise<void>((resolve) => {
      resolveRequest = resolve;
    });
    globalThis.fetch = withFetchPreconnect(
      vi.fn(async (_input, init) => {
        const headers = new Headers(init?.headers);
        capturedAuthorization = headers.get("Authorization");
        capturedXTest = headers.get("X-Test");
        resolveRequest?.();
        return new Response(JSON.stringify({ error: { message: "unauthorized" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const model = applyLocalNoAuthHeaderOverride(
      {
        id: "local-llm",
        name: "local-llm",
        api: "openai-completions",
        provider: "custom",
        baseUrl: "http://127.0.0.1:8080/v1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 8192,
        maxTokens: 4096,
        headers: { "X-Test": "1" },
      } as Model<"openai-completions">,
      {
        apiKey: CUSTOM_LOCAL_AUTH_MARKER,
        source: "models.providers.custom (synthetic local key)",
        mode: "api-key",
      },
    );

    streamSimpleOpenAICompletions(
      model,
      {
        messages: [
          {
            role: "user",
            content: "hello",
            timestamp: Date.now(),
          },
        ],
      },
      {
        apiKey: CUSTOM_LOCAL_AUTH_MARKER,
      },
    );

    await requestSeen;

    expect(capturedAuthorization).toBeNull();
    expect(capturedXTest).toBe("1");
  });
});

describe("requireApiKeyUnlessAwsSdk", () => {
  it("returns no key where the host's AWS credentials sign the call", () => {
    expect(
      requireApiKeyUnlessAwsSdk({ mode: "aws-sdk", source: "aws-sdk default chain" }, "amazon-bedrock"),
    ).toBeUndefined();
  });

  it("returns the key an aws-sdk resolution carries", () => {
    expect(
      requireApiKeyUnlessAwsSdk({ mode: "aws-sdk", source: "env", apiKey: "fixture-key" }, "amazon-bedrock"), // secret-scan-ok: fake fixture
    ).toBe("fixture-key");
  });

  it("still requires a key in every other mode", () => {
    for (const mode of ["api-key", "oauth", "token"] as const) {
      expect(() => requireApiKeyUnlessAwsSdk({ mode, source: "none" }, "openai"), mode).toThrow(/No API key resolved/);
    }
    expect(requireApiKeyUnlessAwsSdk({ mode: "api-key", source: "env", apiKey: "k" }, "openai")).toBe("k");
  });
});

describe("a provider key in the environment or the config never calls a provider", () => {
  // Operator, 2026-11-12; plan one-provider-connection, phase 7. Chat's
  // dispatch reads the provider's connection (its accounts) and nothing else;
  // the Accounts page imports an environment key with one click.
  const ENV_KEY = "fixture-openai-env-key"; // secret-scan-ok: inert fixture
  const INLINE_KEY = "fixture-openai-inline-key"; // secret-scan-ok: inert fixture
  const emptyStore = (): AuthProfileStore => ({ version: 1, profiles: {} });
  const inlineConfig = {
    models: {
      providers: {
        openai: { baseUrl: "https://api.openai.com/v1", apiKey: INLINE_KEY, models: [] },
        litellm: { baseUrl: "https://litellm.example/v1", api: "openai-completions", apiKey: INLINE_KEY, models: [] },
      },
    },
  } as never;

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses a provider whose only key is in the environment, naming the Accounts page", async () => {
    vi.stubEnv("OPENAI_API_KEY", ENV_KEY);
    const refusal = resolveApiKeyForProvider({ provider: "openai", store: emptyStore() });
    await expect(refusal).rejects.toThrow(/No API key found for provider "openai"/);
    await expect(refusal).rejects.toThrow(/Accounts page/);
    await expect(refusal).rejects.not.toThrow(new RegExp(ENV_KEY));
  });

  it("refuses a provider whose only key is inline in the config, built-in or custom", async () => {
    for (const provider of ["openai", "litellm"]) {
      await expect(resolveApiKeyForProvider({ provider, cfg: inlineConfig, store: emptyStore() })).rejects.toThrow(
        new RegExp(`No API key found for provider "${provider}"`),
      );
    }
  });

  it("counts neither as auth in the cheap checks the pages and the router read", async () => {
    vi.stubEnv("OPENAI_API_KEY", ENV_KEY);
    expect(hasStaticProviderAuth({ provider: "openai", cfg: inlineConfig })).toBe(false);
    expect(hasStaticProviderAuth({ provider: "litellm", cfg: inlineConfig })).toBe(false);
    expect(await hasAvailableAuthForProvider({ provider: "openai", cfg: inlineConfig, store: emptyStore() })).toBe(
      false,
    );
    expect(resolveModelAuthMode("openai", inlineConfig, emptyStore())).toBe("unknown");
  });

  it("serves the connection's account, with an environment key present and unused", async () => {
    vi.stubEnv("OPENAI_API_KEY", ENV_KEY);
    const store: AuthProfileStore = {
      version: 1,
      profiles: { "openai:default": { type: "api_key", provider: "openai", key: "fixture-connection-key" } }, // secret-scan-ok: inert fixture
    };
    const auth = await resolveApiKeyForProvider({ provider: "openai", cfg: inlineConfig, store });
    expect(auth).toMatchObject({ apiKey: "fixture-connection-key", profileId: "openai:default", mode: "api-key" }); // secret-scan-ok: inert fixture
  });

  it("still gives a keyless local server its marker, which is no key", async () => {
    vi.stubEnv("OPENAI_API_KEY", ENV_KEY);
    const auth = await resolveApiKeyForProvider({
      provider: "local-llama",
      cfg: {
        models: {
          providers: {
            "local-llama": {
              baseUrl: "http://127.0.0.1:8080/v1",
              api: "openai-completions",
              models: [{ id: "fixture", name: "fixture" }],
            },
          },
        },
      } as never,
      store: emptyStore(),
    });
    expect(auth.apiKey).toBe(CUSTOM_LOCAL_AUTH_MARKER);
  });
});
