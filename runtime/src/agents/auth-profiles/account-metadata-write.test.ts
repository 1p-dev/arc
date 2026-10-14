import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "./types.js";

const previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const { StaticVaultKeyProvider } = await import("../../vault/key-provider.js");
const { storeOAuthCredential } = await import("../../vault/oauth-credentials.js");
const { closeVaultRuntimeForTests, setVaultRuntimeOptionsForTests } = await import("../../vault/runtime.js");
const { upsertAuthProfileAccount } = await import("./profiles.js");
const { clearRuntimeAuthProfileStoreSnapshots } = await import("./store.js");

describe("upsertAuthProfileAccount credential guard", () => {
  let root: string;
  let agentDir: string;
  let authPath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "account-metadata-write-"));
    agentDir = path.join(root, "agent");
    authPath = path.join(agentDir, "auth-profiles.json");
    fs.mkdirSync(agentDir, { recursive: true });
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "account-metadata-key",
        keys: { "account-metadata-key": Buffer.alloc(32, 37) },
        protection: "memory",
      }),
    });
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    closeVaultRuntimeForTests();
    fs.rmSync(root, { recursive: true, force: true });
  });

  afterAll(() => {
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
  });

  it("rejects metadata fetched with an older vault token and accepts the current token", async () => {
    const profileId = "anthropic:default";
    const stored = await storeOAuthCredential({
      profileId,
      credential: {
        type: "oauth",
        provider: "anthropic",
        access: "current-access", // secret-scan-ok: test fixture
        refresh: "current-refresh", // secret-scan-ok: test fixture
        expires: 2_000_000_000_000,
      },
    });
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        version: 1,
        profiles: { [profileId]: stored.credential },
        accounts: {
          [profileId]: {
            provider: "anthropic",
            profileSource: "oauth",
            planLabel: "Claude Max 5x",
            fetchedAt: 1,
          },
        },
      }),
      "utf8",
    );

    const stale = await upsertAuthProfileAccount({
      profileId,
      expectedOAuthCredential: {
        access: "older-access", // secret-scan-ok: test fixture
        expires: 1_900_000_000_000,
      },
      account: {
        provider: "anthropic",
        profileSource: "oauth",
        planLabel: "stale result",
        fetchedAt: 2,
      },
      agentDir,
    });

    expect(stale).toBeNull();
    let persisted = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore & {
      accounts: Record<string, { planLabel?: string; fetchedAt?: number }>;
    };
    expect(persisted.accounts[profileId]).toMatchObject({
      planLabel: "Claude Max 5x",
      fetchedAt: 1,
    });

    const staleExpiry = await upsertAuthProfileAccount({
      profileId,
      expectedOAuthCredential: {
        access: "current-access", // secret-scan-ok: test fixture
        expires: 1_900_000_000_000,
      },
      account: {
        provider: "anthropic",
        profileSource: "oauth",
        planLabel: "same token, stale expiry",
        fetchedAt: 2,
      },
      agentDir,
    });
    expect(staleExpiry).toBeNull();

    const current = await upsertAuthProfileAccount({
      profileId,
      expectedOAuthCredential: {
        access: "current-access", // secret-scan-ok: test fixture
        expires: 2_000_000_000_000,
      },
      account: {
        provider: "anthropic",
        profileSource: "oauth",
        planLabel: "Claude Max 20x",
        fetchedAt: 3,
      },
      agentDir,
    });

    expect(current).not.toBeNull();
    persisted = JSON.parse(fs.readFileSync(authPath, "utf8")) as typeof persisted;
    expect(persisted.accounts[profileId]).toMatchObject({
      planLabel: "Claude Max 20x",
      fetchedAt: 3,
    });
    expect(JSON.stringify(persisted)).not.toContain("current-access");
  });

  it("clears obsolete provider snapshot fields while preserving stable identity", async () => {
    const profileId = "anthropic:default";
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        version: 1,
        profiles: {
          [profileId]: {
            type: "oauth",
            provider: "anthropic",
            access: "inline-access", // secret-scan-ok: test fixture
            refresh: "inline-refresh", // secret-scan-ok: test fixture
            expires: 2_000_000_000_000,
          },
        },
        accounts: {
          [profileId]: {
            provider: "anthropic",
            profileSource: "oauth",
            email: "max@example.test",
            accountId: "account-1",
            plan: "max",
            planLabel: "Claude Max 20x",
            rateTier: "default_claude_max_20x",
            fetchedAt: 1,
            details: { hasClaudeMax: true, rateLimitTier: "default_claude_max_20x" },
            extensionField: "preserved",
          },
        },
      }),
      "utf8",
    );

    const updated = await upsertAuthProfileAccount({
      profileId,
      replaceAccountMetadata: true,
      account: {
        provider: "anthropic",
        profileSource: "oauth",
        plan: "pro",
        planLabel: "Claude Pro",
        fetchedAt: 2,
        details: { hasClaudePro: true, hasClaudeMax: false },
      },
      agentDir,
    });

    expect(updated).not.toBeNull();
    const persisted = JSON.parse(fs.readFileSync(authPath, "utf8")) as {
      accounts: Record<string, Record<string, unknown>>;
    };
    expect(persisted.accounts[profileId]).toEqual({
      provider: "anthropic",
      profileSource: "oauth",
      email: "max@example.test",
      accountId: "account-1",
      plan: "pro",
      planLabel: "Claude Pro",
      fetchedAt: 2,
      details: { hasClaudePro: true, hasClaudeMax: false },
      extensionField: "preserved",
    });
  });
});
