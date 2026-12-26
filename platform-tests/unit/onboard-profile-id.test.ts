import { describe, expect, it } from "vitest";
import {
  chooseOAuthProfileId as chooseCoreOAuthProfileId,
  sameOAuthAccount as sameAccount,
  type OAuthAccountIdentity as AccountIdentity,
} from "../../runtime/src/agents/auth-profiles/accounts.js";
import type { AuthProfileStore } from "../../runtime/src/agents/auth-profiles/types.js";

function chooseOAuthProfileId(
  provider: string,
  account: AccountIdentity | undefined,
  profiles: Record<string, { provider?: string } | undefined>,
  accounts: Record<string, AccountIdentity | undefined>,
  mintSuffix?: () => string,
): string {
  return chooseCoreOAuthProfileId({
    provider,
    account,
    preferredProfileId: `${provider}:default`,
    store: { version: 1, profiles, accounts } as unknown as AuthProfileStore,
    mintSuffix,
  });
}

/** A newly minted id: opaque, and free of every part of the account's identity. */
function expectOpaqueId(id: string, provider: string, account?: AccountIdentity): void {
  expect(id).toMatch(new RegExp(`^${provider}:acct-[0-9a-f]{8}$`));
  const suffix = id.slice(provider.length + 1);
  for (const value of [account?.email, account?.accountId, account?.userId, account?.accountUserId]) {
    for (const part of value?.toLowerCase().split(/[^a-z0-9]+/) ?? []) {
      if (part.length >= 3) {
        expect(suffix).not.toContain(part);
      }
    }
  }
}

// Multi-account onboarding: a second subscription of the same provider (e.g. a
// second Claude Code login) must become its OWN profile, while the first/only
// account keeps the historic `provider:default` id so nothing existing breaks.
// A new second-or-later row gets an opaque `provider:acct-<8 hex>` id that never
// carries the email or an upstream account/user id.
// Hard rule (second-subscription overwrite bug): a slot is only reused when the
// incoming identity PROVABLY matches its recorded one -- anything unprovable
// gets a new profile, because a duplicate card is recoverable and an
// overwritten credential is not.

const cred = (provider: string) => ({ provider });

describe("sameAccount", () => {
  it("matches exact membership ids and fails closed on different or one-sided membership ids", () => {
    expect(
      sameAccount(
        { accountUserId: "membership-1", userId: "old-user", accountId: "old-workspace" },
        { accountUserId: "membership-1", userId: "new-user", accountId: "new-workspace" },
      ),
    ).toBe(true);
    expect(
      sameAccount(
        { accountUserId: "membership-1", userId: "user-1", accountId: "workspace-1" },
        { accountUserId: "membership-2", userId: "user-1", accountId: "workspace-1" },
      ),
    ).toBe(false);
    expect(
      sameAccount(
        { accountUserId: "membership-1", email: "same@example.com" },
        { email: "same@example.com" },
      ),
    ).toBe(false);
  });

  it("compares user + workspace as a pair for Team accounts", () => {
    expect(
      sameAccount(
        { userId: "user-1", accountId: "workspace-1" },
        { userId: "user-1", accountId: "workspace-1" },
      ),
    ).toBe(true);
    expect(
      sameAccount(
        { userId: "user-1", accountId: "workspace-1" },
        { userId: "user-2", accountId: "workspace-1" },
      ),
    ).toBe(false);
    expect(
      sameAccount(
        { userId: "user-1", accountId: "workspace-1" },
        { userId: "user-1", accountId: "workspace-2" },
      ),
    ).toBe(false);
  });

  it("matches personal user ids only when neither side has a workspace", () => {
    expect(sameAccount({ userId: "user-1" }, { userId: "user-1" })).toBe(true);
    expect(sameAccount({ userId: "user-1" }, { userId: "user-2" })).toBe(false);
    expect(sameAccount({ userId: "user-1" }, { userId: "user-1", accountId: "workspace-1" })).toBe(
      false,
    );
    expect(
      sameAccount({ userId: "user-1", email: "same@example.com" }, { email: "same@example.com" }),
    ).toBe(false);
  });

  it("requires every comparable legacy field to agree", () => {
    expect(
      sameAccount(
        { accountId: "workspace-1", email: "A@example.com" },
        { accountId: "workspace-1", email: "a@example.com" },
      ),
    ).toBe(true);
    expect(
      sameAccount(
        { accountId: "workspace-1", email: "a@example.com" },
        { accountId: "workspace-1", email: "other@example.com" },
      ),
    ).toBe(false);
    expect(
      sameAccount(
        { accountId: "workspace-1", email: "same@example.com" },
        { accountId: "workspace-2", email: "same@example.com" },
      ),
    ).toBe(false);
    expect(sameAccount({ accountId: "workspace-1" }, { accountId: "workspace-1" })).toBe(true);
    expect(sameAccount({ email: "A@B.com" }, { email: "a@b.com" })).toBe(true);
    expect(sameAccount({ email: "a@b.com" }, { email: "z@b.com" })).toBe(false);
  });

  it("is never a match when either side is unidentified", () => {
    expect(sameAccount(undefined, { accountId: "x" })).toBe(false);
    expect(sameAccount({}, {})).toBe(false);
  });
});

