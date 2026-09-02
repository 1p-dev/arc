import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAuthTestLifecycle,
  createExitThrowingRuntime,
  createWizardPrompter,
  readAuthProfilesForAgent,
  requireEasyCodingAgentDir,
  setupAuthTestEnv,
} from "../../../test/helpers/auth-wizard.js";
import { resolveOAuthProfileCredential } from "../../agents/auth-profiles/profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import type { OAuthCredential } from "../../agents/auth-profiles/types.js";
import { resolvePreferredProviderForAuthChoice } from "../../plugins/provider-auth-choice-preference.js";
import { runProviderPluginAuthMethod } from "../../plugins/provider-auth-choice.js";
import { buildProviderPluginMethodChoice } from "../provider-wizard.js";
import { requireProviderContractProvider, uniqueProviderContractProviders } from "./registry.js";
import { registerProviders, requireProvider } from "./testkit.js";

type ResolvePluginProviders =
  typeof import("../../plugins/provider-auth-choice.runtime.js").resolvePluginProviders;
type ResolveProviderPluginChoice =
  typeof import("../../plugins/provider-auth-choice.runtime.js").resolveProviderPluginChoice;
type RunProviderModelSelectedHook =
  typeof import("../../plugins/provider-auth-choice.runtime.js").runProviderModelSelectedHook;
const loginQwenPortalOAuthMock = vi.hoisted(() => vi.fn());
const githubCopilotLoginCommandMock = vi.hoisted(() => vi.fn());
const resolvePluginProvidersMock = vi.hoisted(() => vi.fn<ResolvePluginProviders>(() => []));
const resolveProviderPluginChoiceMock = vi.hoisted(() => vi.fn<ResolveProviderPluginChoice>());
const runProviderModelSelectedHookMock = vi.hoisted(() =>
  vi.fn<RunProviderModelSelectedHook>(async () => {}),
);
import qwenPortalPlugin from "../../../extensions/qwen-portal-auth/index.js";

// Keep auth-store writes inside the temp OPENCLAW_AGENT_DIR: single-store is the
// system default and would auto-detect ON from the dev machine's real ~/.openclaw
// state, redirecting reads/writes to the canonical HOME store. Set before the first
// path resolution (the decision is memoised per-process). Mirrors the sibling
// auth-store tests (e.g. provider-usage.auth.normalizes-keys.test.ts).
process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";

vi.mock("../../../extensions/qwen-portal-auth/oauth.js", () => ({
  loginQwenPortalOAuth: loginQwenPortalOAuthMock,
}));
vi.mock("../../../extensions/github-copilot/login.js", () => ({
  githubCopilotLoginCommand: githubCopilotLoginCommandMock,
}));
vi.mock("../../plugins/provider-auth-choice.runtime.js", () => ({
  resolvePluginProviders: resolvePluginProvidersMock,
  resolveProviderPluginChoice: resolveProviderPluginChoiceMock,
  runProviderModelSelectedHook: runProviderModelSelectedHookMock,
}));

type StoredAuthProfile = {
  type?: string;
  provider?: string;
  access?: string;
  refresh?: string;
  key?: string;
  token?: string;
  oauthRef?: { source: string; provider: string; id: string };
};

