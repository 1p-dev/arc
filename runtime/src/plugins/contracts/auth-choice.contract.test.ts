import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAuthTestLifecycle,
  createExitThrowingRuntime,
  createWizardPrompter,
  readAuthProfilesForAgent,
  requirePlayerOneCodingAgentDir,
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

type ResolvePluginProviders = typeof import("../../plugins/provider-auth-choice.runtime.js").resolvePluginProviders;
type ResolveProviderPluginChoice =
  typeof import("../../plugins/provider-auth-choice.runtime.js").resolveProviderPluginChoice;
type RunProviderModelSelectedHook =
  typeof import("../../plugins/provider-auth-choice.runtime.js").runProviderModelSelectedHook;
const loginMiniMaxPortalOAuthMock = vi.hoisted(() => vi.fn());
const githubCopilotLoginCommandMock = vi.hoisted(() => vi.fn());
const resolvePluginProvidersMock = vi.hoisted(() => vi.fn<ResolvePluginProviders>(() => []));
const resolveProviderPluginChoiceMock = vi.hoisted(() => vi.fn<ResolveProviderPluginChoice>());
const runProviderModelSelectedHookMock = vi.hoisted(() => vi.fn<RunProviderModelSelectedHook>(async () => {}));
import minimaxPlugin from "../../../extensions/minimax/index.js";
import { MINIMAX_BASE_URL } from "../../../extensions/minimax/provider-catalog.js";
import { realCatalogue } from "../../../test/helpers/models.js";

// Keep auth-store writes inside the temp PLAYER_ONE_AGENT_DIR: single-store is the
// system default and would auto-detect ON from the dev machine's real ~/.1p
// state, redirecting reads/writes to the canonical HOME store. Set before the first
// path resolution (the decision is memoised per-process). Mirrors the sibling
// auth-store tests (e.g. provider-usage.auth.normalizes-keys.test.ts).
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

