import { describe, expect, it } from "vitest";
import { pinnedProfileFor, pinProfile } from "./protocol-proxy-session-pin.js";

describe("the account a session ran on", () => {
  it("is remembered for the session, and for nothing it did not name", () => {
    pinProfile("session-a", "acct-1", 1_000);

    expect(pinnedProfileFor("session-a", 2_000)).toBe("acct-1");
    expect(pinnedProfileFor("session-b", 2_000)).toBeUndefined();
    expect(pinnedProfileFor(undefined, 2_000)).toBeUndefined();
  });

  it("is forgotten after six hours, so an old session does not hold an account for ever", () => {
    pinProfile("session-old", "acct-1", 0);

    expect(pinnedProfileFor("session-old", 6 * 60 * 60_000)).toBe("acct-1");
    expect(pinnedProfileFor("session-old", 6 * 60 * 60_000 + 1)).toBeUndefined();
  });

  it("follows the account that last served the session, and keeps a bounded number of sessions", () => {
    pinProfile("session-moved", "acct-1", 0);
    pinProfile("session-moved", "acct-2", 1);
    expect(pinnedProfileFor("session-moved", 2)).toBe("acct-2");

    for (let index = 0; index < 600; index += 1) {
      pinProfile(`session-fill-${index}`, "acct-1", 10);
    }
    expect(pinnedProfileFor("session-moved", 11)).toBeUndefined();
    expect(pinnedProfileFor("session-fill-599", 11)).toBe("acct-1");
  });
});
