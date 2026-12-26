process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
} from "./run.overflow-compaction.harness.js";

// End-to-end Red-Alert 3 proof for the live chat path:
// resolveSessionAuthProfileOverride -> runEmbeddedPiAgent -> selectAuthProfile / getApiKeyForModel.
// Pins (user or auto) on an absent direct subscription (oauth/token) MUST fail closed with
// `extension_not_installed` and NEVER spill onto a direct paid `api_key` on the same shared
// provider ID (`anthropic`), whether `accountYes` is granted or not. Genuinely unpinned chats
// keep Choice #3 and may use an already `accountYes`-approved API key.

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;
let setProviderExtensionInstalledResolver: typeof import("../../canon/provider-extension-installed.js").setProviderExtensionInstalledResolver;
let setProviderExtensionInstalledStateResolver: typeof import("../../canon/provider-extension-installed.js").setProviderExtensionInstalledStateResolver;
let runWithModelFallback: typeof import("../model-fallback.js").runWithModelFallback;
let resolveSessionAuthProfileOverride: typeof import("../auth-profiles/session-override.js").resolveSessionAuthProfileOverride;
let saveAuthProfileStore: typeof import("../auth-profiles/store.js").saveAuthProfileStore;
let clearRuntimeAuthProfileStoreSnapshots: typeof import("../auth-profiles/store.js").clearRuntimeAuthProfileStoreSnapshots;
let HarnessFailoverError: typeof import("../failover-error.js").FailoverError;
let mockedIsFailoverError: ReturnType<typeof vi.fn>;

let mockedResolveModelAsync: ReturnType<typeof vi.fn>;
let mockedEnsurePlayerOneModelsJson: ReturnType<typeof vi.fn>;
let mockedEnsureAuthProfileStore: ReturnType<typeof vi.fn>;
let mockedResolveAuthProfileOrder: ReturnType<typeof vi.fn>;
let mockedListProfilesForProvider: ReturnType<typeof vi.fn>;
let mockedSelectAuthProfile: ReturnType<typeof vi.fn>;
let mockedGetApiKeyForModel: ReturnType<typeof vi.fn>;

let actualOrder: typeof import("../auth-profiles/order.js");
let actualProfiles: typeof import("../auth-profiles/profiles.js");
let actualSelect: typeof import("../auth-profiles/select.js");
let actualModelAuth: typeof import("../model-auth.js");

let tempDir = "";
let agentDir = "";
let activeStore: AuthProfileStore = { version: 1, profiles: {} };
let prevStateDir: string | undefined;

const NOW = 1_765_000_000_000;

function successAttempt() {
  return makeAttemptResult({
    assistantTexts: ["ok"],
    lastAssistant: {
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      stopReason: "stop",
      timestamp: NOW,
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    } as AssistantMessage,
  });
}

