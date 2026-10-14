import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore, OAuthCredential } from "./types.js";

/**
 * The operator's account name lives in `credential.metadata.displayName`. It is
 * the only field in the store a human authored, and reconnecting an account is
 * exactly when someone is looking at the provider list, so losing it there is
 * both the most likely and the most visible failure.
 *
 * These tests mirror the real vault helpers rather than stubbing metadata away:
 * `publicOAuthCredential` merges `{...credential.metadata, ...metadata}`, so a
 * writer that hands it a freshly minted credential plus a literal metadata bag
 * silently drops everything the profile already carried.
 */
const mocks = vi.hoisted(() => ({
  storeOAuthCredential: vi.fn(
    async ({
      profileId,
      credential,
      metadata,
    }: {
      profileId: string;
      credential: OAuthCredential;
      metadata?: Record<string, string>;
    }) => {
      const ref = { source: "vault" as const, provider: "player-one", id: `item:${profileId}` };
      const { access: _access, refresh: _refresh, ...publicCredential } = credential;
      return {
        credential: {
          ...publicCredential,
          oauthRef: ref,
          metadata: { ...credential.metadata, ...metadata },
        },
        item: { id: ref.id },
        ref,
      };
    },
  ),
}));

vi.mock("../../vault/oauth-credentials.js", () => ({
  isVaultBackedOAuthCredential: vi.fn((credential: OAuthCredential & { oauthRef?: unknown }) =>
    Boolean(credential?.oauthRef),
  ),
  resolveOAuthCredential: vi.fn(),
  rotateOAuthCredential: vi.fn(),
  storeOAuthCredential: mocks.storeOAuthCredential,
}));

vi.mock("./external-cli-sync.js", () => ({
  syncExternalCliCredentials: vi.fn(() => false),
}));

const previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const { upsertOAuthAccountProfileVaultBacked } = await import("./profiles.js");
const { authProfileDisplayName } = await import("./accounts.js");

function oauth(provider: string, marker: string): OAuthCredential {
  return {
    type: "oauth",
    provider,
    access: `access-${marker}`,
    refresh: `refresh-${marker}`,
    expires: Date.now() + 60_000,
  };
}

function readStore(agentDir: string): AuthProfileStore {
  return JSON.parse(fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8")) as AuthProfileStore;
}

describe("operator display name survives credential writes", () => {
  let agentDir: string;

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-profile-metadata-"));
    mocks.storeOAuthCredential.mockClear();
  });

  afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  afterAll(() => {
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
  });

  it("keeps the name when the same account reconnects", async () => {
    const account = { provider: "anthropic", profileSource: "oauth" as const, accountId: "acct-1" };
    const first = await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId: "anthropic:default",
      credential: oauth("anthropic", "initial"),
      account,
      agentDir,
    });

    // The operator names the account, exactly as providers.setAccountName does.
    const named = readStore(agentDir);
    named.profiles[first.profileId] = {
      ...named.profiles[first.profileId],
      metadata: { ...named.profiles[first.profileId].metadata, displayName: "D1" },
    };
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(named));

    // Re-auth: the provider hands back a brand new credential with no metadata.
    await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId: "anthropic:default",
      credential: oauth("anthropic", "reconnected"),
      account,
      agentDir,
    });

    const after = readStore(agentDir);
    expect(authProfileDisplayName(after.profiles[first.profileId])).toBe("D1");
  });

  it("keeps the name when a reconnect also refreshes account metadata", async () => {
    const account = { provider: "anthropic", profileSource: "oauth" as const, accountId: "acct-2" };
    const first = await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId: "anthropic:default",
      credential: oauth("anthropic", "initial"),
      account,
      agentDir,
    });

    const named = readStore(agentDir);
    named.profiles[first.profileId] = {
      ...named.profiles[first.profileId],
      metadata: { ...named.profiles[first.profileId].metadata, displayName: "FRANK" },
    };
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(named));

    await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId: "anthropic:default",
      credential: oauth("anthropic", "reconnected"),
      account: { ...account, plan: "max" },
      replaceAccountMetadata: true,
      agentDir,
    });

    const after = readStore(agentDir);
    expect(authProfileDisplayName(after.profiles[first.profileId])).toBe("FRANK");
  });

  it("still stamps the vault markers a reconnect is responsible for", async () => {
    const account = { provider: "anthropic", profileSource: "oauth" as const, accountId: "acct-3" };
    const first = await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId: "anthropic:default",
      credential: oauth("anthropic", "initial"),
      account,
      agentDir,
    });

    const after = readStore(agentDir);
    expect(after.profiles[first.profileId].metadata).toMatchObject({
      vaultCutover: "player-one-vault-v1",
      vaultCutoverMode: "secure",
      vaultManaged: "auth-profile-write-v1",
    });
  });

  it("does not resurrect a name the operator cleared", async () => {
    const account = { provider: "anthropic", profileSource: "oauth" as const, accountId: "acct-4" };
    const first = await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId: "anthropic:default",
      credential: oauth("anthropic", "initial"),
      account,
      agentDir,
    });

    const cleared = readStore(agentDir);
    const { displayName: _dropped, ...rest } = cleared.profiles[first.profileId].metadata ?? {};
    cleared.profiles[first.profileId] = { ...cleared.profiles[first.profileId], metadata: rest };
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(cleared));

    await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId: "anthropic:default",
      credential: oauth("anthropic", "reconnected"),
      account,
      agentDir,
    });

    expect(authProfileDisplayName(readStore(agentDir).profiles[first.profileId])).toBeUndefined();
  });
});
