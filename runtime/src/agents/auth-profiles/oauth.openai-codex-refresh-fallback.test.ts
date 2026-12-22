import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { captureEnv } from "../../test-utils/env.js";
import { FailoverError } from "../failover-error.js";
import { AUTH_PROFILE_FILENAME } from "./constants.js";
import { hashOAuthRefreshCredential } from "./oauth-refresh-failure.js";
import { REACTIVE_OAUTH_REFRESH_DEADLINE_MS, resolveApiKeyForProfile } from "./oauth.js";
import { upsertAuthProfile } from "./profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore, saveAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";

const { getOAuthApiKeyMock, refreshPiOAuthCredentialMock } = vi.hoisted(() => {
  const getOAuthApiKeyMock = vi.fn(async () => {
    throw new Error("Failed to extract accountId from token");
  });
  return {
    getOAuthApiKeyMock,
    refreshPiOAuthCredentialMock: vi.fn(async () => await getOAuthApiKeyMock()),
  };
});

const { saveJsonFileAtomicAsyncMock } = vi.hoisted(() => ({
  saveJsonFileAtomicAsyncMock: vi.fn(),
}));

const { writeOAuthDiagnosticEventMock } = vi.hoisted(() => ({
  writeOAuthDiagnosticEventMock: vi.fn(),
}));

const { applyOAuthRefreshPostPersistSideEffectsMock } = vi.hoisted(() => ({
  applyOAuthRefreshPostPersistSideEffectsMock: vi.fn(async () => undefined),
}));

vi.mock("../../infra/json-file.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/json-file.js")>();
  saveJsonFileAtomicAsyncMock.mockImplementation(actual.saveJsonFileAtomicAsync);
  return {
    ...actual,
    saveJsonFileAtomicAsync: saveJsonFileAtomicAsyncMock,
  };
});

vi.mock("./oauth-debug-log.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./oauth-debug-log.js")>();
  return { ...actual, writeOAuthDiagnosticEvent: writeOAuthDiagnosticEventMock };
});

vi.mock("./oauth-refresh-post-persist.js", () => ({
  applyOAuthRefreshPostPersistSideEffects: applyOAuthRefreshPostPersistSideEffectsMock,
}));

const {
  refreshProviderOAuthCredentialWithPluginMock,
  formatProviderAuthProfileApiKeyWithPluginMock,
  buildProviderAuthDoctorHintWithPluginMock,
} = vi.hoisted(() => ({
  refreshProviderOAuthCredentialWithPluginMock: vi.fn<
    (params?: { context?: unknown }) => Promise<
      | {
          access: string;
          refresh: string;
          expires: number;
        }
      | undefined
    >
  >(async (_params?: { context?: unknown }) => undefined),
  formatProviderAuthProfileApiKeyWithPluginMock: vi.fn(() => undefined),
  buildProviderAuthDoctorHintWithPluginMock: vi.fn(async () => undefined),
}));

vi.mock("@earendil-works/pi-ai/oauth", async () => {
  const actual = await vi.importActual<typeof import("@earendil-works/pi-ai/oauth")>("@earendil-works/pi-ai/oauth");
  return {
    ...actual,
    getOAuthApiKey: getOAuthApiKeyMock,
    getOAuthProviders: () => [
      { id: "openai-codex", envApiKey: "OPENAI_API_KEY", oauthTokenEnv: "OPENAI_OAUTH_TOKEN" }, // pragma: allowlist secret
      { id: "anthropic", envApiKey: "ANTHROPIC_API_KEY", oauthTokenEnv: "ANTHROPIC_OAUTH_TOKEN" }, // pragma: allowlist secret
    ],
  };
});

vi.mock("../pi-native-providers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pi-native-providers.js")>();
  return { ...actual, refreshPiOAuthCredential: refreshPiOAuthCredentialMock }; // secret-scan-ok: mock function
});

