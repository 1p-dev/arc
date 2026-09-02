import { describe, expect, it } from "vitest";
import { suggestOAuthProfileIdForLegacyDefault } from "./repair.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";

type StoredIdentity = {
  email?: string;
  accountId?: string;
  userId?: string;
  accountUserId?: string;
};

function oauthCred(email?: string): AuthProfileCredential {
  return {
    type: "oauth",
    provider: "anthropic",
    access: "access",
    refresh: "refresh",
    expires: Date.now() + 60_000,
    ...(email ? { email } : {}),
  } as AuthProfileCredential;
}

function storeWith(params: {
  profiles: Record<string, AuthProfileCredential>;
  accounts?: Record<string, StoredIdentity>;
  lastGood?: Record<string, string>;
}): AuthProfileStore {
  const store: AuthProfileStore = {
    version: 1,
    profiles: params.profiles,
    ...(params.lastGood ? { lastGood: params.lastGood } : {}),
  };
  if (params.accounts) {
    // The plugin writes `accounts` as a foreign top-level key on the store.
    (store as unknown as { accounts: Record<string, StoredIdentity> }).accounts = params.accounts;
  }
  return store;
}

function suggest(store: AuthProfileStore) {
  return suggestOAuthProfileIdForLegacyDefault({
    store,
    provider: "anthropic",
    legacyProfileId: "anthropic:default",
  });
}

describe("suggestOAuthProfileIdForLegacyDefault account-identity guard", () => {
  it("suggests the lone other profile when no identities are recorded (legacy migration)", () => {
    const store = storeWith({
      profiles: {
        "anthropic:default": oauthCred(),
        "anthropic:renamed": oauthCred(),
      },
    });
    expect(suggest(store)).toBe("anthropic:renamed");
  });

  it("rejects a same-workspace profile whose email conflicts", () => {
    const store = storeWith({
      profiles: {
        "anthropic:default": oauthCred(),
        "anthropic:renamed": oauthCred(),
      },
      accounts: {
        "anthropic:default": { accountId: "acct-1", email: "old@example.com" },
        "anthropic:renamed": { accountId: "acct-1", email: "new@example.com" },
      },
    });
    expect(suggest(store)).toBeNull();
  });

  it("rejects a different user in the same workspace", () => {
    const store = storeWith({
      profiles: {
        "anthropic:default": oauthCred(),
        "anthropic:renamed": oauthCred(),
      },
      accounts: {
        "anthropic:default": { accountId: "acct-1", accountUserId: "member-1" },
        "anthropic:renamed": { accountId: "acct-1", accountUserId: "member-2" },
      },
    });
    expect(suggest(store)).toBeNull();
  });

  it("refuses to suggest a profile provably belonging to a different account", () => {
    const store = storeWith({
      profiles: {
        "anthropic:default": oauthCred(),
        "anthropic:second": oauthCred(),
      },
      accounts: {
        "anthropic:default": { accountId: "acct-1", email: "hello@example.com" },
        "anthropic:second": { accountId: "acct-2", email: "d1@example.com" },
      },
    });
    expect(suggest(store)).toBeNull();
  });

  it("uses the credential email when the accounts map has no entry", () => {
    const store = storeWith({
      profiles: {
        "anthropic:default": oauthCred("hello@example.com"),
        "anthropic:other": oauthCred("d1@example.com"),
      },
    });
    expect(suggest(store)).toBeNull();
  });

  it("still suggests when identities are incomparable (cannot prove a different account)", () => {
    const store = storeWith({
      profiles: {
        "anthropic:default": oauthCred(),
        "anthropic:other": oauthCred(),
      },
      accounts: {
        "anthropic:default": { accountId: "acct-1" },
        "anthropic:other": { email: "d1@example.com" },
      },
    });
    expect(suggest(store)).toBe("anthropic:other");
  });

  it("ignores a lastGood profile that belongs to a different account", () => {
    const store = storeWith({
      profiles: {
        "anthropic:default": oauthCred(),
        "anthropic:mine": oauthCred(),
        "anthropic:other": oauthCred(),
      },
      accounts: {
        "anthropic:default": { accountId: "acct-1" },
        "anthropic:mine": { accountId: "acct-1" },
        "anthropic:other": { accountId: "acct-2" },
      },
      lastGood: { anthropic: "anthropic:other" },
    });
    expect(suggest(store)).toBe("anthropic:mine");
  });

  it("ignores a config-email match whose stored identity is a different account", () => {
    const store = storeWith({
      profiles: {
        "anthropic:default": oauthCred(),
        "anthropic:other": oauthCred("d1@example.com"),
      },
      accounts: {
        "anthropic:default": { accountId: "acct-1", email: "hello@example.com" },
        "anthropic:other": { accountId: "acct-2", email: "d1@example.com" },
      },
    });
    const suggested = suggestOAuthProfileIdForLegacyDefault({
      cfg: {
        auth: {
          profiles: {
            "anthropic:default": {
              provider: "anthropic",
              mode: "oauth",
              email: "d1@example.com",
            },
          },
        },
      },
      store,
      provider: "anthropic",
      legacyProfileId: "anthropic:default",
    });
    expect(suggested).toBeNull();
  });

  it("matches emails case-insensitively when deciding sameness", () => {
    const store = storeWith({
      profiles: {
        "anthropic:default": oauthCred(),
        "anthropic:renamed": oauthCred(),
      },
      accounts: {
        "anthropic:default": { email: "Hello@Example.com" },
        "anthropic:renamed": { email: "hello@example.com" },
      },
    });
    expect(suggest(store)).toBe("anthropic:renamed");
  });

  it("fills a missing accounts-map email from the credential, so a partial entry cannot hide a known identity", () => {
    // Candidate's accounts entry captured only the accountId; its credential
    // email still proves it is a different account than the legacy profile.
    const store = storeWith({
      profiles: {
        "anthropic:default": oauthCred("hello@example.com"),
        "anthropic:other": oauthCred("d1@example.com"),
      },
      accounts: {
        "anthropic:other": { accountId: "acct-2" },
      },
    });
    expect(suggest(store)).toBeNull();
  });

  it("tolerates junk values in the foreign accounts map without throwing", () => {
    const store = storeWith({
      profiles: {
        "anthropic:default": oauthCred(),
        "anthropic:renamed": oauthCred(),
      },
      accounts: {
        "anthropic:default": { accountId: "acct-1" },
        "anthropic:renamed": { accountId: 12345678 } as unknown as StoredIdentity,
      },
    });
    // Numeric accountId is ignored (identity unknown) -> fail-open suggestion.
    expect(suggest(store)).toBe("anthropic:renamed");
  });

  it("tolerates null accounts-map entries without throwing", () => {
    const store = storeWith({
      profiles: {
        "anthropic:default": oauthCred(),
        "anthropic:renamed": oauthCred(),
      },
      accounts: {
        "anthropic:default": null as unknown as StoredIdentity,
        "anthropic:renamed": { email: "d1@example.com" },
      },
    });
    expect(suggest(store)).toBe("anthropic:renamed");
  });
});