describe("provider auth-choice contract", () => {
  const lifecycle = createAuthTestLifecycle([
    "EASY_STATE_DIR",
    "OPENCLAW_AGENT_DIR",
    "PI_CODING_AGENT_DIR",
  ]);
  let activeStateDir: string | null = null;

  async function setupTempState() {
    if (activeStateDir) {
      await lifecycle.cleanup();
    }
    const env = await setupAuthTestEnv("openclaw-provider-auth-choice-");
    activeStateDir = env.stateDir;
    lifecycle.setStateDir(env.stateDir);
  }

  beforeEach(() => {
    resolvePluginProvidersMock.mockReset();
    resolvePluginProvidersMock.mockReturnValue(uniqueProviderContractProviders);
    resolveProviderPluginChoiceMock.mockReset();
    resolveProviderPluginChoiceMock.mockImplementation(({ providers, choice }) => {
      const provider = providers.find((entry) =>
        entry.auth.some(
          (method) => buildProviderPluginMethodChoice(entry.id, method.id) === choice,
        ),
      );
      if (!provider) {
        return null;
      }
      const method =
        provider.auth.find(
          (entry) => buildProviderPluginMethodChoice(provider.id, entry.id) === choice,
        ) ?? null;
      return method ? { provider, method } : null;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    loginQwenPortalOAuthMock.mockReset();
    githubCopilotLoginCommandMock.mockReset();
    resolvePluginProvidersMock.mockReset();
    resolvePluginProvidersMock.mockReturnValue([]);
    resolveProviderPluginChoiceMock.mockReset();
    resolveProviderPluginChoiceMock.mockReturnValue(null);
    runProviderModelSelectedHookMock.mockReset();
    clearRuntimeAuthProfileStoreSnapshots();
    await lifecycle.cleanup();
    activeStateDir = null;
  });

  it("maps provider-plugin choices through the shared preferred-provider fallback resolver", async () => {
    const pluginFallbackScenarios = [
      "github-copilot",
      "qwen-portal",
      "minimax-portal",
      "modelstudio",
      "ollama",
    ].map((providerId) => {
      const provider = requireProviderContractProvider(providerId);
      return {
        authChoice: buildProviderPluginMethodChoice(provider.id, provider.auth[0]?.id ?? "default"),
        expectedProvider: provider.id,
      };
    });

    for (const scenario of pluginFallbackScenarios) {
      resolvePluginProvidersMock.mockClear();
      await expect(
        resolvePreferredProviderForAuthChoice({ choice: scenario.authChoice }),
      ).resolves.toBe(scenario.expectedProvider);
      expect(resolvePluginProvidersMock).toHaveBeenCalled();
    }

    resolvePluginProvidersMock.mockClear();
    await expect(resolvePreferredProviderForAuthChoice({ choice: "unknown" })).resolves.toBe(
      undefined,
    );
    expect(resolvePluginProvidersMock).toHaveBeenCalled();
  });

  it("runs qwen portal auth through the shared plugin auth-method helper", async () => {
    await setupTempState();
    const qwenProvider = requireProvider(registerProviders(qwenPortalPlugin), "qwen-portal");
    loginQwenPortalOAuthMock.mockResolvedValueOnce({
      access: "access-token",
      refresh: "refresh-token",
      expires: 1_700_000_000_000,
      resourceUrl: "portal.qwen.ai",
    });

    const note = vi.fn(async () => {});
    const result = await runProviderPluginAuthMethod({
      config: {},
      prompter: createWizardPrompter({ note }),
      runtime: createExitThrowingRuntime(),
      method: qwenProvider.auth[0],
      allowSecretRefPrompt: false,
    });

    expect(result.config.auth?.profiles?.["qwen-portal:default"]).toMatchObject({
      provider: "qwen-portal",
      mode: "oauth",
    });
    expect(result.config.models?.providers?.["qwen-portal"]).toMatchObject({
      baseUrl: "https://portal.qwen.ai/v1",
      models: [],
    });
    expect(result.config.agents?.defaults?.models).toMatchObject({
      "qwen-portal/coder-model": { alias: "qwen" },
      "qwen-portal/vision-model": {},
    });
    expect(result.defaultModel).toBe("qwen-portal/coder-model");
    expect(note).toHaveBeenCalledWith(
      expect.stringContaining("Qwen OAuth tokens auto-refresh."),
      "Provider notes",
    );

    const stored = await readAuthProfilesForAgent<{ profiles?: Record<string, StoredAuthProfile> }>(
      requireEasyCodingAgentDir(),
    );
    expect(stored.profiles?.["qwen-portal:default"]).toMatchObject({
      type: "oauth",
      provider: "qwen-portal",
      oauthRef: { source: "vault", provider: "easy" },
    });
  });

  it("keeps two identity-less qwen logins in separate profiles", async () => {
    await setupTempState();
    const qwenProvider = requireProvider(registerProviders(qwenPortalPlugin), "qwen-portal");
    loginQwenPortalOAuthMock
      .mockResolvedValueOnce({
        access: "access-first",
        refresh: "refresh-first",
        expires: 1_700_000_000_000,
        resourceUrl: "portal.qwen.ai",
      })
      .mockResolvedValueOnce({
        access: "access-second",
        refresh: "refresh-second",
        expires: 1_700_000_100_000,
        resourceUrl: "portal.qwen.ai",
      });

    const first = await runProviderPluginAuthMethod({
      config: {},
      prompter: createWizardPrompter({}),
      runtime: createExitThrowingRuntime(),
      method: qwenProvider.auth[0],
      allowSecretRefPrompt: false,
    });
    const second = await runProviderPluginAuthMethod({
      config: first.config,
      prompter: createWizardPrompter({}),
      runtime: createExitThrowingRuntime(),
      method: qwenProvider.auth[0],
      allowSecretRefPrompt: false,
    });

    expect(second.config.auth?.profiles).toMatchObject({
      "qwen-portal:default": { provider: "qwen-portal", mode: "oauth" },
      "qwen-portal:account-2": { provider: "qwen-portal", mode: "oauth" },
    });
    const stored = await readAuthProfilesForAgent<{
      profiles?: Record<string, StoredAuthProfile>;
    }>(requireEasyCodingAgentDir());
    expect(stored.profiles?.["qwen-portal:default"]).toMatchObject({
      provider: "qwen-portal",
      oauthRef: { source: "vault", provider: "easy" },
    });
    expect(stored.profiles?.["qwen-portal:account-2"]).toMatchObject({
      provider: "qwen-portal",
      oauthRef: { source: "vault", provider: "easy" },
    });
    const firstCredential = stored.profiles?.["qwen-portal:default"] as OAuthCredential;
    const secondCredential = stored.profiles?.["qwen-portal:account-2"] as OAuthCredential;
    await expect(
      resolveOAuthProfileCredential({
        profileId: "qwen-portal:default",
        credential: firstCredential,
      }),
    ).resolves.toMatchObject({ access: "access-first", refresh: "refresh-first" });
    await expect(
      resolveOAuthProfileCredential({
        profileId: "qwen-portal:account-2",
        credential: secondCredential,
      }),
    ).resolves.toMatchObject({ access: "access-second", refresh: "refresh-second" });
  });

  it("returns qwen portal default-model overrides for deferred callers", async () => {
    await setupTempState();
    const qwenProvider = requireProvider(registerProviders(qwenPortalPlugin), "qwen-portal");
    loginQwenPortalOAuthMock.mockResolvedValueOnce({
      access: "access-token",
      refresh: "refresh-token",
      expires: 1_700_000_000_000,
      resourceUrl: "portal.qwen.ai",
    });

    const result = await runProviderPluginAuthMethod({
      config: {},
      prompter: createWizardPrompter({}),
      runtime: createExitThrowingRuntime(),
      method: qwenProvider.auth[0],
      allowSecretRefPrompt: false,
    });

    expect(githubCopilotLoginCommandMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      config: {
        agents: {
          defaults: {
            models: {
              "qwen-portal/coder-model": {
                alias: "qwen",
              },
              "qwen-portal/vision-model": {},
            },
          },
        },
        auth: {
          profiles: {
            "qwen-portal:default": {
              provider: "qwen-portal",
              mode: "oauth",
            },
          },
        },
        models: {
          providers: {
            "qwen-portal": {
              baseUrl: "https://portal.qwen.ai/v1",
              models: [],
            },
          },
        },
      },
      defaultModel: "qwen-portal/coder-model",
    });

    const stored = await readAuthProfilesForAgent<{
      profiles?: Record<string, StoredAuthProfile>;
    }>(requireEasyCodingAgentDir());
    expect(stored.profiles?.["qwen-portal:default"]).toMatchObject({
      type: "oauth",
      provider: "qwen-portal",
      oauthRef: { source: "vault", provider: "easy" },
    });
  });
});
