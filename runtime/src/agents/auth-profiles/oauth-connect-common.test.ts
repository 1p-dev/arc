import { describe, expect, it, vi } from "vitest";
import { oauthConnectOutcome, preferredProfileIdForConnect, settleOAuthConnect } from "./oauth-connect-common.js";
import type { AuthProfileStore } from "./types.js";

/**
 * The extraction that replaced three identical per-provider expressions.
 * Behaviour-preserving by construction, so these pin the behaviour that WAS
 * there, and give #485's remaining work one place to change.
 */
describe("preferredProfileIdForConnect", () => {
  it("prefers the row the reconnect was started from", () => {
    expect(preferredProfileIdForConnect("anthropic", { profileId: "anthropic:work" })).toBe("anthropic:work");
  });

  it("falls back to the provider's default row when there was no intent", () => {
    for (const provider of ["anthropic", "openai-codex", "xai"]) {
      expect(preferredProfileIdForConnect(provider, {})).toBe(`${provider}:default`);
    }
  });

  it("treats an absent profileId and an explicit undefined the same", () => {
    expect(preferredProfileIdForConnect("xai", { profileId: undefined })).toBe("xai:default");
  });

  it("does not second-guess the intent it is given", () => {
    // The start handler already refused a profileId naming another provider's
    // row, and allocation only honours a preference when the row is free. This
    // helper is the join between those two and must not add a third opinion --
    // a filter here would silently diverge from the one that was applied at
    // start, which is how two guards become no guard.
    expect(preferredProfileIdForConnect("anthropic", { profileId: "anthropic:second" })).toBe("anthropic:second");
  });
});

/**
 * Where a written sign-in landed, relative to the row it was started from. The
 * row that matters is the last one: before it existed, a reconnect whose
 * browser was signed in to ANOTHER connected account counted as a success, the
 * other account took the origin's name, and the origin was deleted.
 */
describe("oauthConnectOutcome", () => {
  it("is a plain connect when no row started it, wherever it lands", () => {
    expect(oauthConnectOutcome({ originProfileId: undefined, profileId: "anthropic:a", created: true })).toBe(
      "connected",
    );
    expect(oauthConnectOutcome({ originProfileId: undefined, profileId: "anthropic:a", created: false })).toBe(
      "connected",
    );
  });

  it("is a reconnect when it lands on the row it started from", () => {
    expect(oauthConnectOutcome({ originProfileId: "anthropic:d3", profileId: "anthropic:d3", created: false })).toBe(
      "reconnected",
    );
  });

  it("replaces the origin when it opens a new row (#485)", () => {
    expect(oauthConnectOutcome({ originProfileId: "anthropic:d3", profileId: "anthropic:new", created: true })).toBe(
      "replaced",
    );
  });

  it("names another connected account as that, never as a replacement", () => {
    expect(oauthConnectOutcome({ originProfileId: "anthropic:d3", profileId: "anthropic:d1", created: false })).toBe(
      "other_account",
    );
  });
});

describe("settleOAuthConnect", () => {
  const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });
  const store = {
    version: 1,
    profiles: {
      "anthropic:d1": { type: "oauth", provider: "anthropic", expires: 1, metadata: { displayName: "D1" } },
      "anthropic:d3": { type: "oauth", provider: "anthropic", expires: 1, metadata: { displayName: "D3" } },
    },
  } as unknown as AuthProfileStore;

  it("fails a reconnect that signed in as another connected account, naming both", async () => {
    const result = await settleOAuthConnect({
      provider: "anthropic",
      originProfileId: "anthropic:d3",
      stored: { profileId: "anthropic:d1", created: false, store },
      expiresAt: 2,
      log: log(),
    });
    expect(result).toMatchObject({ ok: false, code: "other_account", wroteProfileId: "anthropic:d1" });
    if (result.ok) {
      return;
    }
    expect(result.error).toContain("Claude (D1)");
    expect(result.error).toContain("Claude (D3) was not reconnected");
    expect(result.error).toContain("the account D3 uses");
  });

  it("reports a reconnect of the same row as one", async () => {
    const result = await settleOAuthConnect({
      provider: "anthropic",
      originProfileId: "anthropic:d3",
      stored: { profileId: "anthropic:d3", created: false, store },
      expiresAt: 2,
      log: log(),
    });
    expect(result).toEqual({
      ok: true,
      profileId: "anthropic:d3",
      outcome: "reconnected",
      created: false,
      expiresAt: 2,
    });
  });
});
