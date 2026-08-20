import { describe, expect, it } from "vitest";
import {
  credentialAccountIdentity,
  profileSlugFromOAuthAccount,
  provenDifferentAccount,
  sameKnownAccount,
  sameOAuthAccount,
} from "./profile-identity.js";

// The three postures are the fact (canon.md ruling 8a; #485 design of
// record). These pins restate them so a future edit that softens fail-closed
// or hardens fail-open is a visible diff, not a drift.
describe("the three comparator postures", () => {
  it("sameOAuthAccount fails CLOSED on partial identity", () => {
    expect(sameOAuthAccount(undefined, { email: "a@x.com" })).toBe(false);
    expect(sameOAuthAccount({}, { email: "a@x.com" })).toBe(false);
    // One-sided rich identity: presence on either side demands both.
    expect(sameOAuthAccount({ accountUserId: "au1" }, { email: "a@x.com" })).toBe(false);
    expect(sameOAuthAccount({ userId: "u1" }, { email: "a@x.com" })).toBe(false);
  });

  it("sameOAuthAccount proves identity tier by tier", () => {
    expect(sameOAuthAccount({ accountUserId: "au1" }, { accountUserId: "au1" })).toBe(true);
    expect(
      sameOAuthAccount({ userId: "u1", accountId: "w1" }, { userId: "u1", accountId: "w2" }),
    ).toBe(false);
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

describe("slug and credential projection", () => {
  it("derives the slug from the strongest identity, sanitized", () => {
    expect(profileSlugFromOAuthAccount({ accountUserId: "AU 1!" })).toBe("au-1");
    expect(profileSlugFromOAuthAccount({ userId: "u1", accountId: "w1" })).toBe("u1-w1");
    expect(profileSlugFromOAuthAccount({ email: "A@X.com" })).toBe("a-x.com");
    expect(profileSlugFromOAuthAccount({})).toBeUndefined();
  });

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
