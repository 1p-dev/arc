import { describe, expect, it } from "vitest";
import {
  type AccountIdentity,
  chooseOAuthProfileId,
  profileSlugFromAccount,
  sameAccount,
} from "../../plugin/src/onboard-profile-id.js";

// Multi-account onboarding: a second subscription of the same provider (e.g. a
// second Claude Code login) must become its OWN profile, while the first/only
// account keeps the historic `provider:default` id so nothing existing breaks.
// Hard rule (second-subscription overwrite bug): a slot is only reused when the
// incoming identity PROVABLY matches its recorded one -- anything unprovable
// gets a new profile, because a duplicate card is recoverable and an
// overwritten credential is not.

const cred = (provider: string) => ({ provider });

describe("profileSlugFromAccount", () => {
  it("prefers a stable account id, sanitised", () => {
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
  it("matches by account id first", () => {
    expect(sameAccount({ accountId: "x", email: "a@b.com" }, { accountId: "x", email: "c@d.com" })).toBe(true);
    expect(sameAccount({ accountId: "x" }, { accountId: "y" })).toBe(false);
  });
  it("matches by email (case-insensitive) when no account id", () => {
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
  });

  it("reuses the existing id on re-auth of the same account (matched by id)", () => {
    const profiles = { "anthropic:default": cred("anthropic") };
    const accounts = { "anthropic:default": { accountId: "a1", email: "one@x.com" } };
    expect(
      chooseOAuthProfileId("anthropic", { accountId: "a1", email: "one@x.com" }, profiles, accounts),
    ).toBe("anthropic:default");
  });

  it("reuses the existing id on re-auth matched by email when no account id", () => {
    const profiles = { "anthropic:default": cred("anthropic") };
    const accounts = { "anthropic:default": { email: "one@x.com" } };
    expect(chooseOAuthProfileId("anthropic", { email: "one@x.com" }, profiles, accounts)).toBe(
      "anthropic:default",
    );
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
