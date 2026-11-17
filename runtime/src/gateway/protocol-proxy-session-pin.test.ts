import { describe, expect, it } from "vitest";
import { pinKey, pinnedProfileFor, pinProfile } from "./protocol-proxy-session-pin.js";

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

  it("is kept for a provider at a time, so a session on two providers keeps an account on each", () => {
    pinProfile(pinKey("openai", "session-two"), "acct-openai", 1);
    pinProfile(pinKey("openai-codex", "session-two"), "acct-chatgpt", 2);

    expect(pinnedProfileFor(pinKey("openai", "session-two"), 3)).toBe("acct-openai");
    expect(pinnedProfileFor(pinKey("openai-codex", "session-two"), 3)).toBe("acct-chatgpt");
    expect(pinKey(undefined, "session-two")).toBeUndefined();
    expect(pinKey("openai", undefined)).toBeUndefined();
  });

  it("follows the account that last served the session, and keeps a bounded number of sessions", () => {
    pinProfile("session-moved", "acct-1", 0);
    pinProfile("session-moved", "acct-2", 1);
    expect(pinnedProfileFor("session-moved", 2)).toBe("acct-2");

    for (let index = 0; index < 1100; index += 1) {
      pinProfile(`session-fill-${index}`, "acct-1", 10);
    }
    expect(pinnedProfileFor("session-moved", 11)).toBeUndefined();
    expect(pinnedProfileFor("session-fill-1099", 11)).toBe("acct-1");
  });
});