vi.mock("../../../extensions/minimax/oauth.js", () => ({
  loginMiniMaxPortalOAuth: loginMiniMaxPortalOAuthMock,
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
  const lifecycle = createAuthTestLifecycle(["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AGENT_DIR", "PI_CODING_AGENT_DIR"]);
  let activeStateDir: string | null = null;

  async function setupTempState() {
    if (activeStateDir) {
      await lifecycle.cleanup();
    }
    const env = await setupAuthTestEnv("player-one-provider-auth-choice-");
    activeStateDir = env.stateDir;
    lifecycle.setStateDir(env.stateDir);
  }

  beforeEach(() => {
    resolvePluginProvidersMock.mockReset();
    resolvePluginProvidersMock.mockReturnValue(uniqueProviderContractProviders);
    resolveProviderPluginChoiceMock.mockReset();
    resolveProviderPluginChoiceMock.mockImplementation(({ providers, choice }) => {
      const provider = providers.find((entry) =>
        entry.auth.some((method) => buildProviderPluginMethodChoice(entry.id, method.id) === choice),
      );
      if (!provider) {
        return null;
      }
      const method =
        provider.auth.find((entry) => buildProviderPluginMethodChoice(provider.id, entry.id) === choice) ?? null;
      return method ? { provider, method } : null;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    loginMiniMaxPortalOAuthMock.mockReset();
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
    const pluginFallbackScenarios = ["github-copilot", "minimax-portal", "modelstudio", "ollama"].map((providerId) => {
      const provider = requireProviderContractProvider(providerId);
      return {
        authChoice: buildProviderPluginMethodChoice(provider.id, provider.auth[0]?.id ?? "default"),
        expectedProvider: provider.id,
      };
    });

    for (const scenario of pluginFallbackScenarios) {
      resolvePluginProvidersMock.mockClear();
      await expect(resolvePreferredProviderForAuthChoice({ choice: scenario.authChoice })).resolves.toBe(
        scenario.expectedProvider,
      );
      expect(resolvePluginProvidersMock).toHaveBeenCalled();
    }

    resolvePluginProvidersMock.mockClear();
    await expect(resolvePreferredProviderForAuthChoice({ choice: "unknown" })).resolves.toBe(undefined);
    expect(resolvePluginProvidersMock).toHaveBeenCalled();
  });

  // MiniMax's Token Plan sign-in stands for any bundled OAuth method here: the
  // cases test the shared helper (vault storage, profile allocation, deferred
  // defaults), not MiniMax.
  function minimaxOAuthMethod() {
    const provider = requireProvider(registerProviders(minimaxPlugin), "minimax-portal");
    const method = provider.auth.find((entry) => entry.id === "oauth");
    if (!method) {
      throw new Error("minimax-portal oauth method missing");
    }
    return method;
  }

  it("runs an OAuth sign-in through the shared plugin auth-method helper", async () => {
    await setupTempState();
    const method = minimaxOAuthMethod();
    loginMiniMaxPortalOAuthMock.mockResolvedValueOnce({
      access: "access-token",
      refresh: "refresh-token",
      expires: 1_700_000_000_000,
    });

    const note = vi.fn(async () => {});
    const result = await runProviderPluginAuthMethod({
      config: {},
      prompter: createWizardPrompter({ note }),
      runtime: createExitThrowingRuntime(),
      method,
      allowSecretRefPrompt: false,
    });

    expect(result.config.auth?.profiles?.["minimax-portal:default"]).toMatchObject({
      provider: "minimax-portal",
      mode: "oauth",
    });
    expect(result.config.models?.providers?.["minimax-portal"]).toMatchObject({
      baseUrl: MINIMAX_BASE_URL,
      models: [],
    });
    expect(result.defaultModel).toBe(realCatalogue.recommended("minimax-portal").ref);
    expect(note).toHaveBeenCalledWith(expect.stringContaining("Reconnect MiniMax OAuth"), "Provider notes");

    const stored = await readAuthProfilesForAgent<{ profiles?: Record<string, StoredAuthProfile> }>(
      requirePlayerOneCodingAgentDir(),
    );
    expect(stored.profiles?.["minimax-portal:default"]).toMatchObject({
      type: "oauth",
      provider: "minimax-portal",
      oauthRef: { source: "vault", provider: "player-one" },
    });
  });

  it("keeps two identity-less OAuth sign-ins in separate profiles", async () => {
    await setupTempState();
    const method = minimaxOAuthMethod();
    loginMiniMaxPortalOAuthMock
      .mockResolvedValueOnce({
        access: "access-first",
        refresh: "refresh-first",
        expires: 1_700_000_000_000,
      })
      .mockResolvedValueOnce({
        access: "access-second",
        refresh: "refresh-second",
        expires: 1_700_000_100_000,
      });

    const first = await runProviderPluginAuthMethod({
      config: {},
      prompter: createWizardPrompter({}),
      runtime: createExitThrowingRuntime(),
      method,
      allowSecretRefPrompt: false,
    });
    const second = await runProviderPluginAuthMethod({
      config: first.config,
      prompter: createWizardPrompter({}),
      runtime: createExitThrowingRuntime(),
      method,
      allowSecretRefPrompt: false,
    });

    // The first sign-in keeps `:default`; the second gets a random opaque id, so read it back.
    const profileIds = Object.keys(second.config.auth?.profiles ?? {});
    expect(profileIds).toHaveLength(2);
    expect(profileIds).toContain("minimax-portal:default");
    const secondProfileId = profileIds.find((profileId) => profileId !== "minimax-portal:default") ?? "";
    expect(secondProfileId).toMatch(/^minimax-portal:acct-[0-9a-f]{8}$/);
    expect(second.config.auth?.profiles).toMatchObject({
      "minimax-portal:default": { provider: "minimax-portal", mode: "oauth" },
      [secondProfileId]: { provider: "minimax-portal", mode: "oauth" },
    });
    const stored = await readAuthProfilesForAgent<{
      profiles?: Record<string, StoredAuthProfile>;
    }>(requirePlayerOneCodingAgentDir());
    expect(stored.profiles?.["minimax-portal:default"]).toMatchObject({
      provider: "minimax-portal",
      oauthRef: { source: "vault", provider: "player-one" },
    });
    expect(stored.profiles?.[secondProfileId]).toMatchObject({
      provider: "minimax-portal",
      oauthRef: { source: "vault", provider: "player-one" },
    });
    const firstCredential = stored.profiles?.["minimax-portal:default"] as OAuthCredential;
    const secondCredential = stored.profiles?.[secondProfileId] as OAuthCredential; // secret-scan-ok: a lookup, not a value
    await expect(
      resolveOAuthProfileCredential({
        profileId: "minimax-portal:default",
        credential: firstCredential,
      }),
    ).resolves.toMatchObject({ access: "access-first", refresh: "refresh-first" });
    await expect(
      resolveOAuthProfileCredential({
        profileId: secondProfileId,
        credential: secondCredential,
      }),
    ).resolves.toMatchObject({ access: "access-second", refresh: "refresh-second" });
  });

  it("returns an OAuth sign-in's default model for deferred callers", async () => {
    await setupTempState();
    const method = minimaxOAuthMethod();
    loginMiniMaxPortalOAuthMock.mockResolvedValueOnce({
      access: "access-token",
      refresh: "refresh-token",
      expires: 1_700_000_000_000,
    });

    const result = await runProviderPluginAuthMethod({
      config: {},
      prompter: createWizardPrompter({}),
      runtime: createExitThrowingRuntime(),
      method,
      allowSecretRefPrompt: false,
    });

    expect(githubCopilotLoginCommandMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      config: {
        auth: {
          profiles: {
            "minimax-portal:default": {
              provider: "minimax-portal",
              mode: "oauth",
            },
          },
        },
        models: {
          providers: {
            "minimax-portal": {
              baseUrl: MINIMAX_BASE_URL,
              models: [],
            },
          },
        },
      },
      defaultModel: realCatalogue.recommended("minimax-portal").ref,
    });

    const stored = await readAuthProfilesForAgent<{
      profiles?: Record<string, StoredAuthProfile>;
    }>(requirePlayerOneCodingAgentDir());
    expect(stored.profiles?.["minimax-portal:default"]).toMatchObject({
      type: "oauth",
      provider: "minimax-portal",
      oauthRef: { source: "vault", provider: "player-one" },
    });
  });
});
