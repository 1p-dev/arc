import { describe, expect, it } from "vitest";
import {
  credentialAccountIdentity,
  provenDifferentAccount,
  provenSameProviderAccount,
  sameKnownAccount,
  sameOAuthAccount,
} from "./profile-identity.js";

// The postures are the contract. These pins restate them so a future edit that
// softens fail-closed or hardens fail-open is a visible diff, not a drift.
describe("the comparator postures", () => {
  it("sameOAuthAccount fails CLOSED on partial identity", () => {
    expect(sameOAuthAccount(undefined, { email: "a@x.com" })).toBe(false);
    expect(sameOAuthAccount({}, { email: "a@x.com" })).toBe(false);
    // One-sided rich identity: presence on either side demands both.
    expect(sameOAuthAccount({ accountUserId: "au1" }, { email: "a@x.com" })).toBe(false);
    expect(sameOAuthAccount({ userId: "u1" }, { email: "a@x.com" })).toBe(false);
  });

  it("sameOAuthAccount proves identity tier by tier", () => {
    expect(sameOAuthAccount({ accountUserId: "au1" }, { accountUserId: "au1" })).toBe(true);
    expect(sameOAuthAccount({ userId: "u1", accountId: "w1" }, { userId: "u1", accountId: "w2" })).toBe(false);
    expect(sameOAuthAccount({ userId: "u1" }, { userId: "u1" })).toBe(true);
    expect(sameOAuthAccount({ email: "A@X.com" }, { email: "a@x.com" })).toBe(true);
  });

  it("provenDifferentAccount fails OPEN: incomparable proves nothing", () => {
    expect(provenDifferentAccount({ userId: "u1" }, { email: "a@x.com" })).toBe(false);
    expect(provenDifferentAccount({}, {})).toBe(false);
    expect(provenDifferentAccount({ accountId: "w1" }, { accountId: "w2" })).toBe(true);
    expect(provenDifferentAccount({ email: "A@X.com" }, { email: "a@x.com" })).toBe(false);
  });

  it("sameKnownAccount sits between them: comparable and not provably different", () => {
    // The pair the fail-closed comparator rejects but the known posture
    // accepts: one-sided userId with matching emails.
    const a = { userId: "u1", email: "a@x.com" };
    const b = { email: "a@x.com" };
    expect(sameOAuthAccount(a, b)).toBe(false);
    expect(sameKnownAccount(a, b)).toBe(true);
    expect(sameKnownAccount({ userId: "u1" }, { email: "a@x.com" })).toBe(false);
    expect(sameKnownAccount({ email: "a@x.com" }, { email: "b@x.com" })).toBe(false);
  });
});

describe("provenSameProviderAccount", () => {
  it("takes one complete set of the provider's own ids as proof", () => {
    const claude = { accountId: "person-1", organizationId: "org-1" };
    expect(provenSameProviderAccount("anthropic", claude, { ...claude })).toBe(true);
    expect(provenSameProviderAccount("openai-codex", { accountUserId: "au1" }, { accountUserId: "au1" })).toBe(true);
    const seat = { userId: "u1", accountId: "w1" };
    expect(provenSameProviderAccount("openai-codex", seat, { ...seat })).toBe(true);
  });

  it.each([
    ["an xAI user, whose id doesn't name who pays", "xai", { userId: "u1" }, { userId: "u1" }],
    ["an email alone", "anthropic", { email: "alex@example.com" }, { email: "alex@example.com" }],
    ["a Claude account with no organization known", "anthropic", { accountId: "p1" }, { accountId: "p1" }],
    [
      "one person in two Claude organizations",
      "anthropic",
      { accountId: "p1", organizationId: "o1" },
      { accountId: "p1", organizationId: "o2" },
    ],
    [
      "a ChatGPT workspace and an email",
      "openai-codex",
      { accountId: "w1", email: "alex@example.com" },
      { accountId: "w1", email: "alex@example.com" },
    ],
    [
      "two seats of one workspace",
      "openai-codex",
      { userId: "u1", accountId: "w1" },
      { userId: "u2", accountId: "w1" },
    ],
    [
      "equal seats in different workspaces",
      "openai-codex",
      { accountUserId: "au1", accountId: "w1" },
      { accountUserId: "au1", accountId: "w2" },
    ],
    [
      "a provider with no rule",
      "google-gemini-cli",
      { userId: "u1", accountId: "p1" },
      { userId: "u1", accountId: "p1" },
    ],
  ])("is no proof: %s", (_what, provider, a, b) => {
    expect(provenSameProviderAccount(provider, a, b)).toBe(false);
  });
});

describe("credential projection", () => {
  it("projects only string identity fields off a credential", () => {
    expect(
      credentialAccountIdentity({
        type: "oauth",
        provider: "openai-codex",
        expires: 1,
        email: "a@x.com",
        accountId: "w1",
        userId: 42 as unknown as string,
      }),
    ).toEqual({ email: "a@x.com", accountId: "w1" });
  });
});
