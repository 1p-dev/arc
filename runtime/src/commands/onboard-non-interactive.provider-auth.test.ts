import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SecretRef } from "../config/types.secrets.js";
import {
  MINIMAX_API_BASE_URL,
  ZAI_CODING_CN_BASE_URL,
  ZAI_CODING_GLOBAL_BASE_URL,
  ZAI_GLOBAL_BASE_URL,
} from "../plugins/provider-model-definitions.js";
import { resolveSecretRefString } from "../secrets/resolve.js";
import { makeTempWorkspace } from "../test-helpers/workspace.js";
import { withEnvAsync } from "../test-utils/env.js";
import { closeVaultRuntimeForTests, createVaultSecretRefResolver } from "../vault/runtime.js";
import {
  createThrowingRuntime,
  readJsonFile,
  type NonInteractiveRuntime,
} from "./onboard-non-interactive.test-helpers.js";

// The `token` choice (Anthropic setup-token) comes from the Claude sign-in add-on, which a public tree leaves out.
const CLAUDE_SIGN_IN_PRESENT = isOptionalAddonPresent("anthropic-subscription");

// The providers' defaults are their recommended catalogue rows, read by role.
const OPENAI_DEFAULT_MODEL = realCatalogue.recommended("openai").ref;
const XAI_DEFAULT_MODEL_ID = realCatalogue.recommended("xai").id;
const ZAI_DEFAULT_MODEL_ID = realCatalogue.recommended("zai").id;
// Detection falls back to each other current Z.AI row in catalogue order.
const ZAI_OTHER_MODEL_ID = realCatalogue.where(
  "a dispatchable zai row that is not the recommended one",
  (row) => row.provider === "zai" && row.api !== undefined && row.id !== ZAI_DEFAULT_MODEL_ID,
).id;

type OnboardEnv = {
  configPath: string;
  runtime: NonInteractiveRuntime;
};
type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const ensureWorkspaceAndSessionsMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => {}));

vi.mock("./onboard-helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./onboard-helpers.js")>();
  return {
    ...actual,
    ensureWorkspaceAndSessions: ensureWorkspaceAndSessionsMock,
  };
});

const { runNonInteractiveSetup } = await import("./onboard-non-interactive.js");

const NON_INTERACTIVE_DEFAULT_OPTIONS = {
  nonInteractive: true,
  skipHealth: true,
  skipChannels: true,
  json: true,
} as const;

let ensureAuthProfileStore: typeof import("../agents/auth-profiles.js").ensureAuthProfileStore;
let upsertAuthProfile: typeof import("../agents/auth-profiles.js").upsertAuthProfile;

type ProviderAuthConfigSnapshot = {
  auth?: { profiles?: Record<string, { provider?: string; mode?: string }> };
  agents?: { defaults?: { model?: { primary?: string } } };
  models?: {
    providers?: Record<
      string,
      {
        baseUrl?: string;
        api?: string;
        apiKey?: string | { source?: string; id?: string };
        models?: Array<{ id?: string }>;
      }
    >;
  };
};

function createZaiFetchMock(responses: Record<string, number>): FetchLike {
  return vi.fn(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : "";
    const parsedBody = typeof init?.body === "string" ? (JSON.parse(init.body) as { model?: string }) : {};
    const key = `${url}::${parsedBody.model ?? ""}`;
    const status = responses[key] ?? 404;
    return new Response(
      JSON.stringify(status === 200 ? { ok: true } : { error: { code: "unsupported", message: "unsupported" } }),
      {
        status,
        headers: { "content-type": "application/json" },
      },
    );
  });
}

/**
 * The endpoint probe runs with `VITEST` unset. `src/plugin-sdk/root-alias.cjs`
 * reads that once at module load, so it serves `dist/plugin-sdk/compat.js`
 * instead of source and the flow lands in a third module graph. The vault's
 * global registry symbols reach that graph too, so the credential is readable
 * from here, but only once `runtime/dist` carries them: if this case alone
 * fails on the stored material, rebuild runtime before looking anywhere else.
 */
async function withZaiProbeFetch<T>(
  responses: Record<string, number>,
  run: (fetchMock: FetchLike) => Promise<T>,
): Promise<T> {
  const originalVitest = process.env.VITEST;
  delete process.env.VITEST;
  const fetchMock = createZaiFetchMock(responses);
  vi.stubGlobal("fetch", fetchMock);
  try {
    return await run(fetchMock);
  } finally {
    vi.unstubAllGlobals();
    if (originalVitest === undefined) {
      delete process.env.VITEST;
    } else {
      process.env.VITEST = originalVitest;
    }
  }
}

async function removeDirWithRetry(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fs.rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const isTransient = code === "ENOTEMPTY" || code === "EBUSY" || code === "EPERM";
      if (!isTransient || attempt === 4) {
        throw error;
      }
      await delay(10 * (attempt + 1));
    }
  }
}

