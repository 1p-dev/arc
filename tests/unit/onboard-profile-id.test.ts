import { describe, expect, it } from "vitest";
import {
  chooseOAuthProfileId as chooseCoreOAuthProfileId,
  profileSlugFromOAuthAccount as profileSlugFromAccount,
  sameOAuthAccount as sameAccount,
  type OAuthAccountIdentity as AccountIdentity,
} from "../../easyclaw/src/agents/auth-profiles/accounts.js";
import type { AuthProfileStore } from "../../easyclaw/src/agents/auth-profiles/types.js";

function chooseOAuthProfileId(
  provider: string,
  account: AccountIdentity | undefined,
  profiles: Record<string, { provider?: string } | undefined>,
  accounts: Record<string, AccountIdentity | undefined>,
): string {
  return chooseCoreOAuthProfileId({
    provider,
    account,
    preferredProfileId: `${provider}:default`,
    store: { version: 1, profiles, accounts } as unknown as AuthProfileStore,
  });
}

// Multi-account onboarding: a second subscription of the same provider (e.g. a
// second Claude Code login) must become its OWN profile, while the first/only
// account keeps the historic `provider:default` id so nothing existing breaks.
// Hard rule (second-subscription overwrite bug): a slot is only reused when the
// incoming identity PROVABLY matches its recorded one -- anything unprovable
// gets a new profile, because a duplicate card is recoverable and an
// overwritten credential is not.

const cred = (provider: string) => ({ provider });

