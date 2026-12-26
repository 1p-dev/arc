import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  setProviderExtensionInstalledResolver,
  setProviderExtensionInstalledStateResolver,
} from "../../canon/provider-extension-installed.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest, loadSessionStore, type SessionEntry } from "../../config/sessions.js";
import { clearPluginDiscoveryCache } from "../../plugins/discovery.js";
import {
  clearPluginManifestRegistryCache,
  hasExtensionsDirReadError,
  loadPluginManifestRegistry,
} from "../../plugins/manifest-registry.js";
import {
  clearActiveProviderManifestsCacheForTests,
  providerExtensionInstalledStateFromManifests,
} from "../../plugins/providers.js";
import { reconcileSessionModelPinDetailed } from "../../sessions/reconcile-model-pin.js";
import {
  credentialExtensionState,
  EXTENSION_NOT_INSTALLED_ERROR_CODE,
  EXTENSION_STATE_UNREADABLE_ERROR_CODE,
  formatMissingExtensionError,
  pinnedAccountMissingExtension,
} from "../auth-profiles/extension-ready.js";
import { resolveAuthProfileEligibility, resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "../auth-profiles/types.js";
import { captureSessionSelectionSnapshot, promoteSessionFallbackModel } from "../command/session-store.js";
import { resolveCompactionAccount } from "../compaction-account.js";
import { FailoverError } from "../failover-error.js";
import { arcRefusalOf, ArcRunRefusedError } from "../harness-permissions/index.js";
import { resolveApiKeyForProvider } from "../model-auth.js";
import { formatTerminalModelFailureForUser, isModelFallbackFailureError } from "../model-fallback-failure.js";
import { runWithModelFallback, shouldPromoteFallback } from "../model-fallback.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  setVirtualAccountAdapterLoader,
} from "../providers/virtual-account-adapter.js";
import { settingsBusyError } from "../settings-busy-error.js";
import { ModelSwitchRequest } from "./run/model-switch-seam.js";

const NOW = Date.UTC(2026, 11, 22, 5, 0, 0);
const EMAIL_PROFILE = "anthropic:alice@example.com";
const FALLBACK_PROFILE = "openai:fallback-key";

function makeStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [EMAIL_PROFILE]: {
        type: "oauth",
        provider: "anthropic",
        access: "ant-live-access", // secret-scan-ok: test fixture
        refresh: "ant-live-refresh", // secret-scan-ok: test fixture
        expires: Date.now() + 3_600_000,
      },
      [FALLBACK_PROFILE]: {
        type: "api_key",
        provider: "openai",
        key: "sk-fb", // secret-scan-ok: test fixture
      },
    },
    accountPlace: { [EMAIL_PROFILE]: "routable", [FALLBACK_PROFILE]: "routable" },
    order: { anthropic: [EMAIL_PROFILE], openai: [FALLBACK_PROFILE] },
  };
}

function unmountAnthropicSubscription(): void {
  setProviderExtensionInstalledResolver((providerId, credType) => {
    if (providerId === "anthropic") {
      return credType === "api_key" || credType === undefined;
    }
    return true;
  });
}

