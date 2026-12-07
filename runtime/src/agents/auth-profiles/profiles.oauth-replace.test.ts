import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isDeadRefreshCredential, OAuthRefreshRejectedError } from "../oauth-refresh-exchange.js";
import {
  __testing as refreshFailureTesting,
  calculateOAuthRefreshBackoffMs,
  computeOAuthRefreshFailureState,
  computeOAuthRefreshInFlightState,
  describeOAuthRefreshExchangeError,
  hashOAuthRefreshCredential,
  isTerminalOAuthRefreshExchangeError,
  markOAuthRefreshCredentialTerminal,
  resolveOAuthRefreshFailureGate,
} from "./oauth-refresh-failure.js";
import { __testing as terminalEventsTesting, onOAuthTerminalCredential } from "./oauth-terminal-events.js";
import type { AuthProfileStore, OAuthCredential, ResolvedOAuthCredential } from "./types.js";

const mocks = vi.hoisted(() => ({
  syncExternalCliCredentials: vi.fn((_: AuthProfileStore) => false),
  resolveOAuthCredential: vi.fn(),
  rotateOAuthCredential: vi.fn(),
}));

vi.mock("../../vault/oauth-credentials.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../vault/oauth-credentials.js")>();
  return {
    ...actual,
    resolveOAuthCredential: mocks.resolveOAuthCredential, // secret-scan-ok: mock function
    rotateOAuthCredential: mocks.rotateOAuthCredential, // secret-scan-ok: mock function
  };
});

vi.mock("./external-cli-sync.js", () => ({
  syncExternalCliCredentials: mocks.syncExternalCliCredentials, // secret-scan-ok: mock function
}));

const previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const { deleteAuthProfile, OAUTH_REFRESH_EXCHANGE_TIMEOUT_MS, refreshOAuthProfileWithLock, upsertAuthProfile } =
  await import("./profiles.js");
const {
  clearRuntimeAuthProfileStoreSnapshots,
  loadAuthProfileStore,
  resolveAuthProfileStoreIdentity,
  withAuthProfileStoreLock,
} = await import("./store.js");
const runtimeCredentialUpdates = await import("./runtime-credential-updates.js");