describe("profileSlugFromAccount", () => {
  it("prefers an exact membership id, sanitised", () => {
    expect(
      profileSlugFromAccount({
        accountUserId: "Membership/42",
        userId: "user-7",
        accountId: "workspace-9",
        email: "a@b.com",
      }),
    ).toBe("membership-42");
  });
  it("uses a composite user + workspace identity before legacy fallbacks", () => {
    expect(
      profileSlugFromAccount({ userId: "User/7", accountId: "Workspace 9", email: "a@b.com" }),
    ).toBe("user-7-workspace-9");
  });
  it("uses a personal user id when there is no workspace", () => {
    expect(profileSlugFromAccount({ userId: "User/7", email: "a@b.com" })).toBe("user-7");
  });
  it("falls back to a stable legacy account id, sanitised", () => {
    expect(profileSlugFromAccount({ accountId: "ACC-123_x", email: "a@b.com" })).toBe("acc-123_x");
  });
  it("falls back to a sanitised email when there is no account id", () => {
    expect(profileSlugFromAccount({ email: "Maxwell@Gmail.com" })).toBe("maxwell-gmail.com");
  });
  it("returns undefined for an empty identity", () => {
    expect(profileSlugFromAccount(undefined)).toBeUndefined();
    expect(profileSlugFromAccount({})).toBeUndefined();
  });
});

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
      expect(
        chooseOAuthProfileId(
          "openai-codex",
          { userId: "user-2", accountId: "workspace-1" },
          profiles,
          accounts,
        ),
      ).toBe("openai-codex:user-2-workspace-1");
    });

    it("keeps the same user in different workspaces distinct", () => {
      const profiles = { "openai-codex:default": cred("openai-codex") };
      const accounts = {
        "openai-codex:default": { userId: "user-1", accountId: "workspace-1" },
      };
      expect(
        chooseOAuthProfileId(
          "openai-codex",
          { userId: "user-1", accountId: "workspace-2" },
          profiles,
          accounts,
        ),
      ).toBe("openai-codex:user-1-workspace-2");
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
      expect(
        chooseOAuthProfileId(
          "openai-codex",
          { accountId: "workspace-1", email: "other@example.com" },
          profiles,
          accounts,
        ),
      ).toBe("openai-codex:workspace-1");
      expect(
        chooseOAuthProfileId(
          "openai-codex",
          { accountId: "workspace-2", email: "seat@example.com" },
          profiles,
          accounts,
        ),
      ).toBe("openai-codex:workspace-2");
    });
  });

  it("gives a DIFFERENT second account its own derived id (never overwrites the first)", () => {
    const profiles = { "anthropic:default": cred("anthropic") };
    const accounts: Record<string, AccountIdentity> = {
      "anthropic:default": { accountId: "a1", email: "one@x.com" },
    };
    const id = chooseOAuthProfileId(
      "anthropic",
      { accountId: "a2", email: "two@x.com" },
      profiles,
      accounts,
    );
    expect(id).toBe("anthropic:a2");
    expect(id).not.toBe("anthropic:default");
  });

  it("keys the second account by email when it has no account id", () => {
    const profiles = { "anthropic:default": cred("anthropic") };
    const accounts = { "anthropic:default": { email: "one@x.com" } };
    expect(chooseOAuthProfileId("anthropic", { email: "two@x.com" }, profiles, accounts)).toBe(
      "anthropic:two-x.com",
    );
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
    // existing credential must survive and the connect gets a derived id.
    const profiles = { "anthropic:default": cred("anthropic") };
    expect(chooseOAuthProfileId("anthropic", { accountId: "a1" }, profiles, {})).toBe(
      "anthropic:a1",
    );
  });

  it("NEVER overwrites on an unidentifiable connect either: stable account-N fallback", () => {
    // Neither side identifiable -> still a new profile (accepted trade-off: the
    // user deletes a spare card; an overwritten subscription is unrecoverable).
    const profiles = { "anthropic:default": cred("anthropic") };
    expect(chooseOAuthProfileId("anthropic", undefined, profiles, {})).toBe("anthropic:account-2");
    expect(chooseOAuthProfileId("anthropic", {}, profiles, {})).toBe("anthropic:account-2");
  });

  it("increments the account-N fallback past occupied slots", () => {
    const profiles = {
      "anthropic:default": cred("anthropic"),
      "anthropic:account-2": cred("anthropic"),
    };
    const accounts: Record<string, AccountIdentity> = {
      "anthropic:default": { accountId: "a1" },
    };
    expect(chooseOAuthProfileId("anthropic", undefined, profiles, accounts)).toBe(
      "anthropic:account-3",
    );
  });

  it("suffixes past an identity-less occupied slot on a slug collision", () => {
    // "anthropic:sam" exists but has no recorded identity -- unproven, so the
    // incoming account whose slug is also "sam" must not take the slot.
    const profiles = {
      "anthropic:default": cred("anthropic"),
      "anthropic:sam": cred("anthropic"),
    };
    const accounts: Record<string, AccountIdentity> = {
      "anthropic:default": { accountId: "a1" },
    };
    expect(chooseOAuthProfileId("anthropic", { email: "sam" }, profiles, accounts)).toBe(
      "anthropic:sam-2",
    );
  });

  it("suffixes a slug that derives to 'default' instead of taking the default slot", () => {
    const profiles = { "anthropic:default": cred("anthropic") };
    const accounts: Record<string, AccountIdentity> = {
      "anthropic:default": { accountId: "a1" },
    };
    expect(chooseOAuthProfileId("anthropic", { accountId: "default" }, profiles, accounts)).toBe(
      "anthropic:default-2",
    );
  });

  it("suffixes on a slug collision with a different account", () => {
    // Two profiles already exist; the existing "anthropic:sam" belongs to
    // account a2. A new, different account whose only identity is the email
    // "sam" derives the same slug but is not that account -> suffixed.
    const profiles = {
      "anthropic:default": cred("anthropic"),
      "anthropic:sam": cred("anthropic"),
    };
    const accounts: Record<string, AccountIdentity> = {
      "anthropic:default": { accountId: "a1" },
      "anthropic:sam": { accountId: "a2" },
    };
    const id = chooseOAuthProfileId("anthropic", { email: "sam" }, profiles, accounts);
    expect(id).toBe("anthropic:sam-2");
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
