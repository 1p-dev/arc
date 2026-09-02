import { describe, expect, it } from "vitest";
import { syncExternalCliCredentials } from "./auth-profiles/external-cli-sync.js";
import type { AuthProfileStore, OAuthCredential } from "./auth-profiles/types.js";

const OPENAI_CODEX_DEFAULT_PROFILE_ID = "openai-codex:default";
const CODEX_CLI_PROFILE_ID = "openai-codex:codex-cli";

function codexCliCredential(overrides: Partial<OAuthCredential> = {}): OAuthCredential {
  return {
    type: "oauth",
    provider: "openai-codex",
    access: "access-token",
    refresh: "refresh-token",
    expires: Date.now() + 60_000,
    accountId: "acct_123",
    ...overrides,
  } as OAuthCredential;
}

/** Run the sync with the codex reader injected (no host CLI reads, no mocks). */
function sync(store: AuthProfileStore, creds: OAuthCredential | null) {
  return syncExternalCliCredentials(store, {
    log: false,
    readers: { codex: () => creds, qwen: () => null, minimax: () => null },
  });
}

describe("syncExternalCliCredentials", () => {
  it("syncs Codex CLI credentials into the supported default auth profile", () => {
    const creds = codexCliCredential();
    const store: AuthProfileStore = { version: 1, profiles: {} };

    expect(sync(store, creds)).toBe(true);
    expect(store.profiles[OPENAI_CODEX_DEFAULT_PROFILE_ID]).toMatchObject({
      type: "oauth",
      provider: "openai-codex",
      access: "access-token",
    });
    expect(store.profiles[CODEX_CLI_PROFILE_ID]).toBeUndefined();
  });

  it("refreshes stored Codex expiry from external CLI even when the cached profile looks fresh", () => {
    const freshExpiry = Date.now() + 5 * 24 * 60 * 60_000;
    const creds = codexCliCredential({
      access: "new-access-token",
      refresh: "new-refresh-token",
      expires: freshExpiry,
      accountId: "acct_456",
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [OPENAI_CODEX_DEFAULT_PROFILE_ID]: codexCliCredential({
          access: "old-access-token",
          refresh: "old-refresh-token",
          expires: Date.now() + 30 * 60_000,
          accountId: "acct_456",
        }),
      },
    };

    expect(sync(store, creds)).toBe(true);
    expect(store.profiles[OPENAI_CODEX_DEFAULT_PROFILE_ID]).toMatchObject({
      access: "new-access-token",
      refresh: "new-refresh-token",
      expires: freshExpiry,
    });
  });

  it("never downgrades the same account from a newer canonical credential", () => {
    const canonicalExpiry = Date.now() + 5 * 24 * 60 * 60_000;
    const staleCliExpiry = Date.now() + 30 * 60_000;
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [OPENAI_CODEX_DEFAULT_PROFILE_ID]: codexCliCredential({
          access: "canonical-access-token",
          refresh: "canonical-refresh-token",
          expires: canonicalExpiry,
          accountId: "acct_same",
        }),
      },
    };

    expect(
      sync(
        store,
        codexCliCredential({
          access: "cached-cli-access-token",
          refresh: "cached-cli-refresh-token",
          expires: staleCliExpiry,
          accountId: "acct_same",
        }),
      ),
    ).toBe(false);
    expect(store.profiles[OPENAI_CODEX_DEFAULT_PROFILE_ID]).toMatchObject({
      access: "canonical-access-token",
      refresh: "canonical-refresh-token",
      expires: canonicalExpiry,
    });
  });

  it("does not treat a different user in the same workspace as the same account", () => {
    const canonicalExpiry = Date.now() + 5 * 24 * 60 * 60_000;
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [OPENAI_CODEX_DEFAULT_PROFILE_ID]: codexCliCredential({
          access: "canonical-access-token",
          expires: canonicalExpiry,
          accountId: "shared-workspace",
          accountUserId: "membership-one",
        }),
      },
    };

    expect(
      sync(
        store,
        codexCliCredential({
          access: "different-user-token",
          accountId: "shared-workspace",
          accountUserId: "membership-two",
        }),
      ),
    ).toBe(false);
    expect(store.profiles[OPENAI_CODEX_DEFAULT_PROFILE_ID]).toMatchObject({
      access: "canonical-access-token",
      accountUserId: "membership-one",
    });
  });

  it("does not resurrect a credential the operator removed (same account tombstoned)", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {},
      externalCliRemoved: {
        [OPENAI_CODEX_DEFAULT_PROFILE_ID]: { accountId: "acct_123", removedAt: Date.now() },
      },
    };

    expect(sync(store, codexCliCredential())).toBe(false);
    expect(store.profiles[OPENAI_CODEX_DEFAULT_PROFILE_ID]).toBeUndefined();
    expect(store.externalCliRemoved?.[OPENAI_CODEX_DEFAULT_PROFILE_ID]).toBeDefined();
  });

  it("lifts the tombstone and syncs when a DIFFERENT account logs into the CLI", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {},
      externalCliRemoved: {
        [OPENAI_CODEX_DEFAULT_PROFILE_ID]: { accountId: "acct_OLD", removedAt: Date.now() },
      },
    };

    expect(sync(store, codexCliCredential({ accountId: "acct_NEW" }))).toBe(true);
    expect(store.profiles[OPENAI_CODEX_DEFAULT_PROFILE_ID]).toMatchObject({
      accountId: "acct_NEW",
    });
    expect(store.externalCliRemoved?.[OPENAI_CODEX_DEFAULT_PROFILE_ID]).toBeUndefined();
  });

  it("lifts a tombstone when a different user logs into the same workspace", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {},
      externalCliRemoved: {
        [OPENAI_CODEX_DEFAULT_PROFILE_ID]: {
          accountId: "shared-workspace",
          accountUserId: "membership-one",
          removedAt: Date.now(),
        },
      },
    };

    expect(
      sync(
        store,
        codexCliCredential({
          accountId: "shared-workspace",
          accountUserId: "membership-two",
        }),
      ),
    ).toBe(true);
    expect(store.externalCliRemoved?.[OPENAI_CODEX_DEFAULT_PROFILE_ID]).toBeUndefined();
  });

  it("never replaces a DIFFERENT account's credential occupying the slot", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [OPENAI_CODEX_DEFAULT_PROFILE_ID]: codexCliCredential({
          access: "ui-access-token",
          accountId: "acct_ui",
        }),
      },
    };

    expect(
      sync(store, codexCliCredential({ access: "cli-access-token", accountId: "acct_cli" })),
    ).toBe(false);
    expect(store.profiles[OPENAI_CODEX_DEFAULT_PROFILE_ID]).toMatchObject({
      access: "ui-access-token",
      accountId: "acct_ui",
    });
  });

  it("keeps syncing the same account over a tombstone-free occupied slot", () => {
    // Same account in slot and CLI (normal refresh case) -- must keep working.
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [OPENAI_CODEX_DEFAULT_PROFILE_ID]: codexCliCredential({ access: "old" }),
      },
    };

    expect(sync(store, codexCliCredential({ access: "new" }))).toBe(true);
    expect(store.profiles[OPENAI_CODEX_DEFAULT_PROFILE_ID]).toMatchObject({ access: "new" });
  });

  it("never copies external CLI plaintext over a vault-backed profile", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [OPENAI_CODEX_DEFAULT_PROFILE_ID]: {
          type: "oauth",
          provider: "openai-codex",
          expires: Date.now() + 60_000,
          oauthRef: { source: "vault", provider: "easy", id: "oauth-item" },
          accountId: "acct_123",
        } as OAuthCredential,
      },
    };

    expect(sync(store, codexCliCredential({ access: "external-plaintext" }))).toBe(false);
    expect(store.profiles[OPENAI_CODEX_DEFAULT_PROFILE_ID]).toMatchObject({
      oauthRef: { source: "vault", provider: "easy", id: "oauth-item" },
    });
    expect(store.profiles[OPENAI_CODEX_DEFAULT_PROFILE_ID]).not.toHaveProperty("access");
  });
});
