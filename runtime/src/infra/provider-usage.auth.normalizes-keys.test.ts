import nodeFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles.js";
import { NON_ENV_SECRETREF_MARKER } from "../agents/model-auth-markers.js";
import { clearConfigCache, type PlayerOneConfig } from "../config/config.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "../config/types.models.js";
import { listUsageProviders } from "./provider-usage.shared.js";

// Disable the HOME-canonical single-store collapse so resolveAuthStorePath honours
// the per-test temp agentDir (otherwise, on a machine where the real
// ~/.1p/agents/default/agent/auth-profiles.json exists, single-store
// auto-detects ON and every file-based read hits the real store instead of the
// test's temp dir — the profiles never resolve and every case returns []).
// Set before the first path resolution; the decision is cached per-process.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const MOCKED_API_KEY_USAGE_PLUGINS = new Set(["zai", "minimax", "xiaomi"]);

const resolveProviderUsageAuthWithPluginMock = vi.fn(async (raw: unknown): Promise<unknown> => {
  const params = raw as {
    provider: string;
    context: {
      resolveApiKeyFromConfigAndStore: (options?: { providerIds?: string[] }) => string | undefined;
    };
  };
  if (!MOCKED_API_KEY_USAGE_PLUGINS.has(params.provider)) {
    return null;
  }
  const providerIds = params.provider === "zai" ? ["zai", "z-ai"] : [params.provider];
  const token = params.context.resolveApiKeyFromConfigAndStore({ providerIds }); // secret-scan-ok: resolver call, no literal
  return token ? { token } : null;
});

vi.mock("../plugins/provider-runtime.js", () => ({
  resolveProviderUsageAuthWithPlugin: resolveProviderUsageAuthWithPluginMock,
}));

vi.mock("../agents/cli-credentials.js", () => ({
  readCodexCliCredentialsCached: () => null,
  readMiniMaxCliCredentialsCached: () => null,
}));

let resolveProviderAuths: typeof import("./provider-usage.auth.js").resolveProviderAuths;