function makeAnthropicSharedStore(apiApproved: boolean): AuthProfileStore {
  return {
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
}

describe("runEmbeddedPiAgent live session-pin graceful absence (Red-Alert 3)", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());

    // Import post-resetModules modules so all modules share the exact same
    // provider-extension-installed seam and auth-store state as run.ts.
    ({ setProviderExtensionInstalledResolver, setProviderExtensionInstalledStateResolver } =
      await import("../../canon/provider-extension-installed.js"));
    ({ runWithModelFallback } = await import("../model-fallback.js"));
    ({ resolveSessionAuthProfileOverride } = await import("../auth-profiles/session-override.js"));
    ({ saveAuthProfileStore, clearRuntimeAuthProfileStoreSnapshots } = await import("../auth-profiles/store.js"));
    const failoverMod = await import("../failover-error.js");
    HarnessFailoverError = failoverMod.FailoverError;
    mockedIsFailoverError = vi.mocked(failoverMod.isFailoverError);

    const modelMod = await import("./model.js");
    const modelsConfigMod = await import("../models-config.js");
    const modelAuthMod = await import("../model-auth.js");
    const authProfilesMod = await import("../auth-profiles.js");

    actualOrder = await vi.importActual<typeof import("../auth-profiles/order.js")>("../auth-profiles/order.js");
    actualProfiles =
      await vi.importActual<typeof import("../auth-profiles/profiles.js")>("../auth-profiles/profiles.js");
    actualSelect = await vi.importActual<typeof import("../auth-profiles/select.js")>("../auth-profiles/select.js");
    actualModelAuth = await vi.importActual<typeof import("../model-auth.js")>("../model-auth.js");

    mockedResolveModelAsync = vi.mocked(modelMod.resolveModelAsync);
    mockedEnsurePlayerOneModelsJson = vi.mocked(modelsConfigMod.ensurePlayerOneModelsJson);
    mockedEnsureAuthProfileStore = vi.mocked(modelAuthMod.ensureAuthProfileStore);
    mockedResolveAuthProfileOrder = vi.mocked(modelAuthMod.resolveAuthProfileOrder);
    mockedListProfilesForProvider = vi.mocked(authProfilesMod.listProfilesForProvider);
    mockedSelectAuthProfile = vi.mocked(authProfilesMod.selectAuthProfile);
    mockedGetApiKeyForModel = vi.mocked(modelAuthMod.getApiKeyForModel);
  });

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "run-graceful-absence-"));
    agentDir = path.join(tempDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = path.join(tempDir, "state");
    fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
    clearRuntimeAuthProfileStoreSnapshots();

    mockedIsFailoverError.mockReset();
    mockedIsFailoverError.mockImplementation(() => false);
    mockedRunEmbeddedAttempt.mockReset();
    mockedRunEmbeddedAttempt.mockResolvedValue(successAttempt());
    mockedResolveModelAsync.mockReset();
    mockedResolveModelAsync.mockResolvedValue({
      model: {
        id: "claude-sonnet-4-6",
        provider: "anthropic",
        contextWindow: 200000,
        api: "anthropic-messages",
      },
      error: null,
      authStorage: { setRuntimeApiKey: vi.fn() },
      modelRegistry: {},
    });
    mockedEnsurePlayerOneModelsJson.mockReset();
    mockedEnsurePlayerOneModelsJson.mockResolvedValue(undefined);

    mockedEnsureAuthProfileStore.mockReset();
    mockedEnsureAuthProfileStore.mockImplementation(() => activeStore);
    mockedResolveAuthProfileOrder.mockReset();
    mockedResolveAuthProfileOrder.mockImplementation(
      (params: Parameters<typeof actualOrder.resolveAuthProfileOrder>[0]) =>
        actualOrder.resolveAuthProfileOrder(params),
    );
    mockedListProfilesForProvider.mockReset();
    mockedListProfilesForProvider.mockImplementation((store: AuthProfileStore, provider: string) =>
      actualProfiles.listProfilesForProvider(store, provider),
    );
    mockedSelectAuthProfile.mockReset();
    mockedSelectAuthProfile.mockImplementation((params: Parameters<typeof actualSelect.selectAuthProfile>[0]) =>
      actualSelect.selectAuthProfile(params),
    );
    mockedGetApiKeyForModel.mockReset();
    mockedGetApiKeyForModel.mockImplementation((params: Parameters<typeof actualModelAuth.getApiKeyForModel>[0]) =>
      actualModelAuth.getApiKeyForModel(params),
    );

    // Unmount Anthropic subscription (oauth/token/device_code) while leaving Anthropic api_key installed.
    setProviderExtensionInstalledResolver((providerId, credType) => {
      if (providerId === "anthropic") {
        return credType === "api_key" || credType === undefined;
      }
      return true;
    });
  });

  afterEach(() => {
    setProviderExtensionInstalledResolver(undefined);
    clearRuntimeAuthProfileStoreSnapshots();
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("never pays with the API key beside a subscription, picked or placed, whose extension can't be read", async () => {
    setProviderExtensionInstalledStateResolver((providerId, credType) =>
      providerId === "anthropic" && credType !== undefined && credType !== "api_key" ? "unknown" : "installed",
    );
    activeStore = makeAnthropicSharedStore(true);
    saveAuthProfileStore(activeStore, agentDir);
    clearRuntimeAuthProfileStoreSnapshots();
    mockedGetApiKeyForModel.mockClear();
    for (const source of ["user", "auto"] as const) {
      const sessionKey = `agent:main:unknown-${source}`;
      const sessionEntry: SessionEntry = {
        sessionId: `sess-unknown-${source}`,
        updatedAt: NOW,
        authProfileOverride: "anthropic:sub",
        authProfileOverrideSource: source,
      };
      const authProfileId = await resolveSessionAuthProfileOverride({
        cfg: {},
        provider: "anthropic",
        agentDir,
        sessionEntry,
        sessionStore: { [sessionKey]: sessionEntry },
        sessionKey,
      });
      expect(authProfileId).toBe("anthropic:sub");
      expect(sessionEntry).toMatchObject({ authProfileOverride: "anthropic:sub", authProfileOverrideSource: source });
      await expect(
        runEmbeddedPiAgent({
          ...overflowBaseRunParams,
          sessionId: sessionEntry.sessionId,
          sessionKey,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          agentDir,
          authProfileId,
          authProfileIdSource: source,
        }),
      ).rejects.toThrow(
        source === "user"
          ? 'can\'t read whether the "anthropic" sign-in extension is installed'
          : 'the "anthropic" sign-in extension is not installed',
      );
      expect(mockedGetApiKeyForModel).not.toHaveBeenCalled();
      expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
    }
  });

  it("fails closed with extension_not_installed for user and auto session pins (accountYes true and false)", async () => {
    for (const apiApproved of [true, false]) {
      activeStore = makeAnthropicSharedStore(apiApproved);
      saveAuthProfileStore(activeStore, agentDir);
      clearRuntimeAuthProfileStoreSnapshots();

      for (const source of ["user", "auto"] as const) {
        mockedGetApiKeyForModel.mockClear();
        mockedRunEmbeddedAttempt.mockClear();

        const sessionKey = `agent:main:live-${source}-${String(apiApproved)}`;
        const sessionEntry: SessionEntry = {
          sessionId: `sess-${source}`,
          updatedAt: NOW,
          authProfileOverride: "anthropic:sub",
          authProfileOverrideSource: source,
        };
        const authProfileId = await resolveSessionAuthProfileOverride({
          cfg: {},
          provider: "anthropic",
          agentDir,
          sessionEntry,
          sessionStore: { [sessionKey]: sessionEntry },
          sessionKey,
        });
        expect(authProfileId).toBe("anthropic:sub");
        expect(sessionEntry.authProfileOverride).toBe("anthropic:sub");

        let caught: unknown;
        try {
          await runEmbeddedPiAgent({
            ...overflowBaseRunParams,
            sessionId: `sess-${source}`,
            sessionKey,
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            agentDir,
            authProfileId,
            authProfileIdSource: source,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(HarnessFailoverError);
        expect((caught as Error).message).toContain('Provider "anthropic" is unavailable');
        expect((caught as Error).message).not.toContain("anthropic:sub");
        expect((caught as Error).message).toContain('the "anthropic" sign-in extension is not installed');
        expect(mockedGetApiKeyForModel).not.toHaveBeenCalled();
        expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();

        // Also confirm the direct getApiKeyForModel seam fails closed with the same missing-extension error.
        let modelAuthCaught: unknown;
        try {
          await actualModelAuth.getApiKeyForModel({
            model: {
              id: "claude-sonnet-4-6",
              provider: "anthropic",
              api: "anthropic-messages",
            } as Parameters<typeof actualModelAuth.getApiKeyForModel>[0]["model"],
            preferredProfile: authProfileId,
            store: activeStore,
            agentDir,
            routableFor: "chat",
          });
        } catch (err) {
          modelAuthCaught = err;
        }
        expect(modelAuthCaught).toBeInstanceOf(HarnessFailoverError);
        expect((modelAuthCaught as Error).message).toContain('Provider "anthropic" is unavailable');
        expect((modelAuthCaught as Error).message).not.toContain("anthropic:sub");
      }
    }
  });

  it("fails closed on the runner empty-candidate branch when only an absent subscription profile exists", async () => {
    activeStore = {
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
      order: { anthropic: ["anthropic:sub"] },
    };
    saveAuthProfileStore(activeStore, agentDir);
    clearRuntimeAuthProfileStoreSnapshots();

    let caught: unknown;
    try {
      await runEmbeddedPiAgent({
        ...overflowBaseRunParams,
        sessionId: "sess-empty-candidates",
        sessionKey: "agent:main:empty-candidates",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        agentDir,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HarnessFailoverError);
    expect((caught as Error).message).toContain('Provider "anthropic" is unavailable');
    expect((caught as Error).message).not.toContain("anthropic:sub");
    expect(mockedGetApiKeyForModel).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: undefined,
        routableFor: "chat",
      }),
    );
    expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
  });

  it("still allows a genuinely unpinned chat to use an already accountYes-approved api_key (Choice #3)", async () => {
    activeStore = makeAnthropicSharedStore(true);
    saveAuthProfileStore(activeStore, agentDir);
    clearRuntimeAuthProfileStoreSnapshots();

    const sessionKey = "agent:main:unpinned-approved";
    const sessionEntry: SessionEntry = { sessionId: "sess-unpinned-approved", updatedAt: NOW };
    const authProfileId = await resolveSessionAuthProfileOverride({
      cfg: {},
      provider: "anthropic",
      agentDir,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
    });
    expect(authProfileId).toBe("anthropic:api");

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      sessionId: "sess-unpinned-approved",
      sessionKey,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      agentDir,
      authProfileId,
      authProfileIdSource: sessionEntry.authProfileOverrideSource,
    });
    expect(mockedGetApiKeyForModel).toHaveBeenCalledWith(expect.objectContaining({ profileId: "anthropic:api" }));
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
  });

  it("refuses a user-picked account in unknown extension state, and asks no other account or model for it", async () => {
    activeStore = makeAnthropicSharedStore(true);
    saveAuthProfileStore(activeStore, agentDir);
    clearRuntimeAuthProfileStoreSnapshots();
    setProviderExtensionInstalledStateResolver(() => "unknown");

    mockedGetApiKeyForModel.mockClear();
    mockedRunEmbeddedAttempt.mockReset();
    mockedRunEmbeddedAttempt.mockRejectedValueOnce(new Error("transient failure on picked account"));

    const triedModels: string[] = [];
    let caught: unknown;
    try {
      await runWithModelFallback({
        cfg: {},
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        agentDir,
        namedProfileId: "anthropic:sub",
        fallbacksOverride: ["openai/gpt-5.5"],
        run: async (provider, model) => {
          triedModels.push(`${provider}/${model}`);
          return await runEmbeddedPiAgent({
            ...overflowBaseRunParams,
            sessionId: "sess-unknown-pin",
            sessionKey: "agent:main:unknown-pin",
            provider,
            model,
            agentDir,
            authProfileId: "anthropic:sub",
            authProfileIdSource: "user",
          });
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    // No key was asked for, the second anthropic:api account's included, and no fallback model was tried.
    expect(triedModels).not.toContain("openai/gpt-5.5");
    expect(mockedGetApiKeyForModel).not.toHaveBeenCalled();
    expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
  });

  it("never falls over to another account of the same provider when a picked account in unknown extension state is resting at its limit", async () => {
    const store = makeAnthropicSharedStore(true);
    store.usageStats = {
      "anthropic:sub": {
        cooldownUntil: Date.now() + 60_000,
        errorCount: 1,
      },
    };
    activeStore = store;
    saveAuthProfileStore(activeStore, agentDir);
    clearRuntimeAuthProfileStoreSnapshots();
    setProviderExtensionInstalledStateResolver(() => "unknown");

    mockedGetApiKeyForModel.mockClear();
    mockedSelectAuthProfile.mockClear();
    mockedRunEmbeddedAttempt.mockReset();

    let caught: unknown;
    try {
      await runEmbeddedPiAgent({
        ...overflowBaseRunParams,
        sessionId: "sess-unknown-cooldown",
        sessionKey: "agent:main:unknown-cooldown",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        agentDir,
        authProfileId: "anthropic:sub",
        authProfileIdSource: "user",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    const calledProfileIds = mockedGetApiKeyForModel.mock.calls.map((c) => (c[0] as { profileId?: string })?.profileId);
    expect(calledProfileIds).not.toContain("anthropic:api");
    expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
  });

  it("never falls over to another account of the same provider when a picked account is in unknown extension state and its key would fail", async () => {
    activeStore = makeAnthropicSharedStore(true);
    saveAuthProfileStore(activeStore, agentDir);
    clearRuntimeAuthProfileStoreSnapshots();
    setProviderExtensionInstalledStateResolver(() => "unknown");

    mockedGetApiKeyForModel.mockReset();
    mockedGetApiKeyForModel.mockImplementation(async (params: { profileId?: string }) => {
      if (params.profileId === "anthropic:sub") {
        throw new Error("key resolution failed for picked account");
      }
      return actualModelAuth.getApiKeyForModel(params as never);
    });
    mockedRunEmbeddedAttempt.mockReset();

    let caught: unknown;
    try {
      await runEmbeddedPiAgent({
        ...overflowBaseRunParams,
        sessionId: "sess-unknown-key-fail",
        sessionKey: "agent:main:unknown-key-fail",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        agentDir,
        authProfileId: "anthropic:sub",
        authProfileIdSource: "user",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    const calledProfileIds = mockedGetApiKeyForModel.mock.calls.map((c) => (c[0] as { profileId?: string })?.profileId);
    expect(calledProfileIds).toEqual([]);
    expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
  });

  it.each([
    { picked: "anthropic:api", after: "stays unreadable" },
    { picked: "anthropic:api", after: "can be read again" },
    { picked: "anthropic:sub", after: "stays unreadable" },
    { picked: "anthropic:sub", after: "can be read again" },
  ])(
    "stops on the picked $picked when the extension list turns unreadable while the run waits, and then $after",
    async ({ picked, after }) => {
      activeStore = makeAnthropicSharedStore(true);
      saveAuthProfileStore(activeStore, agentDir);
      clearRuntimeAuthProfileStoreSnapshots();
      setProviderExtensionInstalledStateResolver(() => "installed");
      mockedGetApiKeyForModel.mockClear();

      // The walk ends on the run's own error, which the harness otherwise never recognises.
      mockedIsFailoverError.mockImplementation((error: unknown) => error instanceof HarnessFailoverError);
      const triedModels: string[] = [];
      const walk = runWithModelFallback({
        cfg: {},
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        agentDir,
        namedProfileId: picked,
        fallbacksOverride: ["openai/gpt-5.5"],
        run: async (provider, model, options) => {
          triedModels.push(`${provider}/${model}`);
          if (provider === "openai") {
            return successAttempt();
          }
          setProviderExtensionInstalledStateResolver(() => "unknown");
          try {
            return await runEmbeddedPiAgent({
              ...overflowBaseRunParams,
              sessionId: "sess-unreadable-while-waiting",
              sessionKey: "agent:main:unreadable-while-waiting",
              provider,
              model,
              agentDir,
              authProfileId: picked,
              authProfileIdSource: "user",
              ...(options?.allowedProfileIds ? { allowedProfileIds: options.allowedProfileIds } : {}),
            });
          } finally {
            if (after === "can be read again") {
              setProviderExtensionInstalledStateResolver(() => "installed");
            }
          }
        },
      });

      await expect(walk).rejects.toMatchObject({
        attempts: [{ code: "extension_state_unreadable", error: expect.stringContaining("Nothing else was tried") }],
      });
      expect(triedModels).toEqual(["anthropic/claude-sonnet-4-6"]);
      expect(mockedGetApiKeyForModel).not.toHaveBeenCalled();
      expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
    },
  );

  it.each(["anthropic:api", "anthropic:sub"])(
    "stops on the picked %s it is handed, whatever account Arc placed the run on",
    async (picked) => {
      activeStore = makeAnthropicSharedStore(true);
      // Its sign-in is still good, so the run pays with it and asks for no new one.
      Object.assign(activeStore.profiles["anthropic:sub"] ?? {}, { expires: Date.now() + 3_600_000 });
      saveAuthProfileStore(activeStore, agentDir);
      clearRuntimeAuthProfileStoreSnapshots();
      mockedGetApiKeyForModel.mockClear();
      const run = async (pickedAccountId?: string) =>
        await runEmbeddedPiAgent({
          ...overflowBaseRunParams,
          sessionId: "sess-handed-pick",
          sessionKey: "agent:main:handed-pick",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          agentDir,
          authProfileId: picked === "anthropic:api" ? "anthropic:sub" : "anthropic:api",
          authProfileIdSource: "auto",
          ...(pickedAccountId ? { pickedAccountId } : {}),
        });
      // Only the picked account's extension can't be checked.
      setProviderExtensionInstalledStateResolver((_provider, credType) =>
        (credType === "api_key" || credType === undefined) === (picked === "anthropic:api") ? "unknown" : "installed",
      );
      await expect(run(picked)).rejects.toMatchObject({ code: "extension_state_unreadable", profileId: picked });
      expect(mockedGetApiKeyForModel).not.toHaveBeenCalled();

      // Handing the pick changes nothing while it can run.
      setProviderExtensionInstalledStateResolver(() => "installed");
      await run(picked);
      const paidWithPick = mockedGetApiKeyForModel.mock.calls.map(([call]) => call.profileId);
      mockedGetApiKeyForModel.mockClear();
      await run();
      expect(mockedGetApiKeyForModel.mock.calls.map(([call]) => call.profileId)).toEqual(paidWithPick);
    },
  );
});
