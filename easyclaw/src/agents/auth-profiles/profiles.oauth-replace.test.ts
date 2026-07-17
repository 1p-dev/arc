import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "./types.js";

const mocks = vi.hoisted(() => ({
  syncExternalCliCredentials: vi.fn((_: AuthProfileStore) => false),
}));

vi.mock("./external-cli-sync.js", () => ({
  syncExternalCliCredentials: mocks.syncExternalCliCredentials, // secret-scan-ok: mock function
}));

const previousSingleStore = process.env.OPENCLAW_AUTH_SINGLE_STORE;
process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";

const { OAUTH_REFRESH_EXCHANGE_TIMEOUT_MS, refreshOAuthProfileWithLock } =
  await import("./profiles.js");
const {
  clearRuntimeAuthProfileStoreSnapshots,
  loadAuthProfileStore,
  resolveAuthProfileStoreIdentity,
} = await import("./store.js");
const runtimeCredentialUpdates = await import("./runtime-credential-updates.js");

describe("refreshOAuthProfileWithLock", () => {
  let agentDir: string;
  let authPath: string;

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-oauth-replace-"));
    authPath = path.join(agentDir, "auth-profiles.json");
    mocks.syncExternalCliCredentials.mockReset();
    mocks.syncExternalCliCredentials.mockImplementation((_: AuthProfileStore) => false);
    runtimeCredentialUpdates.__testing.reset();
  });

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

    const previousAgentDir = process.env.OPENCLAW_AGENT_DIR;
    const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.OPENCLAW_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const loaded = loadAuthProfileStore({ mode: "canonical-no-external-sync" });

      expect(loaded.profiles["openai-codex:default"]).toMatchObject({
        access: "canonical-access",
        refresh: "canonical-refresh",
      });
      expect(mocks.syncExternalCliCredentials).not.toHaveBeenCalled();
      expect(
        JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["openai-codex:default"],
      ).toMatchObject({
        access: "canonical-access",
        refresh: "canonical-refresh",
      });
    } finally {
      if (previousAgentDir === undefined) {
        delete process.env.OPENCLAW_AGENT_DIR;
      } else {
        process.env.OPENCLAW_AGENT_DIR = previousAgentDir;
      }
      if (previousPiAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
      }
    }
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

    const exchange = vi.fn(async (current) => {
      expect(current).toMatchObject({
        access: "canonical-access",
        refresh: "canonical-refresh",
      });
      return {
        access: "rotated-access",
        refresh: "rotated-refresh",
        expires: 20_000,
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
    expect(
      JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["openai-codex:default"],
    ).toMatchObject({
      access: "rotated-access",
      refresh: "rotated-refresh",
      expires: 20_000,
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
      delete process.env.OPENCLAW_AUTH_SINGLE_STORE;
    } else {
      process.env.OPENCLAW_AUTH_SINGLE_STORE = previousSingleStore;
    }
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

    const result = await refreshOAuthProfileWithLock({
      profileId: "openai-codex:second",
      provider: "openai-codex",
      exchange: async (current) => {
        expect(current).toMatchObject({ access: "second-access", refresh: "second-refresh" });
        return {
          access: "new-access",
          refresh: "new-rotated-refresh",
          expires: 10_000,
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
      expires: 10_000,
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

    const exchange = vi.fn(async (current) => {
      expect(current).toMatchObject({ access: "newer-access", refresh: "newer-refresh" });
      return {
        access: "freshest-access",
        refresh: "freshest-refresh",
        expires: 3,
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
    expect(
      JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["openai-codex:default"],
    ).toMatchObject({ access: "freshest-access", refresh: "freshest-refresh" });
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
        const persisted = JSON.parse(fs.readFileSync(authPath, "utf8")).profiles[
          "openai-codex:default"
        ] as { access?: string };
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
          return { access: "first-access", refresh: "first-refresh", expires: 2 };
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
        return { access: "second-access", refresh: "second-refresh", expires: 3 };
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
    expect(
      JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["openai-codex:default"],
    ).toMatchObject({ access: "second-access", refresh: "second-refresh" });
    unsubscribe();
  });

  it("aborts a token exchange before the auth-store lock can become stale", async () => {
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
    expect(
      JSON.parse(fs.readFileSync(authPath, "utf8")).profiles["openai-codex:default"],
    ).toMatchObject({ access: "initial-access", refresh: "initial-refresh" });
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
