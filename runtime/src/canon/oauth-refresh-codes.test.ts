import { describe, expect, it } from "vitest";
import { __failureCodeAllowlist } from "../agents/auth-profiles/oauth-debug-log.js";
import {
  describeOAuthRefreshFailure,
  oauthRefreshFailureSense,
  OAUTH_REFRESH_RECOGNIZED_CODES,
  OAUTH_REFRESH_TERMINAL_CODES,
  PI_OAUTH_REFRESH_RECOGNIZED_CODES,
  PI_OAUTH_REFRESH_TERMINAL_CODES,
} from "./oauth-refresh-codes.js";

describe("canon oauth refresh code vocabulary", () => {
  it("keeps the pi recognition set a subset of the gateway recognition set", () => {
    for (const code of PI_OAUTH_REFRESH_RECOGNIZED_CODES) {
      expect(OAUTH_REFRESH_RECOGNIZED_CODES.has(code), `pi code not recognized: ${code}`).toBe(true);
    }
  });

  it("keeps the terminal set a subset of the recognition set", () => {
    for (const code of OAUTH_REFRESH_TERMINAL_CODES) {
      expect(OAUTH_REFRESH_RECOGNIZED_CODES.has(code), `terminal code not recognized: ${code}`).toBe(true);
    }
  });

  it("derives the pi terminal set as terminal ∩ pi-recognized", () => {
    const expected = [...OAUTH_REFRESH_TERMINAL_CODES]
      .filter((code) => PI_OAUTH_REFRESH_RECOGNIZED_CODES.has(code))
      .toSorted();
    expect([...PI_OAUTH_REFRESH_TERMINAL_CODES].toSorted()).toEqual(expected);
  });

  // The diagnostic log's allowlist silently DROPS any code it does not know
  // (oauth-debug-log.ts writeFailure), so a code missing there is a diagnosis
  // blind spot -- #480 was diagnosed from exactly this log. When this test
  // failed on 2026-08-20 the allowlist was missing token_expired.
  it("keeps every recognized refresh code visible to the oauth diagnostic log", () => {
    for (const code of OAUTH_REFRESH_RECOGNIZED_CODES) {
      expect(__failureCodeAllowlist.has(code), `diagnostic log would drop code: ${code}`).toBe(true);
    }
  });
});

describe("the vocabulary in consumer words", () => {
  it("sorts a terminal code into the thing an operator can distinguish", () => {
    expect(oauthRefreshFailureSense("refresh_not_supported")).toBe("not_supported");
    expect(oauthRefreshFailureSense("token_expired")).toBe("expired");
    expect(oauthRefreshFailureSense("refresh_token_expired")).toBe("expired");
    expect(oauthRefreshFailureSense("refresh_token_revoked")).toBe("revoked");
    expect(oauthRefreshFailureSense("refresh_token_invalidated")).toBe("revoked");
    expect(oauthRefreshFailureSense("access_denied")).toBe("revoked");
    expect(oauthRefreshFailureSense("invalid_grant")).toBe("refused");
    expect(oauthRefreshFailureSense("invalid_refresh_token")).toBe("refused");
  });

  it("calls an absent or unrecognised code unknown rather than guessing", () => {
    expect(oauthRefreshFailureSense(undefined)).toBe("unknown");
    expect(oauthRefreshFailureSense("")).toBe("unknown");
    expect(oauthRefreshFailureSense("  ")).toBe("unknown");
    expect(oauthRefreshFailureSense("sudden_wind")).toBe("unknown");
  });

  it("every terminal code has a sense that is not unknown", () => {
    // A terminal code the operator is shown as "no reason given" is a code that
    // was added to the set and nowhere else.
    for (const code of OAUTH_REFRESH_TERMINAL_CODES) {
      expect(oauthRefreshFailureSense(code)).not.toBe("unknown");
    }
  });

  it("phrases each sense as a fragment a caller composes after its subject", () => {
    expect(describeOAuthRefreshFailure("token_expired")).toBe("its sign-in expired");
    expect(describeOAuthRefreshFailure("refresh_token_revoked")).toBe("the provider revoked it");
    expect(describeOAuthRefreshFailure("invalid_grant")).toBe("the provider refused its stored sign-in");
    expect(describeOAuthRefreshFailure("refresh_not_supported")).toBe("this sign-in cannot refresh itself");
    expect(describeOAuthRefreshFailure(undefined)).toBe("the provider stopped accepting it and gave no reason");
    // Never a raw code, on any input.
    for (const code of OAUTH_REFRESH_RECOGNIZED_CODES) {
      expect(describeOAuthRefreshFailure(code)).not.toContain("_");
    }
  });
});