describe("OAuth refresh exchange failure classification", () => {
  it.each([
    {
      response: {
        data: {
          error: {
            message: "Your session has ended. Please sign in again.",
            type: "invalid_request_error",
            code: "refresh_token_invalidated",
          },
        },
      },
    },
    { error: "invalid_grant_error" },
    {
      message: "OAuth refresh returned an invalid response",
      oauthRefreshCredentialConsumed: true,
    },
    {
      message: "GitHub OAuth credential rejected",
      oauthRefreshCredentialRejected: true,
    },
    { diagnostic: { code: "missing_refresh_token" } },
    {
      // OpenAI Codex's verbatim dead-refresh-token shape (#480): observed live
      // on tenant-1a2b3c4e, HTTP 401 with a nested error.code. Classified
      // transient for eleven days, retried hourly, "retry shortly" guidance.
      status: 401,
      error: {
        message: "Could not validate your refresh token. Please try signing in again.",
        code: "invalid_refresh_token",
      },
    },
    {
      // OpenAI's OTHER dead-refresh-token vocabulary, captured live from
      // auth.openai.com on 2026-08-20 during #480 verification: an expired or
      // unknown refresh token gets 401 token_expired (a revoked one gets
      // invalid_refresh_token). Same operator meaning: sign in again.
      status: 401,
      error: {
        message: "Could not validate your token. Please try signing in again.",
        type: "invalid_request_error",
        param: null,
        code: "token_expired",
      },
    },
    {
      // Anthropic's dead-refresh-token shape, verbatim from the 18-19 Aug
      // incident logs (#444, host.example.com): flat error string, prose in a sibling key.
      status: 400,
      error: "invalid_grant",
      error_description: "Refresh token expired",
    },
  ])("classifies terminal refresh-credential rejection", (error) => {
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(true);
  });

  it.each([
    new Error("HTTP 503 from token endpoint"),
    new Error("network timeout"),
    new Error("429 rate limit"),
    new Error("access token expired"),
    new Error("401 invalid_token"),
    new Error("Kimi Code token refresh unauthorized (status 401)"),
    new Error('OAuth token refresh failed: 400 {"error":"invalid_grant","error_description":"Refresh token expired"}'),
    "The refresh token has expired",
    "OAuth credential has no refresh token",
    "The already-used refresh-token was rejected",
    {
      response: {
        data: {
          error: {
            message: "invalid_grant: refresh token revoked",
          },
        },
      },
    },
    { status: 400, body: "invalid_grant: refresh token revoked" },
  ])("leaves retryable or non-refresh failures transient", (error) => {
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
  });

  it("does not promote provider prose into a durable OAuth code", () => {
    const diagnostic = describeOAuthRefreshExchangeError(
      new Error('OAuth token refresh failed: HTTP 400 {"error":"invalid_grant","refresh_token":"DO-NOT-LOG"}'),
    );

    expect(diagnostic).toEqual({ code: "provider_rejected", httpStatus: 400 });
    expect(JSON.stringify(diagnostic)).not.toContain("DO-NOT-LOG");
  });

  it("preserves an exact structured invalid_grant code", () => {
    const diagnostic = describeOAuthRefreshExchangeError({
      status: 400,
      response: {
        data: {
          error: "invalid_grant",
          error_description: "refresh token DO-NOT-LOG expired",
        },
      },
    });

    expect(diagnostic).toEqual({ code: "invalid_grant", httpStatus: 400 });
    expect(JSON.stringify(diagnostic)).not.toContain("DO-NOT-LOG");
  });

  // The runtime's own exchanges carry this evidence since #14, in place of the
  // pi adapter metadata that used to be string-patched into pi-ai's dist.
  it("treats a failed discovery as non-terminal whatever its body says", () => {
    const error = new OAuthRefreshRejectedError({
      label: "Radius",
      stage: "pre_exchange",
      status: 401,
      oauthErrorCode: "invalid_refresh_token",
      credentialRejected: true,
    });
    // The stage gate: no credential was presented yet, so it cannot be dead.
    expect(error.oauthRefreshCredentialRejected).toBe(false);
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
  });

  it.each(["invalid_refresh_token", "token_expired", "invalid_grant"])(
    "treats a credential-exchange %s from the token endpoint as terminal (#480)",
    (oauthErrorCode) => {
      const error = new OAuthRefreshRejectedError({
        label: "OpenAI Codex",
        stage: "credential_exchange",
        status: 401,
        oauthErrorCode,
        credentialRejected: isDeadRefreshCredential({ status: 401, oauthErrorCode }),
      });
      expect(isTerminalOAuthRefreshExchangeError(error)).toBe(true);
    },
  );

  it("honors a documented dead-credential status without a code", () => {
    const status = 401;
    const error = new OAuthRefreshRejectedError({
      label: "GitHub Copilot",
      stage: "credential_exchange",
      status,
      credentialRejected: isDeadRefreshCredential({ status, terminalStatuses: new Set([401]) }),
    });
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(true);
  });

  it("keeps an explicit non-terminal verdict even when a nested cause names a terminal code", () => {
    const error = Object.assign(
      new OAuthRefreshRejectedError({
        label: "Anthropic",
        stage: "credential_exchange",
        status: 400,
        credentialRejected: false,
      }),
      { cause: { error: "invalid_grant" } },
    );
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
  });

  it("caps transient backoff at one hour no matter how long it flaps", () => {
    // The 18-20 Aug incident escalated 58s -> 3512s on a mislabelled dead
    // token; that stayed within this ladder's cap. The cap is the guarantee
    // that a genuinely transient flap can never manufacture a multi-hour
    // outage, so it gets pinned rather than trusted.
    expect(calculateOAuthRefreshBackoffMs(1)).toBe(60_000);
    for (const attempt of [4, 5, 12, 99]) {
      expect(calculateOAuthRefreshBackoffMs(attempt)).toBe(3_600_000);
    }
  });

  it("uses the bounded retry schedule and keeps a terminal decision monotonic", () => {
    expect([1, 2, 3, 4, 5, 20].map(calculateOAuthRefreshBackoffMs)).toEqual([
      60_000,
      5 * 60_000,
      25 * 60_000,
      60 * 60_000,
      60 * 60_000,
      60 * 60_000,
    ]);

    const terminal = computeOAuthRefreshFailureState({
      existing: undefined,
      credentialHash: "a".repeat(64),
      error: { error: "invalid_grant" },
      now: 1_000,
    });
    expect(
      resolveOAuthRefreshFailureGate({
        state: terminal,
        credentialHash: terminal.credentialHash,
        now: 2_000,
        force: true,
      }),
    ).toEqual({ status: "allowed" });

    const forcedAttempt = computeOAuthRefreshInFlightState({
      existing: terminal,
      credentialHash: terminal.credentialHash,
      attemptId: "forced-attempt",
      now: 1_500,
    });
    expect(forcedAttempt).toMatchObject({
      kind: "in_flight",
      terminalBeforeAttempt: true,
      attemptCount: 2,
    });

    const forcedRetryFailure = computeOAuthRefreshFailureState({
      existing: forcedAttempt,
      credentialHash: terminal.credentialHash,
      error: new Error("HTTP 503 from token endpoint"),
      now: 2_000,
    });
    expect(forcedRetryFailure).toEqual({
      credentialHash: terminal.credentialHash,
      kind: "terminal",
      attemptCount: 2,
      failedAt: 2_000,
      // The run of failures began at the first one (#14).
      firstFailedAt: 1_000,
    });
  });

  it("suppresses an in-flight checkpoint left behind by a crashed process", () => {
    const state = {
      credentialHash: "c".repeat(64),
      kind: "in_flight" as const,
      attemptCount: 1,
      failedAt: 1_000,
    };
    expect(
      resolveOAuthRefreshFailureGate({
        state,
        credentialHash: state.credentialHash,
        now: 2_000,
      }),
    ).toEqual({ status: "terminal_suppressed", attemptCount: 1, failedAt: 1_000 });
    expect(
      resolveOAuthRefreshFailureGate({
        state,
        credentialHash: state.credentialHash,
        now: 2_000,
        force: true,
      }),
    ).toEqual({ status: "terminal_suppressed", attemptCount: 1, failedAt: 1_000 });
  });

  it("isolates the in-process terminal guard by canonical store and profile", () => {
    refreshFailureTesting.clearTerminalBlocks();
    terminalEventsTesting.reset();
    const credentialHash = "b".repeat(64);
    markOAuthRefreshCredentialTerminal({
      scope: { storeIdentity: "/state/auth-profiles.json", profileId: "anthropic:work" },
      credentialHash,
      failedAt: 1_000,
    });

    expect(
      resolveOAuthRefreshFailureGate({
        state: undefined,
        credentialHash,
        now: 2_000,
        scope: { storeIdentity: "/state/auth-profiles.json", profileId: "anthropic:work" },
      }),
    ).toMatchObject({ status: "terminal_suppressed" });
    expect(
      resolveOAuthRefreshFailureGate({
        state: undefined,
        credentialHash,
        now: 2_000,
        scope: { storeIdentity: "/state/auth-profiles.json", profileId: "anthropic:personal" },
      }),
    ).toEqual({ status: "allowed" });
    expect(
      resolveOAuthRefreshFailureGate({
        state: undefined,
        credentialHash,
        now: 2_000,
        scope: { storeIdentity: "/other/auth-profiles.json", profileId: "anthropic:work" },
      }),
    ).toEqual({ status: "allowed" });
  });
});