describe("resolveProviderAuths key normalization", () => {
  let suiteRoot = "";
  let suiteCase = 0;
  const EMPTY_PROVIDER_ENV = {
    ZAI_API_KEY: undefined,
    Z_AI_API_KEY: undefined,
    MINIMAX_API_KEY: undefined,
    MINIMAX_CODE_PLAN_KEY: undefined,
    XIAOMI_API_KEY: undefined,
  } satisfies Record<string, string | undefined>;

  beforeAll(async () => {
    suiteRoot = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-provider-auth-suite-"));
    ({ resolveProviderAuths } = await import("./provider-usage.auth.js"));
  });

  afterAll(async () => {
    await fs.rm(suiteRoot, { recursive: true, force: true });
    suiteRoot = "";
    suiteCase = 0;
  });

  beforeEach(() => {
    clearConfigCache();
    clearRuntimeAuthProfileStoreSnapshots();
    resolveProviderUsageAuthWithPluginMock.mockClear();
  });

  afterEach(() => {
    clearConfigCache();
    clearRuntimeAuthProfileStoreSnapshots();
    vi.restoreAllMocks();
  });

  async function withSuiteHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
    const base = path.join(suiteRoot, `case-${++suiteCase}`);
    nodeFs.mkdirSync(base, { recursive: true });
    nodeFs.mkdirSync(path.join(base, ".1p", "agents", "main", "sessions"), {
      recursive: true,
    });
    return await fn(base);
  }

  function agentDirForHome(home: string): string {
    return path.join(home, ".1p", "agents", "main", "agent");
  }

  function buildSuiteEnv(home: string, env: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const suiteEnv: NodeJS.ProcessEnv = {
      ...EMPTY_PROVIDER_ENV,
      HOME: home,
      USERPROFILE: home,
      PLAYER_ONE_STATE_DIR: path.join(home, ".1p"),
      ...env,
    };
    const match = home.match(/^([A-Za-z]:)(.*)$/);
    if (match) {
      suiteEnv.HOMEDRIVE = match[1];
      suiteEnv.HOMEPATH = match[2] || "\\";
    }
    return suiteEnv;
  }

  async function writeAuthProfiles(home: string, profiles: Record<string, unknown>) {
    const agentDir = agentDirForHome(home);
    await fs.mkdir(agentDir, { recursive: true });
    await fs.writeFile(
      path.join(agentDir, "auth-profiles.json"),
      `${JSON.stringify({ version: 1, profiles }, null, 2)}\n`,
      "utf8",
    );
  }

  async function writeConfig(home: string, config: Record<string, unknown>) {
    const stateDir = path.join(home, ".1p");
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(path.join(stateDir, "1p.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
  }

  async function writeProfileOrder(home: string, provider: string, profileIds: string[]) {
    const agentDir = agentDirForHome(home);
    const parsed = JSON.parse(await fs.readFile(path.join(agentDir, "auth-profiles.json"), "utf8")) as Record<
      string,
      unknown
    >;
    const order = (parsed.order && typeof parsed.order === "object" ? parsed.order : {}) as Record<string, unknown>;
    order[provider] = profileIds;
    parsed.order = order;
    await fs.writeFile(path.join(agentDir, "auth-profiles.json"), `${JSON.stringify(parsed, null, 2)}\n`);
  }

  async function writeLegacyPiAuth(home: string, raw: string) {
    const legacyDir = path.join(home, ".pi", "agent");
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.writeFile(path.join(legacyDir, "auth.json"), raw, "utf8");
  }

  function createTestModelDefinition(): ModelDefinitionConfig {
    return {
      id: "test-model",
      name: "Test Model",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1024,
      maxTokens: 256,
    };
  }

  async function resolveMinimaxAuthFromConfiguredKey(apiKey: string) {
    return await withSuiteHome(async (home) => {
      const config = {
        models: {
          providers: {
            // An entry as an older build wrote it, with its retired key.
            minimax: {
              baseUrl: "https://api.minimaxi.com",
              models: [createTestModelDefinition()],
              apiKey,
            } as ModelProviderConfig,
          },
        },
      } satisfies PlayerOneConfig;
      await writeConfig(home, config);

      return await resolveProviderAuths({
        providers: ["minimax"],
        agentDir: agentDirForHome(home),
        config,
        env: buildSuiteEnv(home),
      });
    });
  }

  async function expectResolvedAuthsFromSuiteHome(params: {
    providers: Parameters<typeof resolveProviderAuths>[0]["providers"];
    expected: Awaited<ReturnType<typeof resolveProviderAuths>>;
    env?: Record<string, string | undefined>;
    config?: PlayerOneConfig;
    setup?: (home: string) => Promise<void>;
  }) {
    await withSuiteHome(async (home) => {
      if (params.setup) {
        await params.setup(home);
      }
      const config = params.config ?? {};
      const auths = await resolveProviderAuths({
        providers: params.providers,
        agentDir: agentDirForHome(home),
        config,
        env: buildSuiteEnv(home, params.env),
      });
      expect(auths).toEqual(params.expected);
    });
  }

  it("never meters from provider env keys", async () => {
    await expectResolvedAuthsFromSuiteHome({
      providers: ["zai", "minimax", "xiaomi"],
      env: {
        ZAI_API_KEY: "zai-\r\nkey", // secret-scan-ok: inert fixture
        Z_AI_API_KEY: "alias-zai-key", // secret-scan-ok: inert fixture
        MINIMAX_API_KEY: "minimax-\r\nkey", // secret-scan-ok: inert fixture
        MINIMAX_CODE_PLAN_KEY: "code-plan-key", // secret-scan-ok: inert fixture
        XIAOMI_API_KEY: "xiaomi-\r\nkey", // secret-scan-ok: inert fixture
      },
      expected: [],
    });
  }, 300_000);

  it("accepts a z-ai alias profile and normalizes embedded CR/LF", async () => {
    await expectResolvedAuthsFromSuiteHome({
      providers: ["zai"],
      setup: async (home) => {
        await writeAuthProfiles(home, {
          "z-ai:default": { type: "api_key", provider: "z-ai", key: "zai-\r\nkey" }, // secret-scan-ok: inert fixture
        });
      },
      expected: [{ provider: "zai", token: "zai-key", profileId: "z-ai:default", credentialType: "api_key" }], // secret-scan-ok: inert fixture
    });
  });

  it("uses the stored zai account and ignores ZAI_API_KEY and its Z_AI_API_KEY alias", async () => {
    await expectResolvedAuthsFromSuiteHome({
      providers: ["zai"],
      env: {
        ZAI_API_KEY: "direct-zai-key", // secret-scan-ok: inert fixture
        Z_AI_API_KEY: "alias-zai-key", // secret-scan-ok: inert fixture
      },
      setup: async (home) => {
        await writeAuthProfiles(home, {
          "zai:default": { type: "api_key", provider: "zai", key: "profile-zai-key" }, // secret-scan-ok: inert fixture
        });
      },
      expected: [{ provider: "zai", token: "profile-zai-key", profileId: "zai:default", credentialType: "api_key" }], // secret-scan-ok: inert fixture
    });
  });

  it("uses the stored minimax account and ignores MINIMAX_CODE_PLAN_KEY and MINIMAX_API_KEY", async () => {
    await expectResolvedAuthsFromSuiteHome({
      providers: ["minimax"],
      env: {
        MINIMAX_CODE_PLAN_KEY: "code-plan-key", // secret-scan-ok: inert fixture
        MINIMAX_API_KEY: "api-key", // secret-scan-ok: inert fixture
      },
      setup: async (home) => {
        await writeAuthProfiles(home, {
          "minimax:default": { type: "api_key", provider: "minimax", key: "profile-minimax-key" }, // secret-scan-ok: inert fixture
        });
      },
      expected: [
        { provider: "minimax", token: "profile-minimax-key", profileId: "minimax:default", credentialType: "api_key" }, // secret-scan-ok: inert fixture
      ],
    });
  });

  it("strips embedded CR/LF from stored auth profiles (token + api_key)", async () => {
    await expectResolvedAuthsFromSuiteHome({
      providers: ["minimax", "xiaomi"],
      setup: async (home) => {
        await writeAuthProfiles(home, {
          "minimax:default": { type: "token", provider: "minimax", token: "mini-\r\nmax" },
          "xiaomi:default": { type: "api_key", provider: "xiaomi", key: "xiao-\r\nmi" },
        });
      },
      expected: [
        { provider: "minimax", token: "mini-max", profileId: "minimax:default", credentialType: "api_key" },
        { provider: "xiaomi", token: "xiao-mi", profileId: "xiaomi:default", credentialType: "api_key" },
      ],
    });
  });

  it("returns injected auth values unchanged", async () => {
    const auths = await resolveProviderAuths({
      providers: ["anthropic"],
      auth: [{ provider: "anthropic", token: "token-1", accountId: "acc-1" }],
    });
    expect(auths).toEqual([{ provider: "anthropic", token: "token-1", accountId: "acc-1" }]);
  });

  it("never reads the legacy ~/.pi/agent/auth.json for zai keys", async () => {
    // Prime os.homedir() so a HOME-change bug cannot mask the file being read.
    os.homedir();
    await expectResolvedAuthsFromSuiteHome({
      providers: ["zai"],
      setup: async (home) => {
        await writeLegacyPiAuth(home, `${JSON.stringify({ "z-ai": { access: "legacy-zai-key" } }, null, 2)}\n`); // secret-scan-ok: inert fixture
      },
      expected: [],
    });
  });

  it("resolves no usage auth for a leftover google-gemini-cli profile", async () => {
    await withSuiteHome(async (home) => {
      await writeAuthProfiles(home, {
        "google-gemini-cli:default": {
          type: "token",
          provider: "google-gemini-cli",
          token: '{"token":"google-oauth-token"}',
        },
      });
      const env = buildSuiteEnv(home);
      const agentDir = agentDirForHome(home);

      const defaultProviders = listUsageProviders({ config: {}, env });
      expect(defaultProviders).not.toContain("google-gemini-cli");
      expect(
        await resolveProviderAuths({
          providers: defaultProviders,
          agentDir,
          config: {},
          env,
        }),
      ).toEqual([]);
      expect(
        await resolveProviderAuths({
          providers: ["google-gemini-cli"],
          agentDir,
          config: {},
          env,
        }),
      ).toEqual([]);
    });
  });

  it("never meters from an inline models.providers.<id>.apiKey", async () => {
    const config = {
      models: {
        providers: {
          zai: {
            baseUrl: "https://api.z.ai",
            models: [createTestModelDefinition()],
            apiKey: "cfg-zai-key", // secret-scan-ok: inert fixture
          } as ModelProviderConfig,
          minimax: {
            baseUrl: "https://api.minimaxi.com",
            models: [createTestModelDefinition()],
            apiKey: "cfg-minimax-key", // secret-scan-ok: inert fixture
          } as ModelProviderConfig,
          xiaomi: {
            baseUrl: "https://api.xiaomi.example",
            models: [createTestModelDefinition()],
            apiKey: "cfg-xiaomi-key", // secret-scan-ok: inert fixture
          } as ModelProviderConfig,
        },
      },
    } satisfies PlayerOneConfig;
    await expectResolvedAuthsFromSuiteHome({
      providers: ["zai", "minimax", "xiaomi"],
      setup: async (home) => {
        await writeConfig(home, config);
      },
      config,
      expected: [],
    });
  });

  it("returns no auth when providers have no configured credentials", async () => {
    await expectResolvedAuthsFromSuiteHome({
      providers: ["zai", "minimax", "xiaomi"],
      expected: [],
    });
  });

  it("uses zai api_key auth profiles when env and config are missing", async () => {
    await expectResolvedAuthsFromSuiteHome({
      providers: ["zai"],
      setup: async (home) => {
        await writeAuthProfiles(home, {
          "zai:default": { type: "api_key", provider: "zai", key: "profile-zai-key" },
        });
      },
      expected: [{ provider: "zai", token: "profile-zai-key", profileId: "zai:default", credentialType: "api_key" }], // secret-scan-ok: inert fixture
    });
  });

  it("ignores invalid legacy z-ai auth files", async () => {
    await expectResolvedAuthsFromSuiteHome({
      providers: ["zai"],
      setup: async (home) => {
        await writeLegacyPiAuth(home, "{not-json");
      },
      expected: [],
    });
  });

  it("discovers oauth provider from config but skips mismatched profile providers", async () => {
    await withSuiteHome(async (home) => {
      const config = {
        auth: {
          profiles: {
            "anthropic:default": { provider: "anthropic", mode: "token" },
          },
        },
      } satisfies PlayerOneConfig;
      await writeConfig(home, config);
      await writeAuthProfiles(home, {
        "anthropic:default": {
          type: "token",
          provider: "zai",
          token: "mismatched-provider-token",
        },
      });

      const auths = await resolveProviderAuths({
        providers: ["anthropic"],
        agentDir: agentDirForHome(home),
        config,
        env: buildSuiteEnv(home),
      });
      expect(auths).toEqual([]);
    });
  });

  it("skips providers without oauth-compatible profiles", async () => {
    await withSuiteHome(async (home) => {
      const auths = await resolveProviderAuths({
        providers: ["anthropic"],
        agentDir: agentDirForHome(home),
        config: {},
        env: buildSuiteEnv(home),
      });
      expect(auths).toEqual([]);
    });
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "keeps unresolved oauth profiles visible after later usable profiles",
    async () => {
      await withSuiteHome(async (home) => {
        await writeAuthProfiles(home, {
          "anthropic:empty": {
            type: "token",
            provider: "anthropic",
            token: "expired-token", // secret-scan-ok: test fixture
            expires: Date.now() - 60_000,
          },
          "anthropic:valid": { type: "token", provider: "anthropic", token: "anthropic-token" }, // secret-scan-ok: test fixture
        });
        await writeProfileOrder(home, "anthropic", ["anthropic:empty", "anthropic:valid"]);

        const auths = await resolveProviderAuths({
          providers: ["anthropic"],
          agentDir: agentDirForHome(home),
          config: {},
          env: buildSuiteEnv(home),
        });
        expect(auths).toEqual([
          expect.objectContaining({
            provider: "anthropic",
            token: "anthropic-token", // secret-scan-ok (test fixture)
            profileId: "anthropic:valid",
          }),
          expect.objectContaining({
            provider: "anthropic",
            token: "",
            profileId: "anthropic:empty",
          }),
        ]);
      });
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "skips api_key entries in oauth token resolution order",
    async () => {
      await withSuiteHome(async (home) => {
        await writeAuthProfiles(home, {
          "anthropic:api": { type: "api_key", provider: "anthropic", key: "api-key-1" },
          "anthropic:token": { type: "token", provider: "anthropic", token: "token-1" },
        });
        await writeProfileOrder(home, "anthropic", ["anthropic:api", "anthropic:token"]);

        const auths = await resolveProviderAuths({
          providers: ["anthropic"],
          agentDir: agentDirForHome(home),
          config: {},
          env: buildSuiteEnv(home),
        });
        expect(auths).toEqual([
          {
            provider: "anthropic",
            token: "token-1",
            profileId: "anthropic:token",
            // As above: #499 (c13763466) added credentialType. This block is the
            // one 4d83f35a0 missed -- three failing tests, two expectation
            // blocks, and asserting the anchor was unique answered "did I edit
            // the right place", not "did I edit everywhere".
            credentialType: "token",
          },
        ]);
      });
    },
  );

  it("ignores marker-backed config keys for provider usage auth resolution", async () => {
    const auths = await resolveMinimaxAuthFromConfiguredKey(NON_ENV_SECRETREF_MARKER);
    expect(auths).toEqual([]);
  });

  it("ignores plaintext inline config keys for provider usage auth resolution, all-caps included", async () => {
    const auths = await resolveMinimaxAuthFromConfiguredKey("ALLCAPS_SAMPLE"); // secret-scan-ok: inert fixture
    expect(auths).toEqual([]);
  });
});
