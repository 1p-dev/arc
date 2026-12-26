import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { resolveApiKeyForProfile } from "../../agents/auth-profiles/oauth.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  saveAuthProfileStore,
} from "../../agents/auth-profiles/store.js";
import { accountProbeDeps, probeProviderAccount } from "../../agents/providers/account-probe.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../../agents/providers/virtual-account-adapter.js";

const DIRECT = "anthropic:direct";
const ROUTED = "anthropic:via:cliproxy:a1";
const DIRECT_KEY = "direct-test-value"; // secret-scan-ok: inert unit fixture
const ROUTER_KEY = "router-test-value"; // secret-scan-ok: inert unit fixture

vi.mock("../../agents/model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/model-catalog.js")>()),
  loadModelCatalog: async () => [
    { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { provider: "anthropic", id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
  ],
}));

/** The token exchange, which never leaves the test. */
const refreshSignIn = vi.hoisted(() => vi.fn());
vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  refreshProviderOAuthCredentialWithPlugin: refreshSignIn,
  formatProviderAuthProfileApiKeyWithPlugin: () => undefined,
  buildProviderAuthDoctorHintWithPlugin: async () => undefined,
}));

const { runAuthProbes } = await import("./list.probe.js");

const realDeps = { ...accountProbeDeps };
const completeSimple = vi.fn();
let agentDir = "";

/** Two accounts of one provider: a direct key, and a router's account that serves only `servedModels`. */
function saveAccounts(servedModels: string[]): void {
  saveAuthProfileStore(
    {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
        [DIRECT]: { type: "api_key", provider: "anthropic", key: DIRECT_KEY },
        [ROUTED]: {
          type: "api_key",
          provider: "anthropic",
          key: ROUTER_KEY,
          accountKind: "subscription",
          servedModels,
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "sample.json",
            label: "CLIProxyAPI",
          },
        },
      },
    },
    agentDir,
  );
  clearRuntimeAuthProfileStoreSnapshots();
}

const check = (profileIds: string[]) =>
  runAuthProbes({
    cfg: {},
    providers: ["anthropic"],
    modelCandidates: ["anthropic/claude-sonnet-4-6"],
    options: { profileIds, timeoutMs: 5_000, concurrency: 1, maxTokens: 16 },
  });

/** The model and key of each call sent. */
const sent = () => completeSimple.mock.calls.map(([model, , options]) => ({ model: model.id, apiKey: options.apiKey })); // secret-scan-ok: copies a variable, no key

describe("the account check asks only the account it names", () => {
  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-named-account-"));
    vi.stubEnv("PLAYER_ONE_STATE_DIR", agentDir);
    vi.stubEnv("PLAYER_ONE_AGENT_DIR", agentDir);
    clearVirtualAccountAdaptersForTests();
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
    completeSimple.mockReset().mockResolvedValue({ stopReason: "stop", content: [] });
    refreshSignIn.mockReset().mockRejectedValue(new Error("HTTP 503 from token endpoint"));
    // The key lookup is the real one; only the model row and the call itself stand in.
    Object.assign(accountProbeDeps, {
      discoverAuthStorage: () => ({}),
      discoverModels: async () => ({}),
      resolveModelWithRegistry: ({ provider, modelId }: { provider: string; modelId: string }) => ({
        provider,
        id: modelId,
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
      }),
      prepareProviderRuntimeAuth: async () => undefined,
      prepareModelForSimpleCompletion: ({ model }: { model: unknown }) => model,
      completeSimple,
    });
  });

  afterEach(() => {
    Object.assign(accountProbeDeps, realDeps);
    clearVirtualAccountAdaptersForTests();
    vi.unstubAllEnvs();
    clearRuntimeAuthProfileStoreSnapshots();
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("tests a router account on a model it serves, with its own key", async () => {
    saveAccounts(["claude-haiku-5-5"]);

    const { results } = await check([ROUTED]);

    expect(sent()).toEqual([{ model: "claude-haiku-5-5", apiKey: ROUTER_KEY }]);
    expect(results).toMatchObject([{ profileId: ROUTED, model: "anthropic/claude-haiku-5-5", status: "ok" }]);
  });

  it("sends nothing for a router account that serves no known model", async () => {
    saveAccounts(["claude-of-another-list"]);

    const { results } = await check([ROUTED]);

    expect(sent()).toEqual([]);
    expect(results).toMatchObject([{ profileId: ROUTED, status: "no_model", reasonCode: "no_model" }]);
  });

  it("keeps the configured model for an account that serves it", async () => {
    saveAccounts(["claude-haiku-5-5"]);

    const { results } = await check([DIRECT]);

    expect(sent()).toEqual([{ model: "claude-sonnet-4-6", apiKey: DIRECT_KEY }]);
    expect(results).toMatchObject([{ profileId: DIRECT, model: "anthropic/claude-sonnet-4-6", status: "ok" }]);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "sends nothing for an expired sign-in that cannot be refreshed, and uses no other sign-in",
    async () => {
      const signIn = (access: string, expires: number) =>
        ({ type: "oauth", provider: "anthropic", access, refresh: `${access}-refresh`, expires }) as const;
      saveAuthProfileStore(
        {
          version: 1,
          profiles: {
            "anthropic:default": signIn("expired-test-value", Date.now() - 60_000),
            "anthropic:second": signIn("second-test-value", Date.now() + 3_600_000),
          },
        },
        agentDir,
      );
      clearRuntimeAuthProfileStoreSnapshots();

      const { results } = await check(["anthropic:default"]);

      expect(refreshSignIn).toHaveBeenCalledTimes(1);
      expect(sent()).toEqual([]);
      expect(results).toHaveLength(1);
      expect(results[0]?.profileId).toBe("anthropic:default");
      expect(results[0]?.status).not.toBe("ok");

      // An ordinary turn still moves from the old default sign-in to the one that replaced it.
      await expect(
        resolveApiKeyForProfile({
          store: ensureAuthProfileStore(agentDir),
          profileId: "anthropic:default",
          agentDir,
        }),
      ).resolves.toMatchObject({ apiKey: "second-test-value" }); // secret-scan-ok: inert unit fixture
    },
  );

  it("ends a test on a model the account does not serve, and asks no other account", async () => {
    saveAccounts(["claude-haiku-5-5"]);

    const result = await probeProviderAccount({
      config: {},
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      profileId: ROUTED,
      timeoutMs: 5_000,
      maxTokens: 16,
    });

    expect(sent()).toEqual([]);
    expect(result).toMatchObject({
      profileId: ROUTED,
      status: "unknown",
      reason: "model_unavailable_on_account",
      error: `${ROUTED} does not serve anthropic/claude-sonnet-4-6.`,
    });
  });
});