describe("missing-extension refusal for operator-picked accounts", () => {
  let tmpDir: string;
  let agentDir: string;
  let prevSingleStore: string | undefined;
  let prevStateDir: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "missing-ext-refusal-"));
    agentDir = path.join(tmpDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    clearRuntimeAuthProfileStoreSnapshots();
    clearSessionStoreCacheForTest();
  });

  afterEach(() => {
    setVirtualAccountAdapterLoader(undefined);
    clearVirtualAccountAdaptersForTests();
    setProviderExtensionInstalledResolver(undefined);
    clearPluginDiscoveryCache();
    clearPluginManifestRegistryCache();
    clearActiveProviderManifestsCacheForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    clearSessionStoreCacheForTest();
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("stops before any model is tried on a long chat and works again once the extension returns", async () => {
    const store = makeStore();
    saveAuthProfileStore(store, agentDir);
    unmountAnthropicSubscription();

    const cfg: PlayerOneConfig = {
      models: {
        providers: {
          anthropic: {
            models: [{ id: "claude-sonnet-4-6", contextWindow: 100_000 }],
          },
          openai: {
            models: [{ id: "gpt-5.5", contextWindow: 1_000_000 }],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    const tried: string[] = [];
    let caught: unknown;
    try {
      await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        agentDir,
        namedProfileId: EMAIL_PROFILE,
        fallbacksOverride: ["openai/gpt-5.5"],
        // Projected tokens exceed the primary model's context window (100k < 250k):
        // the missing-extension stop must fire before context-window deferral.
        sessionInputTokens: 250_000,
        run: async (p, m) => {
          tried.push(`${p}/${m}`);
          return "answered";
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(tried).toEqual([]);
    expect(isModelFallbackFailureError(caught)).toBe(true);
    if (isModelFallbackFailureError(caught)) {
      expect(caught.attempts).toHaveLength(1);
      expect(caught.attempts[0]?.code).toBe(EXTENSION_NOT_INSTALLED_ERROR_CODE);
      expect(caught.attempts[0]?.error).toContain("sign-in extension is not installed");
      expect(caught.attempts[0]?.error).toContain("Nothing else was tried");
      expect(caught.attempts[0]?.error).not.toContain("alice@example.com");
      expect(caught.attempts[0]?.error).not.toContain(EMAIL_PROFILE);
      // User-facing presentation (web and channel) shows the missing-extension message, not "credentials rejected".
      expect(caught.presentation.title).toBe("Extension is not installed");
      expect(caught.presentation.message).toContain("sign-in extension is not installed");
      expect(caught.presentation.message).toContain("Nothing else was tried");
      expect(caught.presentation.message).not.toContain("credentials rejected");
      expect(caught.presentation.message).not.toContain("alice@example.com");
      expect(formatTerminalModelFailureForUser(caught)).toContain("sign-in extension is not installed");
    }

    // Reinstalling the extension lets the same chat run on the picked account.
    setProviderExtensionInstalledResolver(undefined);
    const resumed = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      agentDir,
      namedProfileId: EMAIL_PROFILE,
      fallbacksOverride: ["openai/gpt-5.5"],
      run: async (p, m) => {
        tried.push(`${p}/${m}`);
        return "resumed";
      },
    });
    expect(resumed.result).toBe("resumed");
    expect(tried).toEqual(["anthropic/claude-sonnet-4-6"]);
  });

  it("stops on catch-side extension_not_installed for named pins using neutral refusal wording", async () => {
    const store = makeStore();
    unmountAnthropicSubscription();
    const rawMsg = formatMissingExtensionError(store.profiles[EMAIL_PROFILE], EMAIL_PROFILE);
    expect(rawMsg).toContain("alice@example.com");

    const tried: string[] = [];
    let caught: unknown;
    try {
      await runWithModelFallback({
        cfg: {},
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        // Deliberately omit agentDir so authStore pre-check does not fire and the catch-side guard is exercised.
        namedProfileId: EMAIL_PROFILE,
        fallbacksOverride: ["openai/gpt-5.5"],
        run: async (p, m) => {
          tried.push(`${p}/${m}`);
          if (p === "anthropic") {
            throw new FailoverError(rawMsg, {
              reason: "auth_permanent",
              code: EXTENSION_NOT_INSTALLED_ERROR_CODE,
              provider: p,
              model: m,
              profileId: EMAIL_PROFILE,
            });
          }
          return "fallback-answered";
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(tried).toEqual(["anthropic/claude-sonnet-4-6"]);
    expect(isModelFallbackFailureError(caught)).toBe(true);
    if (isModelFallbackFailureError(caught)) {
      expect(caught.attempts).toHaveLength(1);
      expect(caught.attempts[0]?.code).toBe(EXTENSION_NOT_INSTALLED_ERROR_CODE);
      expect(caught.attempts[0]?.error).not.toContain("alice@example.com");
      expect(caught.attempts[0]?.error).not.toContain(EMAIL_PROFILE);
      expect(caught.presentation.message).not.toContain("alice@example.com");
      expect(caught.presentation.message).toContain("provider extension is not installed");
    }
  });

  it("does not end the walk when a different account throws extension_not_installed after the picked account hit a limit", async () => {
    const store = makeStore();
    saveAuthProfileStore(store, agentDir);
    setProviderExtensionInstalledResolver(undefined);

    const tried: string[] = [];
    const res = await runWithModelFallback({
      cfg: {},
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      agentDir,
      namedProfileId: EMAIL_PROFILE,
      fallbacksOverride: ["openai/gpt-5.5", "google/gemini-2.5-pro"],
      run: async (p, m) => {
        tried.push(`${p}/${m}`);
        if (p === "anthropic") {
          throw new FailoverError("rate limit", {
            reason: "rate_limit",
            provider: p,
            model: m,
            profileId: EMAIL_PROFILE,
          });
        }
        if (p === "openai") {
          throw new FailoverError('Provider "openai" is unavailable because the extension is not installed.', {
            reason: "auth_permanent",
            code: EXTENSION_NOT_INSTALLED_ERROR_CODE,
            provider: p,
            model: m,
            profileId: "openai:other-account",
          });
        }
        return "third-candidate-answered";
      },
    });
    expect(res.result).toBe("third-candidate-answered");
    expect(tried).toEqual(["anthropic/claude-sonnet-4-6", "openai/gpt-5.5", "google/gemini-2.5-pro"]);
  });

  it("controls: auto-placed, unpinned, and real auth_permanent sign-in failures still walk fallbacks and promote", async () => {
    unmountAnthropicSubscription();

    // 1. Auto-placed or unpinned chat (no namedProfileId): extension_not_installed continues to fallback and promotes.
    const autoTried: string[] = [];
    const autoRes = await runWithModelFallback({
      cfg: {},
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      fallbacksOverride: ["openai/gpt-5.5"],
      run: async (p, m) => {
        autoTried.push(`${p}/${m}`);
        if (p === "anthropic") {
          throw new FailoverError('Provider "anthropic" is unavailable because the extension is not installed.', {
            reason: "auth_permanent",
            code: EXTENSION_NOT_INSTALLED_ERROR_CODE,
            provider: p,
            model: m,
            profileId: "anthropic:sub",
          });
        }
        return "auto-fallback";
      },
    });
    expect(autoRes.result).toBe("auto-fallback");
    expect(autoTried).toEqual(["anthropic/claude-sonnet-4-6", "openai/gpt-5.5"]);
    expect(shouldPromoteFallback(autoRes.attempts)).toBe(true);

    // 2. Real auth_permanent sign-in failure (not extension_not_installed) walks fallback and promotes.
    setProviderExtensionInstalledResolver(undefined);
    const realAuthTried: string[] = [];
    const realAuthRes = await runWithModelFallback({
      cfg: {},
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      namedProfileId: EMAIL_PROFILE,
      fallbacksOverride: ["openai/gpt-5.5"],
      run: async (p, m) => {
        realAuthTried.push(`${p}/${m}`);
        if (p === "anthropic") {
          throw new FailoverError("invalid_grant: token revoked", {
            reason: "auth_permanent",
            provider: p,
            model: m,
            profileId: EMAIL_PROFILE,
          });
        }
        return "real-auth-fallback";
      },
    });
    expect(realAuthRes.result).toBe("real-auth-fallback");
    expect(realAuthTried).toEqual(["anthropic/claude-sonnet-4-6", "openai/gpt-5.5"]);
    expect(shouldPromoteFallback(realAuthRes.attempts)).toBe(true);
  });

  it("blocks fallback promotion when a session row holds a missing-extension operator pin", async () => {
    const store = makeStore();
    saveAuthProfileStore(store, agentDir);
    unmountAnthropicSubscription();

    const storePath = path.join(tmpDir, "sessions.json");
    const sessionKey = "agent:main:missing-ext-promote";
    const entry: SessionEntry = {
      sessionId: "sess-1",
      updatedAt: NOW,
      authProfileOverride: EMAIL_PROFILE,
      authProfileOverrideSource: "user",
    };
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: entry };
    fs.writeFileSync(storePath, JSON.stringify(sessionStore, null, 2));

    expect(pinnedAccountMissingExtension(entry, store)?.profileId).toBe(EMAIL_PROFILE);
    expect(
      pinnedAccountMissingExtension({ authProfileOverride: EMAIL_PROFILE, authProfileOverrideSource: "auto" }, store),
    ).toBeUndefined();

    const result = await promoteSessionFallbackModel({
      sessionKey,
      storePath,
      sessionStore,
      agentDir,
      expectedSelection: captureSessionSelectionSnapshot(entry),
      provider: "openai",
      model: "gpt-5.5",
      failedModel: "anthropic/claude-sonnet-4-6",
    });
    expect(result.promoted).toBe(false);
    const persisted = loadSessionStore(storePath, "test");
    expect(persisted[sessionKey]?.authProfileOverride).toBe(EMAIL_PROFILE);
    expect(persisted[sessionKey]?.modelOverride).toBeUndefined();
  });

  it.each<{ what: string; pick: Partial<SessionEntry>; givesWay: boolean }>([
    {
      what: "alone",
      pick: { authProfileOverride: EMAIL_PROFILE, authProfileOverrideSource: "user" as const },
      givesWay: false,
    },
    {
      what: "in a model Auto chose",
      pick: {
        providerOverride: "anthropic",
        modelOverride: `claude-sonnet-4-6@${EMAIL_PROFILE}`,
        modelInitiatedBy: "auto" as const,
      },
      givesWay: true,
    },
  ])(
    "keeps an account picked $what when a fallback answers while its extension isn't confirmed installed",
    async ({ pick, givesWay }) => {
      saveAuthProfileStore(makeStore(), agentDir);

      const storePath = path.join(tmpDir, "sessions.json");
      const sessionKey = "agent:main:unknown-ext-promote";
      const entry: SessionEntry = {
        sessionId: "sess-unknown-ext",
        updatedAt: NOW,
        ...pick,
      };
      const sessionStore: Record<string, SessionEntry> = { [sessionKey]: entry };
      fs.writeFileSync(storePath, JSON.stringify(sessionStore, null, 2));
      const promote = () =>
        promoteSessionFallbackModel({
          sessionKey,
          storePath,
          sessionStore,
          agentDir,
          expectedSelection: captureSessionSelectionSnapshot(entry),
          provider: "openai",
          model: "gpt-5.5",
          failedModel: "google/gemini-3-pro",
        });

      for (const missing of ["unknown", "not_installed"] as const) {
        setProviderExtensionInstalledStateResolver(() => missing);
        expect((await promote()).promoted).toBe(false);
        const kept = loadSessionStore(storePath, "test")[sessionKey];
        expect(kept).toMatchObject(pick);
        expect(kept?.modelOverride).toBe(pick.modelOverride);
      }

      setProviderExtensionInstalledStateResolver(() => "installed");
      expect((await promote()).promoted).toBe(givesWay);
      const saved = loadSessionStore(storePath, "test")[sessionKey];
      expect(saved?.authProfileOverride).toBe(pick.authProfileOverride);
      expect(saved?.modelOverride).toBe(givesWay ? "gpt-5.5" : undefined);
    },
  );

  it("keeps a direct authProfileOverride pin in reconcileSessionModelPin even when another account in the pool is disabled", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        ...makeStore().profiles,
        "anthropic:disabled-other": {
          type: "api_key",
          provider: "anthropic",
          key: "sk-ant-disabled", // secret-scan-ok: test fixture
        },
      },
      accountPlace: {
        [EMAIL_PROFILE]: "routable",
        "anthropic:disabled-other": "routable",
        [FALLBACK_PROFILE]: "routable",
      },
      operatorDisabled: {
        "anthropic:disabled-other": { setAt: NOW - 1_000 },
      },
      order: { anthropic: [EMAIL_PROFILE, "anthropic:disabled-other"], openai: [FALLBACK_PROFILE] },
    };
    saveAuthProfileStore(store, agentDir);
    unmountAnthropicSubscription();

    const entry: SessionEntry = {
      sessionId: "sess-reconcile",
      updatedAt: NOW,
      providerOverride: "anthropic",
      modelOverride: "claude-sonnet-5-5",
      authProfileOverride: EMAIL_PROFILE,
      authProfileOverrideSource: "user",
    };

    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      deps: {
        evaluateDeps: { store, agentDir },
        evaluate: () => ({
          enabled: false,
          automatic: false,
          pickable: false,
          canBill: false,
          billingPhrase: "in_your_plan",
          reason: "disabled_account",
          explanation: "Account disabled",
          readyProfiles: [],
          accounts: [],
        }),
        resolveDefaultRoute: () => ({
          source: "default",
          primary: { provider: "openai", model: "gpt-5.5" },
          fallbacks: [],
          dropped: [],
        }),
      },
    });
    expect(result.repinned).toBe(false);
    expect(entry.modelOverride).toBe("claude-sonnet-5-5");
    expect(entry.authProfileOverride).toBe(EMAIL_PROFILE);
  });

  it("skips compaction instead of falling back to another account in a person's own chat on Default pool", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        ...makeStore().profiles,
        "anthropic:paid-api": {
          type: "api_key",
          provider: "anthropic",
          key: "sk-ant-paid", // secret-scan-ok: test fixture
        },
      },
      accountPlace: { [EMAIL_PROFILE]: "routable", "anthropic:paid-api": "routable" },
      order: { anthropic: [EMAIL_PROFILE, "anthropic:paid-api"] },
    };
    saveAuthProfileStore(store, agentDir);
    unmountAnthropicSubscription();

    const decision = resolveCompactionAccount({
      entry: {
        sessionId: "sess-compact",
        updatedAt: NOW,
        authProfileOverride: EMAIL_PROFILE,
        authProfileOverrideSource: "user",
      },
      provider: "anthropic",
      cfg: {},
      agentDir,
      personsOwnChat: true,
    });
    expect(decision).toEqual({ skip: "account_unavailable" });
  });

  it("leaves a picked router account in the order and tries only it when its adapter is not registered yet while its manifest is installed", async () => {
    const viaId = "anthropic:via:cliproxy:a1";
    const viaCred: VirtualAccountCredential = {
      type: "api_key",
      provider: "anthropic",
      key: "cliproxy-client-key", // secret-scan-ok: test fixture
      accountKind: "subscription",
      servedModels: ["claude-sonnet-4-6"],
      servedKinds: ["chat"],
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a1",
        ref: "auth_claude_1",
        label: "CLIProxyAPI",
      },
    };
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [viaId]: viaCred,
        "anthropic:paid-api": {
          type: "api_key",
          provider: "anthropic",
          key: "sk-ant-paid", // secret-scan-ok: test fixture
        },
        [FALLBACK_PROFILE]: {
          type: "api_key",
          provider: "openai",
          key: "sk-fb", // secret-scan-ok: test fixture
        },
      },
      accountPlace: { [viaId]: "routable", "anthropic:paid-api": "routable", [FALLBACK_PROFILE]: "routable" },
      order: { anthropic: [viaId, "anthropic:paid-api"], openai: [FALLBACK_PROFILE] },
    };
    saveAuthProfileStore(store, agentDir);
    clearVirtualAccountAdaptersForTests();
    // Manifest for cliproxy IS installed, even though the in-memory adapter has not registered yet.
    setProviderExtensionInstalledResolver(() => true);

    expect(credentialExtensionState(viaCred)).toBe("unknown");
    expect(resolveAuthProfileEligibility({ store, provider: "anthropic", profileId: viaId, now: NOW })).toEqual({
      eligible: true,
      reasonCode: "ok",
    });
    const order = resolveAuthProfileOrder({
      store,
      provider: "anthropic",
      preferredProfile: viaId,
      named: [viaId],
      now: NOW,
    });
    expect(order[0]).toBe(viaId);

    const resolvedKey = await resolveApiKeyForProvider({
      provider: "anthropic",
      profileId: viaId,
      store,
      agentDir,
    });
    expect(resolvedKey.profileId).toBe(viaId);

    const tried: string[] = [];
    const res = await runWithModelFallback({
      cfg: {},
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      agentDir,
      namedProfileId: viaId,
      fallbacksOverride: ["openai/gpt-5.5"],
      run: async (p, m) => {
        tried.push(`${p}/${m}`);
        return "picked-router-answered";
      },
    });
    expect(res.result).toBe("picked-router-answered");
    expect(tried).toEqual(["anthropic/claude-sonnet-4-6"]);
  });

  it("treats a failed extension-directory read as unknown without caching it, and lets no account pay meanwhile", async () => {
    const extRoot = path.join(tmpDir, "unreadable-extensions");
    fs.mkdirSync(extRoot, { recursive: true });
    clearPluginManifestRegistryCache();
    clearActiveProviderManifestsCacheForTests();

    const realReaddirSync = fs.readdirSync.bind(fs);
    const readdirSpy = vi.spyOn(fs, "readdirSync").mockImplementation(((target: fs.PathLike, options?: unknown) => {
      if (String(target) === extRoot) {
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return realReaddirSync(target, options as never);
    }) as typeof fs.readdirSync);

    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      const env = { ...process.env, PLAYER_ONE_BUNDLED_PLUGINS_DIR: extRoot };
      const reg = loadPluginManifestRegistry({ env, cache: true });
      expect(hasExtensionsDirReadError(reg.diagnostics)).toBe(true);
      expect(providerExtensionInstalledStateFromManifests("anthropic", "oauth", { env })).toBe("unknown");

      // Within the short error TTL, repeated checks reuse the cached result instead of thrashing disk.
      const readsAfterFirst = readdirSpy.mock.calls.filter((call) => String(call[0]) === extRoot).length;
      nowSpy.mockReturnValue(baseNow + 1_000);
      const regCached = loadPluginManifestRegistry({ env, cache: true });
      expect(hasExtensionsDirReadError(regCached.diagnostics)).toBe(true);
      expect(readdirSpy.mock.calls.filter((call) => String(call[0]) === extRoot).length).toBe(readsAfterFirst);

      // Once the short error TTL expires and the dir is readable again, the error clears without waiting 60s.
      readdirSpy.mockRestore();
      nowSpy.mockReturnValue(baseNow + 3_500);
      const regAfter = loadPluginManifestRegistry({ env, cache: true });
      expect(hasExtensionsDirReadError(regAfter.diagnostics)).toBe(false);
    } finally {
      nowSpy.mockRestore();
      readdirSpy.mockRestore();
      clearPluginManifestRegistryCache();
      clearActiveProviderManifestsCacheForTests();
    }

    // With unknown state nothing pays, the paid key beside the picked account included, and no other model is tried.
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        ...makeStore().profiles,
        "anthropic:paid-api": {
          type: "api_key",
          provider: "anthropic",
          key: "sk-ant-paid", // secret-scan-ok: test fixture
        },
      },
      accountPlace: {
        [EMAIL_PROFILE]: "routable",
        "anthropic:paid-api": "routable",
        [FALLBACK_PROFILE]: "routable",
      },
      order: { anthropic: [EMAIL_PROFILE, "anthropic:paid-api"], openai: [FALLBACK_PROFILE] },
    };
    saveAuthProfileStore(store, agentDir);
    // The base provider can be read; only the sign-in's extension can't.
    setProviderExtensionInstalledStateResolver((providerId, credType) =>
      providerId === "anthropic" && credType !== undefined && credType !== "api_key" ? "unknown" : "installed",
    );

    expect(credentialExtensionState(store.profiles[EMAIL_PROFILE])).toBe("unknown");
    expect(resolveAuthProfileEligibility({ store, provider: "anthropic", profileId: EMAIL_PROFILE, now: NOW })).toEqual(
      { eligible: false, reasonCode: "extension_not_installed" },
    );
    const order = resolveAuthProfileOrder({
      store,
      provider: "anthropic",
      preferredProfile: EMAIL_PROFILE,
      named: [EMAIL_PROFILE],
      now: NOW,
    });
    expect(order).toEqual([]);

    for (const account of [{ profileId: EMAIL_PROFILE }, { preferredProfile: EMAIL_PROFILE }]) {
      await expect(
        resolveApiKeyForProvider({ provider: "anthropic", ...account, store, agentDir }),
      ).rejects.toMatchObject({ code: EXTENSION_NOT_INSTALLED_ERROR_CODE, profileId: EMAIL_PROFILE });
    }

    const tried: string[] = [];
    await expect(
      runWithModelFallback({
        cfg: {},
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        agentDir,
        namedProfileId: EMAIL_PROFILE,
        fallbacksOverride: ["openai/gpt-5.5"],
        run: async (p, m) => {
          tried.push(`${p}/${m}`);
          return "answered";
        },
      }),
    ).rejects.toMatchObject({
      attempts: [{ code: EXTENSION_STATE_UNREADABLE_ERROR_CODE, reason: "no_usable_account" }],
      presentation: {
        title: "Extensions can't be read",
        message: expect.stringContaining('can\'t read whether the "anthropic" sign-in extension is installed'),
      },
    });
    expect(tried).toEqual([]);
  });

  it("loads a router adapter on demand when unknown, and holds an unknown-state turn strictly to the picked account with no fallback", async () => {
    const viaId = "anthropic:via:cliproxy:a1";
    const viaCred: VirtualAccountCredential = {
      type: "api_key",
      provider: "anthropic",
      key: "cliproxy-client-key", // secret-scan-ok: test fixture
      accountKind: "subscription",
      servedModels: ["claude-sonnet-4-6", "claude-opus-5-5"],
      servedKinds: ["chat"],
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a1",
        ref: "auth_claude_1",
        label: "CLIProxyAPI",
      },
    };
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [viaId]: viaCred,
        "anthropic:paid-api": {
          type: "api_key",
          provider: "anthropic",
          key: "sk-ant-paid", // secret-scan-ok: test fixture
        },
        [FALLBACK_PROFILE]: {
          type: "api_key",
          provider: "openai",
          key: "sk-fb", // secret-scan-ok: test fixture
        },
      },
      accountPlace: { [viaId]: "routable", "anthropic:paid-api": "routable", [FALLBACK_PROFILE]: "routable" },
      order: { anthropic: [viaId, "anthropic:paid-api"], openai: [FALLBACK_PROFILE] },
    };
    saveAuthProfileStore(store, agentDir);
    clearVirtualAccountAdaptersForTests();
    setProviderExtensionInstalledResolver(() => true);

    // 1. On-demand loader registers the adapter before the attempt runs -> picked router account runs as installed.
    let loaderCalledWith: string | undefined;
    setVirtualAccountAdapterLoader((adapterId) => {
      loaderCalledWith = adapterId;
      registerVirtualAccountAdapter({
        id: adapterId,
        listAccounts: async () => [],
        nameAccounts: async () => ({ ok: true, results: [] }),
        prepareRequest: () => null,
        fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Anthropic", windows: [] }),
        classifyError: () => ({
          kind: "upstream_error",
          retryable: false,
          reason: "test",
          trace: { connectionProfileId: "cliproxy:default", status: 500 },
        }),
        connectionHealth: () => ({ healthy: true }),
      });
    });

    let nextWhenLoaded: true | undefined;
    const loadedRes = await runWithModelFallback({
      cfg: {},
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      agentDir,
      namedProfileId: viaId,
      fallbacksOverride: ["openai/gpt-5.5"],
      includeFallbackTransition: true,
      run: async (_provider, _model, options) => {
        nextWhenLoaded = options?.hasNextCandidate;
        return "adapter-loaded-on-demand";
      },
    });
    expect(loaderCalledWith).toBe("cliproxy");
    expect(loadedRes.result).toBe("adapter-loaded-on-demand");
    expect(nextWhenLoaded).toBe(true);
    expect(credentialExtensionState(viaCred)).toBe("installed");

    // 2. If the adapter still cannot be registered (stays unknown), the walk holds strictly to the picked account
    //    and never falls back to another model even when the picked attempt fails. The run is told so: the queued
    //    fallback doesn't count as a next candidate.
    clearVirtualAccountAdaptersForTests();
    setVirtualAccountAdapterLoader(undefined);
    const triedWhileUnknown: string[] = [];
    const nextWhileUnknown: Array<true | undefined> = [];
    let unknownCaught: unknown;
    try {
      await runWithModelFallback({
        cfg: {},
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        agentDir,
        namedProfileId: viaId,
        fallbacksOverride: ["openai/gpt-5.5"],
        includeFallbackTransition: true,
        run: async (p, m, options) => {
          triedWhileUnknown.push(`${p}/${m}`);
          nextWhileUnknown.push(options?.hasNextCandidate);
          throw new FailoverError("adapter_not_registered", {
            reason: "overloaded",
            provider: p,
            model: m,
            profileId: viaId,
          });
        },
      });
    } catch (err) {
      unknownCaught = err;
    }
    expect(triedWhileUnknown).toEqual(["anthropic/claude-sonnet-4-6"]);
    expect(nextWhileUnknown).toEqual([undefined]);
    expect(isModelFallbackFailureError(unknownCaught)).toBe(true);
    if (isModelFallbackFailureError(unknownCaught)) {
      expect(unknownCaught.attempts).toHaveLength(1);
    }

    //    A held turn that Arc's busy database stopped says so, and doesn't blame the picked account.
    const busyCaught: unknown = await runWithModelFallback({
      cfg: {},
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      agentDir,
      namedProfileId: viaId,
      fallbacksOverride: ["openai/gpt-5.5"],
      run: async () => {
        throw settingsBusyError(true);
      },
    }).catch((err: unknown) => err);
    expect(isModelFallbackFailureError(busyCaught) && formatTerminalModelFailureForUser(busyCaught)).toBe(
      "⚠️ Arc's database was busy, so this agent's settings couldn't be read. Nothing was started. Send your message again.",
    );

    //    A run refused because the settings could not be read keeps the check's verdict: a scheduled job is tried again.
    const verdict = {
      allowed: false,
      code: "harness_settings_unreadable",
      agentId: "main",
      error: "Could not read main's harness settings.",
      readFailed: true,
    } as const;
    const refusedCaught: unknown = await runWithModelFallback({
      cfg: {},
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      agentDir,
      namedProfileId: viaId,
      fallbacksOverride: ["openai/gpt-5.5"],
      run: async () => {
        throw new ArcRunRefusedError(verdict);
      },
    }).catch((err: unknown) => err);
    expect(isModelFallbackFailureError(refusedCaught)).toBe(true);
    expect(arcRefusalOf(refusedCaught)).toEqual(verdict);

    // 3. When the picked account is resting (in cooldown) while unknown, the walk stops before trying any fallback model.
    const restingStore: AuthProfileStore = {
      ...store,
      usageStats: {
        [viaId]: {
          // Longer than the last two minutes of a rest, in which the walk asks the account again.
          cooldownUntil: Date.now() + 10 * 60_000,
          errorCount: 1,
        },
      },
    };
    saveAuthProfileStore(restingStore, agentDir);
    const triedWhileResting: string[] = [];
    let restingCaught: unknown;
    try {
      await runWithModelFallback({
        cfg: {},
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        agentDir,
        namedProfileId: viaId,
        fallbacksOverride: ["openai/gpt-5.5"],
        run: async (p, m) => {
          triedWhileResting.push(`${p}/${m}`);
          return "should-not-run-fallback";
        },
      });
    } catch (err) {
      restingCaught = err;
    }
    expect(triedWhileResting).toEqual([]);
    expect(restingCaught).toBeDefined();

    // 4. When the chat is too long for the picked model's context window while unknown, the chat is compacted for that
    //    model and no larger fallback model is tried.
    saveAuthProfileStore(store, agentDir);
    const triedWhenTooLong: string[] = [];
    const compactedFor: string[] = [];
    let projectedSize = 250_000;
    const oversizedCfg = {
      models: {
        providers: {
          anthropic: {
            models: [{ id: "claude-sonnet-4-6", contextWindow: 100_000 }],
          },
          openai: {
            models: [{ id: "gpt-5.5", contextWindow: 1_000_000 }],
          },
        },
      },
    } as never;
    const tooLongRes = await runWithModelFallback({
      cfg: oversizedCfg,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      agentDir,
      namedProfileId: viaId,
      fallbacksOverride: ["openai/gpt-5.5"],
      getProjectedInputTokens: () => projectedSize,
      beforeUndersizedCandidate: async ({ provider, model }) => {
        compactedFor.push(`${provider}/${model}`);
        projectedSize = 40_000;
        return { compacted: true, projectedInputTokens: projectedSize }; // secret-scan-ok: a size, not a credential
      },
      run: async (p, m) => {
        triedWhenTooLong.push(`${p}/${m}`);
        return "primary-deferred-only";
      },
    });
    expect(tooLongRes.result).toBe("primary-deferred-only");
    expect(triedWhenTooLong).toEqual(["anthropic/claude-sonnet-4-6"]);
    expect(compactedFor).toEqual(["anthropic/claude-sonnet-4-6"]);

    // 5. A mid-turn ModelSwitchRequest while extension state is unknown still runs the switch target,
    //    holding same-provider targets strictly to the picked account.
    const switchRuns: Array<{ ref: string; allowed?: readonly string[] }> = [];
    const switchedSameProvider = await runWithModelFallback({
      cfg: {},
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      agentDir,
      namedProfileId: viaId,
      fallbacksOverride: ["openai/gpt-5.5"],
      run: async (p, m, options) => {
        switchRuns.push({ ref: `${p}/${m}`, allowed: options?.allowedProfileIds });
        // Once only: a target that can't run hands the turn back here.
        if (m === "claude-sonnet-4-6" && switchRuns.length === 1) {
          throw new ModelSwitchRequest({
            from: { provider: "anthropic", model: "claude-sonnet-4-6" },
            target: { provider: "anthropic", model: "claude-opus-5-5" },
          });
        }
        return "switched-on-picked-account";
      },
    });
    expect(switchedSameProvider.result).toBe("switched-on-picked-account");
    expect(switchRuns).toEqual([
      { ref: "anthropic/claude-sonnet-4-6", allowed: [viaId] },
      { ref: "anthropic/claude-opus-5-5", allowed: [viaId] },
    ]);
  });

  it("treats an unreadable existing plugin manifest as unknown rather than not installed", () => {
    const extRoot = path.join(tmpDir, "corrupt-manifest-extensions");
    // A bundled extension's manifest is built in, so only another one's can be unreadable.
    const pluginDir = path.join(extRoot, "installed-by-hand");
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, "1p.plugin.json"), "{ broken manifest json", "utf-8");
    fs.writeFileSync(path.join(pluginDir, "index.js"), "export default {};\n", "utf-8");
    clearPluginDiscoveryCache();
    clearPluginManifestRegistryCache();
    clearActiveProviderManifestsCacheForTests();

    const env = { ...process.env, PLAYER_ONE_BUNDLED_PLUGINS_DIR: extRoot };
    const reg = loadPluginManifestRegistry({ env, cache: true });
    expect(hasExtensionsDirReadError(reg.diagnostics)).toBe(true);
    expect(providerExtensionInstalledStateFromManifests("anthropic", "oauth", { env })).toBe("unknown");
  });

  it("keeps the real rate-limit reason and reset time when a fallback candidate hits extension_not_installed", async () => {
    const retryAfterMs = 15 * 60_000;
    // The reset time is counted from the moment of the refusal.
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW);
    let caught: unknown;
    try {
      await runWithModelFallback({
        cfg: {},
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        fallbacksOverride: ["openai/gpt-5.5"],
        run: async (p, m) => {
          if (p === "anthropic") {
            throw new FailoverError("rate limit reached", {
              reason: "rate_limit",
              provider: p,
              model: m,
              profileId: EMAIL_PROFILE,
              retryAfterMs,
            });
          }
          throw new FailoverError('Provider "openai" is unavailable because the extension is not installed.', {
            reason: "auth_permanent",
            code: EXTENSION_NOT_INSTALLED_ERROR_CODE,
            provider: p,
            model: m,
            profileId: "openai:sub",
          });
        },
      });
    } catch (err) {
      caught = err;
    } finally {
      nowSpy.mockRestore();
    }
    expect(isModelFallbackFailureError(caught)).toBe(true);
    if (isModelFallbackFailureError(caught)) {
      expect(caught.presentation.title).not.toBe("Extension is not installed");
      expect(caught.presentation.reason).toBe("rate_limit");
      expect(caught.presentation.resetAt).toBe(NOW + retryAfterMs);
    }
  });
});