describe("chooseOAuthProfileId", () => {
  it("uses provider:default for the first account (unchanged behaviour)", () => {
    expect(chooseOAuthProfileId("anthropic", { accountId: "a1", email: "one@x.com" }, {}, {})).toBe(
      "anthropic:default",
    );
    expect(
      chooseOAuthProfileId(
        "openai-codex",
        { accountUserId: "membership-1", userId: "user-1", accountId: "workspace-1" },
        {},
        {},
      ),
    ).toBe("openai-codex:default");
  });

  it("reuses the existing id on re-auth of the same account (matched by id)", () => {
    const profiles = { "anthropic:default": cred("anthropic") };
    const accounts = { "anthropic:default": { accountId: "a1", email: "one@x.com" } };
    expect(
      chooseOAuthProfileId(
        "anthropic",
        { accountId: "a1", email: "one@x.com" },
        profiles,
        accounts,
      ),
    ).toBe("anthropic:default");
  });

  it("reuses the existing id on re-auth matched by email when no account id", () => {
    const profiles = { "anthropic:default": cred("anthropic") };
    const accounts = { "anthropic:default": { email: "one@x.com" } };
    expect(chooseOAuthProfileId("anthropic", { email: "one@x.com" }, profiles, accounts)).toBe(
      "anthropic:default",
    );
  });

  describe("OpenAI Team collision regressions", () => {
    it("reuses the existing profile for an exact seat re-auth", () => {
      const profiles = { "openai-codex:default": cred("openai-codex") };
      const accounts = {
        "openai-codex:default": {
          accountUserId: "membership-1",
          userId: "user-1",
          accountId: "workspace-1",
          email: "old@example.com",
        },
      };
      expect(
        chooseOAuthProfileId(
          "openai-codex",
          {
            accountUserId: "membership-1",
            userId: "user-1",
            accountId: "workspace-1",
            email: "new@example.com",
          },
          profiles,
          accounts,
        ),
      ).toBe("openai-codex:default");
    });

    it("keeps different users in the same workspace distinct", () => {
      const profiles = { "openai-codex:default": cred("openai-codex") };
      const accounts = {
        "openai-codex:default": { userId: "user-1", accountId: "workspace-1" },
      };
      const account = { userId: "user-2", accountId: "workspace-1" };
      const id = chooseOAuthProfileId("openai-codex", account, profiles, accounts);
      expectOpaqueId(id, "openai-codex", account);
    });

    it("keeps the same user in different workspaces distinct", () => {
      const profiles = { "openai-codex:default": cred("openai-codex") };
      const accounts = {
        "openai-codex:default": { userId: "user-1", accountId: "workspace-1" },
      };
      const account = { userId: "user-1", accountId: "workspace-2" };
      const id = chooseOAuthProfileId("openai-codex", account, profiles, accounts);
      expectOpaqueId(id, "openai-codex", account);
    });

    it("reuses an exact legacy workspace + email pair", () => {
      const profiles = { "openai-codex:default": cred("openai-codex") };
      const accounts = {
        "openai-codex:default": { accountId: "workspace-1", email: "seat@example.com" },
      };
      expect(
        chooseOAuthProfileId(
          "openai-codex",
          { accountId: "workspace-1", email: "SEAT@example.com" },
          profiles,
          accounts,
        ),
      ).toBe("openai-codex:default");
    });

    it("does not reuse a legacy profile when workspace or email conflicts", () => {
      const profiles = { "openai-codex:default": cred("openai-codex") };
      const accounts = {
        "openai-codex:default": { accountId: "workspace-1", email: "seat@example.com" },
      };
      for (const account of [
        { accountId: "workspace-1", email: "other@example.com" },
        { accountId: "workspace-2", email: "seat@example.com" },
      ]) {
        expectOpaqueId(
          chooseOAuthProfileId("openai-codex", account, profiles, accounts),
          "openai-codex",
          account,
        );
      }
    });
  });

  it("gives a DIFFERENT second account its own opaque id (never overwrites the first)", () => {
    const profiles = { "anthropic:default": cred("anthropic") };
    const accounts: Record<string, AccountIdentity> = {
      "anthropic:default": { accountId: "a1", email: "one@x.com" },
    };
    const account = { accountId: "a2", email: "two@example.com" };
    const id = chooseOAuthProfileId("anthropic", account, profiles, accounts);
    expectOpaqueId(id, "anthropic", account);
    expect(id).not.toBe("anthropic:default");
  });

  it("never keys the second account by its email or uuid", () => {
    const profiles = { "anthropic:default": cred("anthropic") };
    const accounts = { "anthropic:default": { email: "one@x.com" } };
    const byEmail = { email: "alex@example.com" };
    expectOpaqueId(chooseOAuthProfileId("anthropic", byEmail, profiles, accounts), "anthropic", byEmail);
    const byUuid = { accountUserId: "5eed0001-a72d-4f00-9c1e-1234567890ab", email: "alex@example.com" };
    expectOpaqueId(chooseOAuthProfileId("anthropic", byUuid, profiles, accounts), "anthropic", byUuid);
  });

  it("only considers profiles for the same provider", () => {
    const profiles = { "openai-codex:default": cred("openai-codex") };
    const accounts = { "openai-codex:default": { accountId: "c1" } };
    // anthropic has no profile yet -> still the default id.
    expect(chooseOAuthProfileId("anthropic", { accountId: "a1" }, profiles, accounts)).toBe(
      "anthropic:default",
    );
  });

  it("NEVER overwrites an identity-less profile: an identifiable connect gets its own id", () => {
    // The overwrite regression: one legacy :default with no recorded identity,
    // and a connect that resolves to an account. We cannot prove it is the same
    // account (the caller's backfill failed or was inconclusive), so the
    // existing credential must survive and the connect gets an id of its own.
    const profiles = { "anthropic:default": cred("anthropic") };
    expectOpaqueId(chooseOAuthProfileId("anthropic", { accountId: "a1" }, profiles, {}), "anthropic");
  });

  it("NEVER overwrites on an unidentifiable connect either: an opaque id of its own", () => {
    // Neither side identifiable -> still a new profile (accepted trade-off: the
    // user deletes a spare card; an overwritten subscription is unrecoverable).
    const profiles = { "anthropic:default": cred("anthropic") };
    expectOpaqueId(chooseOAuthProfileId("anthropic", undefined, profiles, {}), "anthropic");
    expectOpaqueId(chooseOAuthProfileId("anthropic", {}, profiles, {}), "anthropic");
  });

  it("draws a fresh suffix past an occupied minted id, never taking the slot", () => {
    // "anthropic:acct-0000000a" exists with no recorded identity -- unproven, so
    // a collision on the drawn id must move on rather than take the slot.
    const profiles = {
      "anthropic:default": cred("anthropic"),
      "anthropic:acct-0000000a": cred("anthropic"),
    };
    const accounts: Record<string, AccountIdentity> = {
      "anthropic:default": { accountId: "a1" },
    };
    const draws = ["0000000a", "0000000b"];
    expect(
      chooseOAuthProfileId("anthropic", { email: "sam@example.com" }, profiles, accounts, () => draws.shift() ?? "ffffffff"),
    ).toBe("anthropic:acct-0000000b");
  });

  it("never takes the default slot for an account whose id is 'default'", () => {
    const profiles = { "anthropic:default": cred("anthropic") };
    const accounts: Record<string, AccountIdentity> = {
      "anthropic:default": { accountId: "a1" },
    };
    expectOpaqueId(
      chooseOAuthProfileId("anthropic", { accountId: "default" }, profiles, accounts),
      "anthropic",
    );
  });

  it("reconnects an account under its older email-derived id with no rename", () => {
    const profiles = {
      "openai-codex:default": cred("openai-codex"),
      "openai-codex:alex-example.com": cred("openai-codex"),
    };
    const accounts: Record<string, AccountIdentity> = {
      "openai-codex:default": { email: "sam@example.com" },
      "openai-codex:alex-example.com": { email: "alex@example.com" },
    };
    expect(
      chooseOAuthProfileId("openai-codex", { email: "alex@example.com" }, profiles, accounts),
    ).toBe("openai-codex:alex-example.com");
  });

  it("reuses a matching derived profile on re-auth of the second account", () => {
    const profiles = {
      "anthropic:default": cred("anthropic"),
      "anthropic:a2": cred("anthropic"),
    };
    const accounts: Record<string, AccountIdentity> = {
      "anthropic:default": { accountId: "a1" },
      "anthropic:a2": { accountId: "a2" },
    };
    expect(chooseOAuthProfileId("anthropic", { accountId: "a2" }, profiles, accounts)).toBe(
      "anthropic:a2",
    );
  });
});