async function withOnboardEnv(prefix: string, run: (ctx: OnboardEnv) => Promise<void>): Promise<void> {
  const tempHome = await makeTempWorkspace(prefix);
  const configPath = path.join(tempHome, "1p.json");
  const runtime = createThrowingRuntime();

  try {
    await withEnvAsync(
      {
        HOME: tempHome,
        PLAYER_ONE_STATE_DIR: tempHome,
        PLAYER_ONE_CONFIG_PATH: configPath,
        PLAYER_ONE_SKIP_CHANNELS: "1",
        PLAYER_ONE_SKIP_GMAIL_WATCHER: "1",
        PLAYER_ONE_SKIP_CRON: "1",
        PLAYER_ONE_SKIP_CANVAS_HOST: "1",
        PLAYER_ONE_GATEWAY_TOKEN: undefined,
        PLAYER_ONE_GATEWAY_PASSWORD: undefined,
        CUSTOM_API_KEY: undefined,
        PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
      },
      async () => {
        await run({ configPath, runtime });
      },
    );
  } finally {
    // Each case gets a fresh state dir; drop the process-global vault runtime so
    // the next one cannot inherit a store rooted in a deleted directory.
    closeVaultRuntimeForTests();
    await removeDirWithRetry(tempHome);
  }
}

async function runNonInteractiveSetupWithDefaults(
  runtime: NonInteractiveRuntime,
  options: Record<string, unknown>,
): Promise<void> {
  await runNonInteractiveSetup(
    {
      ...NON_INTERACTIVE_DEFAULT_OPTIONS,
      ...options,
    },
    runtime,
  );
}

async function runOnboardingAndReadConfig(
  env: OnboardEnv,
  options: Record<string, unknown>,
): Promise<ProviderAuthConfigSnapshot> {
  await runNonInteractiveSetupWithDefaults(env.runtime, {
    skipSkills: true,
    ...options,
  });
  return readJsonFile<ProviderAuthConfigSnapshot>(env.configPath);
}

const CUSTOM_LOCAL_BASE_URL = "https://models.custom.local/v1";
const CUSTOM_LOCAL_MODEL_ID = "local-large";
const CUSTOM_LOCAL_PROVIDER_ID = "custom-models-custom-local";

async function runCustomLocalNonInteractive(
  runtime: NonInteractiveRuntime,
  overrides: Record<string, unknown> = {},
): Promise<void> {
  await runNonInteractiveSetupWithDefaults(runtime, {
    authChoice: "custom-api-key",
    customBaseUrl: CUSTOM_LOCAL_BASE_URL,
    customModelId: CUSTOM_LOCAL_MODEL_ID,
    skipSkills: true,
    ...overrides,
  });
}

/**
 * A custom endpoint's key is its connection's (`<id>:default`), never the
 * config's: the config entry carries no key.
 */
async function expectCustomLocalKey(configPath: string, key: string): Promise<void> {
  const cfg = await readJsonFile<ProviderAuthConfigSnapshot>(configPath);
  expect(cfg.models?.providers?.[CUSTOM_LOCAL_PROVIDER_ID]?.apiKey).toBeUndefined();
  await expectApiKeyProfile({
    profileId: `${CUSTOM_LOCAL_PROVIDER_ID}:default`,
    provider: CUSTOM_LOCAL_PROVIDER_ID,
    key,
  });
}

/**
 * Provider secrets are captured into the encrypted vault, so a stored api_key
 * profile keeps a native VaultRef instead of inline material
 * (src/agents/auth-profiles/profiles.ts upsertAuthProfileVaultBacked). Resolve
 * it the way the runtime would, and ignore the vault's own metadata bookkeeping.
 */
async function resolveStoredSecret(params: {
  value?: string;
  ref?: unknown;
  provider?: string;
}): Promise<string | undefined> {
  if (typeof params.value === "string") {
    return params.value;
  }
  const ref = params.ref as SecretRef | undefined;
  if (!ref || ref.source !== "vault") {
    return undefined;
  }
  const integrationId = `provider:${(params.provider ?? "").trim().toLowerCase()}`;
  return await resolveSecretRefString(ref, {
    config: {} as PlayerOneConfig,
    env: process.env,
    vaultResolver: createVaultSecretRefResolver({
      principalType: "integration",
      principalId: integrationId,
      consumer: integrationId,
      purpose: "onboard test read-back",
    }),
  });
}

function stripVaultMetadata(metadata: Record<string, string> | undefined) {
  if (!metadata) {
    return metadata;
  }
  return Object.fromEntries(Object.entries(metadata).filter(([key]) => !key.startsWith("vault")));
}

async function expectApiKeyProfile(params: {
  profileId: string;
  provider: string;
  key: string;
  metadata?: Record<string, string>;
}): Promise<void> {
  const store = ensureAuthProfileStore();
  const profile = store.profiles[params.profileId];
  expect(profile?.type).toBe("api_key");
  if (profile?.type === "api_key") {
    expect(profile.provider).toBe(params.provider);
    // Never inline plaintext, always a native Player One VaultRef.
    expect(profile.key).toBeUndefined();
    expect(profile.keyRef).toMatchObject({ source: "vault", provider: "player-one" });
    expect(
      await resolveStoredSecret({
        value: profile.key,
        ref: profile.keyRef,
        provider: profile.provider,
      }),
    ).toBe(params.key);
    if (params.metadata) {
      expect(stripVaultMetadata(profile.metadata)).toEqual(params.metadata);
    }
  }
}

