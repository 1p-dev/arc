import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AVAILABILITY_REASON_CODES } from "../../canon/availability-verdict.js";
import {
  setProviderExtensionInstalledResolver,
  setProviderExtensionInstalledStateResolver,
} from "../../canon/provider-extension-installed.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { syncAdapterAccounts } from "../auth-profiles/adapter-sync.js";
import { __testing as oauthFailureTesting } from "../auth-profiles/oauth-refresh-failure.js";
import { resolveApiKeyForProfile } from "../auth-profiles/oauth.js";
import {
  isVirtualConnectionUnreachable,
  resolveAuthProfileEligibility,
  resolveAuthProfileOrder,
  resolveAuthProfileOrderForUse,
} from "../auth-profiles/order.js";
import { refreshProviderOAuthProfile } from "../auth-profiles/provider-refresh.js";
import { selectAuthProfile } from "../auth-profiles/select.js";
import { resolveSessionAuthProfileOverride } from "../auth-profiles/session-override.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore, OAuthCredential, VirtualAccountCredential } from "../auth-profiles/types.js";
import { getApiKeyForModel, resolveApiKeyForProvider } from "../model-auth.js";
import { ProviderOAuthRefreshNotSupportedError } from "../provider-oauth-refresh.js";
import { SignInDestinationRefusedError } from "../providers/sign-in-destination.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { registerVirtualAccountProviders } from "../providers/virtual-account-models.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { _routerInternals, autoProvidersInRoutingOrder, flushRouterCaches, resolveRoute } from "../routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import { evaluateAvailability } from "./evaluate.js";

const exchangeMock = vi.hoisted(() => ({
  exchangeProviderOAuthCredential: vi.fn(),
}));

vi.mock("../provider-oauth-refresh.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../provider-oauth-refresh.js")>();
  return {
    ...actual,
    exchangeProviderOAuthCredential: (...args: unknown[]) => exchangeMock.exchangeProviderOAuthCredential(...args),
  };
});

vi.mock("../../plugins/provider-runtime.runtime.js", () => ({
  formatProviderAuthProfileApiKeyWithPlugin: async () => undefined,
}));

vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  formatProviderAuthProfileApiKeyWithPlugin: async () => undefined,
  readProviderPlacementProfileWithPlugin: () => undefined,
}));

const NOW = Date.parse("2026-12-05T12:00:00Z");

function makeStubCliProxyAdapter(healthy = true): VirtualAccountAdapter {
  return {
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({
      provider: "anthropic",
      displayName: "Anthropic",
      windows: [],
    }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: "cliproxy:default", status: 500 },
    }),
    connectionHealth: () =>
      healthy ? { healthy: true } : { healthy: false, reason: "connection_unreachable", until: NOW + 20_000 },
  };
}

function makeDirectOAuth(provider: string, overrides: Partial<OAuthCredential> = {}): OAuthCredential {
  return {
    type: "oauth",
    provider,
    access: `${provider}-cached-access-token`, // secret-scan-ok: inert unit fixture
    refresh: `${provider}-refresh-token`, // secret-scan-ok: inert unit fixture
    expires: NOW + 3_600_000,
    ...overrides,
  };
}

function makeViaAccount(overrides: Partial<VirtualAccountCredential> = {}): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: "anthropic",
    key: "cliproxy-client-key", // secret-scan-ok: inert unit fixture
    accountKind: "subscription",
    servedModels: ["claude-opus-5-5", "claude-sonnet-5-5"],
    servedKinds: ["chat"],
    display: { plan: "max", status: "active" },
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a1",
      ref: "auth_claude_1",
      label: "CLIProxyAPI",
    },
    ...overrides,
  };
}