// The runtime shim imports this module lazily. Mock the lazy target as well so
// Vitest does not transform and initialise the full plugin graph while the auth
// store lock is held.
vi.mock("../../plugins/provider-runtime.js", () => ({
  refreshProviderOAuthCredentialWithPlugin: refreshProviderOAuthCredentialWithPluginMock,
  formatProviderAuthProfileApiKeyWithPlugin: formatProviderAuthProfileApiKeyWithPluginMock,
  buildProviderAuthDoctorHintWithPlugin: buildProviderAuthDoctorHintWithPluginMock,
}));

function createExpiredOauthStore(params: { profileId: string; provider: string; access?: string }): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [params.profileId]: {
        type: "oauth",
        provider: params.provider,
        access: params.access ?? "cached-access-token",
        refresh: "refresh-token",
        expires: Date.now() - 60_000,
      },
    },
  };
}

describe("resolveApiKeyForProfile openai-codex refresh fallback", () => {
  const envSnapshot = captureEnv([
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_AGENT_DIR",
    "PI_CODING_AGENT_DIR",
    "PLAYER_ONE_AUTH_SINGLE_STORE",
  ]);
  let tempRoot = "";
  let agentDir = "";

  beforeEach(async () => {
    saveJsonFileAtomicAsyncMock.mockClear();
    writeOAuthDiagnosticEventMock.mockClear();
    applyOAuthRefreshPostPersistSideEffectsMock.mockClear();
    getOAuthApiKeyMock.mockClear();
    refreshPiOAuthCredentialMock.mockClear();
    refreshProviderOAuthCredentialWithPluginMock.mockReset();
    refreshProviderOAuthCredentialWithPluginMock.mockResolvedValue(undefined);
    formatProviderAuthProfileApiKeyWithPluginMock.mockReset();
    formatProviderAuthProfileApiKeyWithPluginMock.mockReturnValue(undefined);
    buildProviderAuthDoctorHintWithPluginMock.mockReset();
    buildProviderAuthDoctorHintWithPluginMock.mockResolvedValue(undefined);
    clearRuntimeAuthProfileStoreSnapshots();
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-codex-refresh-fallback-"));
    agentDir = path.join(tempRoot, "agents", "main", "agent");
    await fs.mkdir(agentDir, { recursive: true });
    process.env.PLAYER_ONE_STATE_DIR = tempRoot;
    process.env.PLAYER_ONE_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    // Keep this file hermetic on Windows, where os.homedir() continues to
    // resolve the real user profile despite Vitest's HOME/USERPROFILE sandbox.
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  });

  afterEach(async () => {
    vi.useRealTimers();
    clearRuntimeAuthProfileStoreSnapshots();
    envSnapshot.restore();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it("persists and returns a successful provider-plugin rotation", async () => {
    const profileId = "openai-codex:default";
    refreshProviderOAuthCredentialWithPluginMock.mockImplementationOnce(async () => {
      expect(ensureAuthProfileStore(agentDir).usageStats?.[profileId]?.oauthRefreshFailure).toMatchObject({
        kind: "in_flight",
        attemptCount: 1,
      });
      return {
        access: "rotated-access-token",
        refresh: "rotated-refresh-token",
        expires: Date.now() + 60 * 60_000,
      };
    });
    saveAuthProfileStore(
      createExpiredOauthStore({
        profileId,
        provider: "openai-codex",
      }),
      agentDir,
    );

    const result = await resolveApiKeyForProfile({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      agentDir,
    });

    expect(result).toEqual({
      apiKey: "rotated-access-token", // secret-scan-ok: synthetic test credential
      provider: "openai-codex",
      email: undefined,
    });
    expect(refreshProviderOAuthCredentialWithPluginMock).toHaveBeenCalledTimes(1);
    expect(ensureAuthProfileStore(agentDir).profiles[profileId]).toMatchObject({
      access: "rotated-access-token",
      refresh: "rotated-refresh-token",
    });
  });

  it.each([
    ["blank access", { access: "" }],
    ["blank refresh", { refresh: "" }],
    ["non-finite expiry", { expires: Number.NaN }],
    ["expired result", { expires: 1 }],
  ])("rejects a malformed provider-plugin result with %s without persisting it", async (_, invalid) => {
    const profileId = "openai-codex:default";
    saveAuthProfileStore(createExpiredOauthStore({ profileId, provider: "openai-codex" }), agentDir);
    refreshProviderOAuthCredentialWithPluginMock.mockResolvedValueOnce({
      access: "rotated-access-token",
      refresh: "rotated-refresh-token",
      expires: Date.now() + 60 * 60_000,
      ...invalid,
    });

    const error = await resolveApiKeyForProfile({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      agentDir,
    }).catch((cause: unknown) => cause);

    expect(error).toMatchObject({
      reason: "auth_permanent",
      code: "oauth_refresh_reconnect_required",
    });
    expect(ensureAuthProfileStore(agentDir).profiles[profileId]).toMatchObject({
      access: "cached-access-token",
      refresh: "refresh-token",
    });
    expect(ensureAuthProfileStore(agentDir).usageStats?.[profileId]?.oauthRefreshFailure).toMatchObject({
      kind: "terminal",
      attemptCount: 1,
    });

    await resolveApiKeyForProfile({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      agentDir,
    }).catch(() => undefined);
    expect(refreshProviderOAuthCredentialWithPluginMock).toHaveBeenCalledTimes(1);
  });

  it("persists a rotated credential before invoking a provider formatter", async () => {
    const profileId = "openai-codex:default";
    const formatterError = new Error("provider formatter unavailable");
    saveAuthProfileStore(createExpiredOauthStore({ profileId, provider: "openai-codex" }), agentDir);
    refreshProviderOAuthCredentialWithPluginMock.mockResolvedValueOnce({
      access: "rotated-access-token",
      refresh: "rotated-refresh-token",
      expires: Date.now() + 60 * 60_000,
    });
    formatProviderAuthProfileApiKeyWithPluginMock.mockImplementation(() => {
      throw formatterError;
    });

    const error = await resolveApiKeyForProfile({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      agentDir,
    }).catch((cause: unknown) => cause);

    expect(error).toBe(formatterError);
    expect(ensureAuthProfileStore(agentDir).profiles[profileId]).toMatchObject({
      access: "rotated-access-token",
      refresh: "rotated-refresh-token",
    });
    expect(ensureAuthProfileStore(agentDir).usageStats?.[profileId]?.oauthRefreshFailure).toBeUndefined();

    formatProviderAuthProfileApiKeyWithPluginMock.mockReturnValue(undefined);
    await expect(
      resolveApiKeyForProfile({
        store: ensureAuthProfileStore(agentDir),
        profileId,
        agentDir,
      }),
    ).resolves.toMatchObject({ apiKey: "rotated-access-token" }); // secret-scan-ok: synthetic test credential
    expect(refreshProviderOAuthCredentialWithPluginMock).toHaveBeenCalledTimes(1);
  });

  it("keeps a generic non-codex refresh failure transient", async () => {
    // xAI with no plugin hook: the only provider whose refresh still rides
    // the generic Pi path, so the mocked generic failure applies. Every other
    // Pi OAuth provider exchanges at its runtime-owned seam (#452, #14), and a
    // real fetch from a unit test is exactly what this must never do.
    const profileId = "xai:default";
    saveAuthProfileStore(
      createExpiredOauthStore({
        profileId,
        provider: "xai",
      }),
      agentDir,
    );

    const error = await resolveApiKeyForProfile({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      agentDir,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(FailoverError);
    expect(error).toMatchObject({
      reason: "overloaded",
      code: "oauth_refresh_retry_scheduled",
      retryAfterMs: 60_000,
    });
  });

  it("lets an interactive Test force a real exchange through an active backoff", async () => {
    // Operator ruling: the Test button must always skip "retry after" -- a
    // manual interaction overrides cooldown timers and forces the truth out.
    const profileId = "openai-codex:default";
    saveAuthProfileStore(
      createExpiredOauthStore({
        profileId,
        provider: "openai-codex",
      }),
      agentDir,
    );
    // Background retries put the profile deep in transient backoff.
    const store = ensureAuthProfileStore(agentDir);
    refreshProviderOAuthCredentialWithPluginMock.mockRejectedValueOnce(new Error("HTTP 503 from token endpoint"));
    await resolveApiKeyForProfile({ store, profileId, agentDir }).catch(() => undefined);

    // A non-interactive caller is deferred, exactly as before.
    const deferred = await resolveApiKeyForProfile({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      agentDir,
    }).catch((error: unknown) => error);
    expect(deferred).toMatchObject({ code: "oauth_refresh_retry_deferred" });

    // The interactive caller attempts a real exchange and succeeds.
    refreshProviderOAuthCredentialWithPluginMock.mockResolvedValueOnce({
      access: "forced-access-token",
      refresh: "forced-refresh-token",
      expires: Date.now() + 60 * 60_000,
    });
    await expect(
      resolveApiKeyForProfile({
        store: ensureAuthProfileStore(agentDir),
        profileId,
        agentDir,
        force: true,
      }),
    ).resolves.toMatchObject({
      apiKey: "forced-access-token", // secret-scan-ok: synthetic test credential
    });
  });

  it("routes a provider-declared dead refresh token to reconnect-required, not retry (#480)", async () => {
    const profileId = "openai-codex:default";
    saveAuthProfileStore(
      createExpiredOauthStore({
        profileId,
        provider: "openai-codex",
      }),
      agentDir,
    );
    // Verbatim provider answer observed live on tenant-1a2b3c4e: the token is
    // dead and the provider says to sign in again. Anything but terminal here
    // pins callers to "temporarily delayed, retry shortly" forever and the
    // reconnect-required surface never fires.
    const providerError = Object.assign(new Error("OpenAI Codex token refresh failed (401)"), {
      status: 401,
      error: {
        message: "Could not validate your refresh token. Please try signing in again.",
        code: "invalid_refresh_token",
      },
    });
    refreshProviderOAuthCredentialWithPluginMock.mockRejectedValueOnce(providerError);

    const firstError = await resolveApiKeyForProfile({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      agentDir,
    }).catch((error: unknown) => error);

    expect(firstError).toBeInstanceOf(FailoverError);
    expect(firstError).toMatchObject({
      reason: "auth_permanent",
      code: "oauth_refresh_reconnect_required",
    });
    expect((firstError as Error).message).toMatch(/Reconnect this provider account/);
    expect(ensureAuthProfileStore(agentDir).usageStats?.[profileId]?.oauthRefreshFailure).toMatchObject({
      kind: "terminal",
    });
    // auth_permanent is what model-fallback's provider skip and the rotation
    // whitelist key on; "overloaded" was the mislabel that pinned requests to
    // the dead profile instead of its healthy siblings.
    expect(refreshProviderOAuthCredentialWithPluginMock).toHaveBeenCalledTimes(1);
  });

  it("persists a terminal refresh rejection and suppresses further provider calls", async () => {
    const profileId = "openai-codex:default";
    saveAuthProfileStore(
      createExpiredOauthStore({
        profileId,
        provider: "openai-codex",
      }),
      agentDir,
    );
    const providerError = Object.assign(new Error('invalid_grant: refresh credential "DO-NOT-SURFACE" was rejected'), {
      code: "invalid_grant",
    });
    refreshProviderOAuthCredentialWithPluginMock.mockRejectedValueOnce(providerError);

    const firstError = await resolveApiKeyForProfile({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      agentDir,
    }).catch((error: unknown) => error);

    expect(firstError).toBeInstanceOf(FailoverError);
    expect(firstError).toMatchObject({
      reason: "auth_permanent",
      provider: "openai-codex",
      profileId,
      code: "oauth_refresh_reconnect_required",
      cause: providerError,
    });
    expect((firstError as Error).message).toMatch(/Reconnect this provider account/);
    expect((firstError as Error).message).not.toContain("DO-NOT-SURFACE");
    expect(refreshProviderOAuthCredentialWithPluginMock).toHaveBeenCalledTimes(1);
    expect(ensureAuthProfileStore(agentDir).usageStats?.[profileId]?.oauthRefreshFailure).toMatchObject({
      kind: "terminal",
      attemptCount: 1,
    });

    const secondError = await resolveApiKeyForProfile({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      agentDir,
    }).catch((error: unknown) => error);

    expect(secondError).toBeInstanceOf(FailoverError);
    expect(secondError).toMatchObject({
      reason: "auth_permanent",
      code: "oauth_refresh_reconnect_required",
      cause: undefined,
    });
    expect(refreshProviderOAuthCredentialWithPluginMock).toHaveBeenCalledTimes(1);
  });

  it("bounds a hung reactive exchange and persists its late success", async () => {
    vi.useFakeTimers();
    const profileId = "openai-codex:default";
    saveAuthProfileStore(
      createExpiredOauthStore({
        profileId,
        provider: "openai-codex",
      }),
      agentDir,
    );
    let markExchangeEntered!: () => void;
    const exchangeEntered = new Promise<void>((resolve) => {
      markExchangeEntered = resolve;
    });
    let releaseLateSuccess!: () => void;
    const lateSuccess = new Promise<void>((resolve) => {
      releaseLateSuccess = resolve;
    });
    refreshProviderOAuthCredentialWithPluginMock.mockImplementationOnce(async () => {
      markExchangeEntered();
      await lateSuccess;
      return {
        access: "late-access-token",
        refresh: "late-refresh-token",
        expires: Date.now() + 60 * 60_000,
      };
    });

    const pending = resolveApiKeyForProfile({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      agentDir,
    }).catch((error: unknown) => error);
    await exchangeEntered;

    await expect(
      upsertAuthProfile({
        profileId: "anthropic:unrelated",
        agentDir,
        credential: {
          type: "token",
          provider: "anthropic",
          token: "example-unrelated-token",
        },
      }),
    ).resolves.not.toBeNull();
    expect(ensureAuthProfileStore(agentDir).profiles["anthropic:unrelated"]).toMatchObject({
      type: "token",
      token: "example-unrelated-token",
    });
    await vi.advanceTimersByTimeAsync(REACTIVE_OAUTH_REFRESH_DEADLINE_MS);
    const firstError = await pending;

    expect(firstError).toBeInstanceOf(FailoverError);
    expect(firstError).toMatchObject({
      reason: "timeout",
      code: "oauth_refresh_in_flight",
      retryAfterMs: 5_000,
    });
    expect(ensureAuthProfileStore(agentDir).usageStats?.[profileId]?.oauthRefreshFailure).toMatchObject({
      kind: "in_flight",
      attemptId: expect.any(String),
      attemptCount: 1,
    });

    const secondError = await resolveApiKeyForProfile({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      agentDir,
    }).catch((error: unknown) => error);
    expect(secondError).toMatchObject({
      reason: "timeout",
      code: "oauth_refresh_in_flight",
      retryAfterMs: 5_000,
    });
    expect(refreshProviderOAuthCredentialWithPluginMock).toHaveBeenCalledTimes(1);
    expect(applyOAuthRefreshPostPersistSideEffectsMock).not.toHaveBeenCalled();

    releaseLateSuccess();
    await vi.waitFor(() => {
      expect(ensureAuthProfileStore(agentDir).profiles[profileId]).toMatchObject({
        access: "late-access-token",
        refresh: "late-refresh-token",
      });
      expect(ensureAuthProfileStore(agentDir).usageStats?.[profileId]?.oauthRefreshFailure).toBeUndefined();
    });
    expect(applyOAuthRefreshPostPersistSideEffectsMock).toHaveBeenCalledTimes(1);
    expect(applyOAuthRefreshPostPersistSideEffectsMock).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai-codex", profileId }),
    );
  });

  it("does not let a late reactive success overwrite a reconnected credential", async () => {
    const profileId = "openai-codex:default";
    saveAuthProfileStore(createExpiredOauthStore({ profileId, provider: "openai-codex" }), agentDir);
    let markExchangeEntered!: () => void;
    const exchangeEntered = new Promise<void>((resolve) => {
      markExchangeEntered = resolve;
    });
    let releaseExchange!: () => void;
    const heldExchange = new Promise<void>((resolve) => {
      releaseExchange = resolve;
    });
    refreshProviderOAuthCredentialWithPluginMock.mockImplementationOnce(async () => {
      markExchangeEntered();
      await heldExchange;
      return {
        access: "late-access-token",
        refresh: "late-refresh-token",
        expires: Date.now() + 60 * 60_000,
      };
    });
    const pending = resolveApiKeyForProfile({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      agentDir,
    });
    await exchangeEntered;

    await expect(
      upsertAuthProfile({
        profileId,
        agentDir,
        credential: {
          type: "oauth",
          provider: "openai-codex",
          access: "replacement-access-token",
          refresh: "replacement-refresh-token",
          expires: Date.now() + 2 * 60 * 60_000,
        },
      }),
    ).resolves.not.toBeNull();
    releaseExchange();

    await expect(pending).resolves.toBeNull();
    expect(ensureAuthProfileStore(agentDir).profiles[profileId]).toMatchObject({
      access: "replacement-access-token",
      refresh: "replacement-refresh-token",
    });
    expect(ensureAuthProfileStore(agentDir).usageStats?.[profileId]?.oauthRefreshFailure).toBeUndefined();
    expect(refreshProviderOAuthCredentialWithPluginMock).toHaveBeenCalledTimes(1);
    expect(applyOAuthRefreshPostPersistSideEffectsMock).not.toHaveBeenCalled();
  });

  it.each(["minimax-portal", "unknown-oauth-provider"])(
    "marks an expired %s OAuth credential terminal when no refresh handler exists",
    async (provider) => {
      const profileId = `${provider}:default`;
      saveAuthProfileStore(createExpiredOauthStore({ profileId, provider }), agentDir);

      const firstError = await resolveApiKeyForProfile({
        store: ensureAuthProfileStore(agentDir),
        profileId,
        agentDir,
      }).catch((error: unknown) => error);

      expect(firstError).toMatchObject({
        reason: "auth_permanent",
        code: "oauth_refresh_reconnect_required",
      });
      expect(ensureAuthProfileStore(agentDir).usageStats?.[profileId]?.oauthRefreshFailure).toMatchObject({
        kind: "terminal",
        code: "refresh_not_supported",
        attemptCount: 1,
      });
      expect(writeOAuthDiagnosticEventMock).toHaveBeenCalledWith(
        "refresh_FAILED",
        expect.objectContaining({
          source: "reactive_refresh",
          profileId,
          provider,
          kind: "terminal",
          code: "refresh_not_supported",
        }),
      );

      await resolveApiKeyForProfile({
        store: ensureAuthProfileStore(agentDir),
        profileId,
        agentDir,
      }).catch(() => undefined);
      expect(refreshProviderOAuthCredentialWithPluginMock).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps provider dispatcher load failures transient", async () => {
    const provider = "unavailable-oauth-plugin";
    const profileId = `${provider}:default`;
    const loadError = new Error("provider plugin could not be loaded");
    saveAuthProfileStore(createExpiredOauthStore({ profileId, provider }), agentDir);
    refreshProviderOAuthCredentialWithPluginMock.mockRejectedValueOnce(loadError);

    const error = await resolveApiKeyForProfile({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      agentDir,
    }).catch((cause: unknown) => cause);

    expect(error).toMatchObject({
      reason: "overloaded",
      code: "oauth_refresh_retry_scheduled",
      cause: loadError,
    });
    expect(ensureAuthProfileStore(agentDir).usageStats?.[profileId]?.oauthRefreshFailure).toMatchObject({
      kind: "transient",
      attemptCount: 1,
    });
    expect(writeOAuthDiagnosticEventMock).toHaveBeenCalledWith(
      "refresh_FAILED",
      expect.objectContaining({
        provider,
        kind: "transient",
        code: "exchange_failed",
      }),
    );
  });

  it("does not re-exchange a consumed credential after refreshed-store persistence fails", async () => {
    const profileId = "openai-codex:default";
    saveAuthProfileStore(
      createExpiredOauthStore({
        profileId,
        provider: "openai-codex",
      }),
      agentDir,
    );
    refreshProviderOAuthCredentialWithPluginMock.mockResolvedValue({
      access: "rotated-access-token",
      refresh: "rotated-refresh-token",
      expires: Date.now() + 60 * 60_000,
    });
    const persistError = new Error("auth store write unavailable");
    const regularSave = saveJsonFileAtomicAsyncMock.getMockImplementation();
    if (!regularSave) {
      throw new Error("save mock is missing its real implementation");
    }
    // Fail the account file's own second write (the refreshed store), never the
    // non-secret sidecar beside it: the in-flight marker is the first store write.
    let storeWrites = 0;
    const failedStoreWrites: string[] = [];
    saveJsonFileAtomicAsyncMock.mockImplementation(async (...args: Parameters<typeof regularSave>) => {
      if (path.basename(String(args[0])) === AUTH_PROFILE_FILENAME) {
        storeWrites += 1;
        if (storeWrites === 2) {
          failedStoreWrites.push(String(args[0]));
          throw persistError;
        }
      }
      return await regularSave(...args);
    });

    try {
      await resolveApiKeyForProfile({
        store: ensureAuthProfileStore(agentDir),
        profileId,
        agentDir,
      }).catch(() => undefined);

      expect(failedStoreWrites).toHaveLength(1);
      expect(refreshProviderOAuthCredentialWithPluginMock).toHaveBeenCalledTimes(1);
      expect(ensureAuthProfileStore(agentDir).usageStats?.[profileId]?.oauthRefreshFailure).toMatchObject({
        kind: "in_flight",
        attemptId: expect.any(String),
        attemptCount: 1,
      });

      await resolveApiKeyForProfile({
        store: ensureAuthProfileStore(agentDir),
        profileId,
        agentDir,
      }).catch(() => undefined);

      expect(refreshProviderOAuthCredentialWithPluginMock).toHaveBeenCalledTimes(1);
    } finally {
      saveJsonFileAtomicAsyncMock.mockImplementation(regularSave);
    }
  });

  it("does not replay a credential whose in-flight marker survived a restart", async () => {
    const profileId = "openai-codex:default";
    const store = createExpiredOauthStore({ profileId, provider: "openai-codex" });
    const credential = store.profiles[profileId]; // secret-scan-ok: synthetic test credential
    if (credential?.type !== "oauth" || !credential.refresh) {
      throw new Error("test OAuth credential is missing");
    }
    store.usageStats = {
      [profileId]: {
        oauthRefreshFailure: {
          credentialHash: hashOAuthRefreshCredential({
            provider: credential.provider,
            refresh: credential.refresh,
          }),
          kind: "in_flight",
          attemptCount: 1,
          failedAt: Date.now(),
        },
      },
    };
    saveAuthProfileStore(store, agentDir);

    const error = await resolveApiKeyForProfile({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      agentDir,
    }).catch((cause: unknown) => cause);

    expect(error).toMatchObject({
      reason: "auth_permanent",
      code: "oauth_refresh_reconnect_required",
    });
    expect(refreshProviderOAuthCredentialWithPluginMock).not.toHaveBeenCalled();
  });

  it("keeps using a valid access token after its refresh credential is rejected", async () => {
    const profileId = "openai-codex:default";
    const store = createExpiredOauthStore({
      profileId,
      provider: "openai-codex",
      access: "still-valid-access-token",
    });
    const credential = store.profiles[profileId]; // secret-scan-ok: synthetic test credential
    if (credential?.type !== "oauth" || !credential.refresh) {
      throw new Error("test OAuth credential is missing");
    }
    credential.expires = Date.now() + 60 * 60_000;
    store.usageStats = {
      [profileId]: {
        oauthRefreshFailure: {
          credentialHash: hashOAuthRefreshCredential({
            provider: credential.provider,
            refresh: credential.refresh,
          }),
          kind: "terminal",
          attemptCount: 1,
          failedAt: Date.now(),
        },
      },
    };
    saveAuthProfileStore(store, agentDir);

    await expect(
      resolveApiKeyForProfile({
        store: ensureAuthProfileStore(agentDir),
        profileId,
        agentDir,
      }),
    ).resolves.toMatchObject({
      apiKey: "still-valid-access-token", // secret-scan-ok: synthetic test credential
      provider: "openai-codex",
    });
    expect(refreshProviderOAuthCredentialWithPluginMock).not.toHaveBeenCalled();
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "defers transient refresh retries and clears the marker after recovery",
    async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-08-18T14:00:00.000Z"));
      const profileId = "anthropic:default";
      saveAuthProfileStore(
        createExpiredOauthStore({
          profileId,
          provider: "anthropic",
        }),
        agentDir,
      );
      refreshProviderOAuthCredentialWithPluginMock
        .mockRejectedValueOnce(new Error("HTTP 503 from token endpoint"))
        .mockResolvedValueOnce({
          access: "recovered-access-token",
          refresh: "recovered-refresh-token",
          expires: Date.now() + 60 * 60_000,
        });

      const firstError = await resolveApiKeyForProfile({
        store: ensureAuthProfileStore(agentDir),
        profileId,
        agentDir,
      }).catch((error: unknown) => error);
      expect(firstError).toBeInstanceOf(FailoverError);
      expect(firstError).toMatchObject({
        reason: "timeout",
        code: "oauth_refresh_retry_scheduled",
        retryAfterMs: 60_000,
      });
      expect((firstError as Error).message).toMatch(/failed temporarily/);
      expect((firstError as Error).message).not.toContain("HTTP 503");

      const deferredError = await resolveApiKeyForProfile({
        store: ensureAuthProfileStore(agentDir),
        profileId,
        agentDir,
      }).catch((error: unknown) => error);
      expect(deferredError).toBeInstanceOf(FailoverError);
      expect(deferredError).toMatchObject({
        reason: "overloaded",
        code: "oauth_refresh_retry_deferred",
        retryAfterMs: 60_000,
      });
      expect((deferredError as Error).message).toMatch(/temporarily delayed/);
      expect(refreshProviderOAuthCredentialWithPluginMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_000);
      await expect(
        resolveApiKeyForProfile({
          store: ensureAuthProfileStore(agentDir),
          profileId,
          agentDir,
        }),
      ).resolves.toMatchObject({
        apiKey: "recovered-access-token", // secret-scan-ok: synthetic test credential
        provider: "anthropic",
      });
      expect(refreshProviderOAuthCredentialWithPluginMock).toHaveBeenCalledTimes(2);
      const recoveredStore = ensureAuthProfileStore(agentDir);
      expect(recoveredStore.usageStats?.[profileId]?.oauthRefreshFailure).toBeUndefined();
      expect(recoveredStore.profiles[profileId]).toMatchObject({
        access: "recovered-access-token",
        refresh: "recovered-refresh-token",
      });
    },
  );
});