describe("onboard (non-interactive): provider auth", () => {
  beforeAll(async () => {
    ({ ensureAuthProfileStore, upsertAuthProfile } = await import("../agents/auth-profiles.js"));
  });

  it("stores MiniMax API key and uses global baseUrl by default", async () => {
    await withOnboardEnv("player-one-onboard-minimax-", async (env) => {
      const cfg = await runOnboardingAndReadConfig(env, {
        authChoice: "minimax-global-api",
        minimaxApiKey: "sk-minimax-test", // pragma: allowlist secret
      });

      expect(cfg.auth?.profiles?.["minimax:global"]?.provider).toBe("minimax");
      expect(cfg.auth?.profiles?.["minimax:global"]?.mode).toBe("api_key");
      expect(cfg.models?.providers?.minimax?.baseUrl).toBe(MINIMAX_API_BASE_URL);
      expect(cfg.agents?.defaults?.model?.primary).toBe(realCatalogue.recommended("minimax").ref);
      await expectApiKeyProfile({
        profileId: "minimax:global",
        provider: "minimax",
        key: "sk-minimax-test",
      });
    });
  });

  // The CN pay-as-you-go endpoint waits for CNY prices; a China account connects the Token Plan instead.
  it("stores a MiniMax Token Plan key under the Token Plan provider", async () => {
    await withOnboardEnv("player-one-onboard-minimax-token-plan-", async (env) => {
      const cfg = await runOnboardingAndReadConfig(env, {
        authChoice: "minimax-token-plan-key",
        minimaxTokenPlanKey: "sk-cp-minimax-test", // pragma: allowlist secret
      });

      expect(cfg.auth?.profiles?.["minimax-portal:default"]?.provider).toBe("minimax-portal");
      expect(cfg.auth?.profiles?.["minimax-portal:default"]?.mode).toBe("api_key");
      expect(cfg.models?.providers?.["minimax-portal"]?.baseUrl).toBe(MINIMAX_API_BASE_URL);
      expect(cfg.agents?.defaults?.model?.primary).toBe(realCatalogue.recommended("minimax-portal").ref);
      await expectApiKeyProfile({
        profileId: "minimax-portal:default",
        provider: "minimax-portal",
        key: "sk-cp-minimax-test",
      });
    });
  });

  it("stores Z.AI API key and uses global baseUrl by default", async () => {
    await withZaiProbeFetch(
      {
        [`${ZAI_GLOBAL_BASE_URL}/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: 200,
      },
      async (fetchMock) =>
        await withOnboardEnv("player-one-onboard-zai-", async (env) => {
          const cfg = await runOnboardingAndReadConfig(env, {
            authChoice: "zai-api-key",
            zaiApiKey: "zai-test-key", // pragma: allowlist secret
          });

          expect(cfg.auth?.profiles?.["zai:default"]?.provider).toBe("zai");
          expect(cfg.auth?.profiles?.["zai:default"]?.mode).toBe("api_key");
          expect(cfg.models?.providers?.zai?.baseUrl).toBe(ZAI_GLOBAL_BASE_URL);
          expect(cfg.agents?.defaults?.model?.primary).toBe(`zai/${ZAI_DEFAULT_MODEL_ID}`);
          expect(fetchMock).toHaveBeenCalled();
          await expectApiKeyProfile({
            profileId: "zai:default",
            provider: "zai",
            key: "zai-test-key",
          });
        }),
    );
  });

  it("supports Z.AI CN coding endpoint auth choice, falling back to a row the plan exposes", async () => {
    await withZaiProbeFetch(
      {
        [`${ZAI_CODING_CN_BASE_URL}/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: 404,
        [`${ZAI_CODING_CN_BASE_URL}/chat/completions::${ZAI_OTHER_MODEL_ID}`]: 200,
      },
      async (fetchMock) =>
        await withOnboardEnv("player-one-onboard-zai-cn-", async (env) => {
          const cfg = await runOnboardingAndReadConfig(env, {
            authChoice: "zai-coding-cn",
            zaiApiKey: "zai-test-key", // pragma: allowlist secret
          });

          expect(cfg.models?.providers?.zai?.baseUrl).toBe(ZAI_CODING_CN_BASE_URL);
          expect(cfg.agents?.defaults?.model?.primary).toBe(`zai/${ZAI_OTHER_MODEL_ID}`);
          expect(fetchMock).toHaveBeenCalled();
        }),
    );
  });

  it("supports Z.AI Coding Plan global endpoint with the current default when available", async () => {
    await withZaiProbeFetch(
      {
        [`${ZAI_CODING_GLOBAL_BASE_URL}/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: 200,
      },
      async (fetchMock) =>
        await withOnboardEnv("player-one-onboard-zai-coding-global-", async (env) => {
          const cfg = await runOnboardingAndReadConfig(env, {
            authChoice: "zai-coding-global",
            zaiApiKey: "zai-test-key", // pragma: allowlist secret
          });

          expect(cfg.models?.providers?.zai?.baseUrl).toBe(ZAI_CODING_GLOBAL_BASE_URL);
          expect(cfg.agents?.defaults?.model?.primary).toBe(`zai/${ZAI_DEFAULT_MODEL_ID}`);
          expect(fetchMock).toHaveBeenCalled();
        }),
    );
  });

  it("stores xAI API key and sets default model", async () => {
    await withOnboardEnv("player-one-onboard-xai-", async (env) => {
      const rawKey = "xai-test-\r\nkey";
      const cfg = await runOnboardingAndReadConfig(env, {
        authChoice: "xai-api-key",
        xaiApiKey: rawKey,
      });

      expect(cfg.auth?.profiles?.["xai:default"]?.provider).toBe("xai");
      expect(cfg.auth?.profiles?.["xai:default"]?.mode).toBe("api_key");
      expect(cfg.agents?.defaults?.model?.primary).toBe(`xai/${XAI_DEFAULT_MODEL_ID}`);
      await expectApiKeyProfile({ profileId: "xai:default", provider: "xai", key: "xai-test-key" });
    });
  });

  it("infers Mistral auth choice from --mistral-api-key and sets default model", async () => {
    await withOnboardEnv("player-one-onboard-mistral-infer-", async (env) => {
      const cfg = await runOnboardingAndReadConfig(env, {
        mistralApiKey: "mistral-test-key", // pragma: allowlist secret
      });

      expect(cfg.auth?.profiles?.["mistral:default"]?.provider).toBe("mistral");
      expect(cfg.auth?.profiles?.["mistral:default"]?.mode).toBe("api_key");
      expect(cfg.agents?.defaults?.model?.primary).toBe(realCatalogue.recommended("mistral").ref);
      await expectApiKeyProfile({
        profileId: "mistral:default",
        provider: "mistral",
        key: "mistral-test-key",
      });
    });
  });

  it("stores Volcano Engine API key and sets default model", async () => {
    await withOnboardEnv("player-one-onboard-volcengine-", async (env) => {
      const cfg = await runOnboardingAndReadConfig(env, {
        authChoice: "volcengine-api-key",
        volcengineApiKey: "volcengine-test-key", // pragma: allowlist secret
      });

      expect(cfg.agents?.defaults?.model?.primary).toBe(realCatalogue.recommended("volcengine-plan").ref);
    });
  });

  it("infers BytePlus auth choice from --byteplus-api-key and sets default model", async () => {
    await withOnboardEnv("player-one-onboard-byteplus-infer-", async (env) => {
      const cfg = await runOnboardingAndReadConfig(env, {
        byteplusApiKey: "byteplus-test-key", // pragma: allowlist secret
      });

      expect(cfg.agents?.defaults?.model?.primary).toBe("byteplus-plan/ark-code-latest");
    });
  });

  it("stores Vercel AI Gateway API key and sets default model", async () => {
    await withOnboardEnv("player-one-onboard-ai-gateway-", async (env) => {
      const cfg = await runOnboardingAndReadConfig(env, {
        authChoice: "ai-gateway-api-key",
        aiGatewayApiKey: "gateway-test-key", // pragma: allowlist secret
      });

      expect(cfg.auth?.profiles?.["vercel-ai-gateway:default"]?.provider).toBe("vercel-ai-gateway");
      expect(cfg.auth?.profiles?.["vercel-ai-gateway:default"]?.mode).toBe("api_key");
      expect(cfg.agents?.defaults?.model?.primary).toBe(realCatalogue.recommended("vercel-ai-gateway").ref);
      await expectApiKeyProfile({
        profileId: "vercel-ai-gateway:default",
        provider: "vercel-ai-gateway",
        key: "gateway-test-key",
      });
    });
  });

  it.skipIf(!CLAUDE_SIGN_IN_PRESENT)("stores token auth profile", async () => {
    await withOnboardEnv("player-one-onboard-token-", async ({ configPath, runtime }) => {
      const cleanToken = `sk-ant-oat01-${"a".repeat(80)}`;
      const token = `${cleanToken.slice(0, 30)}\r${cleanToken.slice(30)}`;

      await runNonInteractiveSetupWithDefaults(runtime, {
        authChoice: "token",
        tokenProvider: "anthropic",
        token,
        tokenProfileId: "anthropic:default",
      });

      const cfg = await readJsonFile<ProviderAuthConfigSnapshot>(configPath);

      expect(cfg.auth?.profiles?.["anthropic:default"]?.provider).toBe("anthropic");
      expect(cfg.auth?.profiles?.["anthropic:default"]?.mode).toBe("token");

      const store = ensureAuthProfileStore();
      const profile = store.profiles["anthropic:default"];
      expect(profile?.type).toBe("token");
      if (profile?.type === "token") {
        expect(profile.provider).toBe("anthropic");
        expect(
          await resolveStoredSecret({
            value: profile.token,
            ref: profile.tokenRef,
            provider: profile.provider,
          }),
        ).toBe(cleanToken);
      }
    });
  });

  it("refuses the token choice when no enabled plugin offers it, storing nothing", async () => {
    await withOnboardEnv("player-one-onboard-token-absent-", async ({ configPath, runtime }) => {
      // Where the add-on is installed, deny it, so this runs on both trees.
      if (CLAUDE_SIGN_IN_PRESENT) {
        await fs.writeFile(configPath, JSON.stringify({ plugins: { deny: ["anthropic-subscription"] } }));
      }
      await expect(
        runNonInteractiveSetupWithDefaults(runtime, {
          authChoice: "token",
          tokenProvider: "anthropic",
          token: `sk-ant-oat01-${"a".repeat(80)}`, // secret-scan-ok: test fixture
          tokenProfileId: "anthropic:default",
        }),
      ).rejects.toThrow(
        [
          'Auth choice "token" (Anthropic setup-token) is not available.',
          "The Claude sign-in add-on, which offers it, is not installed or not enabled.",
          'Use "--auth-choice apiKey" with --anthropic-api-key.',
        ].join("\n"),
      );
      const cfg = await readJsonFile<ProviderAuthConfigSnapshot>(configPath).catch(() => undefined);
      expect(cfg?.auth?.profiles?.["anthropic:default"]).toBeUndefined();
      expect(ensureAuthProfileStore().profiles["anthropic:default"]).toBeUndefined();
    });
  });

  it.each([
    [
      "claude-cli",
      'Use "--auth-choice token" (Anthropic setup-token)',
      'Use "--auth-choice apiKey" with --anthropic-api-key.',
    ],
    ["setup-token", 'Use "--auth-choice token" with --token', 'Use "--auth-choice apiKey" with --anthropic-api-key.'],
  ])("points %s at the token choice only when a plugin offers it", async (authChoice, withAddon, withoutAddon) => {
    await withOnboardEnv(`player-one-onboard-${authChoice}-hint-`, async ({ runtime }) => {
      await expect(runNonInteractiveSetupWithDefaults(runtime, { authChoice })).rejects.toThrow(
        CLAUDE_SIGN_IN_PRESENT ? withAddon : withoutAddon,
      );
    });
  });

  it("stores OpenAI API key and sets OpenAI default model", async () => {
    await withOnboardEnv("player-one-onboard-openai-", async (env) => {
      const cfg = await runOnboardingAndReadConfig(env, {
        authChoice: "openai-api-key",
        openaiApiKey: "sk-openai-test", // pragma: allowlist secret
      });

      expect(cfg.agents?.defaults?.model?.primary).toBe(OPENAI_DEFAULT_MODEL);
    });
  });

  it.each([
    {
      name: "anthropic",
      prefix: "player-one-onboard-ref-flag-anthropic-",
      authChoice: "apiKey",
      optionKey: "anthropicApiKey",
      flagName: "--anthropic-api-key",
      envVar: "ANTHROPIC_API_KEY",
    },
    {
      name: "openai",
      prefix: "player-one-onboard-ref-flag-openai-",
      authChoice: "openai-api-key",
      optionKey: "openaiApiKey",
      flagName: "--openai-api-key",
      envVar: "OPENAI_API_KEY",
    },
    {
      name: "openrouter",
      prefix: "player-one-onboard-ref-flag-openrouter-",
      authChoice: "openrouter-api-key",
      optionKey: "openrouterApiKey",
      flagName: "--openrouter-api-key",
      envVar: "OPENROUTER_API_KEY",
    },
    {
      name: "xai",
      prefix: "player-one-onboard-ref-flag-xai-",
      authChoice: "xai-api-key",
      optionKey: "xaiApiKey",
      flagName: "--xai-api-key",
      envVar: "XAI_API_KEY",
    },
    {
      name: "volcengine",
      prefix: "player-one-onboard-ref-flag-volcengine-",
      authChoice: "volcengine-api-key",
      optionKey: "volcengineApiKey",
      flagName: "--volcengine-api-key",
      envVar: "VOLCANO_ENGINE_API_KEY",
    },
    {
      name: "byteplus",
      prefix: "player-one-onboard-ref-flag-byteplus-",
      authChoice: "byteplus-api-key",
      optionKey: "byteplusApiKey",
      flagName: "--byteplus-api-key",
      envVar: "BYTEPLUS_API_KEY",
    },
  ])(
    "fails fast for $name when --secret-input-mode ref uses explicit key without env and does not leak the key",
    async ({ prefix, authChoice, optionKey, flagName, envVar }) => {
      await withOnboardEnv(prefix, async ({ runtime }) => {
        const providedSecret = `${envVar.toLowerCase()}-should-not-leak`; // pragma: allowlist secret
        const options: Record<string, unknown> = {
          authChoice,
          secretInputMode: "ref", // pragma: allowlist secret
          [optionKey]: providedSecret,
          skipSkills: true,
        };
        const envOverrides: Record<string, string | undefined> = {
          [envVar]: undefined,
        };

        await withEnvAsync(envOverrides, async () => {
          let thrown: Error | undefined;
          try {
            await runNonInteractiveSetupWithDefaults(runtime, options);
          } catch (error) {
            thrown = error as Error;
          }
          expect(thrown).toBeDefined();
          const message = thrown?.message ?? "";
          expect(message).toContain(
            `${flagName} cannot be used with --secret-input-mode ref unless ${envVar} is set in env.`,
          );
          expect(message).toContain(`Set ${envVar} in env and omit ${flagName}, or use --secret-input-mode plaintext.`);
          expect(message).not.toContain(providedSecret);
        });
      });
    },
  );

  // A profile that only references the environment is no connection
  // (operator, 2026-11-13): ref mode imports the detected variable's key.
  it("imports the detected env alias's key for both OpenCode runtime providers", async () => {
    await withOnboardEnv("player-one-onboard-ref-opencode-alias-", async ({ runtime }) => {
      await withEnvAsync(
        {
          OPENCODE_API_KEY: undefined,
          OPENCODE_ZEN_API_KEY: "opencode-zen-env-key", // pragma: allowlist secret
        },
        async () => {
          await runNonInteractiveSetupWithDefaults(runtime, {
            authChoice: "opencode-zen",
            secretInputMode: "ref", // pragma: allowlist secret
            skipSkills: true,
          });

          for (const provider of ["opencode", "opencode-go"]) {
            await expectApiKeyProfile({ profileId: `${provider}:default`, provider, key: "opencode-zen-env-key" });
          }
        },
      );
    });
  });

  it("configures vLLM via the provider plugin in non-interactive mode", async () => {
    await withOnboardEnv("player-one-onboard-vllm-non-interactive-", async (env) => {
      const cfg = await runOnboardingAndReadConfig(env, {
        authChoice: "vllm",
        customBaseUrl: "http://127.0.0.1:8100/v1",
        customApiKey: "vllm-test-key", // pragma: allowlist secret
        customModelId: "Qwen/Qwen3-8B",
      });

      expect(cfg.auth?.profiles?.["vllm:default"]?.provider).toBe("vllm");
      expect(cfg.auth?.profiles?.["vllm:default"]?.mode).toBe("api_key");
      expect(cfg.models?.providers?.vllm).toEqual({
        baseUrl: "http://127.0.0.1:8100/v1",
        api: "openai-completions",
        models: [
          expect.objectContaining({
            id: "Qwen/Qwen3-8B",
          }),
        ],
      });
      expect(cfg.agents?.defaults?.model?.primary).toBe("vllm/Qwen/Qwen3-8B");
      await expectApiKeyProfile({
        profileId: "vllm:default",
        provider: "vllm",
        key: "vllm-test-key",
      });
    });
  });

  it("configures SGLang via the provider plugin in non-interactive mode", async () => {
    await withOnboardEnv("player-one-onboard-sglang-non-interactive-", async (env) => {
      const cfg = await runOnboardingAndReadConfig(env, {
        authChoice: "sglang",
        customBaseUrl: "http://127.0.0.1:31000/v1",
        customApiKey: "sglang-test-key", // pragma: allowlist secret
        customModelId: "Qwen/Qwen3-32B",
      });

      expect(cfg.auth?.profiles?.["sglang:default"]?.provider).toBe("sglang");
      expect(cfg.auth?.profiles?.["sglang:default"]?.mode).toBe("api_key");
      expect(cfg.models?.providers?.sglang).toEqual({
        baseUrl: "http://127.0.0.1:31000/v1",
        api: "openai-completions",
        models: [
          expect.objectContaining({
            id: "Qwen/Qwen3-32B",
          }),
        ],
      });
      expect(cfg.agents?.defaults?.model?.primary).toBe("sglang/Qwen/Qwen3-32B");
      await expectApiKeyProfile({
        profileId: "sglang:default",
        provider: "sglang",
        key: "sglang-test-key",
      });
    });
  });

  it("stores LiteLLM API key and sets no default model", async () => {
    await withOnboardEnv("player-one-onboard-litellm-", async (env) => {
      const cfg = await runOnboardingAndReadConfig(env, {
        authChoice: "litellm-api-key",
        litellmApiKey: "litellm-test-key", // pragma: allowlist secret
      });

      expect(cfg.auth?.profiles?.["litellm:default"]?.provider).toBe("litellm");
      expect(cfg.auth?.profiles?.["litellm:default"]?.mode).toBe("api_key");
      // A LiteLLM proxy is the operator's own endpoint: no model is seeded.
      expect(cfg.agents?.defaults?.model?.primary).toBeUndefined();
      await expectApiKeyProfile({
        profileId: "litellm:default",
        provider: "litellm",
        key: "litellm-test-key",
      });
    });
  });

  it.each([
    {
      name: "stores Cloudflare AI Gateway API key and metadata",
      prefix: "player-one-onboard-cf-gateway-",
      options: {
        authChoice: "cloudflare-ai-gateway-api-key",
      },
    },
    {
      name: "infers Cloudflare auth choice from API key flags",
      prefix: "player-one-onboard-cf-gateway-infer-",
      options: {},
    },
  ])("$name", async ({ prefix, options }) => {
    await withOnboardEnv(prefix, async ({ configPath, runtime }) => {
      await runNonInteractiveSetupWithDefaults(runtime, {
        cloudflareAiGatewayAccountId: "cf-account-id",
        cloudflareAiGatewayGatewayId: "cf-gateway-id",
        cloudflareAiGatewayApiKey: "cf-gateway-test-key", // pragma: allowlist secret
        skipSkills: true,
        ...options,
      });

      const cfg = await readJsonFile<ProviderAuthConfigSnapshot>(configPath);

      expect(cfg.auth?.profiles?.["cloudflare-ai-gateway:default"]?.provider).toBe("cloudflare-ai-gateway");
      expect(cfg.auth?.profiles?.["cloudflare-ai-gateway:default"]?.mode).toBe("api_key");
      // The gateway is not curated: its connection has no model rows and no default model is seeded.
      expect(cfg.agents?.defaults?.model?.primary).toBeUndefined();
      expect(cfg.models?.providers?.["cloudflare-ai-gateway"]).toMatchObject({
        baseUrl: "https://gateway.ai.cloudflare.com/v1/cf-account-id/cf-gateway-id/anthropic",
        api: "anthropic-messages",
        models: [],
      });
      await expectApiKeyProfile({
        profileId: "cloudflare-ai-gateway:default",
        provider: "cloudflare-ai-gateway",
        key: "cf-gateway-test-key",
        metadata: { accountId: "cf-account-id", gatewayId: "cf-gateway-id" },
      });
    });
  });

  it("infers Together auth choice from --together-api-key and sets default model", async () => {
    await withOnboardEnv("player-one-onboard-together-infer-", async (env) => {
      const cfg = await runOnboardingAndReadConfig(env, {
        togetherApiKey: "together-test-key", // pragma: allowlist secret
      });

      expect(cfg.auth?.profiles?.["together:default"]?.provider).toBe("together");
      expect(cfg.auth?.profiles?.["together:default"]?.mode).toBe("api_key");
      expect(cfg.agents?.defaults?.model?.primary).toBe(realCatalogue.recommended("together").ref);
      await expectApiKeyProfile({
        profileId: "together:default",
        provider: "together",
        key: "together-test-key",
      });
    });
  });

  // Per-token Qianfan has no rows until the catalogue carries CNY prices, so the key is stored and no model is seeded.
  it("infers QIANFAN auth choice from --qianfan-api-key and stores the key", async () => {
    await withOnboardEnv("player-one-onboard-qianfan-infer-", async (env) => {
      const cfg = await runOnboardingAndReadConfig(env, {
        qianfanApiKey: "qianfan-test-key", // pragma: allowlist secret
      });

      expect(cfg.auth?.profiles?.["qianfan:default"]?.provider).toBe("qianfan");
      expect(cfg.auth?.profiles?.["qianfan:default"]?.mode).toBe("api_key");
      expect(cfg.agents?.defaults?.model?.primary?.startsWith("qianfan/")).not.toBe(true);
      await expectApiKeyProfile({
        profileId: "qianfan:default",
        provider: "qianfan",
        key: "qianfan-test-key",
      });
    });
  });

  it("infers Model Studio auth choice from --modelstudio-api-key and sets default model", async () => {
    await withOnboardEnv("player-one-onboard-modelstudio-infer-", async (env) => {
      const cfg = await runOnboardingAndReadConfig(env, {
        modelstudioApiKey: "modelstudio-test-key", // pragma: allowlist secret
      });

      expect(cfg.auth?.profiles?.["modelstudio:default"]?.provider).toBe("modelstudio");
      expect(cfg.auth?.profiles?.["modelstudio:default"]?.mode).toBe("api_key");
      expect(cfg.models?.providers?.modelstudio?.baseUrl).toBe("https://coding-intl.dashscope.aliyuncs.com/v1");
      expect(cfg.agents?.defaults?.model?.primary).toBe(realCatalogue.recommended("modelstudio").ref);
      await expectApiKeyProfile({
        profileId: "modelstudio:default",
        provider: "modelstudio",
        key: "modelstudio-test-key",
      });
    });
  });

  it("configures a custom provider from non-interactive flags", async () => {
    await withOnboardEnv("player-one-onboard-custom-provider-", async ({ configPath, runtime }) => {
      await runNonInteractiveSetupWithDefaults(runtime, {
        authChoice: "custom-api-key",
        customBaseUrl: "https://llm.example.com/v1",
        customApiKey: "custom-test-key", // pragma: allowlist secret
        customModelId: "foo-large",
        customCompatibility: "anthropic",
        skipSkills: true,
      });

      const cfg = await readJsonFile<ProviderAuthConfigSnapshot>(configPath);

      const provider = cfg.models?.providers?.["custom-llm-example-com"];
      expect(provider?.baseUrl).toBe("https://llm.example.com/v1");
      expect(provider?.api).toBe("anthropic-messages");
      expect(provider?.apiKey).toBeUndefined();
      expect(provider?.models?.some((model) => model.id === "foo-large")).toBe(true);
      expect(cfg.agents?.defaults?.model?.primary).toBe("custom-llm-example-com/foo-large");
      await expectApiKeyProfile({
        profileId: "custom-llm-example-com:default",
        provider: "custom-llm-example-com",
        key: "custom-test-key",
      });
    });
  });

  it("infers custom provider auth choice from custom flags", async () => {
    await withOnboardEnv("player-one-onboard-custom-provider-infer-", async ({ configPath, runtime }) => {
      await runNonInteractiveSetupWithDefaults(runtime, {
        customBaseUrl: "https://models.custom.local/v1",
        customModelId: "local-large",
        customApiKey: "custom-test-key", // pragma: allowlist secret
        skipSkills: true,
      });

      const cfg = await readJsonFile<ProviderAuthConfigSnapshot>(configPath);

      expect(cfg.models?.providers?.["custom-models-custom-local"]?.baseUrl).toBe("https://models.custom.local/v1");
      expect(cfg.models?.providers?.["custom-models-custom-local"]?.api).toBe("openai-completions");
      expect(cfg.agents?.defaults?.model?.primary).toBe("custom-models-custom-local/local-large");
    });
  });

  it("uses CUSTOM_API_KEY env fallback for non-interactive custom provider auth", async () => {
    await withOnboardEnv("player-one-onboard-custom-provider-env-fallback-", async ({ configPath, runtime }) => {
      process.env.CUSTOM_API_KEY = "custom-env-key"; // pragma: allowlist secret
      await runCustomLocalNonInteractive(runtime);
      await expectCustomLocalKey(configPath, "custom-env-key");
    });
  });

  it("imports CUSTOM_API_KEY's key for non-interactive custom provider auth in ref mode", async () => {
    await withOnboardEnv("player-one-onboard-custom-provider-env-ref-", async ({ configPath, runtime }) => {
      process.env.CUSTOM_API_KEY = "custom-env-key"; // pragma: allowlist secret
      await runCustomLocalNonInteractive(runtime, {
        secretInputMode: "ref", // pragma: allowlist secret
      });
      // A profile that only references the environment is no connection
      // (operator, 2026-11-13): the variable's key is imported.
      await expectCustomLocalKey(configPath, "custom-env-key");
    });
  });

  it("fails fast for custom provider ref mode when --custom-api-key is set but CUSTOM_API_KEY env is missing", async () => {
    await withOnboardEnv("player-one-onboard-custom-provider-ref-flag-", async ({ runtime }) => {
      const providedSecret = "custom-inline-key-should-not-leak"; // pragma: allowlist secret
      await withEnvAsync({ CUSTOM_API_KEY: undefined }, async () => {
        let thrown: Error | undefined;
        try {
          await runCustomLocalNonInteractive(runtime, {
            secretInputMode: "ref", // pragma: allowlist secret
            customApiKey: providedSecret,
          });
        } catch (error) {
          thrown = error as Error;
        }
        expect(thrown).toBeDefined();
        const message = thrown?.message ?? "";
        expect(message).toContain(
          "--custom-api-key cannot be used with --secret-input-mode ref unless CUSTOM_API_KEY is set in env.",
        );
        expect(message).toContain(
          "Set CUSTOM_API_KEY in env and omit --custom-api-key, or use --secret-input-mode plaintext.",
        );
        expect(message).not.toContain(providedSecret);
      });
    });
  });

  it("uses matching profile fallback for non-interactive custom provider auth", async () => {
    await withOnboardEnv("player-one-onboard-custom-provider-profile-fallback-", async ({ configPath, runtime }) => {
      await upsertAuthProfile({
        profileId: `${CUSTOM_LOCAL_PROVIDER_ID}:default`,
        credential: {
          type: "api_key",
          provider: CUSTOM_LOCAL_PROVIDER_ID,
          key: "custom-profile-key",
        },
      });
      await runCustomLocalNonInteractive(runtime);
      await expectCustomLocalKey(configPath, "custom-profile-key");
    });
  });

  it("fails custom provider auth when compatibility is invalid", async () => {
    await withOnboardEnv("player-one-onboard-custom-provider-invalid-compat-", async ({ runtime }) => {
      await expect(
        runNonInteractiveSetupWithDefaults(runtime, {
          authChoice: "custom-api-key",
          customBaseUrl: "https://models.custom.local/v1",
          customModelId: "local-large",
          customCompatibility: "xmlrpc",
          skipSkills: true,
        }),
      ).rejects.toThrow('Invalid --custom-compatibility (use "openai" or "anthropic").');
    });
  });

  it("fails custom provider auth when explicit provider id is invalid", async () => {
    await withOnboardEnv("player-one-onboard-custom-provider-invalid-id-", async ({ runtime }) => {
      await expect(
        runNonInteractiveSetupWithDefaults(runtime, {
          authChoice: "custom-api-key",
          customBaseUrl: "https://models.custom.local/v1",
          customModelId: "local-large",
          customProviderId: "!!!",
          skipSkills: true,
        }),
      ).rejects.toThrow(
        "Invalid custom provider config: Custom provider ID must include letters, numbers, or hyphens.",
      );
    });
  });

  it("fails inferred custom auth when required flags are incomplete", async () => {
    await withOnboardEnv("player-one-onboard-custom-provider-missing-required-", async ({ runtime }) => {
      await expect(
        runNonInteractiveSetupWithDefaults(runtime, {
          customApiKey: "custom-test-key", // pragma: allowlist secret
          skipSkills: true,
        }),
      ).rejects.toThrow('Auth choice "custom-api-key" requires a base URL and model ID.');
    });
  });
});