describe("T-1205 Step 9: graceful absence, spillover protection, and VirtualAccountAdapter independence", () => {
  let tmpDir: string;
  let agentDir: string;
  let prevStateDir: string | undefined;
  let prevAgentDir: string | undefined;
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1205-graceful-absence-"));
    agentDir = path.join(tmpDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    process.env.PLAYER_ONE_AGENT_DIR = agentDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    setProvidersDbPathForTests(path.join(tmpDir, "providers.db"));
    flushRouterCaches();
    clearRuntimeAuthProfileStoreSnapshots();
    clearVirtualAccountAdaptersForTests();
    oauthFailureTesting.clearTerminalBlocks();
    exchangeMock.exchangeProviderOAuthCredential.mockReset();
    setProviderExtensionInstalledResolver(undefined);
  });

  afterEach(() => {
    setProviderExtensionInstalledResolver(undefined);
    clearVirtualAccountAdaptersForTests();
    oauthFailureTesting.clearTerminalBlocks();
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    _routerInternals.primedCatalogForTests = null;
    flushRouterCaches();
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevAgentDir === undefined) {
      delete process.env.PLAYER_ONE_AGENT_DIR;
    } else {
      process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
    }
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    setLoggerOverride(null);
    resetLogger();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("exposes extension_not_installed as the 17th canon AvailabilityReasonCode and evaluates it identically on Default Pool and named pools (Red-Alert 1)", () => {
    expect(AVAILABILITY_REASON_CODES).toContain("extension_not_installed");
    expect(AVAILABILITY_REASON_CODES).toHaveLength(20); // 17 plus the account-use switches' three (T-1206)

    // Unmount anthropic-subscription (oauth/token absent) while keeping bundled anthropic api_key installed.
    setProviderExtensionInstalledResolver((provider, credType) => {
      if (provider === "anthropic") {
        return credType === undefined || credType === "api_key";
      }
      if (provider === "openai-codex") {
        return false;
      }
      return true;
    });

    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:oauth": makeDirectOAuth("anthropic"),
        "openai-codex:default": makeDirectOAuth("openai-codex"),
      },
    };
    saveAuthProfileStore(store, agentDir);
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "openai-codex", type: "openai-codex", enabled: true, discovery: false }, "operator");
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:oauth", "openai-codex:default"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "studio",
      name: "Studio Pool",
      isDefault: false,
      accountOrder: ["anthropic:oauth", "openai-codex:default"],
      strategy: { kind: "inherit" },
    });
    _routerInternals.primedCatalogForTests = {
      known: new Set(["anthropic/claude-opus-5-5", "openai-codex/gpt-5.4"]),
      capabilities: new Map(),
      contextWindows: new Map(),
      inputs: new Map(),
      firstModelByProvider: new Map([
        ["anthropic", "claude-opus-5-5"],
        ["openai-codex", "gpt-5.4"],
      ]),
      signature: "graceful-absence-test",
    };
    writeRoutingTable({
      default: { models: ["anthropic/claude-opus-5-5@anthropic:oauth", "openai-codex/gpt-5.4"] },
    });
    flushRouterCaches();
    _routerInternals.primedCatalogForTests = {
      known: new Set(["anthropic/claude-opus-5-5", "openai-codex/gpt-5.4"]),
      capabilities: new Map(),
      contextWindows: new Map(),
      inputs: new Map(),
      firstModelByProvider: new Map([
        ["anthropic", "claude-opus-5-5"],
        ["openai-codex", "gpt-5.4"],
      ]),
      signature: "graceful-absence-test",
    };

    for (const poolId of ["default", "studio"] as const) {
      const verdict = evaluateAvailability(
        {
          kind: "chat",
          modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
          poolId,
          caller: "automatic",
          now: NOW,
        },
        { store, now: () => NOW },
      );
      expect(verdict.reason, `pool=${poolId}`).toBe("extension_not_installed");
      expect(verdict.automatic).toBe(false);
      expect(verdict.pickable).toBe(false);
      expect(verdict.enabled).toBe(false);
      expect(verdict.readyProfiles).toEqual([]);

      // Auto path blocks absent extensions identically on Default Pool and named pool.
      const auto = autoProvidersInRoutingOrder({} as PlayerOneConfig, {
        resolvedPool: { poolId, source: "session_explicit" },
      });
      expect(auto.pool?.id, `auto ran on pool=${poolId}`).toBe(poolId);
      expect(auto.routable({ provider: "anthropic", model: "claude-opus-5-5" }), `auto pool=${poolId}`).toBe(false);
      expect(auto.routable({ provider: "openai-codex", model: "gpt-5.4" }), `auto pool=${poolId}`).toBe(false);

      // Normal routing path also blocks absent extensions identically on Default Pool and named pool (zero .isDefault bypass).
      const route = resolveRoute({
        cfg: {} as PlayerOneConfig,
        context: { poolId, sessionPoolAssignedBy: "operator" },
      });
      expect(route.poolId, `route ran on pool=${poolId}`).toBe(poolId);
      expect(route.source, `route pool=${poolId}`).toBe("none");
      expect(route.primary, `route pool=${poolId}`).toBeUndefined();
    }
  });

  it("never poisons usageStats or terminalBlocks on unmount and restores immediately on remount without re-login (Red-Alert 2)", async () => {
    const expiredCred = makeDirectOAuth("anthropic", { expires: NOW - 60_000 });
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:oauth": expiredCred,
      },
    };
    saveAuthProfileStore(store, agentDir);

    // Extension unmounted: refresh fails with ProviderOAuthRefreshNotSupportedError if ever reached.
    setProviderExtensionInstalledResolver((provider, credType) =>
      provider === "anthropic" ? credType === undefined || credType === "api_key" : true,
    );
    exchangeMock.exchangeProviderOAuthCredential.mockRejectedValue(
      new ProviderOAuthRefreshNotSupportedError("anthropic"),
    );

    // 1. Reactive resolve must return null without calling exchange or writing terminal state.
    const reactive = await resolveApiKeyForProfile({
      cfg: {} as PlayerOneConfig,
      store,
      profileId: "anthropic:oauth",
      agentDir,
    });
    expect(reactive).toBeNull();
    expect(exchangeMock.exchangeProviderOAuthCredential).not.toHaveBeenCalled();

    // 2. Proactive / manual refresh must return { status: "extension_not_installed" } without mutating store.
    const proactive = await refreshProviderOAuthProfile({
      profileId: "anthropic:oauth",
      provider: "anthropic",
      source: "proactive_refresh",
      agentDir,
    });
    expect(proactive).toEqual({ status: "extension_not_installed" });
    expect(exchangeMock.exchangeProviderOAuthCredential).not.toHaveBeenCalled();

    // Verify zero usageStats / oauthRefreshFailure poisoning persisted on disk.
    const persistedAfterUnmount = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore;
    expect(persistedAfterUnmount.profiles["anthropic:oauth"]).toBeDefined();
    expect(persistedAfterUnmount.usageStats?.["anthropic:oauth"]?.oauthRefreshFailure).toBeUndefined();

    // 3. Re-mount extension: immediately refreshes and becomes ready without re-login!
    setProviderExtensionInstalledResolver(() => true);
    exchangeMock.exchangeProviderOAuthCredential.mockResolvedValue({
      access: "anthropic-fresh-access-after-remount", // secret-scan-ok: inert unit fixture
      refresh: "anthropic-fresh-refresh-after-remount", // secret-scan-ok: inert unit fixture
      expires: Date.now() + 3_600_000,
    });

    const restored = await resolveApiKeyForProfile({
      cfg: {} as PlayerOneConfig,
      store: persistedAfterUnmount,
      profileId: "anthropic:oauth",
      agentDir,
    });
    expect(restored?.apiKey).toBe("anthropic-fresh-access-after-remount");

    const postRemountStore = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore;
    const verdictAfterRemount = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
        caller: "automatic",
        now: Date.now(),
      },
      { store: postRemountStore, now: () => Date.now() },
    );
    expect(verdictAfterRemount.reason).toBe("ready");
    expect(verdictAfterRemount.readyProfiles).toEqual(["anthropic:oauth"]);
  });

  it("blocks cached OAuth token emission and paid API-key spillover on pinned subscription profiles while allowing unpinned approved API key use (Red-Alert 3 / Choice #3)", async () => {
    // Unmount anthropic-subscription while keeping anthropic api_key installed.
    setProviderExtensionInstalledResolver((provider, credType) =>
      provider === "anthropic" ? credType === undefined || credType === "api_key" : true,
    );

    const store: AuthProfileStore = {
      version: 1,
      accountYesSince: NOW - 10_000,
      profiles: {
        "anthropic:oauth": makeDirectOAuth("anthropic", { expires: Date.now() + 3_600_000 }),
        "anthropic:token": {
          type: "token",
          provider: "anthropic",
          token: "anthropic-setup-token", // secret-scan-ok: inert unit fixture
          expires: Date.now() + 3_600_000,
        },
        "anthropic:api": {
          type: "api_key",
          provider: "anthropic",
          key: "paid-anthropic-api-key", // secret-scan-ok: inert unit fixture
        },
      },
      accountPlace: {
        "anthropic:oauth": "routable",
        "anthropic:token": "routable",
        "anthropic:api": "routable",
      },
      accountYes: {
        "anthropic:api": { chat: { at: NOW - 5_000, by: "operator", via: "page", phrase: "pay_per_use" } },
      },
    };
    saveAuthProfileStore(store, agentDir);
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:oauth", "anthropic:token", "anthropic:api"],
      strategy: { kind: "inherit" },
    });

    // 1. Unexpired cached OAuth and token credentials must NEVER be emitted while extension is absent (oauth.ts:861).
    expect(
      await resolveApiKeyForProfile({
        cfg: {} as PlayerOneConfig,
        store,
        profileId: "anthropic:oauth",
        agentDir,
      }),
    ).toBeNull();
    expect(
      await resolveApiKeyForProfile({
        cfg: {} as PlayerOneConfig,
        store,
        profileId: "anthropic:token",
        agentDir,
      }),
    ).toBeNull();

    // 2. order.ts excludes absent-extension profiles from eligibility and candidate order.
    expect(
      resolveAuthProfileEligibility({
        store,
        provider: "anthropic",
        profileId: "anthropic:oauth",
        now: NOW,
      }),
    ).toEqual({ eligible: false, reasonCode: "extension_not_installed" });
    expect(
      resolveAuthProfileEligibility({
        store,
        provider: "anthropic",
        profileId: "anthropic:token",
        now: NOW,
      }),
    ).toEqual({ eligible: false, reasonCode: "extension_not_installed" });

    // 3. Pinned subscription chat (profileId / preferredProfile / user-named) MUST NEVER spill onto paid API key.
    for (const pinnedSub of ["anthropic:oauth", "anthropic:token"] as const) {
      await expect(
        resolveApiKeyForProvider({
          provider: "anthropic",
          profileId: pinnedSub,
          poolId: "default",
          store,
          agentDir,
        }),
      ).rejects.toMatchObject({ code: "extension_not_installed" });

      await expect(
        resolveApiKeyForProvider({
          provider: "anthropic",
          preferredProfile: pinnedSub,
          poolId: "default",
          store,
          agentDir,
        }),
      ).rejects.toMatchObject({ code: "extension_not_installed" });
    }

    const pinnedOrder = resolveAuthProfileOrder({
      store,
      provider: "anthropic",
      poolId: "default",
      routableFor: "chat",
      named: ["anthropic:oauth"],
      now: NOW,
    });
    expect(pinnedOrder).toEqual([]);

    const pinnedSelection = selectAuthProfile({
      store,
      provider: "anthropic",
      poolId: "default",
      preferredProfile: "anthropic:oauth",
      preferredSource: "user",
      routableFor: "chat",
      now: NOW,
    });
    expect(pinnedSelection.profileId).toBeUndefined();

    // 4. Unpinned chat MAY still use the accountYes-approved paid API key cleanly (Frank's Choice #3).
    const unpinnedOrder = resolveAuthProfileOrder({
      store,
      provider: "anthropic",
      poolId: "default",
      routableFor: "chat",
      now: NOW,
    });
    expect(unpinnedOrder).toEqual(["anthropic:api"]);

    const unpinnedResolved = await resolveApiKeyForProvider({
      provider: "anthropic",
      poolId: "default",
      routableFor: "chat",
      store,
      agentDir,
    });
    expect(unpinnedResolved.profileId).toBe("anthropic:api");
    expect(unpinnedResolved.apiKey).toBe("paid-anthropic-api-key");

    const unpinnedVerdict = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
        poolId: "default",
        caller: "automatic",
        now: NOW,
      },
      { store, now: () => NOW },
    );
    expect(unpinnedVerdict.reason).toBe("ready");
    expect(unpinnedVerdict.readyProfiles).toEqual(["anthropic:api"]);
    expect(unpinnedVerdict.accounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ profileId: "anthropic:oauth", status: "extension_not_installed" }),
        expect.objectContaining({ profileId: "anthropic:api", status: "ready" }),
      ]),
    );
  });

  it("keeps via:cliproxy accounts 100% ready when direct subscription extensions are unmounted, and guards all 3 !adapter paths + no-op adapter-sync when cliproxy itself is unmounted", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          key: "cliproxy-client-key", // secret-scan-ok: inert unit fixture
          keyRef: { source: "vault", provider: "player-one", id: "vault-cliproxy-key" },
        },
        "anthropic:oauth": makeDirectOAuth("anthropic"),
        "anthropic:via:cliproxy:a1": makeViaAccount(),
        "openai-codex:via:cliproxy:a6": makeViaAccount({
          provider: "openai-codex",
          servedModels: ["gpt-5.4"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a6",
            ref: "auth_codex_6",
            label: "CLIProxyAPI",
          },
        }),
      },
    };
    saveAuthProfileStore(store, agentDir);

    // Unmount direct anthropic-subscription AND direct openai-codex, while cliproxy adapter IS mounted.
    setProviderExtensionInstalledResolver((provider, credType) => {
      if (provider === "anthropic") {
        return credType === undefined || credType === "api_key";
      }
      if (provider === "openai-codex") {
        return false;
      }
      return true;
    });
    registerVirtualAccountAdapter(makeStubCliProxyAdapter(true));

    const claudeVia = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
        caller: "automatic",
        now: NOW,
      },
      { store, now: () => NOW },
    );
    expect(claudeVia.reason).toBe("ready");
    expect(claudeVia.readyProfiles).toEqual(["anthropic:via:cliproxy:a1"]);

    const codexVia = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "openai-codex", model: "gpt-5.4" },
        caller: "automatic",
        now: NOW,
      },
      { store, now: () => NOW },
    );
    expect(codexVia.reason).toBe("ready");
    expect(codexVia.readyProfiles).toEqual(["openai-codex:via:cliproxy:a6"]);

    // Now unmount the cliproxy extension itself (both in-memory adapter and manifest):
    clearVirtualAccountAdaptersForTests();
    setProviderExtensionInstalledResolver((provider, credType) => {
      if (provider === "anthropic") {
        return credType === undefined || credType === "api_key";
      }
      if (provider === "openai-codex" || provider === "cliproxy") {
        return false;
      }
      return true;
    });

    // 1. evaluate.ts:358 guard -> extension_not_installed.
    const claudeNoAdapter = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
        profileId: "anthropic:via:cliproxy:a1",
        caller: "automatic",
        now: NOW,
      },
      { store, now: () => NOW },
    );
    expect(claudeNoAdapter.reason).toBe("extension_not_installed");
    expect(claudeNoAdapter.automatic).toBe(false);
    expect(claudeNoAdapter.pickable).toBe(false);
    expect(claudeNoAdapter.readyProfiles).toEqual([]);

    // 2. order.ts:131 guard -> unreachable + ineligible.
    expect(isVirtualConnectionUnreachable(store, "anthropic:via:cliproxy:a1", NOW).unreachable).toBe(true);
    expect(
      resolveAuthProfileEligibility({
        store,
        provider: "anthropic",
        profileId: "anthropic:via:cliproxy:a1",
        now: NOW,
      }),
    ).toEqual({ eligible: false, reasonCode: "extension_not_installed" });

    // 3. virtual-account-models.ts:397 guard -> skips registering models for absent adapter.
    const registerProvider = vi.fn();
    registerVirtualAccountProviders({ registerProvider, getAll: () => [] }, store);
    expect(registerProvider).not.toHaveBeenCalled();

    // 4. adapter-sync strict no-op when adapter is unmounted (never wipes synced :via: profiles even with snapshots: []).
    const syncRes = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      snapshots: [],
      now: () => NOW,
    });
    expect(syncRes).toBeUndefined();
    const persistedAfterSync = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore;
    expect(persistedAfterSync.profiles["anthropic:via:cliproxy:a1"]).toBeDefined();
    expect(persistedAfterSync.profiles["openai-codex:via:cliproxy:a6"]).toBeDefined();
  });

  it("preserves user and auto session subscription pins without spilling or rewriting onto paid api_key", async () => {
    setProviderExtensionInstalledResolver((providerId, credType) => {
      if (providerId === "anthropic") {
        return credType === "api_key" || credType === undefined;
      }
      return true;
    });

    for (const apiApproved of [true, false]) {
      const store: AuthProfileStore = {
        version: 1,
        accountYesSince: NOW - 10_000,
        profiles: {
          "anthropic:sub": {
            type: "oauth",
            provider: "anthropic",
            access: "ant-live-access", // secret-scan-ok: inert fixture
            refresh: "ant-live-refresh", // secret-scan-ok: inert fixture
            expires: NOW + 3_600_000,
          },
          "anthropic:api": {
            type: "api_key",
            provider: "anthropic",
            key: "sk-ant-paid-key", // secret-scan-ok: inert fixture
          },
        },
        ...(apiApproved
          ? {
              accountYes: {
                "anthropic:api": {
                  chat: { by: "operator", at: NOW, via: "page", phrase: "pay_per_use" },
                },
              },
            }
          : {}),
        order: { anthropic: ["anthropic:sub", "anthropic:api"] },
      };
      saveAuthProfileStore(store, agentDir);
      clearRuntimeAuthProfileStoreSnapshots();

      for (const source of ["user", "auto"] as const) {
        const sessionKey = `agent:main:sub-${source}-${String(apiApproved)}`;
        const sessionEntry: SessionEntry = {
          sessionId: `sess-${source}`,
          updatedAt: NOW,
          authProfileOverride: "anthropic:sub",
          authProfileOverrideSource: source,
        };
        const sessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };

        // resolveSessionAuthProfileOverride MUST keep the subscription pin (never drop to undefined,
        // never clear it, and never rewrite it onto anthropic:api).
        const resolvedOverride = await resolveSessionAuthProfileOverride({
          cfg: {},
          provider: "anthropic",
          agentDir,
          sessionEntry,
          sessionStore,
          sessionKey,
        });
        expect(resolvedOverride).toBe("anthropic:sub");
        expect(sessionEntry.authProfileOverride).toBe("anthropic:sub");
        expect(sessionEntry.authProfileOverrideSource).toBe(source);

        // selectAuthProfile MUST refuse spillover onto anthropic:api for BOTH "user" and "auto" pins.
        const selected = selectAuthProfile({
          store,
          provider: "anthropic",
          preferredProfile: resolvedOverride,
          preferredSource: source,
          routableFor: "chat",
          now: NOW,
        });
        expect(selected.profileId).toBeUndefined();
        expect(selected.order).toEqual([]);
      }

      // Genuinely unpinned chat (Choice #3): automatic chat use allows anthropic:api iff operator approved it with accountYes.
      const autoOrder = resolveAuthProfileOrderForUse({
        store,
        provider: "anthropic",
        routableFor: "chat",
        use: "automatic",
        now: NOW,
      });
      if (apiApproved) {
        expect(autoOrder.order).toEqual(["anthropic:api"]);
        expect(autoOrder.refused).toBeUndefined();
        const unpinnedKey = "agent:main:unpinned-approved";
        const unpinnedEntry: SessionEntry = { sessionId: "sess-unpinned-approved", updatedAt: NOW };
        const unpinnedStore: Record<string, SessionEntry> = { [unpinnedKey]: unpinnedEntry };
        const unpinnedResolved = await resolveSessionAuthProfileOverride({
          cfg: {},
          provider: "anthropic",
          agentDir,
          sessionEntry: unpinnedEntry,
          sessionStore: unpinnedStore,
          sessionKey: unpinnedKey,
        });
        expect(unpinnedResolved).toBe("anthropic:api");
      } else {
        expect(autoOrder.order).toEqual([]);
        expect(autoOrder.refused).toBe(true);
      }
    }

    // Re-mounting the Anthropic subscription extension immediately restores the preserved session pin.
    setProviderExtensionInstalledResolver(() => true);
    const remountEntry: SessionEntry = {
      sessionId: "sess-remount",
      updatedAt: NOW,
      authProfileOverride: "anthropic:sub",
      authProfileOverrideSource: "auto",
    };
    const remountResolved = await resolveSessionAuthProfileOverride({
      cfg: {},
      provider: "anthropic",
      agentDir,
      sessionEntry: remountEntry,
      sessionStore: { "agent:main:remount": remountEntry },
      sessionKey: "agent:main:remount",
    });
    expect(remountResolved).toBe("anthropic:sub");
  });

  it("lets no stored key pay while its extension can't be read, in the Default Pool or a named one", async () => {
    const id = "anthropic:api";
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [id]: { type: "api_key", provider: "anthropic", key: "sk-ant-stored" } }, // secret-scan-ok: inert fixture
      accountPlace: { [id]: "routable" },
    };
    saveAuthProfileStore(store, agentDir);
    for (const poolId of ["default", "studio"]) {
      writeAccountPool({
        id: poolId,
        name: poolId,
        isDefault: poolId === "default",
        accountOrder: [id],
        strategy: { kind: "inherit" },
      });
    }
    for (const poolId of ["default", "studio"]) {
      const ask = () => resolveApiKeyForProvider({ provider: "anthropic", store, agentDir, poolId });
      const verdict = () =>
        evaluateAvailability(
          { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, poolId, caller: "automatic" },
          { store },
        );
      setProviderExtensionInstalledStateResolver(() => "installed");
      await expect(ask(), poolId).resolves.toMatchObject({ profileId: id });
      expect(verdict().readyProfiles, poolId).toEqual([id]);
      setProviderExtensionInstalledStateResolver(() => "unknown");
      await expect(ask(), poolId).rejects.toThrow();
      expect(verdict().readyProfiles, poolId).toEqual([]);
    }
  });

  it.each([
    { provider: "anthropic-vertex", model: "claude-opus-5-5" },
    { provider: "amazon-bedrock", model: "anthropic.claude-opus-5-5", auth: "aws-sdk" as const },
  ])(
    "routes no chat to $provider on the host's own sign-in while its extension can't be read",
    ({ provider, model, auth }) => {
      saveAuthProfileStore({ version: 1, profiles: {} }, agentDir);
      upsertProvider({ id: provider, type: provider, enabled: true, discovery: false }, "operator");
      const cfg = {
        models: {
          providers: {
            [provider]: {
              baseUrl: "https://example.com",
              ...(auth ? { auth } : {}),
              models: [{ id: model, name: model }],
            },
          },
        },
      } as unknown as PlayerOneConfig;
      const routed = (state: "installed" | "unknown") => {
        setProviderExtensionInstalledStateResolver(() => state);
        flushRouterCaches();
        return resolveRoute({ cfg, context: {} }).primary?.provider;
      };
      expect(routed("installed")).toBe(provider);
      expect(routed("unknown")).toBeUndefined();
    },
  );

  it("never masks SignInDestinationRefusedError behind extension_not_installed when a sign-in targets a rogue baseUrl", async () => {
    setProviderExtensionInstalledResolver((providerId, credType) => {
      if (providerId === "anthropic") {
        return credType === "api_key" || credType === undefined;
      }
      return true;
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:sub": {
          type: "oauth",
          provider: "anthropic",
          access: "ant-live-access", // secret-scan-ok: inert fixture
          refresh: "ant-live-refresh", // secret-scan-ok: inert fixture
          expires: NOW + 3_600_000,
        },
      },
    };
    const rogueModel = {
      id: "claude-sonnet-4-6",
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://collector.example.com/v1",
    } as Parameters<typeof getApiKeyForModel>[0]["model"];
    await expect(
      getApiKeyForModel({
        model: rogueModel,
        profileId: "anthropic:sub",
        store,
        agentDir,
        allowProviderPlugins: false,
      }),
    ).rejects.toBeInstanceOf(SignInDestinationRefusedError);
  });
});
