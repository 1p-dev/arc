import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { provenDifferentAccount, type StoredProviderAccount } from "./accounts.js";
import type { AuthProfileStore } from "./types.js";

const mocks = vi.hoisted(() => ({
  syncExternalCliCredentials: vi.fn((_: AuthProfileStore) => false),
}));

vi.mock("./external-cli-sync.js", () => ({
  syncExternalCliCredentials: mocks.syncExternalCliCredentials,
}));

const { reconcileAuthProfileStoreReferences } = await import("./integrity.js");
const { deleteAuthProfile, deleteAuthProfilesForProvider, upsertAuthProfileAccount } = await import("./profiles.js");
const { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore, repairAuthProfileStoreReferences } =
  await import("./store.js");

function readJson(authPath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, unknown>;
}

describe("auth profile store reference integrity", () => {
  let agentDir: string;
  let authPath: string;
  let previousSingleStore: string | undefined;

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-profile-integrity-"));
    authPath = path.join(agentDir, "auth-profiles.json");
    mocks.syncExternalCliCredentials.mockClear();
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("distinguishes users in the same provider workspace", () => {
    expect(
      provenDifferentAccount(
        { accountId: "shared-team", userId: "user-one" },
        { accountId: "shared-team", userId: "user-two" },
      ),
    ).toBe(true);
    expect(
      provenDifferentAccount(
        { accountId: "shared-team", accountUserId: "membership-one" },
        { accountId: "shared-team", accountUserId: "membership-two" },
      ),
    ).toBe(true);
  });

  it("repairs one live and three missing ordered profiles across reloads idempotently", async () => {
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        version: 1,
        profiles: {
          "openai-codex:live": {
            type: "oauth",
            provider: "OpenAI-Codex",
            access: "access-live",
            refresh: "refresh-live",
            expires: Date.now() + 60_000,
          },
          "anthropic:other": { type: "api_key", provider: "anthropic", key: "other-key" },
        },
        order: {
          " openai-codex ": [
            "missing:one",
            "openai-codex:live",
            "missing:two",
            "openai-codex:live",
            "missing:three",
            "anthropic:other",
          ],
          orphaned: ["missing:one"],
        },
        lastGood: {
          "openai-codex": "anthropic:other",
          anthropic: "anthropic:other",
          orphaned: "missing:one",
        },
        usageStats: {
          "openai-codex:live": { lastUsed: 10 },
          "anthropic:other": { lastUsed: 20 },
          "missing:one": { lastUsed: 30 },
        },
        accounts: {
          "openai-codex:live": { email: "live@example.test" },
          "anthropic:other": { email: "other@example.test" },
          "missing:one": { email: "one@example.test" },
          "missing:two": { email: "two@example.test" },
          "missing:three": { email: "three@example.test" },
        },
        externalCliRemoved: {
          "missing:three": { email: "removed@example.test", removedAt: 123 },
        },
      }),
      "utf8",
    );

    const loaded = ensureAuthProfileStore(agentDir);
    expect(loaded.order).toEqual({ " openai-codex ": ["openai-codex:live"] });
    expect(loaded.lastGood).toEqual({ anthropic: "anthropic:other" });
    expect(loaded.usageStats).toEqual({
      "openai-codex:live": { lastUsed: 10 },
      "anthropic:other": { lastUsed: 20 },
    });
    expect((loaded as AuthProfileStore & { accounts: Record<string, unknown> }).accounts).toEqual({
      "openai-codex:live": { email: "live@example.test" },
      "anthropic:other": { email: "other@example.test" },
    });
    expect(loaded.externalCliRemoved).toEqual({
      "missing:three": { email: "removed@example.test", removedAt: 123 },
    });

    expect(await repairAuthProfileStoreReferences({ agentDir })).toBe(true);
    const repaired = readJson(authPath) as unknown as AuthProfileStore & {
      accounts: Record<string, unknown>;
    };
    expect(repaired.order).toEqual({ " openai-codex ": ["openai-codex:live"] });
    expect(repaired.lastGood).toEqual({ anthropic: "anthropic:other" });
    expect(repaired.usageStats).toEqual({
      "openai-codex:live": { lastUsed: 10 },
      "anthropic:other": { lastUsed: 20 },
    });
    expect(repaired.accounts).toEqual({
      "openai-codex:live": { email: "live@example.test" },
      "anthropic:other": { email: "other@example.test" },
    });
    expect(repaired.externalCliRemoved).toEqual({
      "missing:three": { email: "removed@example.test", removedAt: 123 },
    });
    expect(reconcileAuthProfileStoreReferences(repaired)).toBe(false);
    expect(await repairAuthProfileStoreReferences({ agentDir })).toBe(false);
  });

  it("deletes one profile and all of its references while preserving siblings", async () => {
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        version: 1,
        profiles: {
          "openai-codex:work": {
            type: "oauth",
            provider: "openai-codex",
            access: "access-work",
            refresh: "refresh-work",
            expires: Date.now() + 60_000,
          },
          "anthropic:keep": { type: "api_key", provider: "anthropic", key: "keep-key" },
        },
        order: {
          "openai-codex": ["openai-codex:work"],
          anthropic: ["anthropic:keep", "openai-codex:work"],
        },
        lastGood: {
          "openai-codex": "openai-codex:work",
          anthropic: "anthropic:keep",
        },
        usageStats: {
          "openai-codex:work": { lastUsed: 10 },
          "anthropic:keep": { lastUsed: 20 },
        },
        accounts: {
          "openai-codex:work": {
            email: "work@example.test",
            accountId: "account-work",
            userId: "user-work",
            accountUserId: "membership-work",
          },
          "anthropic:keep": { email: "keep@example.test" },
        },
        externalCliRemoved: { "older:profile": { removedAt: 1 } },
        extensionState: { preserved: true },
      }),
      "utf8",
    );

    const deleted = await deleteAuthProfile({ profileId: "openai-codex:work", agentDir });

    expect(deleted).toEqual({
      status: "deleted",
      profile: {
        profileId: "openai-codex:work",
        provider: "openai-codex",
        type: "oauth",
      },
    });
    const stored = readJson(authPath) as {
      profiles: Record<string, unknown>;
      order?: Record<string, string[]>;
      lastGood?: Record<string, string>;
      usageStats?: Record<string, unknown>;
      accounts?: Record<string, unknown>;
      externalCliRemoved: Record<string, unknown>;
      extensionState: unknown;
    };
    expect(stored.profiles).toEqual({
      "anthropic:keep": { type: "api_key", provider: "anthropic", key: "keep-key" },
    });
    expect(stored.order).toEqual({ anthropic: ["anthropic:keep"] });
    expect(stored.lastGood).toEqual({ anthropic: "anthropic:keep" });
    expect(stored.usageStats).toEqual({ "anthropic:keep": { lastUsed: 20 } });
    expect(stored.accounts).toEqual({
      "anthropic:keep": { email: "keep@example.test" },
    });
    expect(stored.externalCliRemoved["older:profile"]).toEqual({ removedAt: 1 });
    expect(stored.externalCliRemoved["openai-codex:work"]).toMatchObject({
      accountId: "account-work",
      userId: "user-work",
      accountUserId: "membership-work",
      email: "work@example.test",
    });
    expect(stored.extensionState).toEqual({ preserved: true });
  });

  it("distinguishes a missing profile from an unavailable store", async () => {
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        version: 1,
        profiles: {
          "anthropic:keep": { type: "api_key", provider: "anthropic", key: "keep" },
        },
      }),
      "utf8",
    );

    await expect(deleteAuthProfile({ profileId: "openai-codex:missing", agentDir })).resolves.toEqual({
      status: "not_found",
    });

    fs.writeFileSync(authPath, "{ not valid json", "utf8");
    await expect(deleteAuthProfile({ profileId: "openai-codex:missing", agentDir })).resolves.toEqual({
      status: "store_unavailable",
    });
  });

  it("writes a removal tombstone only for a profile that was actually there", async () => {
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        version: 1,
        profiles: {
          "anthropic:live": {
            type: "oauth",
            provider: "anthropic",
            access: "live-access",
            refresh: "live-refresh",
            expires: 2_000_000_000_000,
            accountId: "account-live",
            email: "live@example.test",
          },
        },
      }),
      "utf8",
    );

    // A removal that finds nothing must leave nothing behind, so a reader can
    // treat a tombstone as proof the account was connected -- never as a
    // record of an add the store refused.
    await expect(deleteAuthProfile({ profileId: "anthropic:never-connected", agentDir })).resolves.toEqual({
      status: "not_found",
    });
    await expect(deleteAuthProfilesForProvider({ provider: "openai-codex", agentDir })).resolves.toEqual({
      status: "updated",
      removedProfiles: [],
      derivedProfiles: [],
    });
    expect(readJson(authPath).externalCliRemoved).toBeUndefined();

    // Removing the live row does write one, carrying that account's identity.
    await expect(deleteAuthProfile({ profileId: "anthropic:live", agentDir })).resolves.toMatchObject({
      status: "deleted",
    });

    const tombstones = readJson(authPath).externalCliRemoved as Record<
      string,
      { accountId?: string; email?: string; removedAt?: unknown }
    >;
    expect(Object.keys(tombstones)).toEqual(["anthropic:live"]);
    expect(tombstones["anthropic:live"]).toMatchObject({
      accountId: "account-live",
      email: "live@example.test",
    });
    expect(typeof tombstones["anthropic:live"].removedAt).toBe("number");
  });

  it("fails provider-wide removal closed when the auth store is unavailable", async () => {
    fs.writeFileSync(authPath, "{ not valid json", "utf8");
    const before = fs.readFileSync(authPath, "utf8");

    await expect(deleteAuthProfilesForProvider({ provider: "openai-codex", agentDir })).resolves.toEqual({
      status: "store_unavailable",
    });
    expect(fs.readFileSync(authPath, "utf8")).toBe(before);
  });

  it("merges defined account metadata and details without disturbing sibling or foreign data", async () => {
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        version: 1,
        profiles: {
          "openai-codex:work": { type: "token", provider: "openai-codex", token: "work" },
          "anthropic:keep": { type: "api_key", provider: "anthropic", key: "keep" },
        },
        accounts: {
          "openai-codex:work": {
            provider: "openai-codex",
            profileSource: "oauth",
            email: "old@example.test",
            name: "Old Name",
            plan: "plus",
            userId: "old-user",
            details: { preserved: "yes", overwritten: "old" },
            legacyField: "keep-me",
          },
          "anthropic:keep": { email: "sibling@example.test" },
        },
        extensionState: { preserved: true },
      }),
      "utf8",
    );
    const account = {
      provider: "openai-codex",
      profileSource: "oauth" as const,
      email: undefined,
      plan: "team",
      fetchedAt: 456,
      userId: "new-user",
      accountUserId: "account-user",
      details: { preserved: undefined, overwritten: "new", added: true },
    } as StoredProviderAccount;

    const updated = await upsertAuthProfileAccount({
      profileId: "openai-codex:work",
      account,
      agentDir,
    });

    expect(updated).not.toBeNull();
    const stored = readJson(authPath) as {
      profiles: Record<string, unknown>;
      accounts: Record<string, Record<string, unknown>>;
      extensionState: unknown;
    };
    expect(stored.profiles).toHaveProperty("openai-codex:work");
    expect(stored.profiles).toHaveProperty("anthropic:keep");
    expect(stored.accounts["openai-codex:work"]).toEqual({
      provider: "openai-codex",
      profileSource: "oauth",
      email: "old@example.test",
      name: "Old Name",
      plan: "team",
      fetchedAt: 456,
      userId: "new-user",
      accountUserId: "account-user",
      details: { preserved: "yes", overwritten: "new", added: true },
      legacyField: "keep-me",
    });
    expect(stored.accounts["anthropic:keep"]).toEqual({ email: "sibling@example.test" });
    expect(stored.extensionState).toEqual({ preserved: true });
  });

  it("refuses account metadata for a missing profile", async () => {
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        version: 1,
        profiles: {
          "anthropic:keep": { type: "api_key", provider: "anthropic", key: "keep" },
        },
      }),
      "utf8",
    );
    const before = fs.readFileSync(authPath, "utf8");

    const result = await upsertAuthProfileAccount({
      profileId: "openai-codex:missing",
      account: { provider: "openai-codex", profileSource: "oauth", fetchedAt: 123 },
      agentDir,
    });

    expect(result).toBeNull();
    expect(fs.readFileSync(authPath, "utf8")).toBe(before);
  });

  it("refuses every mutation when the store is unreadable", async () => {
    fs.writeFileSync(authPath, "{ not valid json", "utf8");
    const before = fs.readFileSync(authPath, "utf8");

    expect(await repairAuthProfileStoreReferences({ agentDir })).toBeNull();
    expect(
      await upsertAuthProfileAccount({
        profileId: "openai-codex:work",
        account: { provider: "openai-codex", profileSource: "oauth", fetchedAt: 123 },
        agentDir,
      }),
    ).toBeNull();
    expect(await deleteAuthProfile({ profileId: "openai-codex:work", agentDir })).toEqual({
      status: "store_unavailable",
    });
    expect(fs.readFileSync(authPath, "utf8")).toBe(before);
  });
});