describe("refreshOAuthProfileWithLock", () => {
  let agentDir: string;
  let authPath: string;

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-oauth-replace-"));
    authPath = path.join(agentDir, "auth-profiles.json");
    mocks.syncExternalCliCredentials.mockReset();
    mocks.syncExternalCliCredentials.mockImplementation((_: AuthProfileStore) => false);
    mocks.resolveOAuthCredential.mockReset();
    mocks.resolveOAuthCredential.mockImplementation(
      async ({
        credential,
      }: {
        credential: OAuthCredential; // secret-scan-ok: test fixture type
      }) => {
        if (
          credential.type === "oauth" &&
          typeof credential.access === "string" &&
          typeof credential.refresh === "string"
        ) {
          return credential as ResolvedOAuthCredential;
        }
        throw new Error("OAuth vault credential was not configured for this test");
      },
    );
    mocks.rotateOAuthCredential.mockReset();
    runtimeCredentialUpdates.__testing.reset();
    refreshFailureTesting.clearTerminalBlocks();
  });

  function writeOAuthProfile(params?: {
    access?: string;
    refresh?: string;
    expires?: number;
    usageStats?: AuthProfileStore["usageStats"];
  }): void {
    fs.writeFileSync(
      authPath,
      `${JSON.stringify({
        version: 1,
        profiles: {
          "openai-codex:default": {
            type: "oauth",
            provider: "openai-codex",
            access: params?.access ?? "valid-access",
            refresh: params?.refresh ?? "current-refresh",
            expires: params?.expires ?? Date.now() + 60 * 60_000,
          },
        },
        ...(params?.usageStats ? { usageStats: params.usageStats } : {}),
      })}\n`,
      "utf8",
    );
  }

  it("loads canonical mode without importing a stale external CLI credential", () => {
    fs.writeFileSync(
      authPath,
      `${JSON.stringify({
        version: 1,
        profiles: {
          "openai-codex:default": {
            type: "oauth",
            provider: "openai-codex",
            access: "canonical-access",
            refresh: "canonical-refresh",
            expires: 10_000,
          },
        },
      })}\n`,
      "utf8",
    );
    mocks.syncExternalCliCredentials.mockImplementation((store: AuthProfileStore) => {
      store.profiles["openai-codex:default"] = {
        type: "oauth",
        provider: "openai-codex",
        access: "stale-cli-access",
        refresh: "stale-cli-refresh",
        expires: 1,
      };
      return true;
    });

    const previousAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PLAYER_ONE_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const loaded = loadAuthProfileStore({ mode: "canonical-no-external-sync" });

      expect(loaded.profiles["openai-codex:default"]).toMatchObject({
        access: "canonical-access",
        refresh: "canonical-refresh",
      });
      expect(mocks.syncExternalCliCredentials).not.toHaveBeenCalled();
      expect(JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["openai-codex:default"]).toMatchObject({
        access: "canonical-access",
        refresh: "canonical-refresh",
      });
    } finally {
      if (previousAgentDir === undefined) {
        delete process.env.PLAYER_ONE_AGENT_DIR;
      } else {
        process.env.PLAYER_ONE_AGENT_DIR = previousAgentDir;
      }
      if (previousPiAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
      }
    }
  });

  it("persists and refreshes a valid add-only bootstrap when canonical is still absent", async () => {
    const bootstrap: OAuthCredential = {
      type: "oauth",
      provider: "openai-codex",
      access: "cli-access",
      refresh: "cli-refresh",
      expires: Date.now() + 60 * 60_000,
      email: "cli@example.com",
    };
    const exchange = vi.fn(async (current: Readonly<ResolvedOAuthCredential>) => {
      expect(current).toMatchObject(bootstrap);
      return {
        access: "rotated-access",
        refresh: "rotated-refresh",
        expires: Date.now() + 2 * 60 * 60_000,
      };
    });

    const result = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      agentDir,
      bootstrapCredential: {
        profileId: "openai-codex:default",
        credential: bootstrap,
      },
      exchange,
    });

    expect(result.status).toBe("updated");
    expect(exchange).toHaveBeenCalledOnce();
    expect(JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["openai-codex:default"]).toMatchObject({
      access: "rotated-access",
      refresh: "rotated-refresh",
      email: "cli@example.com",
    });
  });

  it("keeps refreshing a direct sign-in that was stored under a :via: id before T-1206, in place", async () => {
    // An account a direct sign-in took over (anthropic:via:cliproxy:a5) is a direct account:
    // it refreshes under its own id, is never moved, flipped back to the router, or refused.
    const id = "anthropic:via:cliproxy:a5";
    fs.writeFileSync(
      authPath,
      `${JSON.stringify({
        version: 1,
        profiles: {
          [id]: {
            type: "oauth",
            provider: "anthropic",
            access: "old-access",
            refresh: "old-refresh",
            expires: Date.now() - 60_000,
          },
        },
      })}\n`,
    );
    const exchange = vi.fn(async () => ({
      access: "new-access",
      refresh: "new-refresh",
      expires: Date.now() + 2 * 60 * 60_000,
    }));

    const result = await refreshOAuthProfileWithLock({ profileId: id, provider: "anthropic", agentDir, exchange });

    expect(result.status).toBe("updated");
    expect(exchange).toHaveBeenCalledOnce();
    const persisted = JSON.parse(fs.readFileSync(authPath, "utf8")).profiles;
    expect(Object.keys(persisted)).toEqual([id]);
    expect(persisted[id]).toMatchObject({ type: "oauth", provider: "anthropic", access: "new-access" });
    expect(persisted[id].via).toBeUndefined();
  });

  it("resets transient backoff history on a forced (operator) attempt", async () => {
    // Operator ruling (#480 follow-up): a manual interaction overrides any
    // cooldown timers -- the manual attempt becomes the new reference point,
    // so a transient failure after it restarts the ladder at rung one instead
    // of inheriting rung N from the background retries it interrupted.
    writeOAuthProfile({
      expires: Date.now() - 60_000,
      usageStats: {
        "openai-codex:default": {
          oauthRefreshFailure: {
            credentialHash: hashOAuthRefreshCredential({
              provider: "openai-codex",
              refresh: "current-refresh",
            }),
            kind: "transient",
            attemptCount: 3,
            failedAt: Date.now() - 1_000,
            retryAt: Date.now() + 20 * 60_000,
          },
        },
      },
    });
    const exchange = vi.fn(async () => {
      throw new Error("HTTP 503 from token endpoint");
    });

    const result = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      agentDir,
      force: true,
      exchange,
    });

    expect(result.status).toBe("exchange_failed");
    expect(exchange).toHaveBeenCalledOnce();
    const state = JSON.parse(fs.readFileSync(authPath, "utf8")).usageStats["openai-codex:default"].oauthRefreshFailure;
    expect(state.kind).toBe("transient");
    expect(state.attemptCount).toBe(1);
    expect(state.retryAt - Date.now()).toBeLessThanOrEqual(61_000);
  });

  it("announces one terminal event when the provider rejects the refresh credential (#453)", async () => {
    writeOAuthProfile();
    const events: string[] = [];
    const unsub = onOAuthTerminalCredential((event) => {
      events.push(`${event.profileId}:${event.provider}`);
    });
    const rejection = Object.assign(new Error("HTTP 400 invalid_grant"), {
      oauthErrorCode: "invalid_grant",
    });
    const exchange = vi.fn(async () => {
      throw rejection;
    });

    const first = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      agentDir,
      exchange,
    });
    expect(first.status).toBe("exchange_failed");
    // The next attempt is suppressed by the terminal gate; no second event.
    const second = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      agentDir,
      exchange,
    });
    unsub();

    expect(second.status).toBe("terminal_suppressed");
    expect(events).toEqual(["openai-codex:default:openai-codex"]);
  });

  it("persists a valid bootstrap even when its existing terminal gate suppresses exchange", async () => {
    const bootstrap: OAuthCredential = {
      type: "oauth",
      provider: "openai-codex",
      access: "cli-access",
      refresh: "cli-refresh",
      expires: Date.now() + 60 * 60_000,
    };
    fs.writeFileSync(
      authPath,
      `${JSON.stringify({
        version: 1,
        profiles: {},
      })}\n`,
      "utf8",
    );
    markOAuthRefreshCredentialTerminal({
      scope: {
        storeIdentity: resolveAuthProfileStoreIdentity(agentDir),
        profileId: "openai-codex:default",
      },
      credentialHash: hashOAuthRefreshCredential({
        provider: bootstrap.provider,
        refresh: "cli-refresh",
      }),
      failedAt: 1,
      attemptCount: 1,
    });
    const exchange = vi.fn();

    const result = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      agentDir,
      bootstrapCredential: {
        profileId: "openai-codex:default",
        credential: bootstrap,
      },
      exchange,
    });

    expect(result).toEqual({ status: "terminal_suppressed", attemptCount: 1, failedAt: 1 });
    expect(exchange).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["openai-codex:default"]).toMatchObject(bootstrap);
  });

  it.each([
    {
      name: "profile id",
      bootstrap: {
        profileId: "openai-codex:other",
        credential: {
          type: "oauth",
          provider: "openai-codex",
          access: "cli-access",
          refresh: "cli-refresh",
          expires: Date.now() + 60_000,
        },
      },
    },
    {
      name: "provider",
      bootstrap: {
        profileId: "openai-codex:default",
        credential: {
          type: "oauth",
          provider: "anthropic",
          access: "cli-access",
          refresh: "cli-refresh",
          expires: Date.now() + 60_000,
        },
      },
    },
    {
      name: "credential shape",
      bootstrap: {
        profileId: "openai-codex:default",
        credential: {
          type: "oauth",
          provider: "openai-codex",
          access: "cli-access",
          expires: Number.NaN,
        },
      },
    },
  ])("rejects a bootstrap with the wrong $name", async ({ bootstrap }) => {
    const exchange = vi.fn();

    const result = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      agentDir,
      bootstrapCredential: bootstrap as {
        profileId: string;
        credential: OAuthCredential; // secret-scan-ok: test fixture type
      },
      exchange,
    });

    expect(result).toEqual({ status: "profile_not_found" });
    expect(exchange).not.toHaveBeenCalled();
  });

  it("never overwrites a canonical profile that appears before the bootstrap gets the lock", async () => {
    let releaseLock!: () => void;
    let signalLockEntered!: () => void;
    const lockEntered = new Promise<void>((resolve) => {
      signalLockEntered = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const lockOwner = withAuthProfileStoreLock({
      agentDir,
      task: async () => {
        writeOAuthProfile({ access: "appeared-access", refresh: "appeared-refresh" });
        signalLockEntered();
        await release;
      },
    });
    await lockEntered;
    const exchange = vi.fn(async (current: Readonly<ResolvedOAuthCredential>) => {
      expect(current).toMatchObject({
        access: "appeared-access",
        refresh: "appeared-refresh",
      });
      return {
        access: "rotated-appeared-access",
        refresh: "rotated-appeared-refresh",
        expires: Date.now() + 60 * 60_000,
      };
    });

    const refresh = refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      agentDir,
      bootstrapCredential: {
        profileId: "openai-codex:default",
        credential: {
          type: "oauth",
          provider: "openai-codex",
          access: "stale-cli-access",
          refresh: "stale-cli-refresh",
          expires: Date.now() + 60_000,
        },
      },
      exchange,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(exchange).not.toHaveBeenCalled();

    releaseLock();
    await lockOwner;
    expect((await refresh).status).toBe("updated");
    expect(JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["openai-codex:default"]).toMatchObject({
      access: "rotated-appeared-access",
      refresh: "rotated-appeared-refresh",
    });
  });

  it("never resurrects a CLI credential when a removal tombstone appears before lock acquisition", async () => {
    let releaseLock!: () => void;
    let signalLockEntered!: () => void;
    const lockEntered = new Promise<void>((resolve) => {
      signalLockEntered = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const lockOwner = withAuthProfileStoreLock({
      agentDir,
      task: async () => {
        fs.writeFileSync(
          authPath,
          `${JSON.stringify({
            version: 1,
            profiles: {},
            externalCliRemoved: {
              "openai-codex:default": {
                accountId: "removed-account",
                removedAt: Date.now(),
              },
            },
          })}\n`,
          "utf8",
        );
        signalLockEntered();
        await release;
      },
    });
    await lockEntered;
    const exchange = vi.fn();

    const refresh = refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      agentDir,
      bootstrapCredential: {
        profileId: "openai-codex:default",
        credential: {
          type: "oauth",
          provider: "openai-codex",
          access: "stale-cli-access",
          refresh: "stale-cli-refresh",
          expires: Date.now() + 60_000,
        },
      },
      exchange,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(exchange).not.toHaveBeenCalled();

    releaseLock();
    await lockOwner;
    expect(await refresh).toEqual({ status: "profile_not_found" });
    const persisted = JSON.parse(fs.readFileSync(authPath, "utf8"));
    expect(persisted.profiles).not.toHaveProperty("openai-codex:default");
    expect(persisted.externalCliRemoved).toHaveProperty("openai-codex:default");
    expect(exchange).not.toHaveBeenCalled();
  });

  it("ignores stale CLI state during locked refresh and preserves current OAuth metadata", async () => {
    fs.writeFileSync(
      authPath,
      `${JSON.stringify({
        version: 1,
        profiles: {
          "openai-codex:default": {
            type: "oauth",
            provider: "openai-codex",
            access: "canonical-access",
            refresh: "canonical-refresh",
            expires: 1,
            email: "kept@example.com",
            accountId: "account-kept",
            providerMetadata: { kept: true },
          },
        },
      })}\n`,
      "utf8",
    );
    mocks.syncExternalCliCredentials.mockImplementation((store: AuthProfileStore) => {
      store.profiles["openai-codex:default"] = {
        type: "oauth",
        provider: "openai-codex",
        access: "stale-cli-access",
        refresh: "stale-cli-refresh",
        expires: 1,
      };
      return true;
    });

    const rotatedExpires = Date.now() + 60_000;
    const exchange = vi.fn(async (current) => {
      expect(current).toMatchObject({
        access: "canonical-access",
        refresh: "canonical-refresh",
      });
      return {
        access: "rotated-access",
        refresh: "rotated-refresh",
        expires: rotatedExpires,
        clientId: "current-client",
      };
    });
    const result = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      exchange,
      agentDir,
    });

    expect(result.status).toBe("updated");
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(mocks.syncExternalCliCredentials).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["openai-codex:default"]).toMatchObject({
      access: "rotated-access",
      refresh: "rotated-refresh",
      expires: rotatedExpires,
      clientId: "current-client",
      email: "kept@example.com",
      accountId: "account-kept",
      providerMetadata: { kept: true },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    clearRuntimeAuthProfileStoreSnapshots();
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  afterAll(() => {
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
  });

  it("persists terminal rejection, suppresses repeats, and lets a forced success clear it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-18T12:00:00.000Z"));
    writeOAuthProfile();
    const terminalError = Object.assign(new Error("refresh failed"), {
      status: 400,
      diagnostic: { code: "invalid_grant", detail: "DO-NOT-PERSIST" },
    });
    const firstExchange = vi.fn(async () => {
      throw terminalError;
    });

    const first = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      exchange: firstExchange,
      agentDir,
    });

    expect(first).toEqual({ status: "exchange_failed", error: terminalError });
    expect(firstExchange).toHaveBeenCalledTimes(1);
    let stored = JSON.parse(fs.readFileSync(authPath, "utf8"));
    const state = stored.usageStats["openai-codex:default"].oauthRefreshFailure;
    expect(state).toEqual({
      credentialHash: hashOAuthRefreshCredential({
        provider: "openai-codex",
        refresh: "current-refresh",
      }),
      kind: "terminal",
      attemptCount: 1,
      failedAt: Date.now(),
      firstFailedAt: Date.now(),
    });
    expect(state.credentialHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(state)).not.toContain("current-refresh");
    expect(JSON.stringify(state)).not.toContain("DO-NOT-PERSIST");
    expect(stored.profiles["openai-codex:default"]).toMatchObject({
      access: "valid-access",
      refresh: "current-refresh",
    });

    const suppressedExchange = vi.fn(async () => ({
      access: "unused-access",
      refresh: "unused-refresh",
      expires: Date.now() + 60 * 60_000,
    }));
    const suppressed = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      exchange: suppressedExchange,
      agentDir,
    });

    expect(suppressed).toEqual({
      status: "terminal_suppressed",
      attemptCount: 1,
      failedAt: Date.now(),
    });
    expect(suppressedExchange).not.toHaveBeenCalled();

    const forcedExchange = vi.fn(async () => ({
      access: "recovered-access",
      refresh: "recovered-refresh",
      expires: Date.now() + 60 * 60_000,
    }));
    const forced = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      exchange: forcedExchange,
      agentDir,
      force: true,
    });

    expect(forced.status).toBe("updated");
    expect(forcedExchange).toHaveBeenCalledTimes(1);
    stored = JSON.parse(fs.readFileSync(authPath, "utf8"));
    expect(stored.usageStats["openai-codex:default"].oauthRefreshFailure).toBeUndefined();
  });

  it("terminally blocks an old vault token when exchange succeeds but rotation fails", async () => {
    const resolved: ResolvedOAuthCredential = {
      type: "oauth",
      provider: "openai-codex",
      access: "vault-access",
      refresh: "one-time-refresh",
      expires: Date.now() + 60 * 60_000,
    };
    fs.writeFileSync(
      authPath,
      `${JSON.stringify({
        version: 1,
        profiles: {
          "openai-codex:default": {
            type: "oauth",
            provider: "openai-codex",
            expires: resolved.expires,
            oauthRef: { source: "vault", provider: "player-one", id: "oauth-item" },
          },
        },
      })}\n`,
      "utf8",
    );
    mocks.resolveOAuthCredential.mockResolvedValue(resolved);
    const rotationError = new Error("vault write unavailable");
    mocks.rotateOAuthCredential.mockRejectedValueOnce(rotationError);
    const firstExchange = vi.fn(async () => ({
      access: "rotated-access",
      refresh: "rotated-refresh",
      expires: Date.now() + 2 * 60 * 60_000,
    }));

    expect(
      await refreshOAuthProfileWithLock({
        profileId: "openai-codex:default",
        provider: "openai-codex",
        exchange: firstExchange,
        agentDir,
      }),
    ).toEqual({ status: "exchange_failed", error: rotationError });
    expect(firstExchange).toHaveBeenCalledTimes(1);
    const stored = JSON.parse(fs.readFileSync(authPath, "utf8"));
    expect(stored.usageStats["openai-codex:default"].oauthRefreshFailure).toMatchObject({
      kind: "terminal",
      attemptCount: 1,
    });
    expect(JSON.stringify(stored.usageStats)).not.toContain(rotationError.message);

    const repeatedExchange = vi.fn();
    expect(
      await refreshOAuthProfileWithLock({
        profileId: "openai-codex:default",
        provider: "openai-codex",
        exchange: repeatedExchange,
        agentDir,
      }),
    ).toMatchObject({ status: "terminal_suppressed", attemptCount: 1 });
    expect(repeatedExchange).not.toHaveBeenCalled();
  });

  it("defers transient repeats and increases the capped retry window after another failure", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-18T13:00:00.000Z"));
    writeOAuthProfile();
    const firstNow = Date.now();
    const firstExchange = vi.fn(async () => {
      throw new Error("network timeout");
    });

    expect(
      await refreshOAuthProfileWithLock({
        profileId: "openai-codex:default",
        provider: "openai-codex",
        exchange: firstExchange,
        agentDir,
      }),
    ).toMatchObject({ status: "exchange_failed" });
    let state = JSON.parse(fs.readFileSync(authPath, "utf8")).usageStats["openai-codex:default"].oauthRefreshFailure;
    expect(state).toMatchObject({
      kind: "transient",
      attemptCount: 1,
      failedAt: firstNow,
      retryAt: firstNow + 60_000,
    });

    const deferredExchange = vi.fn(async () => ({
      access: "unused-access",
      refresh: "unused-refresh",
      expires: Date.now() + 60 * 60_000,
    }));
    const deferred = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      exchange: deferredExchange,
      agentDir,
    });
    expect(deferred).toEqual({
      status: "retry_deferred",
      attemptCount: 1,
      retryAt: firstNow + 60_000,
    });
    expect(deferredExchange).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    const secondNow = Date.now();
    const secondExchange = vi.fn(async () => {
      throw new Error("HTTP 503 from token endpoint");
    });
    expect(
      await refreshOAuthProfileWithLock({
        profileId: "openai-codex:default",
        provider: "openai-codex",
        exchange: secondExchange,
        agentDir,
      }),
    ).toMatchObject({ status: "exchange_failed" });
    state = JSON.parse(fs.readFileSync(authPath, "utf8")).usageStats["openai-codex:default"].oauthRefreshFailure;
    expect(state).toMatchObject({
      kind: "transient",
      attemptCount: 2,
      failedAt: secondNow,
      retryAt: secondNow + 5 * 60_000,
    });
  });

  it("does not apply a dead-token marker to a changed refresh credential", async () => {
    writeOAuthProfile();
    await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      exchange: async () => {
        throw Object.assign(new Error("refresh rejected"), { code: "refresh_token_revoked" });
      },
      agentDir,
    });
    const persisted = JSON.parse(fs.readFileSync(authPath, "utf8"));
    persisted.profiles["openai-codex:default"] = {
      ...persisted.profiles["openai-codex:default"],
      access: "replacement-access",
      refresh: "replacement-refresh",
    };
    fs.writeFileSync(authPath, `${JSON.stringify(persisted)}\n`, "utf8");
    const exchange = vi.fn(async () => ({
      access: "new-access",
      refresh: "new-refresh",
      expires: Date.now() + 60 * 60_000,
    }));

    const result = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      exchange,
      agentDir,
    });

    expect(result.status).toBe("updated");
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(fs.readFileSync(authPath, "utf8")).usageStats["openai-codex:default"].oauthRefreshFailure,
    ).toBeUndefined();
  });

  it("persists an in-flight checkpoint before exchange and clears it on success", async () => {
    writeOAuthProfile();
    const exchange = vi.fn(async () => {
      expect(
        JSON.parse(fs.readFileSync(authPath, "utf8")).usageStats["openai-codex:default"].oauthRefreshFailure,
      ).toMatchObject({ kind: "in_flight", attemptCount: 1 });
      return {
        access: "rotated-access",
        refresh: "rotated-refresh",
        expires: Date.now() + 60 * 60_000,
      };
    });

    const result = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      exchange,
      agentDir,
    });

    expect(result.status).toBe("updated");
    expect(exchange).toHaveBeenCalledOnce();
    expect(
      JSON.parse(fs.readFileSync(authPath, "utf8")).usageStats["openai-codex:default"].oauthRefreshFailure,
    ).toBeUndefined();
  });

  it("rejects a successful exchange whose credential is already expired", async () => {
    writeOAuthProfile();

    const result = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      exchange: async () => ({
        access: "rotated-access",
        refresh: "rotated-refresh",
        expires: Date.now() - 1,
      }),
      agentDir,
    });

    expect(result.status).toBe("exchange_failed");
    expect(
      JSON.parse(fs.readFileSync(authPath, "utf8")).usageStats["openai-codex:default"].oauthRefreshFailure,
    ).toMatchObject({ kind: "terminal", attemptCount: 1 });
  });

  it("clears refresh suppression on an explicit reconnect", async () => {
    writeOAuthProfile();
    await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      exchange: async () => {
        throw new Error("refresh token invalidated");
      },
      agentDir,
    });

    await upsertAuthProfile({
      profileId: "openai-codex:default",
      credential: {
        type: "oauth",
        provider: "openai-codex",
        access: "reconnected-access",
        refresh: "reconnected-refresh",
        expires: Date.now() + 60 * 60_000,
      },
      agentDir,
    });

    expect(
      JSON.parse(fs.readFileSync(authPath, "utf8")).usageStats["openai-codex:default"].oauthRefreshFailure,
    ).toBeUndefined();
  });

  it("atomically replaces only the matched profile and preserves foreign and usage state", async () => {
    fs.writeFileSync(
      authPath,
      `${JSON.stringify(
        {
          version: 1,
          profiles: {
            "openai-codex:default": {
              type: "oauth",
              provider: "openai-codex",
              access: "default-access",
              refresh: "default-refresh",
              expires: 1,
            },
            "openai-codex:second": {
              type: "oauth",
              provider: "openai-codex",
              access: "second-access",
              refresh: "second-refresh",
              expires: 1,
            },
          },
          usageStats: {
            "openai-codex:default": { errorCount: 1, cooldownUntil: 123 },
            "openai-codex:second": {
              lastUsed: 55,
              errorCount: 4,
              cooldownUntil: 456,
              disabledUntil: 789,
              disabledReason: "auth_permanent",
              failureCounts: { auth_permanent: 4 },
              lastFailureAt: 44,
              usageCooldownUntil: 999,
              usageCooldownReason: "meter",
            },
          },
          accounts: {
            "openai-codex:default": { email: "default@example.com" },
            "openai-codex:second": { email: "second@example.com" },
          },
          externalCliRemoved: {
            "openai-codex:second": { removedAt: 10 },
            "anthropic:default": { removedAt: 11 },
          },
          pluginMetadata: { retained: true },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const rotatedExpires = Date.now() + 60_000;
    const result = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:second",
      provider: "openai-codex",
      exchange: async (current) => {
        expect(current).toMatchObject({ access: "second-access", refresh: "second-refresh" });
        return {
          access: "new-access",
          refresh: "new-rotated-refresh",
          expires: rotatedExpires,
        };
      },
      agentDir,
    });

    expect(result.status).toBe("updated");
    const stored = JSON.parse(fs.readFileSync(authPath, "utf8"));
    expect(stored.profiles["openai-codex:default"]).toMatchObject({
      access: "default-access",
      refresh: "default-refresh",
    });
    expect(stored.profiles["openai-codex:second"]).toMatchObject({
      access: "new-access",
      refresh: "new-rotated-refresh",
      expires: rotatedExpires,
    });
    expect(stored.usageStats["openai-codex:default"]).toEqual({
      errorCount: 1,
      cooldownUntil: 123,
    });
    expect(stored.usageStats["openai-codex:second"]).toEqual({
      lastUsed: 55,
      errorCount: 0,
      lastFailureAt: 44,
      usageCooldownUntil: 999,
      usageCooldownReason: "meter",
    });
    expect(stored.accounts["openai-codex:second"]).toEqual({
      email: "second@example.com",
    });
    expect(stored.pluginMetadata).toEqual({ retained: true });
    expect(stored.externalCliRemoved["openai-codex:second"]).toBeUndefined();
    expect(stored.externalCliRemoved["anthropic:default"]).toEqual({ removedAt: 11 });
  });

  it("exchanges the credential re-read under the lock", async () => {
    fs.writeFileSync(
      authPath,
      `${JSON.stringify({
        version: 1,
        profiles: {
          "openai-codex:default": {
            type: "oauth",
            provider: "openai-codex",
            access: "newer-access",
            refresh: "newer-refresh",
            expires: 2,
          },
        },
        accounts: { "openai-codex:default": { email: "kept@example.com" } },
      })}\n`,
      "utf8",
    );

    const rotatedExpires = Date.now() + 60_000;
    const exchange = vi.fn(async (current) => {
      expect(current).toMatchObject({ access: "newer-access", refresh: "newer-refresh" });
      return {
        access: "freshest-access",
        refresh: "freshest-refresh",
        expires: rotatedExpires,
      };
    });
    const result = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      exchange,
      agentDir,
    });

    expect(result.status).toBe("updated");
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["openai-codex:default"]).toMatchObject({
      access: "freshest-access",
      refresh: "freshest-refresh",
    });
  });

  it("does not let a second provider exchange enter before the first one leaves", async () => {
    fs.writeFileSync(
      authPath,
      `${JSON.stringify({
        version: 1,
        profiles: {
          "openai-codex:default": {
            type: "oauth",
            provider: "openai-codex",
            access: "initial-access",
            refresh: "initial-refresh",
            expires: 1,
          },
        },
      })}\n`,
      "utf8",
    );

    const firstExpires = Date.now() + 60_000;
    const secondExpires = Date.now() + 120_000;
    let releaseFirst!: () => void;
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      markFirstEntered = resolve;
    });
    const holdFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let activeExchanges = 0;
    let exchangesOverlapped = false;
    const publishedAccessTokens: string[] = [];
    const unsubscribe = runtimeCredentialUpdates.subscribeToAuthProfileCredentialUpdates({
      storeIdentity: resolveAuthProfileStoreIdentity(agentDir),
      provider: "openai-codex",
      profileIds: ["openai-codex:default"],
      onUpdate: (update) => {
        const persisted = JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["openai-codex:default"] as {
          access?: string;
        };
        expect(persisted.access).toBe(update.credential.access);
        publishedAccessTokens.push(update.credential.access);
      },
    });
    const first = refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      agentDir,
      exchange: async () => {
        activeExchanges += 1;
        markFirstEntered();
        try {
          await holdFirst;
          return { access: "first-access", refresh: "first-refresh", expires: firstExpires };
        } finally {
          activeExchanges -= 1;
        }
      },
    });
    await firstEntered;

    let markSecondEntered!: () => void;
    const secondEntered = new Promise<void>((resolve) => {
      markSecondEntered = resolve;
    });
    const secondExchange = vi.fn(async (current) => {
      activeExchanges += 1;
      if (activeExchanges > 1) {
        exchangesOverlapped = true;
      }
      markSecondEntered();
      try {
        expect(current).toMatchObject({ access: "first-access", refresh: "first-refresh" });
        return { access: "second-access", refresh: "second-refresh", expires: secondExpires };
      } finally {
        activeExchanges -= 1;
      }
    });
    const second = refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      agentDir,
      exchange: secondExchange,
    });

    const secondEnteredBeforeRelease = await Promise.race([
      secondEntered.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 250)),
    ]);

    releaseFirst();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(secondEnteredBeforeRelease).toBe(false);
    expect(exchangesOverlapped).toBe(false);
    expect(activeExchanges).toBe(0);
    expect(firstResult.status).toBe("updated");
    expect(secondResult.status).toBe("updated");
    expect(secondExchange).toHaveBeenCalledTimes(1);
    expect(publishedAccessTokens).toEqual(["first-access", "second-access"]);
    expect(JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["openai-codex:default"]).toMatchObject({
      access: "second-access",
      refresh: "second-refresh",
    });
    unsubscribe();
  });

  it("bounds a cooperative token exchange and suppresses replay after timeout", async () => {
    fs.writeFileSync(
      authPath,
      `${JSON.stringify({
        version: 1,
        profiles: {
          "openai-codex:default": {
            type: "oauth",
            provider: "openai-codex",
            access: "initial-access",
            refresh: "initial-refresh",
            expires: 1,
          },
        },
      })}\n`,
      "utf8",
    );
    vi.useFakeTimers();
    let markExchangeEntered!: () => void;
    const exchangeEntered = new Promise<void>((resolve) => {
      markExchangeEntered = resolve;
    });
    let exchangeSignal: AbortSignal | undefined;
    const refresh = refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      agentDir,
      exchange: async (_credential, signal) => {
        exchangeSignal = signal;
        markExchangeEntered();
        return await new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });
    await exchangeEntered;

    await vi.advanceTimersByTimeAsync(OAUTH_REFRESH_EXCHANGE_TIMEOUT_MS);
    const result = await refresh;

    expect(result.status).toBe("exchange_failed");
    if (result.status === "exchange_failed") {
      expect(result.error).toMatchObject({
        message: `OAuth token exchange timed out after ${OAUTH_REFRESH_EXCHANGE_TIMEOUT_MS}ms`,
      });
    }
    expect(exchangeSignal?.aborted).toBe(true);
    expect(JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["openai-codex:default"]).toMatchObject({
      access: "initial-access",
      refresh: "initial-refresh",
    });
    expect(
      JSON.parse(fs.readFileSync(authPath, "utf8")).usageStats["openai-codex:default"].oauthRefreshFailure,
    ).toMatchObject({ kind: "terminal", attemptCount: 1 });

    const replay = vi.fn(async () => ({
      access: "must-not-run",
      refresh: "must-not-run",
      expires: Date.now() + 60_000,
    }));
    await expect(
      refreshOAuthProfileWithLock({
        profileId: "openai-codex:default",
        provider: "openai-codex",
        agentDir,
        exchange: replay,
      }),
    ).resolves.toMatchObject({ status: "terminal_suppressed" });
    expect(replay).not.toHaveBeenCalled();
  });

  it("keeps an ignored-abort exchange owned and persists its late success", async () => {
    fs.writeFileSync(
      authPath,
      `${JSON.stringify({
        version: 1,
        profiles: {
          "openai-codex:default": {
            type: "oauth",
            provider: "openai-codex",
            access: "initial-access",
            refresh: "initial-refresh",
            expires: 1,
          },
        },
      })}\n`,
      "utf8",
    );
    vi.useFakeTimers();
    let markExchangeEntered!: () => void;
    const exchangeEntered = new Promise<void>((resolve) => {
      markExchangeEntered = resolve;
    });
    let releaseLateSuccess!: () => void;
    const lateSuccess = new Promise<void>((resolve) => {
      releaseLateSuccess = resolve;
    });
    let exchangeSignal: AbortSignal | undefined;
    const onPersisted = vi.fn();
    const refresh = refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      agentDir,
      exchange: async (_credential, signal) => {
        exchangeSignal = signal;
        markExchangeEntered();
        await lateSuccess;
        return {
          access: "late-access",
          refresh: "late-refresh",
          expires: Date.now() + 60_000,
        };
      },
      onPersisted,
    });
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
    expect(JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["anthropic:unrelated"]).toMatchObject({
      type: "token",
      token: "example-unrelated-token",
    });

    await vi.advanceTimersByTimeAsync(OAUTH_REFRESH_EXCHANGE_TIMEOUT_MS + 5_000);
    const timedOut = await refresh;

    expect(timedOut.status).toBe("exchange_failed");
    if (timedOut.status === "exchange_failed") {
      expect(timedOut.error).toMatchObject({
        message: `OAuth token exchange timed out after ${OAUTH_REFRESH_EXCHANGE_TIMEOUT_MS}ms`,
      });
    }
    expect(exchangeSignal?.aborted).toBe(true);
    expect(
      JSON.parse(fs.readFileSync(authPath, "utf8")).usageStats["openai-codex:default"].oauthRefreshFailure,
    ).toMatchObject({ kind: "in_flight", attemptId: expect.any(String), attemptCount: 1 });

    const replay = vi.fn(async () => ({
      access: "must-not-run",
      refresh: "must-not-run",
      expires: Date.now() + 60_000,
    }));
    await expect(
      refreshOAuthProfileWithLock({
        profileId: "openai-codex:default",
        provider: "openai-codex",
        agentDir,
        exchange: replay,
        force: true,
      }),
    ).resolves.toMatchObject({ status: "exchange_failed" });
    expect(replay).not.toHaveBeenCalled();
    expect(refreshFailureTesting.activeOwnerCount()).toBe(1);
    expect(onPersisted).not.toHaveBeenCalled();

    releaseLateSuccess();
    await vi.waitFor(() => {
      expect(refreshFailureTesting.activeOwnerCount()).toBe(0);
    });
    expect(JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["openai-codex:default"]).toMatchObject({
      access: "late-access",
      refresh: "late-refresh",
    });
    expect(
      JSON.parse(fs.readFileSync(authPath, "utf8")).usageStats["openai-codex:default"].oauthRefreshFailure,
    ).toBeUndefined();
    expect(onPersisted).toHaveBeenCalledTimes(1);
    expect(onPersisted).toHaveBeenCalledWith(
      expect.objectContaining({
        credential /* secret-scan-ok: matcher, not credential material */: expect.objectContaining({
          access: "late-access",
          refresh: "late-refresh",
        }),
      }),
    );
  });

  it("does not let a late success resurrect an explicitly disconnected profile", async () => {
    writeOAuthProfile({ access: "initial-access", refresh: "initial-refresh", expires: 1 });
    let markExchangeEntered!: () => void;
    const exchangeEntered = new Promise<void>((resolve) => {
      markExchangeEntered = resolve;
    });
    let releaseExchange!: () => void;
    const heldExchange = new Promise<void>((resolve) => {
      releaseExchange = resolve;
    });
    const onPersisted = vi.fn();
    const refresh = refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      agentDir,
      exchange: async () => {
        markExchangeEntered();
        await heldExchange;
        return {
          access: "late-access",
          refresh: "late-refresh",
          expires: Date.now() + 60_000,
        };
      },
      onPersisted,
    });
    await exchangeEntered;

    await expect(deleteAuthProfile({ profileId: "openai-codex:default", agentDir })).resolves.toMatchObject({
      status: "deleted",
    });
    releaseExchange();

    await expect(refresh).resolves.toMatchObject({ status: "exchange_failed" });
    const stored = JSON.parse(fs.readFileSync(authPath, "utf8"));
    expect(stored.profiles).not.toHaveProperty("openai-codex:default");
    expect(stored.externalCliRemoved).toHaveProperty("openai-codex:default");
    expect(stored.usageStats?.["openai-codex:default"]?.oauthRefreshFailure).toBeUndefined();
    expect(onPersisted).not.toHaveBeenCalled();
  });

  it("leaves a corrupt store byte-for-byte untouched", async () => {
    const corrupt = "{ not valid json";
    fs.writeFileSync(authPath, corrupt, "utf8");

    const exchange = vi.fn(async () => ({
      access: "unused-access",
      refresh: "unused-refresh",
      expires: 3,
    }));
    const result = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      exchange,
      agentDir,
    });

    expect(result).toEqual({ status: "store_unavailable" });
    expect(fs.readFileSync(authPath, "utf8")).toBe(corrupt);
    expect(mocks.syncExternalCliCredentials).not.toHaveBeenCalled();
    expect(exchange).not.toHaveBeenCalled();
  });
});
